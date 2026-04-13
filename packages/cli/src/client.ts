import { loadOrCreateConfig, bridgeHttpUrl } from "@rib/bridge/config";
import type { RibErrorCode, RibRequest, RibResponse } from "@rib/protocol";

export interface BridgeClientOptions {
  bridgeUrl?: string;
  token?: string;
}

export function resolveBridgeUrl(opts: BridgeClientOptions = {}): {
  url: string;
  token: string;
} {
  const cfg = loadOrCreateConfig();
  return {
    url: opts.bridgeUrl ?? bridgeHttpUrl(cfg),
    token: opts.token ?? cfg.token,
  };
}

export async function health(
  opts: BridgeClientOptions = {},
): Promise<{ ok: boolean; extensionConnected: boolean; version: string } | null> {
  const { url } = resolveBridgeUrl(opts);
  try {
    const r = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return null;
    return (await r.json()) as {
      ok: boolean;
      extensionConnected: boolean;
      version: string;
    };
  } catch {
    return null;
  }
}

export async function sendRequest(
  req: RibRequest,
  opts: BridgeClientOptions = {},
): Promise<RibResponse> {
  const { url, token } = resolveBridgeUrl(opts);
  const r = await fetch(`${url}/request`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(req),
  });
  const text = await r.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      id: req.id,
      ok: false,
      error: { code: "INTERNAL", message: `Bad bridge response: ${text}` },
    };
  }
  // The bridge returns the RibResponse directly on 200, or { error: ... } on 4xx/5xx.
  if (!r.ok) {
    const err = parsed as {
      error?: { code?: RibErrorCode; message?: string } | string;
    };
    const raw = err.error;
    if (raw && typeof raw === "object") {
      return {
        id: req.id,
        ok: false,
        error: {
          code: raw.code ?? "INTERNAL",
          message: raw.message ?? `HTTP ${r.status}`,
        },
      };
    }
    return {
      id: req.id,
      ok: false,
      error: {
        code: "INTERNAL",
        message: typeof raw === "string" ? raw : `HTTP ${r.status}`,
      },
    };
  }
  return parsed as RibResponse;
}
