import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "./settings";

const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

async function init(): Promise<void> {
  const s = await loadSettings();
  $<HTMLInputElement>("bridge").value = s.bridgeWsUrl || DEFAULT_SETTINGS.bridgeWsUrl;
  $<HTMLInputElement>("token").value = s.token;
  $<HTMLInputElement>("autoOpen").checked = s.autoOpenTab;
  $<HTMLInputElement>("closeAuto").checked = s.closeAutoOpenedTabs;

  $<HTMLButtonElement>("save").addEventListener("click", async () => {
    await saveSettings({
      bridgeWsUrl: $<HTMLInputElement>("bridge").value.trim(),
      token: $<HTMLInputElement>("token").value.trim(),
      autoOpenTab: $<HTMLInputElement>("autoOpen").checked,
      closeAutoOpenedTabs: $<HTMLInputElement>("closeAuto").checked,
    });
    showStatus("Saved.", true);
  });

  $<HTMLButtonElement>("test").addEventListener("click", async () => {
    await testConnection();
  });
}

function showStatus(msg: string, ok: boolean): void {
  const el = $<HTMLDivElement>("status");
  el.textContent = msg;
  el.className = `status ${ok ? "ok" : "bad"}`;
  el.hidden = false;
}

async function testConnection(): Promise<void> {
  const url = $<HTMLInputElement>("bridge").value.trim();
  // Derive HTTP health URL from the WS URL.
  let healthUrl: string;
  try {
    const u = new URL(url);
    u.protocol = u.protocol === "wss:" ? "https:" : "http:";
    u.pathname = "/health";
    u.search = "";
    healthUrl = u.toString();
  } catch {
    showStatus("Bad bridge URL", false);
    return;
  }
  try {
    const r = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) {
      showStatus(`Bridge replied ${r.status}`, false);
      return;
    }
    const j = (await r.json()) as {
      version: string;
      extensionConnected: boolean;
    };
    showStatus(
      `Bridge up (v${j.version}). Extension ${j.extensionConnected ? "IS" : "is NOT"} currently connected.`,
      true,
    );
  } catch (err) {
    showStatus(`Cannot reach bridge: ${(err as Error).message}`, false);
  }
}

void init();
