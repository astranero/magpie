import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: vi.fn(),
  setEnsureOffscreen: vi.fn(),
  setRecreateOffscreen: vi.fn(),
}));
vi.mock('../../../lib/db', () => ({ resumePendingEmbeds: vi.fn(async () => 0) }));
vi.mock('../../../lib/pdf-parser', () => ({
  ensureOffscreen: vi.fn(async () => {}),
  recreateOffscreen: vi.fn(async () => {}),
}));
vi.mock('../../../lib/crash-log', () => ({
  crumb: vi.fn(),
  dumpCrashLog: vi.fn(async () => {}),
  installCrashHandlers: vi.fn(),
  installCrumbReceiver: vi.fn(),
}));
vi.mock('../youtube-synthesis', () => ({ synthesizePendingYouTubeDocs: vi.fn(async () => 0) }));
vi.mock('../drive-sync', () => ({ handleSyncToDrive: vi.fn(async () => {}) }));
vi.mock('../reindex', () => ({ scheduleEmbeddingModelMigration: vi.fn() }));
vi.mock('../capture-import', () => ({
  captureTab: vi.fn(async () => ({})),
  captureSelectionFromContextMenu: vi.fn(async () => {}),
}));
vi.mock('../research-runner', () => ({ resumePendingResearch: vi.fn(async () => {}) }));

import { initializeWorkerLifecycle } from '../lifecycle';
import { sidePanelOpen } from '../state';
import { PENDING_ASK_PROMPT_KEY } from '../../../lib/ask-selection';
import { RUNTIME_ACTION } from '../../../lib/messages';

describe('ask-selection context menu integration', () => {
  const g = globalThis as Record<string, unknown>;
  const origChrome = g.chrome;
  const origSelf = g.self;
  const origStamp = g.__BUILD_STAMP__;

  beforeEach(() => {
    vi.clearAllMocks();
    sidePanelOpen.clear();
  });

  afterEach(() => {
    g.chrome = origChrome;
    g.self = origSelf;
    g.__BUILD_STAMP__ = origStamp;
    vi.useRealTimers();
  });

  it('opens the sidepanel synchronously on ask-selection and broadcasts PREFILL_CHAT_INPUT', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    let menuClickHandler: ((info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) | undefined;
    const open = vi.fn(() => Promise.resolve());
    const setOptions = vi.fn(() => Promise.resolve());
    const sendMessage = vi.fn(() => Promise.resolve());
    const sessionSet = vi.fn(async () => {});

    g.__BUILD_STAMP__ = 'test-build';
    g.self = { setInterval: vi.fn(() => 1), addEventListener: vi.fn() };
    g.chrome = {
      offscreen: { hasDocument: vi.fn(async () => false) },
      runtime: {
        id: 'ext-id',
        sendMessage,
        onInstalled: { addListener: vi.fn() },
      },
      storage: {
        onChanged: { addListener: vi.fn() },
        session: { set: sessionSet, get: vi.fn(async () => ({})), remove: vi.fn(async () => {}) },
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      },
      sidePanel: { setOptions, open },
      tabs: { onRemoved: { addListener: vi.fn() } },
      action: { onClicked: { addListener: vi.fn() } },
      alarms: { get: vi.fn(), create: vi.fn(), onAlarm: { addListener: vi.fn() } },
      contextMenus: {
        onClicked: {
          addListener: vi.fn((cb) => { menuClickHandler = cb; }),
        },
      },
    };

    initializeWorkerLifecycle();
    expect(menuClickHandler).toBeDefined();

    menuClickHandler!(
      { menuItemId: 'ask-selection', selectionText: 'Li3N-Ag prevents dendrite growth.' } as chrome.contextMenus.OnClickData,
      { id: 9, title: 'Nature Paper' } as chrome.tabs.Tab,
    );

    // Must open sidePanel synchronously before any await
    expect(open).toHaveBeenCalledWith({ tabId: 9 });

    await new Promise<void>((r) => setImmediate(r));

    const promptCall = (sessionSet.mock.calls as unknown as Array<[Record<string, { text: string }>]>)
      .map(([arg]) => arg)
      .find((arg) => PENDING_ASK_PROMPT_KEY in arg);
    expect(promptCall).toBeDefined();
    const stored = promptCall![PENDING_ASK_PROMPT_KEY];
    expect(stored.text).toContain('> Li3N-Ag prevents dendrite growth.');
    expect(stored.text).toContain('Nature Paper');
    expect(sendMessage).toHaveBeenCalledWith({
      action: RUNTIME_ACTION.PREFILL_CHAT_INPUT,
      text: stored.text,
      tabId: 9,
    });
  });

  it('still calls chrome.sidePanel.open synchronously even when sidePanelOpen map is stale true', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    let menuClickHandler: ((info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void) | undefined;
    const open = vi.fn(() => Promise.resolve());
    const setOptions = vi.fn(() => Promise.resolve());
    const sendMessage = vi.fn(() => Promise.resolve());
    const sessionSet = vi.fn(async () => {});

    // Simulate stale open state after user closed Chromium panel via native X button
    sidePanelOpen.set(14, true);

    g.__BUILD_STAMP__ = 'test-build';
    g.self = { setInterval: vi.fn(() => 1), addEventListener: vi.fn() };
    g.chrome = {
      offscreen: { hasDocument: vi.fn(async () => false) },
      runtime: { id: 'ext-id', sendMessage, onInstalled: { addListener: vi.fn() } },
      storage: {
        onChanged: { addListener: vi.fn() },
        session: { set: sessionSet, get: vi.fn(async () => ({})), remove: vi.fn(async () => {}) },
        local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      },
      sidePanel: { setOptions, open },
      tabs: { onRemoved: { addListener: vi.fn() } },
      action: { onClicked: { addListener: vi.fn() } },
      alarms: { get: vi.fn(), create: vi.fn(), onAlarm: { addListener: vi.fn() } },
      contextMenus: {
        onClicked: { addListener: vi.fn((cb) => { menuClickHandler = cb; }) },
      },
    };

    initializeWorkerLifecycle();
    menuClickHandler!(
      { menuItemId: 'ask-selection', selectionText: 'Solid electrolyte interface' } as chrome.contextMenus.OnClickData,
      { id: 14, title: 'Battery Review' } as chrome.tabs.Tab,
    );

    expect(open).toHaveBeenCalledWith({ tabId: 14 });
    await new Promise<void>((r) => setImmediate(r));
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: RUNTIME_ACTION.PREFILL_CHAT_INPUT,
      tabId: 14,
    }));
  });
});
