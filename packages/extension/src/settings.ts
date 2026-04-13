export interface RibSettings {
  bridgeWsUrl: string;
  token: string;
  autoOpenTab: boolean;
  closeAutoOpenedTabs: boolean;
}

export const DEFAULT_SETTINGS: RibSettings = {
  bridgeWsUrl: "ws://127.0.0.1:39276/ws",
  token: "",
  autoOpenTab: false,
  closeAutoOpenedTabs: true,
};

const STORAGE_KEY = "rib.settings";

export async function loadSettings(): Promise<RibSettings> {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  const stored = (res[STORAGE_KEY] ?? {}) as Partial<RibSettings>;
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(s: RibSettings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: s });
}

export function onSettingsChanged(cb: (s: RibSettings) => void): void {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!changes[STORAGE_KEY]) return;
    const newVal = (changes[STORAGE_KEY].newValue ?? {}) as Partial<RibSettings>;
    cb({ ...DEFAULT_SETTINGS, ...newVal });
  });
}
