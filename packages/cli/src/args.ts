/**
 * curl-compatible argument parser for rib.
 * Supports the most common flags. Unknown flags raise an error.
 */

import { readFileSync } from "node:fs";
import { parseOrigin, type RibRequest } from "@rib/protocol";

export interface ParsedArgs {
  // Core
  url: string;
  method?: string;
  headers: Record<string, string>;
  body?: string;
  bodyEncoding: "utf8" | "base64";

  // Output / exit behaviour
  includeHeaders: boolean; // -i
  headOnly: boolean; // -I
  verbose: boolean; // -v
  outputFile?: string; // -o
  dumpHeadersFile?: string; // -D
  failOnError: boolean; // --fail

  // rib-specific
  origin?: string;
  context: "page" | "background";
  openTabOverride?: "open" | "no-open";
  timeoutMs: number;
  bridgeUrl?: string;
  jsonOut: boolean;

  // Render mode
  mode: "fetch" | "render";
  renderWaitMs?: number;
  renderWaitFor?: string;

  // Subcommand (not an HTTP request)
  subcommand?: "serve" | "status" | "token";
  subcommandArgs: string[];
}

export class ArgError extends Error {}

const HELP = `rib — Requests In Browser (curl-like)

Usage:
  rib [options] <url>
  rib serve [--foreground]       Run the bridge (HTTP + WebSocket daemon)
  rib status                     Show bridge/extension status
  rib token [--regenerate]       Print or rotate the shared token

curl-compatible options:
  -X, --request <METHOD>         HTTP method (default: GET, or POST if -d is given)
  -H, --header <"K: V">          Extra header (repeatable)
  -d, --data <data>              Request body (use @file to read from file)
      --data-raw <data>          Like -d but without @file expansion
      --data-binary <data>       Raw body; -d @file preserves newlines
  -F, --form <k=v>               Multipart form field (@file for file upload)
  -u, --user <user:pass>         Basic auth header
  -A, --user-agent <ua>          Set User-Agent
  -e, --referer <url>            Set Referer
  -b, --cookie <"k=v">           Set Cookie header
  -i, --include                  Include response headers in output
  -I, --head                     HEAD request
  -v, --verbose                  Verbose (request/response on stderr)
  -o, --output <file>            Write body to file
  -D, --dump-header <file>       Write response headers to file
      --fail                     Non-zero exit on HTTP >= 400
  -L, --location                 Follow redirects (always on for fetch)

rib options:
      --origin <url>             Override origin for tab matching
      --bg                       Run fetch in extension service worker (no tab)
      --open                     For this request, open a tab if origin missing
      --no-open                  For this request, never open a new tab
      --timeout <ms>             Request timeout (default: 30000)
      --bridge <url>             Bridge URL (default from config)
      --json                     Print the RibResponse JSON instead of curl output
  -h, --help                     Show this help

Render mode (final rendered DOM of an SPA):
      --render                   Return document.documentElement.outerHTML
                                 after the page renders (opens a tab, closes it).
      --wait <ms>                Extra delay after load before grabbing HTML
                                 (default: 1500 when --render is used).
      --wait-for <selector>      Wait until this CSS selector appears in the DOM
                                 (polls up to --timeout). Takes precedence over --wait.
`;

export function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice();
  const headers: Record<string, string> = {};
  const formFields: string[] = [];

  const out: ParsedArgs = {
    url: "",
    headers,
    bodyEncoding: "utf8",
    includeHeaders: false,
    headOnly: false,
    verbose: false,
    failOnError: false,
    context: "page",
    timeoutMs: 30_000,
    jsonOut: false,
    mode: "fetch",
    subcommandArgs: [],
  };

  // Subcommand detection (first non-flag arg equal to a known subcommand).
  if (args[0] && !args[0].startsWith("-")) {
    if (args[0] === "serve" || args[0] === "status" || args[0] === "token") {
      out.subcommand = args[0];
      out.subcommandArgs = args.slice(1);
      return out;
    }
  }

  const positionals: string[] = [];

  function needValue(flag: string): string {
    const v = args.shift();
    if (v === undefined) throw new ArgError(`Missing value for ${flag}`);
    return v;
  }

  function addHeader(kv: string) {
    const idx = kv.indexOf(":");
    if (idx === -1) throw new ArgError(`Invalid header (expected "K: V"): ${kv}`);
    const key = kv.slice(0, idx).trim();
    const value = kv.slice(idx + 1).trim();
    headers[key] = value;
  }

  while (args.length) {
    const a = args.shift()!;
    switch (a) {
      case "-h":
      case "--help":
        process.stdout.write(HELP);
        process.exit(0);
        break;
      case "-X":
      case "--request":
        out.method = needValue(a);
        break;
      case "-H":
      case "--header":
        addHeader(needValue(a));
        break;
      case "-d":
      case "--data":
      case "--data-ascii": {
        const v = needValue(a);
        out.body = v.startsWith("@") ? readFileSync(v.slice(1), "utf8") : v;
        if (!out.method) out.method = "POST";
        break;
      }
      case "--data-raw": {
        out.body = needValue(a);
        if (!out.method) out.method = "POST";
        break;
      }
      case "--data-binary": {
        const v = needValue(a);
        if (v.startsWith("@")) {
          const buf = readFileSync(v.slice(1));
          out.body = buf.toString("base64");
          out.bodyEncoding = "base64";
        } else {
          out.body = v;
        }
        if (!out.method) out.method = "POST";
        break;
      }
      case "-F":
      case "--form":
        formFields.push(needValue(a));
        break;
      case "-u":
      case "--user": {
        const creds = needValue(a);
        headers["Authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
        break;
      }
      case "-A":
      case "--user-agent":
        headers["User-Agent"] = needValue(a);
        break;
      case "-e":
      case "--referer":
        headers["Referer"] = needValue(a);
        break;
      case "-b":
      case "--cookie":
        headers["Cookie"] = needValue(a);
        break;
      case "-i":
      case "--include":
        out.includeHeaders = true;
        break;
      case "-I":
      case "--head":
        out.headOnly = true;
        out.method = "HEAD";
        out.includeHeaders = true;
        break;
      case "-v":
      case "--verbose":
        out.verbose = true;
        break;
      case "-o":
      case "--output":
        out.outputFile = needValue(a);
        break;
      case "-D":
      case "--dump-header":
        out.dumpHeadersFile = needValue(a);
        break;
      case "--fail":
        out.failOnError = true;
        break;
      case "-L":
      case "--location":
        // fetch follows redirects by default; noop.
        break;
      case "--origin":
        out.origin = needValue(a);
        break;
      case "--bg":
        out.context = "background";
        break;
      case "--open":
        out.openTabOverride = "open";
        break;
      case "--no-open":
        out.openTabOverride = "no-open";
        break;
      case "--timeout": {
        const n = parseInt(needValue(a), 10);
        if (!Number.isFinite(n) || n <= 0) throw new ArgError(`Invalid --timeout`);
        out.timeoutMs = n;
        break;
      }
      case "--bridge":
        out.bridgeUrl = needValue(a);
        break;
      case "--json":
        out.jsonOut = true;
        break;
      case "--render":
        out.mode = "render";
        break;
      case "--wait": {
        const n = parseInt(needValue(a), 10);
        if (!Number.isFinite(n) || n < 0) throw new ArgError(`Invalid --wait`);
        out.renderWaitMs = n;
        break;
      }
      case "--wait-for":
        out.renderWaitFor = needValue(a);
        break;
      default:
        if (a.startsWith("-") && a !== "-") {
          throw new ArgError(`Unknown option: ${a}`);
        }
        positionals.push(a);
    }
  }

  if (positionals.length === 0) {
    throw new ArgError("Missing URL. Run `rib --help` for usage.");
  }
  if (positionals.length > 1) {
    throw new ArgError(`Unexpected extra argument: ${positionals[1]}`);
  }
  out.url = positionals[0]!;

  // Build multipart body from -F fields if any.
  if (formFields.length) {
    const fd = new FormData();
    for (const f of formFields) {
      const eq = f.indexOf("=");
      if (eq === -1) throw new ArgError(`Invalid --form: ${f}`);
      const name = f.slice(0, eq);
      const val = f.slice(eq + 1);
      if (val.startsWith("@")) {
        const path = val.slice(1);
        const buf = readFileSync(path);
        const base = path.split(/[\\/]/).pop() ?? "file";
        fd.append(name, new Blob([buf]), base);
      } else {
        fd.append(name, val);
      }
    }
    // Serialize FormData to a string body with boundary header.
    // Easiest: use a Request to materialize it, then read as arrayBuffer.
    const r = new Request("http://x", { method: "POST", body: fd });
    const ct = r.headers.get("content-type");
    if (ct) headers["Content-Type"] = ct;
    // Synchronous not possible; fall back to deferring the build.
    // We set a marker and finalize in main().
    (out as ParsedArgs & { __formDataRequest?: Request }).__formDataRequest = r;
    if (!out.method) out.method = "POST";
  }

  if (!out.method) out.method = "GET";

  return out;
}

export async function parsedArgsToRibRequest(
  p: ParsedArgs,
  id: string,
): Promise<RibRequest> {
  let body = p.body;
  let bodyEncoding = p.bodyEncoding;

  const formReq = (p as ParsedArgs & { __formDataRequest?: Request })
    .__formDataRequest;
  if (formReq) {
    const buf = new Uint8Array(await formReq.arrayBuffer());
    body = Buffer.from(buf).toString("base64");
    bodyEncoding = "base64";
  }

  return {
    id,
    url: p.url,
    method: p.method ?? "GET",
    headers: p.headers,
    body,
    bodyEncoding,
    origin: p.origin ?? parseOrigin(p.url),
    context: p.context,
    openTabOverride: p.openTabOverride,
    timeoutMs: p.timeoutMs,
    mode: p.mode,
    renderWaitMs: p.renderWaitMs,
    renderWaitFor: p.renderWaitFor,
  };
}
