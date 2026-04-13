# rib — Requests In Browser

`rib` is a curl-like CLI whose HTTP requests are executed **inside your Chrome browser**.
The fetch runs in the context of an already-open tab for the target origin, so it inherits
the tab's cookies, localStorage, session tokens and SPA auth state. That's the whole point:
if it works when you click the link, `rib` lets `curl`-style automation work too.

```
┌────────────┐  HTTP POST /request   ┌────────────┐  WebSocket    ┌─────────────────────┐
│  rib CLI   │ ───────────────────▶  │  bridge    │ ────────────▶ │  Chrome extension   │
│ (terminal) │ ◀─────────────────── │ (localhost) │ ◀──────────── │  executeScript(pg)  │
└────────────┘       RibResponse     └────────────┘               └─────────────────────┘
```

Three pieces:
- **CLI** (`rib`) — curl-compatible flag set.
- **Bridge** — tiny localhost HTTP + WebSocket daemon that correlates CLI calls with the extension.
  The CLI auto-spawns it; or run `rib serve` manually.
- **Extension** — Chrome MV3 extension that keeps a WebSocket open to the bridge and performs the fetch.

## Layout

```
packages/
  protocol/   Shared request/response types + Zod schemas
  bridge/     Bun HTTP + WebSocket daemon, config helpers
  cli/        The `rib` command
  extension/  Chrome MV3 extension (background SW, options page, injected pageFetch)
```

## Install & build

Requires [Bun](https://bun.sh) ≥ 1.1.

```bash
bun install
bun run build
```

This builds:
- `packages/cli/dist/rib.js` — CLI JS (run with `bun packages/cli/dist/rib.js ...` or install globally).
- `packages/extension/dist/` — unpacked extension folder.

Optionally compile a single-file CLI binary:
```bash
bun run --cwd packages/cli compile
# → packages/cli/dist/rib(.exe)
```

### Windows: one-shot installer

There's a PowerShell installer (`install.ps1`) that does everything machine-wide in one step:
builds (if needed), copies `rib.exe` into your PATH, stages the unpacked extension, creates
a shared machine-wide config, and registers a scheduled task that runs the bridge as SYSTEM
at boot.

```powershell
# From the repo root. UAC will prompt — admin is required.
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

What you get:

| Thing | Path |
| --- | --- |
| CLI binary (on PATH) | `C:\Program Files\rib\bin\rib.exe` |
| Unpacked extension  | `C:\Program Files\rib\extension\` |
| Shared config + token | `C:\ProgramData\rib\config.json` |
| Background service  | Scheduled Task `rib-bridge` (SYSTEM, triggered at boot) |
| Service logs        | Event Viewer → Applications and Services Logs → Microsoft → Windows → TaskScheduler |

> We use a SYSTEM-scope Scheduled Task rather than a `sc.exe`-style Windows Service
> because the bridge doesn't implement the Service Control Manager protocol. Functionally
> it's identical — starts with the machine, survives logoff, no console window — and it's
> native Windows so there's no NSSM/WinSW dependency.

After the installer finishes it prints the shared token. Paste it into the extension's
Options page (step below).

Common installer flags:
```powershell
.\install.ps1                        # install or update
.\install.ps1 -SkipBuild             # if you've already built dist/
.\install.ps1 -NoService             # files + PATH only, no scheduled task
.\install.ps1 -Uninstall             # remove files + task (keep config)
.\install.ps1 -Uninstall -Purge      # also delete C:\ProgramData\rib
.\install.ps1 -InstallDir 'D:\rib'   # override install root
```

Service management from PowerShell (or `taskschd.msc`):
```powershell
Get-ScheduledTask rib-bridge | Get-ScheduledTaskInfo
Stop-ScheduledTask  rib-bridge
Start-ScheduledTask rib-bridge
Unregister-ScheduledTask rib-bridge -Confirm:$false
```

## Load the extension

1. Open `chrome://extensions`.
2. Enable "Developer mode".
3. Click "Load unpacked" and choose the extension folder:
   - installer path: `C:\Program Files\rib\extension`
   - dev path:       `packages/extension/dist`

## Pair the extension with the bridge

The bridge and the extension authenticate with a shared token. The CLI generates one
the first time it runs:

```bash
rib token              # prints the current token
rib token --regenerate # rotate it
```

> Throughout the rest of the doc `rib` is shown as the final command name.
> Until you install the CLI globally, replace `rib` with
> `bun packages/cli/src/main.ts` everywhere.

Open the extension's options page (right-click its toolbar icon → Options) and:
- Paste the token.
- Leave the default bridge URL (`ws://127.0.0.1:39276/ws`) unless you changed it.
- Decide whether to enable **Auto-open tab if origin is not already open** (default off).
- Click **Save**, then **Test connection** to confirm.

The config file lives at:
- Windows (installer):  `C:\ProgramData\rib\config.json` (machine-wide, shared with the service)
- Windows (per-user):   `%APPDATA%\rib\config.json`
- macOS/Linux:          `~/.config/rib/config.json`

If both a machine-wide and a per-user config exist on Windows, the machine-wide
one wins — this is how the CLI and the SYSTEM-scope bridge service agree on
the same token. Set `RIB_CONFIG_DIR` to override explicitly.

## Running the bridge

The bridge is the localhost daemon that pairs CLI calls with the extension.
It must be running **and** the extension must be connected before any request will work.

### Option A — auto-spawn (recommended, zero setup)

Just run a request. If the bridge isn't already up, the CLI spawns a detached
child process for you and polls `/health` until it's ready:

```bash
rib https://example.com
```

Logs go to:
- Windows: `%LOCALAPPDATA%\rib\cache\bridge.log`
- macOS/Linux: `~/.cache/rib/bridge.log`

The spawned bridge outlives the CLI invocation, so subsequent requests reuse it.

### Option B — foreground (interactive, easy to watch)

Good for development — you see every connect/disconnect line in your terminal,
and `Ctrl+C` stops it.

```bash
rib serve --foreground
```

### Option C — background, manually

If you prefer to start it yourself (e.g. at login) rather than relying on
auto-spawn, detach it with your shell's usual mechanism:

**Windows PowerShell**
```powershell
Start-Process -WindowStyle Hidden bun -ArgumentList 'packages/cli/src/main.ts','serve','--foreground'
```

**Windows cmd**
```cmd
start /b bun packages\cli\src\main.ts serve --foreground
```

**macOS / Linux**
```bash
nohup rib serve --foreground >/tmp/rib-bridge.log 2>&1 &
disown
```

### Checking / stopping

```bash
rib status     # exits 0 if bridge up AND extension connected,
               # 6 if bridge up but extension not connected,
               # 7 if bridge not reachable
```

To stop a background bridge, kill the `bun`/`rib` process. On Windows:
```powershell
Get-Process bun | Where-Object { $_.CommandLine -like '*serve*' } | Stop-Process
```
On macOS/Linux:
```bash
pkill -f 'rib.*serve'
```

## Making requests

Once `rib status` shows `extension: connected`, most `curl` commands work unchanged:

```bash
rib https://3n3a.ch/links                        # simple GET, body on stdout
rib -i https://example.com                       # include response headers
rib -v https://example.com                       # verbose (req + resp on stderr)
rib -I https://example.com                       # HEAD request
rib -X POST https://httpbin.org/post \           # POST JSON
    -H 'Content-Type: application/json' \
    -d '{"hello":"world"}'
rib -u user:pass https://httpbin.org/basic-auth/user/pass
rib -F 'file=@./image.png' -F 'caption=hi' https://example.com/upload
rib -o out.jpg https://http.cat/404              # save body to a file
rib --fail https://example.com/does-not-exist    # non-zero exit on 4xx/5xx
```

### Typical workflow

```bash
# 1. Start the bridge (pick one of the options above). Auto-spawn is fine.
rib status
# bridge: running (v0.1.0)
# extension: connected

# 2. Log into the target site in Chrome so the tab has your session cookies.
#    (Or leave a tab open on the origin.)

# 3. Hit any endpoint — the fetch runs in that tab's context:
rib https://app.example.com/api/me
# → returns your logged-in user JSON, not a 401

# 4. For an origin you haven't opened, either open a tab first,
#    enable auto-open in the options page, pass --open per-request,
#    or use --bg to fetch from the extension's service worker instead.
rib --open https://other-site.com/health
rib --bg   https://api.github.com/zen
```

### rib-specific flags

| Flag | Meaning |
| --- | --- |
| `--origin <url>` | Override the origin used to match a tab (default: request URL's origin). |
| `--bg` | Run the fetch in the extension's service worker instead of a page tab. Uses the host_permission cookies but not in-page JS auth state. |
| `--open` / `--no-open` | Per-request override of the auto-open-tab setting. |
| `--timeout <ms>` | Request timeout (default: 30 000). |
| `--bridge <url>` | Bridge HTTP base URL (default from config). |
| `--json` | Dump the raw `RibResponse` JSON instead of curl-style output. |

### Rendered HTML (`--render`) for SPAs

Some pages ship a near-empty `<body>` and fill in the DOM from JS after load
(React/Vue/Svelte/Next in client-rendered mode, etc.). A normal fetch sees the
pre-render HTML. `--render` instead opens a tab, lets the page finish rendering,
and returns `document.documentElement.outerHTML`.

| Flag | Meaning |
| --- | --- |
| `--render` | Return final rendered HTML. Opens a tab for the URL (closed after, unless you disable "close auto-opened tabs" in settings). If a tab is already on the exact URL, it's reused. |
| `--wait <ms>` | Delay before grabbing HTML. Default 1500 ms when `--render` is set, unless `--wait-for` is also given (then default is 0). Capped by `--timeout`. |
| `--wait-for <selector>` | Poll every 100 ms until this CSS selector appears in the DOM. The search pierces open shadow roots. Bounded by `--timeout`. |

When both `--wait-for` and `--wait` are given, `--wait` becomes a *post-match
settle delay* — the selector appears, then rib waits that many additional ms
so children inside the matched element can finish hydrating. This is often
the right combo for SPAs that fetch content via multiple async steps:

```bash
rib --render \
    --wait-for 'ft-reader-topic-content' \
    --wait 500 \
    --timeout 30000 \
    https://www.servicenow.com/docs/...
```

Examples:
```bash
# Quick default: wait 1.5s after load, then grab HTML
rib --render https://spa.example.com

# Give a slow SPA 5 seconds to settle
rib --render --wait 5000 https://spa.example.com

# Wait until a specific element exists (most reliable for SPAs)
rib --render --wait-for '[data-loaded="true"]' --timeout 15000 https://spa.example.com

# Save to a file
rib --render --wait-for 'main article' https://spa.example.com -o page.html
```

Response metadata added in render mode (visible with `-i` or `-v`):
- `content-type: text/html; charset=utf-8`
- `x-rib-rendered: 1`
- `x-rib-waited-ms: <ms actually waited>`
- `x-rib-shadow-roots: <n>` — number of open shadow roots inlined.
- `x-rib-render-warning: <message>` if `--wait-for` timed out — the body still
  contains whatever HTML was present at that moment.

#### Shadow DOM

`--render` serializes **open shadow roots** inline as [declarative shadow DOM](https://developer.mozilla.org/docs/Web/HTML/Element/template#declarative-shadow-dom)
(`<template shadowrootmode="open">…</template>`), so web-component-based sites
round-trip correctly and the output is re-hydratable by any modern browser /
HTML parser. Nested shadow roots are handled recursively, and `--wait-for`
searches inside shadow trees too.

*Closed* shadow roots are not readable from user-land JavaScript and are
therefore omitted. (The same is true for any crawler — they cannot see inside
a `{ mode: "closed" }` shadow root either.)

### Subcommands

| Command | Purpose |
| --- | --- |
| `rib serve [--foreground]` | Run the bridge (blocks this terminal; `Ctrl+C` to stop). |
| `rib status` | Print bridge + extension health. |
| `rib token [--regenerate]` | Show or rotate the shared token. |

### Exit codes (curl-compatible subset)

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 2 | Bad CLI usage |
| 6 | No matching tab / extension not connected |
| 7 | Bridge unreachable or unauthorized |
| 22 | `--fail` and HTTP ≥ 400 |
| 28 | Timeout |

## How it works

1. CLI parses args, builds a `RibRequest`, POSTs it to the bridge with the shared token.
2. Bridge holds one WebSocket from the extension; it forwards the request with a correlation id and awaits the matching response.
3. Extension service worker receives the `RibRequest`. For page-context (default) it finds the most-recently-accessed tab whose URL origin matches, optionally opening a new tab if the setting or `--open` flag allows, then `chrome.scripting.executeScript({ world: "MAIN", func: pageFetch, args })` runs the fetch in the page's real JS world with `credentials: "include"`.
4. The fetched response is serialized (base64 for binary payloads), sent back over the WebSocket, and returned as the bridge's HTTP response to the CLI.
5. The CLI formats output curl-style and exits.

## Security notes

- The bridge only binds to `127.0.0.1`. Any local process that can read the config file can make requests.
- The shared token is the only auth. Rotate it with `rib token --regenerate` if you suspect exposure.
- The extension has `<all_urls>` host permissions because the `--bg` mode fetches arbitrary origins from the service worker. If you do not need `--bg`, you can tighten this.

## Verifying end-to-end

1. `rib status` — expect `extension: connected`.
2. Open `https://3n3a.ch` in a tab, then `rib https://3n3a.ch/links` — expect 200 + body.
3. Log into a site in the browser, then `rib https://that-site/api/me` — expect the logged-in user JSON (a raw `curl` would typically 401/redirect).
4. Close all tabs for `https://example.com`, run `rib https://example.com` — expect `NO_TAB` unless auto-open is enabled.
5. `rib --bg https://example.com` — succeeds without a tab.
