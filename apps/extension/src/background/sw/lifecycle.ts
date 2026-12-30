// ─────────────────────────────────────────────
// Service Worker Lifecycle: Health Checks, Startup, Alarms, Menus & Hotkeys
// ─────────────────────────────────────────────

import { resumePendingEmbeds } from '../../lib/db';
import { ensureOffscreen as ensureOffscreenDoc, recreateOffscreen } from '../../lib/pdf-parser';
import { setEnsureOffscreen, setRecreateOffscreen, sendToOffscreen } from '../../lib/offscreen-client';
import { openBrowserPanel, openOrToggleBrowserPanel, getSidebarAction } from '../../lib/browser-compat';
import { formatAskSelectionPrompt, storePendingAskPrompt } from '../../lib/ask-selection';
import { RUNTIME_ACTION } from '../../lib/messages';
import { migrateChromeStorageKeys } from '../../lib/storage-migration';
import { crumb, dumpCrashLog, installCrashHandlers, installCrumbReceiver } from '../../lib/crash-log';
import {
  sidePanelOpen,
  setSidePanelOpen,
  deleteSidePanelOpen,
  hydrateSidePanelOpen,
  notifySidepanelSync,
  flashBadge,
} from './state';
import { synthesizePendingYouTubeDocs } from './youtube-synthesis';
import { handleSyncToDrive } from './drive-sync';
import { scheduleEmbeddingModelMigration } from './reindex';
import { captureTab, captureSelectionFromContextMenu } from './capture-import';
import { resumePendingResearch } from './research-runner';

let offscreenHealthCheckInterval: number | null = null;

interface OffscreenApiWithHasDocument {
  hasDocument?: () => Promise<boolean>;
}

export async function runOffscreenHealthCheck(): Promise<void> {
  try {
    const offscreen = chrome.offscreen as unknown as OffscreenApiWithHasDocument | undefined;
    if (!(await offscreen?.hasDocument?.())) return;
    await sendToOffscreen({ action: 'OFFSCREEN_HEALTH_CHECK' });
  } catch {
    console.warn('[SW] Offscreen health check failed');
  }
}

function startOffscreenHealthCheck(): void {
  if (offscreenHealthCheckInterval) return;
  offscreenHealthCheckInterval = self.setInterval(() => {
    void runOffscreenHealthCheck();
  }, 60000);
}

export async function runSidepanelHealthCheck(): Promise<void> {
  for (const [tabId, open] of Array.from(sidePanelOpen.entries())) {
    if (!open) continue;
    try {
      const res = await chrome.runtime.sendMessage({
        action: 'SIDEPANEL_HEALTH_CHECK',
        tabId,
      }) as { ok?: boolean; tabId?: number } | undefined;
      if (!res?.ok || (typeof res.tabId === 'number' && res.tabId !== tabId)) {
        setSidePanelOpen(tabId, false);
      }
    } catch {
      setSidePanelOpen(tabId, false);
    }
  }
}

function startSidepanelHealthCheck(): void {
  self.setInterval(() => {
    void runSidepanelHealthCheck();
  }, 120_000);
}

const OPFS_IMPORT_PREFIX = 'import-';
const OPFS_IMPORT_SUFFIX = '.pdf';
const STALE_OPFS_IMPORT_AGE_MS = 5 * 60 * 1000;

interface OpfsDirWithEntries {
  entries?: () => AsyncIterable<[string, FileSystemHandle]>;
  removeEntry: (name: string) => Promise<void>;
}

async function isStaleOpfsImportEntry(
  name: string,
  handle: FileSystemHandle,
  maxAgeMs: number,
  now: number
): Promise<boolean> {
  if (handle.kind !== 'file') return false;
  if (!name.startsWith(OPFS_IMPORT_PREFIX) || !name.endsWith(OPFS_IMPORT_SUFFIX)) return false;
  try {
    const file = await (handle as FileSystemFileHandle).getFile();
    if (typeof file.lastModified === 'number' && file.lastModified > 0 && now - file.lastModified < maxAgeMs) {
      return false;
    }
  } catch { /* unreadable stale handle — still attempt cleanup */ }
  return true;
}

/** Sweep orphaned `import-*.pdf` OPFS temp files left behind by crashes or restarts. */
export async function sweepStaleOpfsImports(
  maxAgeMs = STALE_OPFS_IMPORT_AGE_MS,
  now = Date.now()
): Promise<number> {
  try {
    const root = await navigator.storage?.getDirectory?.() as unknown as OpfsDirWithEntries | undefined;
    if (!root || typeof root.entries !== 'function') return 0;
    let removed = 0;
    for await (const [name, handle] of root.entries()) {
      if (!(await isStaleOpfsImportEntry(name, handle, maxAgeMs, now))) continue;
      try {
        await root.removeEntry(name);
        removed++;
      } catch { /* locked by active import or already gone */ }
    }
    return removed;
  } catch {
    return 0;
  }
}

async function installDnrRules(): Promise<void> {
  if (!chrome.declarativeNetRequest) return;
  const rules = [
    {
      id: 3,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'Origin', operation: 'remove' },
          { header: 'Sec-Ch-Ua', operation: 'remove' },
          { header: 'User-Agent', operation: 'set', value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' }
        ]
      },
      condition: {
        urlFilter: '*',
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ['xmlhttprequest']
      }
    }
  ];
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [1, 2, 3], addRules: rules as any });
}

async function installContextMenus(): Promise<void> {
  if (!chrome.contextMenus) return;
  await new Promise<void>((resolve) => chrome.contextMenus.removeAll(() => resolve()));
  chrome.contextMenus.create({
    id: 'ask-selection', title: 'Ask Vesper about selection', contexts: ['selection']
  }, () => void chrome.runtime.lastError);
  chrome.contextMenus.create({
    id: 'capture-selection', title: 'Capture selection to Workspace', contexts: ['selection']
  }, () => void chrome.runtime.lastError);
  chrome.contextMenus.create({
    id: 'capture-page', title: 'Capture page to Library', contexts: ['page']
  }, () => void chrome.runtime.lastError);
}

function registerGlobalErrorHandlers(): void {
  self.addEventListener('unhandledrejection', (event) => {
    const err = event.reason;
    const msg = String(err?.message || err || '');
    if (msg === 'No SW') {
      event.preventDefault();
      return;
    }
    console.error('[SW] Unhandled rejection:', msg);
    event.preventDefault();
  });

  self.addEventListener('error', (event) => {
    console.error('[SW] Global error:', event.message, event.filename, event.lineno);
  });
}

const NET_OBSERVER_SCRIPT_ID = 'magpie-net-observer';

export async function syncNetObserverRegistration(explicitEnabled?: boolean): Promise<void> {
  if (!chrome.scripting?.registerContentScripts) return;
  let enabled = explicitEnabled;
  if (enabled === undefined) {
    const s = await chrome.storage.local.get(['webDataAgentEnabled']).catch(() => ({} as Record<string, unknown>));
    enabled = s.webDataAgentEnabled === true;
  }
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [NET_OBSERVER_SCRIPT_ID] });
  } catch { /* not currently registered */ }
  if (!enabled) return;
  try {
    await chrome.scripting.registerContentScripts([{
      id: NET_OBSERVER_SCRIPT_ID,
      matches: ['<all_urls>'],
      js: ['net-observer.js'],
      runAt: 'document_start',
      world: 'MAIN',
    }]);
  } catch (e) {
    console.warn('[SW] Failed to register net-observer content script:', e);
  }
}

function registerStartupTasks(): void {
  setEnsureOffscreen(ensureOffscreenDoc);
  setRecreateOffscreen(recreateOffscreen);
  void migrateChromeStorageKeys().catch(() => {});
  void hydrateSidePanelOpen();
  void sweepStaleOpfsImports();
  startOffscreenHealthCheck();
  startSidepanelHealthCheck();
  void syncNetObserverRegistration();

  installCrashHandlers('sw');
  installCrumbReceiver();
  dumpCrashLog('[Vesper crashlog]').catch(() => {});
  console.log(`[Vesper] service worker started — build ${__BUILD_STAMP__}`);
  crumb('sw', 'service worker started', { build: __BUILD_STAMP__ });

  setTimeout(() => {
    resumePendingEmbeds()
      .then(n => { if (n) console.log(`[embed] resumed ${n} pending capture(s)`); })
      .catch(() => {});
    synthesizePendingYouTubeDocs()
      .then(n => { if (n) console.log(`[YOUTUBE SYNTHESIS] Synthesized ${n} YouTube doc(s)`); })
      .catch(() => {});
  }, 8000);

  setTimeout(() => { void resumePendingResearch(); }, 2000);
  scheduleEmbeddingModelMigration();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if ('inferenceDevice' in changes) {
      chrome.runtime.sendMessage({ action: 'SET_INFERENCE_DEVICE', device: 'wasm' }).catch(() => {});
    }
    if ('webDataAgentEnabled' in changes) {
      void syncNetObserverRegistration(changes.webDataAgentEnabled?.newValue === true);
    }
  });
}

function registerSidepanelActionHandlers(): void {
  chrome.tabs?.onRemoved?.addListener((tabId) => { deleteSidePanelOpen(tabId); });

  chrome.action.onClicked.addListener((tab) => {
    // Panel open/toggle MUST be invoked synchronously while the user gesture is live.
    const tabId = typeof tab?.id === 'number' ? tab.id : undefined;
    const isOpen = tabId !== undefined ? (sidePanelOpen.get(tabId) ?? false) : false;
    void openOrToggleBrowserPanel(tabId, isOpen, (nextOpen) => {
      if (tabId !== undefined) setSidePanelOpen(tabId, nextOpen);
    });
  });
}

function registerInstallAndAlarmHandlers(): void {
  chrome.runtime.onInstalled.addListener(async () => {
    await chrome.sidePanel?.setOptions({ enabled: false }).catch(() => {});
    await installDnrRules();
    await installContextMenus();
    await syncNetObserverRegistration();
    chrome.alarms.create('sync-workspace', { periodInMinutes: 5 });
    const storage = await chrome.storage.local.get(['driveFolderName']);
    if (storage.driveFolderName === 'AI Research Assistant') {
      await chrome.storage.local.set({ driveFolderName: 'Vesper' });
    }
  });

  chrome.alarms.get('sync-workspace', (alarm) => {
    if (!alarm) chrome.alarms.create('sync-workspace', { periodInMinutes: 5 });
  });

  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== 'sync-workspace') return;
    notifySidepanelSync();
    try { await handleSyncToDrive(); } catch { /* Not authenticated or offline */ }
  });
}

function handleAskSelectionContextMenu(selectionText: string, tab?: chrome.tabs.Tab): void {
  const prompt = formatAskSelectionPrompt(selectionText, tab?.title);
  if (!prompt) return;
  const tabId = typeof tab?.id === 'number' ? tab.id : undefined;
  const isKnownOpen = tabId !== undefined ? (sidePanelOpen.get(tabId) ?? false) : false;
  // Invoke idempotent panel open synchronously before any async storage writes so
  // Chromium's user-gesture requirement for chrome.sidePanel.open() is preserved
  // even when sidePanelOpen tracking is stale.
  void openBrowserPanel(tabId, (nextOpen) => {
    if (tabId !== undefined) setSidePanelOpen(tabId, nextOpen);
  }, isKnownOpen);
  void storePendingAskPrompt(prompt, tabId).then(() => {
    const payload = typeof tabId === 'number'
      ? { action: RUNTIME_ACTION.PREFILL_CHAT_INPUT, text: prompt, tabId }
      : { action: RUNTIME_ACTION.PREFILL_CHAT_INPUT, text: prompt };
    chrome.runtime.sendMessage(payload).catch(() => {});
  });
}

function registerContextMenuHandler(): void {
  if (!chrome.contextMenus?.onClicked) return;
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'ask-selection' && info.selectionText) {
      handleAskSelectionContextMenu(info.selectionText, tab);
      return;
    }
    if (info.menuItemId === 'capture-selection' && info.selectionText) {
      void captureSelectionFromContextMenu(info.selectionText, tab);
      return;
    }
    if (info.menuItemId === 'capture-page' && tab?.id) {
      void (async () => {
        try {
          await captureTab(tab, null);
          flashBadge('✓', true);
          notifySidepanelSync();
        } catch (e) {
          console.error('Failed to capture page from context menu', e);
          flashBadge('!', false);
        }
      })();
    }
  });
}

export function initializeWorkerLifecycle(): void {
  registerGlobalErrorHandlers();
  registerStartupTasks();
  registerSidepanelActionHandlers();
  registerInstallAndAlarmHandlers();
  registerContextMenuHandler();
}

function hasAnyPanelFallback(): boolean {
  return Boolean(
    getSidebarAction() ||
    typeof chrome.tabs?.sendMessage === 'function' ||
    typeof chrome.windows?.create === 'function' ||
    typeof chrome.tabs?.create === 'function'
  );
}

function toggleSidepanelForTab(tabId: number, sendResponse: (res: unknown) => void): void {
  const hasChromiumPanel =
    typeof chrome.sidePanel?.setOptions === 'function' &&
    typeof chrome.sidePanel?.open === 'function';
  if (!hasChromiumPanel && !hasAnyPanelFallback()) {
    sendResponse({ success: false, error: 'sidePanel API unavailable' });
    return;
  }
  const isOpen = sidePanelOpen.get(tabId) ?? false;
  if (hasChromiumPanel && isOpen) {
    setSidePanelOpen(tabId, false);
    chrome.sidePanel.setOptions({ tabId, enabled: false })?.catch?.(() => {});
    sendResponse({ success: true });
    return;
  }
  openOrToggleBrowserPanel(tabId, isOpen, (nextOpen) => { setSidePanelOpen(tabId, nextOpen); })
    .then((ok) => {
      sendResponse(ok ? { success: true } : { success: false, error: 'sidePanel API unavailable' });
    })
    .catch((err) => {
      setSidePanelOpen(tabId, false);
      sendResponse({ success: false, error: String(err) });
    });
}

export function handleToggleSidepanel(sender: chrome.runtime.MessageSender, sendResponse: (res: unknown) => void): void {
  if (sender.tab && typeof sender.tab.id === 'number') {
    toggleSidepanelForTab(sender.tab.id, sendResponse);
    return;
  }
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const activeTab = tabs[0];
    if (typeof activeTab?.id === 'number') toggleSidepanelForTab(activeTab.id, sendResponse);
    else sendResponse({ success: false, error: 'No active tab found' });
  });
}

export function handleHotkeyCapture(sender: chrome.runtime.MessageSender, sendResponse: (res: unknown) => void): void {
  chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
    const tab = tabs[0];
    if (!tab?.id || !tab.url) {
      if (sender.tab?.id) {
        chrome.tabs.sendMessage(sender.tab.id, {
          action: 'SHOW_ONPAGE_TOAST', message: '✕ Capture failed: No active tab found', isError: true
        }).catch(() => {});
      }
      sendResponse({ success: false, error: 'No active tab found' });
      return;
    }
    captureTab(tab, null)
      .then(() => {
        chrome.tabs.sendMessage(tab.id!, { action: 'SHOW_ONPAGE_TOAST', message: '✓ Saved to Library' }).catch(() => {});
        chrome.runtime.sendMessage({ action: 'DOCUMENT_IMPORTED' }).catch(() => {});
        sendResponse({ success: true });
      })
      .catch((err: any) => {
        chrome.tabs.sendMessage(tab.id!, {
          action: 'SHOW_ONPAGE_TOAST', message: `✕ Capture failed: ${err.message || err}`, isError: true
        }).catch(() => {});
        sendResponse({ success: false, error: String(err?.message || err) });
      });
  });
}
