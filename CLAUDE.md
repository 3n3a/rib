# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What rib is

A curl-compatible CLI that executes its HTTP requests **inside the user's Chrome** so they
inherit the browser's logged-in session (cookies, SPA auth tokens in localStorage, etc.).
The point of the tool is that `rib https://some-sso-app/api/me` works where `curl` would 401.

## Architecture (three processes, one repo)

```
rib CLI  ──HTTP POST /request──▶  bridge (localhost)  ──WebSocket──▶  Chrome MV3 extension
(Bun)    ◀────RibResponse────── (Bun.serve)          ◀───────────── (SW + executeScript)
```

Three runtime pieces, plus a shared protocol package:

- `packages/protocol` — **Zod** schemas + TS types for `RibRequest` / `RibResponse` and the
  WebSocket envelopes. Loaded by every other package. Must stay runtime-pure (no `fs`, no
  Node-only APIs) because the extension bundles it for the browser.
- `packages/bridge` — `Bun.serve` HTTP + WebSocket daemon on `127.0.0.1:39276`. Holds one
  extension WebSocket, correlates `POST /request` calls by id. Also owns `config.ts` (the
  shared config/token helper).
- `packages/cli` — `rib` command. Parses curl-ish flags, auto-spawns the bridge via
  `Bun.spawn` if `/health` fails, talks to it over HTTP. Imports `@rib/bridge` so `rib serve`
  can run the daemon in-process.
- `packages/extension` — MV3 extension. Background service worker keeps the WebSocket alive
  (reconnect + `chrome.alarms` keepalive), then for each `RibRequest` dispatches to one of
  three code paths:
  - **`mode: "fetch"` + `context: "page"`** (default): find tab matching origin →
    `chrome.scripting.executeScript({ world: "MAIN", func: pageFetch })` so `fetch` runs in
    the page's real JS world with `credentials: "include"`.
  - **`mode: "fetch"` + `context: "background"`** (`--bg`): fetch from the SW itself. Uses
    host_permission cookies but loses in-page SPA state.
  - **`mode: "render"`** (`--render`): navigate/reuse a tab, wait for load-complete, then
    inject `renderPage` which waits for `--wait-for` selector or `--wait` ms and returns
    `document.documentElement.outerHTML` with **open shadow roots inlined as declarative
    shadow DOM**.

### Things that are easy to get wrong

- **`pageFetch.ts` and `renderPage.ts` are passed to `chrome.scripting.executeScript` as
  `func`.** Chrome serializes them via `.toString()` and re-evaluates in the target world,
  so they must be **self-contained**: no imports, no closure over outer module state, only
  structured-cloneable args and return values. Helper functions must be declared inline.
- **Closed shadow roots cannot be read from JS.** `renderPage` only captures open shadow
  roots; this is the same limit Google's crawler has. Don't "fix" this.
- **URL-exact match for render tab reuse uses `new URL(x).toString()`** so trailing-slash
  and default-port variants match. If you change this, SPAs with slightly different canonical
  URLs will always open a fresh tab.
- **`Bun.spawn` stdio takes numeric fds, not Node streams.** The CLI auto-spawn path uses
  `openSync(logFile, "a")` and passes the fd. Don't substitute `createWriteStream`.
- **`config.ts` prefers `%ProgramData%\rib` over `%APPDATA%\rib` on Windows when the former
  exists.** That's how the SYSTEM-scope bridge (installed via `install.ps1`) and the user's
  CLI end up with the same token. `RIB_CONFIG_DIR` overrides both. Don't regress this.
- **The CLI and bridge share the repo's TypeScript.** `@rib/bridge/config` is imported by
  `@rib/cli`; both packages run under Bun. The extension can't import Node-only code —
  anything it touches must be browser-safe.

## Common commands

All commands run from repo root unless noted. Bun ≥ 1.1 required.

```bash
bun install                      # link workspaces

# Build
bun run build                    # all packages (protocol → bridge → cli → extension)
bun run build:extension          # just the extension (reload it in chrome://extensions after)
bun run --cwd packages/cli compile   # produces packages/cli/dist/rib(.exe)

# Running in dev (no build step needed — Bun executes TS directly)
bun packages/cli/src/main.ts serve --foreground
bun packages/cli/src/main.ts status
bun packages/cli/src/main.ts token [--regenerate]
bun packages/cli/src/main.ts <url> [curl-ish flags]

# Tests
bun test                         # whole repo
bun test packages/cli/src/args.test.ts   # single file
bun test -t "flag name"          # filter by test name
```

### Windows installer

`install.ps1` in the repo root handles machine-wide install:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1            # install or update
powershell -ExecutionPolicy Bypass -File .\install.ps1 -SkipBuild # reuse pre-built dist
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall -Purge
```

It installs `rib.exe` to `C:\Program Files\rib\bin` (added to machine PATH), stages the
unpacked extension to `C:\Program Files\rib\extension`, writes the shared config to
`C:\ProgramData\rib\config.json`, and registers Scheduled Task `rib-bridge` (SYSTEM, at
boot) to run `rib serve --foreground`. A scheduled task is deliberately used instead of a
true Windows Service because the bridge doesn't implement the SCM protocol; the two are
functionally equivalent here. The task runs `rib.exe` directly (no `cmd.exe` wrapper), so
`Stop-ScheduledTask` cleans up without orphans.

## Iterating on the extension

The extension is loaded unpacked from `packages/extension/dist`. Code changes require:

1. `bun run build:extension`
2. Click the ↻ button on the rib card in `chrome://extensions`.

Neither step alone is enough — the files on disk are stale until the build runs, and Chrome
won't pick them up without the reload. If a change seems not to apply, verify with
`rib -i --render <url>` and check the response headers: `x-rib-shadow-roots`,
`x-rib-waited-ms`, etc. are reliable sentinels that the new code is live.
