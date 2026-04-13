import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_BRIDGE_PORT = 39276;
export const DEFAULT_BRIDGE_HOST = "127.0.0.1";

export const BodyEncoding = z.enum(["utf8", "base64"]);
export type BodyEncoding = z.infer<typeof BodyEncoding>;

export const FetchContext = z.enum(["page", "background"]);
export type FetchContext = z.infer<typeof FetchContext>;

export const RequestMode = z.enum(["fetch", "render"]);
export type RequestMode = z.infer<typeof RequestMode>;

export const RibErrorCode = z.enum([
  "NO_TAB",
  "AUTO_OPEN_DISABLED",
  "TAB_LOAD_FAILED",
  "FETCH_FAILED",
  "TIMEOUT",
  "UNAUTHORIZED",
  "NO_EXTENSION",
  "BAD_REQUEST",
  "INTERNAL",
]);
export type RibErrorCode = z.infer<typeof RibErrorCode>;

export const RibRequestSchema = z.object({
  id: z.string().min(1),
  url: z.string().url(),
  method: z.string().min(1).default("GET"),
  headers: z.record(z.string()).default({}),
  body: z.string().optional(),
  bodyEncoding: BodyEncoding.default("utf8"),
  origin: z.string().url().optional(),
  context: FetchContext.default("page"),
  openTabOverride: z.enum(["open", "no-open"]).optional(),
  timeoutMs: z.number().int().positive().default(30_000),
  mode: RequestMode.default("fetch"),
  renderWaitMs: z.number().int().nonnegative().optional(),
  renderWaitFor: z.string().optional(),
});
export type RibRequest = z.infer<typeof RibRequestSchema>;

export const RibResponseSchema = z.object({
  id: z.string(),
  ok: z.boolean(),
  status: z.number().int().optional(),
  statusText: z.string().optional(),
  headers: z.record(z.string()).optional(),
  body: z.string().optional(),
  bodyEncoding: BodyEncoding.optional(),
  error: z
    .object({
      code: RibErrorCode,
      message: z.string(),
    })
    .optional(),
  timings: z
    .object({
      startedAt: z.number(),
      finishedAt: z.number(),
    })
    .optional(),
});
export type RibResponse = z.infer<typeof RibResponseSchema>;

// ---- WebSocket envelopes between bridge and extension ----

export const WsFromBridgeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("request"), request: RibRequestSchema }),
  z.object({ type: z.literal("hello"), version: z.number() }),
  z.object({ type: z.literal("ping") }),
]);
export type WsFromBridge = z.infer<typeof WsFromBridgeSchema>;

export const WsFromExtensionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("response"), response: RibResponseSchema }),
  z.object({
    type: z.literal("hello"),
    version: z.number(),
    userAgent: z.string().optional(),
  }),
  z.object({ type: z.literal("pong") }),
]);
export type WsFromExtension = z.infer<typeof WsFromExtensionSchema>;

// ---- Helpers ----

export function parseOrigin(url: string): string {
  return new URL(url).origin;
}

export function newRequestId(): string {
  // Works in browsers and Bun (both have crypto.randomUUID).
  const g = globalThis as unknown as { crypto?: { randomUUID?: () => string } };
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  // Fallback: time + random
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
