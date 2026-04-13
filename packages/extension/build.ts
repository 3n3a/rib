#!/usr/bin/env bun
/**
 * Build the Chrome extension into packages/extension/dist:
 *   - background.js (service worker, ESM module)
 *   - options.js
 *   - options.html (copied)
 *   - manifest.json (copied)
 */
import { mkdirSync, cpSync, rmSync } from "node:fs";
import { join } from "node:path";

const ROOT = import.meta.dir;
const SRC = join(ROOT, "src");
const DIST = join(ROOT, "dist");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

await Bun.build({
  entrypoints: [join(SRC, "background.ts")],
  outdir: DIST,
  target: "browser",
  format: "esm",
  minify: false,
  sourcemap: "linked",
});

await Bun.build({
  entrypoints: [join(SRC, "options.ts")],
  outdir: DIST,
  target: "browser",
  format: "esm",
  minify: false,
  sourcemap: "linked",
});

cpSync(join(SRC, "options.html"), join(DIST, "options.html"));
cpSync(join(SRC, "manifest.json"), join(DIST, "manifest.json"));

console.log(`Built extension → ${DIST}`);
