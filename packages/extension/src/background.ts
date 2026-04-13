import {
  PROTOCOL_VERSION,
  WsFromBridgeSchema,
  type RibRequest,
  type RibResponse,
  type WsFromExtension,
} from "@rib/protocol";
import { loadSettings, onSettingsChanged, type RibSettings } from "./settings";
import { findTabForOrigin, openTabForOrigin } from "./tabs";
import { pageFetch } from "./pageFetch";

let ws: WebSocket | null = null;
let reconnectAttempt = 0;
let currentSettings: RibSettings | null = null;

async function settings(): Promise<RibSettings> {
  if (currentSettings) return currentSettings;
  currentSettings = await loadSettings();
  return currentSettings;
}

function sendToBridge(msg: WsFromExtension): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

async function connect(): Promise<void> {
  const s = await settings();
  if (!s.token) {
    console.warn("[rib] no token configured; open the options page to set one");
    return;
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const url = `${s.bridgeWsUrl}?token=${encodeURIComponent(s.token)}`;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    console.warn("[rib] WebSocket ctor failed", err);
    scheduleReconnect();
    return;
  }
  ws.onopen = () => {
    reconnectAttempt = 0;
    console.log("[rib] connected to bridge");
    sendToBridge({
      type: "hello",
      version: PROTOCOL_VERSION,
      userAgent: navigator.userAgent,
    });
  };
  ws.onmessage = (ev) => handleMessage(ev.data);
  ws.onclose = (ev) => {
    console.log(`[rib] ws closed (${ev.code}) — will reconnect`);
    ws = null;
    scheduleReconnect();
  };
  ws.onerror = () => {
    // onclose will fire shortly after.
  };
}

function scheduleReconnect(): void {
  reconnectAttempt++;
  const delayMs = Math.min(30_000, 500 * 2 ** Math.min(reconnectAttempt, 6));
  setTimeout(() => {
    void connect();
  }, delayMs);
}

async function handleMessage(data: unknown): Promise<void> {
  let text: string;
  if (typeof data === "string") text = data;
  else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(data);
  else {
    console.warn("[rib] unexpected message type");
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  const result = WsFromBridgeSchema.safeParse(parsed);
  if (!result.success) {
    console.warn("[rib] malformed bridge message", result.error);
    return;
  }
  const msg = result.data;
  switch (msg.type) {
    case "hello":
      return;
    case "ping":
      sendToBridge({ type: "pong" });
      return;
    case "request":
      await handleRibRequest(msg.request);
      return;
  }
}

async function handleRibRequest(req: RibRequest): Promise<void> {
  const startedAt = Date.now();
  try {
    const resp = await executeRequest(req);
    resp.timings = { startedAt, finishedAt: Date.now() };
    sendToBridge({ type: "response", response: resp });
  } catch (err) {
    const resp: RibResponse = {
      id: req.id,
      ok: false,
      error: { code: "INTERNAL", message: (err as Error).message },
      timings: { startedAt, finishedAt: Date.now() },
    };
    sendToBridge({ type: "response", response: resp });
  }
}

async function executeRequest(req: RibRequest): Promise<RibResponse> {
  if (req.context === "background") {
    return runInBackground(req);
  }
  return runInPage(req);
}

async function runInBackground(req: RibRequest): Promise<RibResponse> {
  try {
    const result = await pageFetch({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: req.body,
      bodyEncoding: req.bodyEncoding,
    });
    if (result.error) {
      return {
        id: req.id,
        ok: false,
        error: { code: "FETCH_FAILED", message: result.error },
      };
    }
    return {
      id: req.id,
      ok: result.ok,
      status: result.status,
      statusText: result.statusText,
      headers: result.headers,
      body: result.body,
      bodyEncoding: result.bodyEncoding,
    };
  } catch (err) {
    return {
      id: req.id,
      ok: false,
      error: { code: "FETCH_FAILED", message: (err as Error).message },
    };
  }
}

async function runInPage(req: RibRequest): Promise<RibResponse> {
  const origin = req.origin ?? new URL(req.url).origin;
  const s = await settings();

  let tab = await findTabForOrigin(origin);
  let openedTabId: number | null = null;

  if (!tab) {
    const shouldOpen =
      req.openTabOverride === "open" ||
      (req.openTabOverride !== "no-open" && s.autoOpenTab);
    if (!shouldOpen) {
      return {
        id: req.id,
        ok: false,
        error: {
          code: "NO_TAB",
          message: `No open tab matches origin ${origin}. Enable "auto-open" in the options page, pass --open, or open ${origin} in a tab first.`,
        },
      };
    }
    try {
      tab = await openTabForOrigin(origin, Math.min(req.timeoutMs, 15_000));
      openedTabId = tab.id ?? null;
    } catch (err) {
      return {
        id: req.id,
        ok: false,
        error: {
          code: "TAB_LOAD_FAILED",
          message: (err as Error).message,
        },
      };
    }
  }

  if (tab.id == null) {
    return {
      id: req.id,
      ok: false,
      error: { code: "INTERNAL", message: "Matched tab has no id" },
    };
  }

  try {
    const [execResult] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: pageFetch,
      args: [
        {
          url: req.url,
          method: req.method,
          headers: req.headers,
          body: req.body,
          bodyEncoding: req.bodyEncoding,
        },
      ],
    });
    const result = execResult?.result as
      | Awaited<ReturnType<typeof pageFetch>>
      | undefined;
    if (!result) {
      return {
        id: req.id,
        ok: false,
        error: { code: "FETCH_FAILED", message: "executeScript returned nothing" },
      };
    }
    if (result.error) {
      return {
        id: req.id,
        ok: false,
        error: { code: "FETCH_FAILED", message: result.error },
      };
    }
    return {
      id: req.id,
      ok: result.ok,
      status: result.status,
      statusText: result.statusText,
      headers: result.headers,
      body: result.body,
      bodyEncoding: result.bodyEncoding,
    };
  } finally {
    if (openedTabId != null && s.closeAutoOpenedTabs) {
      chrome.tabs.remove(openedTabId).catch(() => {});
    }
  }
}

// ---- Lifecycle: keep the service worker alive enough to hold the WS open ----

chrome.runtime.onInstalled.addListener(() => {
  void connect();
  chrome.alarms.create("rib-keepalive", { periodInMinutes: 0.4 });
});
chrome.runtime.onStartup.addListener(() => {
  void connect();
  chrome.alarms.create("rib-keepalive", { periodInMinutes: 0.4 });
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "rib-keepalive") {
    if (!ws || ws.readyState !== WebSocket.OPEN) void connect();
    else sendToBridge({ type: "pong" }); // harmless, keeps SW active
  }
});

onSettingsChanged((s) => {
  currentSettings = s;
  // Reconnect to pick up new URL/token.
  if (ws) {
    try {
      ws.close(4002, "settings changed");
    } catch {}
    ws = null;
  }
  void connect();
});

// Kick off immediately on SW (re)spawn.
void connect();
