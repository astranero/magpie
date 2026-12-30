// ─────────────────────────────────────────────
// Cross-Browser Runtime Adapter (Chrome / Edge / Brave / Arc / Firefox / Safari)
// ─────────────────────────────────────────────
// Bridges browser-specific panel APIs while preserving Chromium's synchronous
// `chrome.sidePanel.open()` user-gesture contract.

export type BrowserTarget = 'chromium' | 'firefox' | 'safari';

export interface SidebarActionApi {
  toggle?: () => Promise<void> | void;
  open?: () => Promise<void> | void;
  close?: () => Promise<void> | void;
}

interface GlobalBrowserLike {
  browser?: { sidebarAction?: SidebarActionApi };
}

export function getSidebarAction(): SidebarActionApi | null {
  const b = (globalThis as unknown as GlobalBrowserLike).browser;
  if (b?.sidebarAction) return b.sidebarAction;
  const c = typeof chrome !== 'undefined'
    ? (chrome as unknown as { sidebarAction?: SidebarActionApi })
    : undefined;
  return c?.sidebarAction ?? null;
}

export function detectBrowserTarget(): BrowserTarget {
  if (typeof chrome !== 'undefined' && Boolean(chrome.sidePanel?.open)) {
    return 'chromium';
  }
  if (getSidebarAction()) return 'firefox';
  return 'safari';
}

function toggleChromiumSidePanel(
  tabId: number,
  isOpen: boolean,
  onStateChange: (open: boolean) => void
): Promise<boolean> {
  if (!chrome.sidePanel?.setOptions || !chrome.sidePanel?.open) {
    return Promise.resolve(false);
  }
  if (isOpen) {
    onStateChange(false);
    chrome.sidePanel.setOptions({ tabId, enabled: false })?.catch?.(() => {});
    return Promise.resolve(true);
  }
  chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true })?.catch?.(() => {});
  return chrome.sidePanel.open({ tabId }).then(
    () => {
      onStateChange(true);
      return true;
    },
    (err) => {
      console.warn('sidePanel.open failed:', err);
      onStateChange(false);
      return false;
    }
  );
}

function toggleFirefoxSidebar(
  isOpen: boolean,
  onStateChange: (open: boolean) => void
): Promise<boolean> {
  const sidebar = getSidebarAction();
  if (!sidebar) return Promise.resolve(false);
  try {
    if (typeof sidebar.toggle === 'function') {
      return Promise.resolve(sidebar.toggle()).then(
        () => {
          onStateChange(!isOpen);
          return true;
        },
        () => false
      );
    }
    const fn = isOpen ? sidebar.close : sidebar.open;
    if (typeof fn === 'function') {
      return Promise.resolve(fn()).then(
        () => {
          onStateChange(!isOpen);
          return true;
        },
        () => false
      );
    }
  } catch {
    return Promise.resolve(false);
  }
  return Promise.resolve(false);
}

async function openFallbackWindow(): Promise<boolean> {
  if (typeof chrome === 'undefined') return false;
  const url = chrome.runtime?.getURL?.('sidepanel.html');
  if (!url) return false;
  if (chrome.windows?.create) {
    try {
      await chrome.windows.create({ url, type: 'popup', width: 440, height: 780 });
      return true;
    } catch { /* fall through to tab */ }
  }
  if (chrome.tabs?.create) {
    try {
      await chrome.tabs.create({ url });
      return true;
    } catch { /* unavailable */ }
  }
  return false;
}

type PanelActionMode = 'open' | 'toggle';

async function dispatchInPageDrawerOrWindow(
  mode: PanelActionMode,
  tabId: number | undefined,
  isKnownOpen: boolean,
  onStateChange: (open: boolean) => void
): Promise<boolean> {
  if (typeof tabId === 'number' && typeof chrome !== 'undefined' && chrome.tabs?.sendMessage) {
    const action = mode === 'open' ? 'OPEN_INPAGE_DRAWER' : 'TOGGLE_INPAGE_DRAWER';
    try {
      const res = await chrome.tabs.sendMessage(tabId, { action }) as
        | { open?: boolean }
        | undefined;
      if (res && typeof res.open === 'boolean') {
        onStateChange(res.open);
        return mode === 'open' ? res.open : true;
      }
    } catch {
      /* Restricted page (about:blank, Start Page, store) — fall through to standalone popup */
    }
  }
  if (mode === 'open' && isKnownOpen) return true;
  return openFallbackWindow();
}

function openFirefoxSidebar(
  isKnownOpen: boolean,
  onStateChange: (open: boolean) => void
): Promise<boolean> {
  const sidebar = getSidebarAction();
  if (!sidebar) return Promise.resolve(false);
  try {
    if (typeof sidebar.open === 'function') {
      return Promise.resolve(sidebar.open()).then(
        () => {
          onStateChange(true);
          return true;
        },
        () => false
      );
    }
    if (!isKnownOpen && typeof sidebar.toggle === 'function') {
      return Promise.resolve(sidebar.toggle()).then(
        () => {
          onStateChange(true);
          return true;
        },
        () => false
      );
    }
  } catch {
    return Promise.resolve(false);
  }
  return Promise.resolve(isKnownOpen);
}

function dispatchBrowserPanelAction(
  mode: PanelActionMode,
  tabId: number | undefined,
  isOpen: boolean,
  onStateChange: (open: boolean) => void
): Promise<boolean> {
  if (typeof chrome !== 'undefined' && typeof chrome.sidePanel?.open === 'function' && typeof tabId === 'number') {
    return toggleChromiumSidePanel(tabId, mode === 'toggle' ? isOpen : false, onStateChange);
  }
  if (getSidebarAction()) {
    return mode === 'toggle'
      ? toggleFirefoxSidebar(isOpen, onStateChange)
      : openFirefoxSidebar(isOpen, onStateChange);
  }
  return dispatchInPageDrawerOrWindow(mode, tabId, isOpen, onStateChange);
}

/**
 * Idempotently ensure the Vesper panel is open (safe even if open-state tracking is stale):
 * - Chromium: synchronously invokes `setOptions` + `sidePanel.open` (preserves user gesture)
 * - Firefox: invokes `sidebarAction.open()` (never toggles an already-open sidebar closed)
 * - Safari: sends `OPEN_INPAGE_DRAWER` (idempotent) or opens a fallback window
 */
export function openBrowserPanel(
  tabId: number | undefined,
  onStateChange: (open: boolean) => void,
  isKnownOpen = false
): Promise<boolean> {
  return dispatchBrowserPanelAction('open', tabId, isKnownOpen, onStateChange);
}

/**
 * Open or toggle the Vesper panel on any browser:
 * - Chromium (Chrome/Edge/Brave/Arc/Vivaldi/Opera): native `chrome.sidePanel`
 * - Firefox (Zen/Floorp/LibreWolf): native `browser.sidebarAction`
 * - Safari (macOS/iOS) & fallback: Shadow DOM slide-over drawer or popup window
 */
export function openOrToggleBrowserPanel(
  tabId: number | undefined,
  isOpen: boolean,
  onStateChange: (open: boolean) => void
): Promise<boolean> {
  return dispatchBrowserPanelAction('toggle', tabId, isOpen, onStateChange);
}

/**
 * Collapse or close the Vesper UI across all hosts:
 * - Safari in-page drawer iframe: notifies host content script via postMessage
 * - Firefox sidebar: calls `browser.sidebarAction.close()`
 * - Chromium side panel / popup window: calls `window.close()`
 */
export function requestCollapsePanel(win?: Window): void {
  const target = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (!target) return;
  try {
    if (target.parent && target.parent !== target) {
      target.parent.postMessage({ type: 'VESPER_CLOSE_DRAWER' }, '*');
      return;
    }
  } catch { /* cross-origin parent access fallback */ }

  const sidebar = getSidebarAction();
  if (typeof sidebar?.close === 'function') {
    try {
      void Promise.resolve(sidebar.close()).catch(() => {});
      return;
    } catch { /* fall through */ }
  }
  try {
    target.close();
  } catch { /* ignore */ }
}
