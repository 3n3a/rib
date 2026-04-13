<#
.SYNOPSIS
    Install / update / uninstall rib (Requests In Browser) on Windows.

.DESCRIPTION
    - Builds the CLI (bun build --compile → rib.exe) and the Chrome extension,
      unless you pass -SkipBuild and a pre-built dist/ already exists.
    - Copies the CLI to      C:\Program Files\rib\bin\rib.exe
    - Copies the extension to C:\Program Files\rib\extension\
    - Creates a shared machine-wide config at C:\ProgramData\rib\config.json
      (generating a fresh token on first install; preserved on update).
    - Adds the bin folder to the *machine* PATH.
    - Registers a scheduled task "rib-bridge" that runs `rib serve --foreground`
      as SYSTEM at boot. This is Windows' canonical way to get
      "always-on, starts with the machine, no console window" behaviour for a
      binary that doesn't implement the Service Control Manager protocol.
      We refer to it as "the service" in output messages.

.PARAMETER Uninstall
    Remove the scheduled task, delete installed files, strip PATH entry.
    Config at C:\ProgramData\rib\ is preserved unless -Purge is also passed.

.PARAMETER Purge
    With -Uninstall: also delete C:\ProgramData\rib\ (config + logs + token).

.PARAMETER SkipBuild
    Do not run `bun install` / `bun run build`. Requires a pre-built
    packages/cli/dist/rib.exe and packages/extension/dist/manifest.json.

.PARAMETER InstallDir
    Override install root. Default: C:\Program Files\rib

.PARAMETER DataDir
    Override shared data/config root. Default: C:\ProgramData\rib

.PARAMETER TaskName
    Override scheduled task name. Default: rib-bridge

.PARAMETER NoService
    Skip scheduled task registration (files + PATH only).

.EXAMPLE
    # First install (from the repo root). Will elevate to admin automatically.
    powershell -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
    # Update after editing code.
    powershell -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
    # Remove everything.
    powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall -Purge
#>
[CmdletBinding()]
param(
    [switch]$Uninstall,
    [switch]$Purge,
    [switch]$SkipBuild,
    [switch]$NoService,
    [string]$InstallDir = "$env:ProgramFiles\rib",
    [string]$DataDir    = "$env:ProgramData\rib",
    [string]$TaskName   = "rib-bridge"
)

$ErrorActionPreference = 'Stop'

# ---- Helpers ------------------------------------------------------------

function Write-Info   ($m) { Write-Host "[rib] $m"   -ForegroundColor Cyan }
function Write-Ok     ($m) { Write-Host "[rib] $m"   -ForegroundColor Green }
function Write-Warn2  ($m) { Write-Host "[rib] $m"   -ForegroundColor Yellow }
function Write-Err    ($m) { Write-Host "[rib] $m"   -ForegroundColor Red }

function Assert-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $pr = [Security.Principal.WindowsPrincipal]::new($id)
    if (-not $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        Write-Info "Elevating (UAC prompt)…"
        $scriptPath = $MyInvocation.PSCommandPath
        if (-not $scriptPath) { $scriptPath = $PSCommandPath }
        $argList = @('-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$scriptPath`"")
        foreach ($kv in $PSBoundParameters.GetEnumerator()) {
            if ($kv.Value -is [switch]) {
                if ($kv.Value.IsPresent) { $argList += "-$($kv.Key)" }
            } else {
                $argList += "-$($kv.Key)"
                $argList += "`"$($kv.Value)`""
            }
        }
        Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs -Wait
        exit $LASTEXITCODE
    }
}

function Find-Bun {
    $bun = Get-Command bun -ErrorAction SilentlyContinue
    if ($bun) { return $bun.Source }
    $candidate = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
    if (Test-Path $candidate) { return $candidate }
    return $null
}

function Stop-RibTaskIfRunning {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq 'Running') {
        Write-Info "Stopping existing $TaskName task…"
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }
    # Also kill any stray rib.exe bound to our install dir — Stop-ScheduledTask
    # should cascade, but be defensive.
    $exe = Join-Path $InstallDir 'bin\rib.exe'
    Get-Process -Name 'rib' -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $exe } |
        ForEach-Object {
            Write-Info "Killing lingering rib.exe (pid $($_.Id))"
            $_ | Stop-Process -Force
        }
}

function Add-ToMachinePath ([string]$Dir) {
    $current = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $parts   = $current -split ';' | Where-Object { $_ -ne '' }
    if ($parts -notcontains $Dir) {
        $parts += $Dir
        $new = ($parts -join ';')
        [Environment]::SetEnvironmentVariable('Path', $new, 'Machine')
        Write-Ok "Added $Dir to machine PATH (new shells will see it)."
    } else {
        Write-Info "$Dir already in machine PATH."
    }
}

function Remove-FromMachinePath ([string]$Dir) {
    $current = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $parts   = $current -split ';' | Where-Object { $_ -and $_ -ne $Dir }
    [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'Machine')
    Write-Ok "Removed $Dir from machine PATH."
}

function Ensure-Config {
    $cfgPath = Join-Path $DataDir 'config.json'
    New-Item -ItemType Directory -Force -Path $DataDir  | Out-Null

    if (Test-Path $cfgPath) {
        Write-Info "Preserving existing config at $cfgPath"
    } else {
        $tokenBytes = New-Object byte[] 24
        [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($tokenBytes)
        $token = [Convert]::ToBase64String($tokenBytes).TrimEnd('=').Replace('+','-').Replace('/','_')
        $cfg = [pscustomobject]@{ token = $token; host = '127.0.0.1'; port = 39276 }
        $cfg | ConvertTo-Json | Set-Content -Path $cfgPath -Encoding UTF8
        Write-Ok "Created config at $cfgPath"
    }
    # Make the config readable by everyone but writable only by admins + SYSTEM.
    # (Default inherited ACLs in ProgramData already achieve this; nothing extra needed.)
}

function Register-RibService {
    param([string]$ExePath)
    # Run rib.exe directly as the task action — not via a cmd.exe wrapper,
    # because Stop-ScheduledTask only kills the top-level process and would
    # orphan the child rib.exe. rib's config.ts auto-prefers
    # %ProgramData%\rib\config.json when it exists, so no env plumbing needed.
    $action = New-ScheduledTaskAction `
        -Execute $ExePath `
        -Argument 'serve --foreground' `
        -WorkingDirectory (Split-Path $ExePath)
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -RunLevel Highest -LogonType ServiceAccount
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1)

    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Description 'rib — Requests In Browser bridge daemon' `
        -Force | Out-Null
    Write-Ok "Registered scheduled task '$TaskName' (SYSTEM, at boot)."
}

function Unregister-RibService {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Ok "Unregistered scheduled task '$TaskName'."
    }
}

function Invoke-Build {
    $repoRoot = Split-Path -Parent $PSCommandPath
    $cliDist  = Join-Path $repoRoot 'packages\cli\dist\rib.exe'
    $extDist  = Join-Path $repoRoot 'packages\extension\dist\manifest.json'

    if ($SkipBuild) {
        if (-not (Test-Path $cliDist)) { throw "-SkipBuild given but $cliDist is missing." }
        if (-not (Test-Path $extDist)) { throw "-SkipBuild given but $extDist is missing." }
        return
    }

    $bun = Find-Bun
    if (-not $bun) {
        throw "Bun is required to build. Install with: powershell -c `"irm bun.sh/install.ps1 | iex`"  (or pass -SkipBuild after building elsewhere)."
    }

    Write-Info "Using Bun: $bun"

    Push-Location $repoRoot
    try {
        Write-Info "bun install"
        & $bun install
        if ($LASTEXITCODE -ne 0) { throw "bun install failed ($LASTEXITCODE)" }

        Write-Info "bun run build  (protocol / bridge / cli / extension)"
        & $bun run build
        if ($LASTEXITCODE -ne 0) { throw "bun run build failed ($LASTEXITCODE)" }

        Write-Info "bun --cwd packages/cli compile  (produces rib.exe)"
        & $bun run --cwd packages\cli compile
        if ($LASTEXITCODE -ne 0) { throw "cli compile failed ($LASTEXITCODE)" }
    } finally {
        Pop-Location
    }

    if (-not (Test-Path $cliDist)) { throw "Build completed but $cliDist not found." }
    if (-not (Test-Path $extDist)) { throw "Build completed but $extDist not found." }
}

function Do-Install {
    $repoRoot = Split-Path -Parent $PSCommandPath
    Invoke-Build

    $binSrc = Join-Path $repoRoot 'packages\cli\dist\rib.exe'
    $extSrc = Join-Path $repoRoot 'packages\extension\dist'

    Stop-RibTaskIfRunning

    # Prepare install tree.
    $binDir = Join-Path $InstallDir 'bin'
    $extDir = Join-Path $InstallDir 'extension'
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    New-Item -ItemType Directory -Force -Path $extDir | Out-Null

    # Copy CLI.
    Copy-Item -Path $binSrc -Destination (Join-Path $binDir 'rib.exe') -Force
    Write-Ok "Installed rib.exe → $binDir\rib.exe"

    # Copy extension (clean replace).
    Get-ChildItem -Path $extDir -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Copy-Item -Path (Join-Path $extSrc '*') -Destination $extDir -Recurse -Force
    Write-Ok "Installed extension → $extDir"

    Ensure-Config
    Add-ToMachinePath $binDir

    if (-not $NoService) {
        Register-RibService -ExePath (Join-Path $binDir 'rib.exe')
        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Milliseconds 800
        $task = Get-ScheduledTask -TaskName $TaskName
        Write-Info "Task state: $($task.State)"
    }

    # Read token for the post-install hint.
    $cfgPath = Join-Path $DataDir 'config.json'
    $token = (Get-Content $cfgPath -Raw | ConvertFrom-Json).token

    Write-Host ''
    Write-Ok 'Install complete.'
    Write-Host ''
    Write-Host 'Next steps:'  -ForegroundColor White
    Write-Host "  1. Open a NEW terminal (for PATH to take effect)."
    Write-Host "  2. Check the bridge: " -NoNewline; Write-Host "rib status" -ForegroundColor Yellow
    Write-Host "  3. In Chrome, go to chrome://extensions → enable Developer mode → Load unpacked"
    Write-Host "     and choose:"
    Write-Host "       $extDir" -ForegroundColor Yellow
    Write-Host "  4. Open the rib extension's Options page and paste this token:"
    Write-Host "       $token" -ForegroundColor Yellow
    Write-Host "  5. Make a request: " -NoNewline; Write-Host "rib https://example.com" -ForegroundColor Yellow
    Write-Host ''
    Write-Host 'Config:     ' -NoNewline; Write-Host (Join-Path $DataDir 'config.json')
    Write-Host 'Service:    ' -NoNewline; Write-Host "Scheduled Task '$TaskName' (SYSTEM, at boot)"
    Write-Host 'Logs:       ' -NoNewline; Write-Host 'Event Viewer → Applications and Services Logs → Microsoft → Windows → TaskScheduler'
}

function Do-Uninstall {
    Stop-RibTaskIfRunning
    Unregister-RibService

    if (Test-Path $InstallDir) {
        Remove-Item -Recurse -Force -Path $InstallDir
        Write-Ok "Removed $InstallDir"
    }
    Remove-FromMachinePath (Join-Path $InstallDir 'bin')

    if ($Purge -and (Test-Path $DataDir)) {
        Remove-Item -Recurse -Force -Path $DataDir
        Write-Ok "Purged $DataDir (config + logs)."
    } elseif (Test-Path $DataDir) {
        Write-Info "Kept $DataDir (config + logs). Pass -Purge to delete."
    }

    Write-Ok 'Uninstall complete.'
}

# ---- Main ---------------------------------------------------------------

Assert-Admin

if ($Uninstall) {
    Do-Uninstall
} else {
    Do-Install
}
