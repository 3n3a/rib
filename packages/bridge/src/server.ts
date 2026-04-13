import type { Server, ServerWebSocket } from "bun";
import {
  RibRequestSchema,
  WsFromExtensionSchema,
  newRequestId,
  PROTOCOL_VERSION,
  type RibRequest,
  type RibResponse,
  type WsFromBridge,
} from "@rib/protocol";
import { loadOrCreateConfig, type RibConfig } from "./config";

const BRIDGE_VERSION = "0.1.0";

interface WsData {
  kind: "extension";
  authed: boolean;
  userAgent?: string;
}

interface Pending {
  resolve: (resp: RibResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BridgeHandle {
  server: Server;
  stop: () => Promise<void>;
  url: string;
  port: number;
}

export interface StartBridgeOptions {
  config?: RibConfig;
  logger?: (line: string) => void;
}

export function startBridge(opts: StartBridgeOptions = {}): BridgeHandle {
  const cfg = opts.config ?? loadOrCreateConfig();
  const log = opts.logger ?? ((line) => console.error(line));

  let extensionSocket: ServerWebSocket<WsData> | null = null;
  const pending = new Map<string, Pending>();

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function checkAuth(req: Request): boolean {
    const header = req.headers.get("authorization") ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(header);
    return !!m && m[1] === cfg.token;
  }

  async function handleRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        version: BRIDGE_VERSION,
        protocol: PROTOCOL_VERSION,
        extensionConnected: extensionSocket != null && extensionSocket.data.authed,
      });
    }

    if (req.method === "POST" && url.pathname === "/request") {
      if (!checkAuth(req)) return json({ error: "unauthorized" }, 401);
      if (!extensionSocket || !extensionSocket.data.authed) {
        return json(
          {
            error: {
              code: "NO_EXTENSION",
              message: "Chrome extension is not connected to the bridge.",
            },
          },
          503,
        );
      }

      let raw: unknown;
      try {
        raw = await req.json();
      } catch {
        return json({ error: "invalid json" }, 400);
      }
      // Assign an id if the CLI didn't.
      if (raw && typeof raw === "object" && !(raw as Record<string, unknown>).id) {
        (raw as Record<string, unknown>).id = newRequestId();
      }

      const parsed = RibRequestSchema.safeParse(raw);
      if (!parsed.success) {
        return json(
          { error: { code: "BAD_REQUEST", message: parsed.error.message } },
          400,
        );
      }

      const ribReq: RibRequest = parsed.data;
      const resp = await forwardToExtension(ribReq);
      return json(resp, 200);
    }

    return json({ error: "not found" }, 404);
  }

  async function forwardToExtension(req: RibRequest): Promise<RibResponse> {
    const ws = extensionSocket;
    if (!ws) {
      return {
        id: req.id,
        ok: false,
        error: { code: "NO_EXTENSION", message: "Extension disconnected" },
      };
    }
    return new Promise<RibResponse>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(req.id);
        resolve({
          id: req.id,
          ok: false,
          error: { code: "TIMEOUT", message: `Timed out after ${req.timeoutMs}ms` },
        });
      }, req.timeoutMs + 2000); // small buffer over the extension-side timeout

      pending.set(req.id, { resolve, timer });
      const envelope: WsFromBridge = { type: "request", request: req };
      try {
        ws.send(JSON.stringify(envelope));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(req.id);
        resolve({
          id: req.id,
          ok: false,
          error: {
            code: "INTERNAL",
            message: `Failed to send to extension: ${(err as Error).message}`,
          },
        });
      }
    });
  }

  const server = Bun.serve<WsData, {}>({
    hostname: cfg.host,
    port: cfg.port,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const token = url.searchParams.get("token");
        const authed = token === cfg.token;
        const upgraded = srv.upgrade(req, {
          data: { kind: "extension", authed } satisfies WsData,
        });
        if (upgraded) return undefined as unknown as Response;
        return new Response("upgrade failed", { status: 500 });
      }
      return handleRequest(req);
    },
    websocket: {
      open(ws) {
        if (!ws.data.authed) {
          ws.send(
            JSON.stringify({
              type: "error",
              code: "UNAUTHORIZED",
              message: "Bad or missing token",
            }),
          );
          ws.close(4001, "unauthorized");
          return;
        }
        // Replace any prior connection.
        if (extensionSocket && extensionSocket !== ws) {
          try {
            extensionSocket.close(4000, "replaced");
          } catch {}
        }
        extensionSocket = ws;
        log(`[bridge] extension connected`);
        const hello: WsFromBridge = { type: "hello", version: PROTOCOL_VERSION };
        ws.send(JSON.stringify(hello));
      },
      message(ws, data) {
        if (!ws.data.authed) return;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(typeof data === "string" ? data : data.toString());
        } catch {
          return;
        }
        const result = WsFromExtensionSchema.safeParse(parsedJson);
        if (!result.success) {
          log(`[bridge] malformed message from extension: ${result.error.message}`);
          return;
        }
        const msg = result.data;
        switch (msg.type) {
          case "hello":
            ws.data.userAgent = msg.userAgent;
            log(`[bridge] extension hello (UA: ${msg.userAgent ?? "?"})`);
            break;
          case "pong":
            break;
          case "response": {
            const p = pending.get(msg.response.id);
            if (!p) return;
            pending.delete(msg.response.id);
            clearTimeout(p.timer);
            p.resolve(msg.response);
            break;
          }
        }
      },
      close(ws) {
        if (extensionSocket === ws) {
          extensionSocket = null;
          log(`[bridge] extension disconnected`);
        }
      },
    },
  });

  log(`[bridge] listening on http://${cfg.host}:${cfg.port}`);

  return {
    server,
    port: server.port,
    url: `http://${cfg.host}:${server.port}`,
    async stop() {
      for (const [, p] of pending) clearTimeout(p.timer);
      pending.clear();
      server.stop(true);
    },
  };
}
