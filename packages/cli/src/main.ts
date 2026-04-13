#!/usr/bin/env bun
import { writeFileSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { argv, exit, stdout, stderr } from "node:process";
import {
  loadOrCreateConfig,
  regenerateToken,
  configPath,
  cacheDir,
  startBridge,
} from "@rib/bridge";
import { newRequestId, type RibResponse } from "@rib/protocol";
import { ArgError, parseArgs, parsedArgsToRibRequest, type ParsedArgs } from "./args";
import { health, sendRequest } from "./client";

async function main() {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv.slice(2));
  } catch (err) {
    if (err instanceof ArgError) {
      stderr.write(`rib: ${err.message}\n`);
      exit(2);
    }
    throw err;
  }

  if (parsed.subcommand === "serve") {
    return runServe(parsed.subcommandArgs);
  }
  if (parsed.subcommand === "status") {
    return runStatus();
  }
  if (parsed.subcommand === "token") {
    return runToken(parsed.subcommandArgs);
  }

  return runRequest(parsed);
}

async function runServe(args: string[]): Promise<void> {
  const foreground = args.includes("--foreground") || args.includes("-f");
  const handle = startBridge();
  if (foreground) {
    // Keep the process alive.
    await new Promise<void>((resolve) => {
      const shutdown = async () => {
        await handle.stop();
        resolve();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    });
  } else {
    // Still keep alive — even without --foreground this is intended to be run
    // directly. For fully-detached spawn the CLI uses Bun.spawn below.
    await new Promise<void>(() => {});
  }
}

async function runStatus(): Promise<void> {
  const cfg = loadOrCreateConfig();
  const h = await health();
  if (!h) {
    stdout.write(`bridge: not running (expected at http://${cfg.host}:${cfg.port})\n`);
    stdout.write(`config: ${configPath()}\n`);
    exit(7);
  }
  stdout.write(`bridge: running (v${h.version})\n`);
  stdout.write(`extension: ${h.extensionConnected ? "connected" : "NOT connected"}\n`);
  stdout.write(`config: ${configPath()}\n`);
  exit(h.extensionConnected ? 0 : 6);
}

async function runToken(args: string[]): Promise<void> {
  if (args.includes("--regenerate")) {
    const cfg = regenerateToken();
    stdout.write(`${cfg.token}\n`);
    stderr.write(`Token rotated. Update the extension options page.\n`);
    return;
  }
  const cfg = loadOrCreateConfig();
  stdout.write(`${cfg.token}\n`);
}

async function ensureBridge(verbose: boolean): Promise<boolean> {
  const h = await health();
  if (h) return true;
  if (verbose) stderr.write(`* bridge not running — starting it...\n`);

  // Spawn a detached child that keeps running after we exit.
  mkdirSync(cacheDir(), { recursive: true });
  const logFile = join(cacheDir(), "bridge.log");
  const self = argv[0]!; // bun / node
  const script = argv[1]!; // this file
  const logFd = openSync(logFile, "a");
  const child = Bun.spawn([self, script, "serve", "--foreground"], {
    stdin: "ignore",
    stdout: logFd,
    stderr: logFd,
    env: process.env,
  });
  // Don't wait — just detach.
  try {
    (child as unknown as { unref?: () => void }).unref?.();
  } catch {}

  // Poll /health up to ~3s.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const h2 = await health();
    if (h2) return true;
  }
  return false;
}

async function runRequest(parsed: ParsedArgs): Promise<void> {
  const up = await ensureBridge(parsed.verbose);
  if (!up) {
    stderr.write(`rib: could not start the bridge daemon. See ${join(cacheDir(), "bridge.log")}\n`);
    exit(7);
  }

  const id = newRequestId();
  const req = await parsedArgsToRibRequest(parsed, id);

  if (parsed.verbose) {
    stderr.write(`> ${req.method} ${req.url}\n`);
    for (const [k, v] of Object.entries(req.headers)) stderr.write(`> ${k}: ${v}\n`);
    stderr.write(`> (context: ${req.context}, origin: ${req.origin})\n`);
  }

  const resp = await sendRequest(req, { bridgeUrl: parsed.bridgeUrl });

  if (parsed.jsonOut) {
    stdout.write(JSON.stringify(resp, null, 2) + "\n");
    exit(resp.ok ? 0 : 1);
  }

  if (resp.error) {
    stderr.write(`rib: ${resp.error.code}: ${resp.error.message}\n`);
    exit(mapErrorExit(resp.error.code));
  }

  await emitCurlLike(resp, parsed);
}

function mapErrorExit(code: string): number {
  switch (code) {
    case "NO_EXTENSION":
      return 6;
    case "TIMEOUT":
      return 28;
    case "NO_TAB":
    case "AUTO_OPEN_DISABLED":
      return 6;
    case "UNAUTHORIZED":
      return 7;
    default:
      return 1;
  }
}

async function emitCurlLike(resp: RibResponse, parsed: ParsedArgs): Promise<void> {
  const status = resp.status ?? 0;
  const statusText = resp.statusText ?? "";

  if (parsed.verbose) {
    stderr.write(`< HTTP/1.1 ${status} ${statusText}\n`);
    for (const [k, v] of Object.entries(resp.headers ?? {})) {
      stderr.write(`< ${k}: ${v}\n`);
    }
    stderr.write(`<\n`);
  }

  if (parsed.dumpHeadersFile) {
    const lines = [`HTTP/1.1 ${status} ${statusText}`];
    for (const [k, v] of Object.entries(resp.headers ?? {})) lines.push(`${k}: ${v}`);
    writeFileSync(parsed.dumpHeadersFile, lines.join("\r\n") + "\r\n");
  }

  if (parsed.includeHeaders && !parsed.verbose) {
    stdout.write(`HTTP/1.1 ${status} ${statusText}\r\n`);
    for (const [k, v] of Object.entries(resp.headers ?? {})) {
      stdout.write(`${k}: ${v}\r\n`);
    }
    stdout.write(`\r\n`);
  }

  const bodyBuf = decodeBody(resp);
  if (parsed.outputFile) {
    writeFileSync(parsed.outputFile, bodyBuf);
  } else if (!parsed.headOnly) {
    stdout.write(bodyBuf);
    if (bodyBuf.length && bodyBuf[bodyBuf.length - 1] !== 0x0a) {
      if (stdout.isTTY) stdout.write("\n");
    }
  }

  if (parsed.failOnError && status >= 400) exit(22);
  exit(0);
}

function decodeBody(resp: RibResponse): Uint8Array {
  if (!resp.body) return new Uint8Array();
  if (resp.bodyEncoding === "base64") {
    return new Uint8Array(Buffer.from(resp.body, "base64"));
  }
  return new Uint8Array(Buffer.from(resp.body, "utf8"));
}

main().catch((err) => {
  stderr.write(`rib: ${(err as Error).stack ?? String(err)}\n`);
  exit(1);
});
