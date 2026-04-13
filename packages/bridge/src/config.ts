import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from "@rib/protocol";

export interface RibConfig {
  token: string;
  host: string;
  port: number;
}

export function configDir(): string {
  // Explicit override (used by the install.ps1 service to force ProgramData).
  if (process.env.RIB_CONFIG_DIR) return process.env.RIB_CONFIG_DIR;
  if (process.platform === "win32") {
    // Prefer %ProgramData%\rib when a machine-wide config exists — lets the
    // SYSTEM-scope background service and the user-scope CLI share one token.
    const programData = process.env.PROGRAMDATA ?? "C:\\ProgramData";
    const shared = join(programData, "rib");
    if (existsSync(join(shared, "config.json"))) return shared;
    const base = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(base, "rib");
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg ? join(xdg, "rib") : join(homedir(), ".config", "rib");
}

export function cacheDir(): string {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
    return join(base, "rib", "cache");
  }
  const xdg = process.env.XDG_CACHE_HOME;
  return xdg ? join(xdg, "rib") : join(homedir(), ".cache", "rib");
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

function generateToken(): string {
  return randomBytes(24).toString("base64url");
}

export function loadOrCreateConfig(): RibConfig {
  const path = configPath();
  if (existsSync(path)) {
    try {
      const raw = readFileSync(path, "utf8");
      const parsed = JSON.parse(raw) as Partial<RibConfig>;
      const cfg: RibConfig = {
        token: parsed.token ?? generateToken(),
        host: parsed.host ?? DEFAULT_BRIDGE_HOST,
        port: parsed.port ?? DEFAULT_BRIDGE_PORT,
      };
      if (!parsed.token) saveConfig(cfg);
      return cfg;
    } catch {
      // fall through and regenerate
    }
  }
  const cfg: RibConfig = {
    token: generateToken(),
    host: DEFAULT_BRIDGE_HOST,
    port: DEFAULT_BRIDGE_PORT,
  };
  saveConfig(cfg);
  return cfg;
}

export function saveConfig(cfg: RibConfig): void {
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2), "utf8");
}

export function regenerateToken(): RibConfig {
  const cfg = loadOrCreateConfig();
  cfg.token = generateToken();
  saveConfig(cfg);
  return cfg;
}

export function bridgeHttpUrl(cfg: RibConfig = loadOrCreateConfig()): string {
  return `http://${cfg.host}:${cfg.port}`;
}

export function bridgeWsUrl(cfg: RibConfig = loadOrCreateConfig()): string {
  return `ws://${cfg.host}:${cfg.port}/ws`;
}
