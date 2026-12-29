import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installCrashHandlers, crumb } from '../lib/crash-log';
import { createMemoryCrumbGate, readPerformanceMemorySample } from './main-mem-monitor';
import { THEME_STORAGE_KEY, THEME_CHANGED_EVENT, readThemePref, resolveTheme } from '../lib/theme';
import { isExtensionOriginSender } from '../lib/sender-guard';
import '../i18n'; // Initialize i18n before rendering

// The sidepanel shares a renderer process with the offscreen doc and can crash on
// its own (OOM while rendering a huge report, or an uncaught error). Capture
// uncaught errors + rejections, and poll the panel's JS heap — only emitting a
// breadcrumb on material changes (>= 32 MB) or high-water crossings so idle ticks
// never overwrite `crashLastOp` or evict the 300-entry `crashLog` ring buffer.
installCrashHandlers('sidepanel');
const shouldEmitMemCrumb = createMemoryCrumbGate();
setInterval(() => {
  const sample = readPerformanceMemorySample();
  if (sample && shouldEmitMemCrumb(sample)) {
    crumb('sidepanel', 'mem', sample);
  }
}, 5000);

// Cache the tab that owns this sidepanel instance so tab-scoped health checks
// only answer for our tab rather than masking stale entries for other tabs.
let panelTabId: number | null = null;
if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const id = tabs?.[0]?.id;
    if (typeof id === 'number') panelTabId = id;
  });
}

// Respond to SW queries: heap report + tab-scoped health check.
// The SW uses GET_HEAP to monitor combined renderer memory and
// SIDEPANEL_HEALTH_CHECK to detect if the renderer process was killed.
export function handleSidepanelRuntimeMessage(
  msg: { action?: string; tabId?: unknown } | undefined,
  sender: chrome.runtime.MessageSender | undefined,
  sendResponse: (response?: unknown) => void,
  extensionId = typeof chrome !== 'undefined' ? chrome.runtime?.id || '' : '',
  currentTabId: number | null = panelTabId
): boolean {
  if (!isExtensionOriginSender(sender, extensionId)) {
    return false;
  }
  if (msg?.action === 'GET_HEAP') {
    try {
      const m = (performance as any).memory;
      sendResponse({ heapMB: m ? Math.round(m.usedJSHeapSize / 1048576) : 0 });
    } catch { sendResponse({ heapMB: 0 }); }
    return true;
  }
  if (msg?.action === 'SIDEPANEL_HEALTH_CHECK') {
    if (typeof msg.tabId === 'number') {
      if (currentTabId === null || msg.tabId !== currentTabId) return false;
      sendResponse({ ok: true, tabId: currentTabId });
      return true;
    }
    sendResponse({ ok: true, ...(currentTabId !== null ? { tabId: currentTabId } : {}) });
    return true;
  }
  return false;
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) =>
    handleSidepanelRuntimeMessage(msg, sender, sendResponse)
  );
}

// Theme: follows the OS by default; the Theme setting (Settings → Appearance)
// overrides with an explicit choice. Toggles the class the design tokens are
// keyed on (previously the theme was dead code — nothing ever applied it).
//
// 'village' and 'ghibli' are scene palettes, not points on a light/dark axis:
// both are light themes, so choosing either turns .dark off. resolveTheme
// guarantees at most one class is ever on — they key the same tokens, so two at
// once would be settled by CSS source order instead of by the user.
function applyThemePref(): void {
  let raw: string | null = null;
  try { raw = localStorage.getItem(THEME_STORAGE_KEY); } catch { /* private mode */ }
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const { dark, village, ghibli } = resolveTheme(readThemePref(raw), prefersDark);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.classList.toggle('village', village);
  document.documentElement.classList.toggle('ghibli', ghibli);
}
if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  applyThemePref();
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyThemePref);
    window.addEventListener(THEME_CHANGED_EVENT, applyThemePref);
  } catch { /* older Chrome — no live switching */ }

  const rootEl = document.getElementById('root');
  if (rootEl) {
    ReactDOM.createRoot(rootEl).render(
      <React.StrictMode>
        <ErrorBoundary label="app">
          <App />
        </ErrorBoundary>
      </React.StrictMode>
    );
  }
}
