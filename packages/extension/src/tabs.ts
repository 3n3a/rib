/**
 * Helpers for matching and opening tabs by origin.
 * Pure-ish wrappers so the async-heavy logic is testable via mocked chrome.*.
 */

export function tabOrigin(tab: chrome.tabs.Tab): string | null {
  const url = tab.url || tab.pendingUrl;
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export async function findTabForOrigin(
  origin: string,
): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({});
  const matching = tabs.filter((t) => tabOrigin(t) === origin);
  if (matching.length === 0) return null;
  // Prefer the most recently accessed tab.
  matching.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return matching[0] ?? null;
}

export async function openTabForOrigin(
  origin: string,
  timeoutMs: number,
): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.create({ url: origin, active: false });
  const tabId = tab.id;
  if (tabId == null) throw new Error("tab had no id");
  await waitForTabComplete(tabId, timeoutMs);
  const refreshed = await chrome.tabs.get(tabId);
  return refreshed;
}

export function waitForTabComplete(
  tabId: number,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`Tab ${tabId} did not finish loading in ${timeoutMs}ms`));
    }, timeoutMs);
    const listener = (
      updatedTabId: number,
      info: chrome.tabs.TabChangeInfo,
    ) => {
      if (updatedTabId !== tabId) return;
      if (info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    // Handle the race where the tab finished loading before our listener attached.
    chrome.tabs.get(tabId).then(
      (t) => {
        if (t.status === "complete") {
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          resolve();
        }
      },
      () => {
        // Tab might have been closed; let the onUpdated/timeout path handle it.
      },
    );
  });
}
