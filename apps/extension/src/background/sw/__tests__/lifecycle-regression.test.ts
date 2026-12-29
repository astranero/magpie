import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendToOffscreen: vi.fn(),
  setEnsureOffscreen: vi.fn(),
  setRecreateOffscreen: vi.fn(),
}));

vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: mocks.sendToOffscreen,
  setEnsureOffscreen: mocks.setEnsureOffscreen,
  setRecreateOffscreen: mocks.setRecreateOffscreen,
}));

vi.mock('../../../lib/db', () => ({
  resumePendingEmbeds: vi.fn(async () => 0),
}));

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

vi.mock('../youtube-synthesis', () => ({
  synthesizePendingYouTubeDocs: vi.fn(async () => 0),
}));

vi.mock('../drive-sync', () => ({
  handleSyncToDrive: vi.fn(async () => {}),
}));

vi.mock('../reindex', () => ({
  scheduleEmbeddingModelMigration: vi.fn(),
}));

vi.mock('../capture-import', () => ({
  captureTab: vi.fn(async () => ({})),
  captureSelectionFromContextMenu: vi.fn(async () => {}),
}));

vi.mock('../research-runner', () => ({
  resumePendingResearch: vi.fn(async () => {}),
}));

import { sidePanelOpen } from '../state';
import { initializeWorkerLifecycle, runOffscreenHealthCheck } from '../lifecycle';

describe('lifecycle regression guards', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;
  const originalSelf = g.self;
  const originalBuildStamp = g.__BUILD_STAMP__;

  beforeEach(() => {
    vi.clearAllMocks();
    sidePanelOpen.clear();
  });

  afterEach(() => {
    g.chrome = originalChrome;
    g.self = originalSelf;
    g.__BUILD_STAMP__ = originalBuildStamp;
    vi.useRealTimers();
  });

  describe('offscreen health check guard (XC-01-XC-01-01 SW half)', () => {
    it('does not call sendToOffscreen when no offscreen document exists', async () => {
      const hasDocument = vi.fn(async () => false);
      g.chrome = { offscreen: { hasDocument } };

      await runOffscreenHealthCheck();

      expect(hasDocument).toHaveBeenCalledTimes(1);
      expect(mocks.sendToOffscreen).not.toHaveBeenCalled();
    });

    it('does not call sendToOffscreen when chrome.offscreen API is unavailable', async () => {
      g.chrome = {};

      await runOffscreenHealthCheck();

      expect(mocks.sendToOffscreen).not.toHaveBeenCalled();
    });

    it('sends OFFSCREEN_HEALTH_CHECK when an offscreen document already exists', async () => {
      const hasDocument = vi.fn(async () => true);
      g.chrome = { offscreen: { hasDocument } };
      mocks.sendToOffscreen.mockResolvedValue({ ok: true });

      await runOffscreenHealthCheck();

      expect(hasDocument).toHaveBeenCalledTimes(1);
      expect(mocks.sendToOffscreen).toHaveBeenCalledWith({ action: 'OFFSCREEN_HEALTH_CHECK' });
    });
  });

  describe('action.onClicked sidePanel.open error handling (FILE-56-FILE-56-01)', () => {
    it('does not reload the extension and keeps sidePanelOpen false when sidePanel.open rejects', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
      let actionClickHandler: ((tab: chrome.tabs.Tab) => void) | undefined;
      const reload = vi.fn();
      const setOptions = vi.fn(() => Promise.resolve());
      const open = vi.fn(() => Promise.reject(new Error('No active tab or restricted URL')));

      g.__BUILD_STAMP__ = 'test-build';
      g.self = {
        setInterval: vi.fn(() => 1),
        addEventListener: vi.fn(),
      };
      g.chrome = {
        offscreen: { hasDocument: vi.fn(async () => false) },
        runtime: {
          id: 'test-ext',
          reload,
          sendMessage: vi.fn(() => Promise.resolve()),
          onInstalled: { addListener: vi.fn() },
        },
        storage: {
          onChanged: { addListener: vi.fn() },
          local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
        },
        sidePanel: { setOptions, open },
        tabs: { onRemoved: { addListener: vi.fn() } },
        action: {
          onClicked: {
            addListener: vi.fn((cb: (tab: chrome.tabs.Tab) => void) => {
              actionClickHandler = cb;
            }),
          },
        },
        alarms: {
          get: vi.fn(),
          create: vi.fn(),
          onAlarm: { addListener: vi.fn() },
        },
        contextMenus: {
          onClicked: { addListener: vi.fn() },
        },
      };

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        initializeWorkerLifecycle();
        expect(actionClickHandler).toBeDefined();

        actionClickHandler!({ id: 42 } as chrome.tabs.Tab);
        // Must not optimistically mark open before open() resolves
        expect(sidePanelOpen.get(42)).toBeUndefined();

        await new Promise<void>((r) => setImmediate(r));

        expect(open).toHaveBeenCalledWith({ tabId: 42 });
        expect(reload).not.toHaveBeenCalled();
        expect(sidePanelOpen.get(42)).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('marks sidePanelOpen true only after sidePanel.open resolves and toggles off cleanly', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
      let actionClickHandler: ((tab: chrome.tabs.Tab) => void) | undefined;
      let resolveOpen!: () => void;
      const open = vi.fn(() => new Promise<void>((r) => { resolveOpen = r; }));
      const setOptions = vi.fn(() => Promise.resolve());
      const reload = vi.fn();

      g.__BUILD_STAMP__ = 'test-build';
      g.self = {
        setInterval: vi.fn(() => 1),
        addEventListener: vi.fn(),
      };
      g.chrome = {
        offscreen: { hasDocument: vi.fn(async () => false) },
        runtime: {
          id: 'test-ext',
          reload,
          sendMessage: vi.fn(() => Promise.resolve()),
          onInstalled: { addListener: vi.fn() },
        },
        storage: {
          onChanged: { addListener: vi.fn() },
          local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
        },
        sidePanel: { setOptions, open },
        tabs: { onRemoved: { addListener: vi.fn() } },
        action: {
          onClicked: {
            addListener: vi.fn((cb: (tab: chrome.tabs.Tab) => void) => {
              actionClickHandler = cb;
            }),
          },
        },
        alarms: {
          get: vi.fn(),
          create: vi.fn(),
          onAlarm: { addListener: vi.fn() },
        },
        contextMenus: {
          onClicked: { addListener: vi.fn() },
        },
      };

      initializeWorkerLifecycle();
      actionClickHandler!({ id: 7 } as chrome.tabs.Tab);
      expect(sidePanelOpen.get(7)).toBeUndefined();

      resolveOpen();
      await new Promise<void>((r) => setImmediate(r));
      expect(sidePanelOpen.get(7)).toBe(true);

      // Second click closes it
      actionClickHandler!({ id: 7 } as chrome.tabs.Tab);
      expect(sidePanelOpen.get(7)).toBe(false);
      expect(setOptions).toHaveBeenLastCalledWith({ tabId: 7, enabled: false });
      expect(reload).not.toHaveBeenCalled();
    });
  });
});
