// ─────────────────────────────────────────────
// Service Worker Lifecycle: Health Checks, Startup, Alarms, Menus & Hotkeys
// ─────────────────────────────────────────────

import { resumePendingEmbeds } from '../../lib/db';
import { ensureOffscreen as ensureOffscreenDoc, recreateOffscreen } from '../../lib/pdf-parser';
import { setEnsureOffscreen, setRecreateOffscreen, sendToOffscreen } from '../../lib/offscreen-client';
import { crumb, dumpCrashLog, installCrashHandlers, installCrumbReceiver } from '../../lib/crash-log';
import { sidePanelOpen, notifySidepanelSync, flashBadge } from './state';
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

function startSidepanelHealthCheck(): void {
  self.setInterval(async () => {
    for (const [tabId, open] of sidePanelOpen) {
      if (!open) continue;
      try {
        await chrome.runtime.sendMessage({ action: 'SIDEPANEL_HEALTH_CHECK' });
      } catch {
        sidePanelOpen.set(tabId, false);
      }
    }
  }, 120_000);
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
  await new Promise<void>((resolve) => chrome.contextMenus.removeAll(() => resolve()));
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
  startOffscreenHealthCheck();
  startSidepanelHealthCheck();
  void syncNetObserverRegistration();

  installCrashHandlers('sw');
  installCrumbReceiver();
  dumpCrashLog('[Magpie crashlog]').catch(() => {});
  console.log(`[Magpie] service worker started — build ${__BUILD_STAMP__}`);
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
  chrome.sidePanel?.setOptions({ enabled: false }).catch(() => {});
  chrome.tabs?.onRemoved?.addListener((tabId) => { sidePanelOpen.delete(tabId); });

  chrome.action.onClicked.addListener((tab) => {
    // sidePanel.open() MUST be called synchronously while the user gesture is live.
    if (!chrome.sidePanel || typeof tab.id !== 'number') return;
    const tabId = tab.id;
    if (sidePanelOpen.get(tabId) ?? false) {
      sidePanelOpen.set(tabId, false);
      chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(() => {});
    } else {
      chrome.sidePanel.setOptions({ tabId, path: 'sidepanel.html', enabled: true })?.catch?.(() => {});
      chrome.sidePanel.open({ tabId })
        .then(() => { sidePanelOpen.set(tabId, true); })
        .catch((e) => {
          console.warn('sidePanel.open failed:', e);
          sidePanelOpen.set(tabId, false);
        });
    }
  });
}

function registerInstallAndAlarmHandlers(): void {
  chrome.runtime.onInstalled.addListener(async () => {
    await installDnrRules();
    await installContextMenus();
    await syncNetObserverRegistration();
    chrome.alarms.create('sync-workspace', { periodInMinutes: 5 });
    const storage = await chrome.storage.local.get(['driveFolderName']);
    if (storage.driveFolderName === 'AI Research Assistant') {
      await chrome.storage.local.set({ driveFolderName: 'Magpie' });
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

function registerContextMenuHandler(): void {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId === 'capture-selection' && info.selectionText) {
      await captureSelectionFromContextMenu(info.selectionText, tab);
    }
    if (info.menuItemId === 'capture-page' && tab?.id) {
      try {
        await captureTab(tab, null);
        flashBadge('✓', true);
        notifySidepanelSync();
      } catch (e) {
        console.error('Failed to capture page from context menu', e);
        flashBadge('!', false);
      }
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

function toggleSidepanelForTab(tabId: number, sendResponse: (res: unknown) => void): void {
  const isOpen = sidePanelOpen.get(tabId) ?? false;
  if (isOpen) {
    sidePanelOpen.set(tabId, false);
    chrome.sidePanel?.setOptions({ tabId, enabled: false }).catch(() => {});
    chrome.runtime.sendMessage({ action: 'close_sidepanel' }).catch(() => {});
    sendResponse({ success: true });
    return;
  }
  chrome.sidePanel?.setOptions({ tabId, path: 'sidepanel.html', enabled: true });
  chrome.sidePanel.open({ tabId })
    .then(() => { sidePanelOpen.set(tabId, true); sendResponse({ success: true }); })
    .catch((err) => sendResponse({ success: false, error: String(err) }));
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
