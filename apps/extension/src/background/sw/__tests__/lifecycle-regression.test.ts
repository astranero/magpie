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

import {
  sidePanelOpen,
  sidePanelPorts,
  SIDEPANEL_SESSION_KEY,
  setSidePanelOpen,
  deleteSidePanelOpen,
  hydrateSidePanelOpen,
} from '../state';
import {
  initializeWorkerLifecycle,
  runOffscreenHealthCheck,
  runSidepanelHealthCheck,
  sweepStaleOpfsImports,
  handleToggleSidepanel,
} from '../lifecycle';

describe('lifecycle regression guards', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;
  const originalSelf = g.self;
  const originalBuildStamp = g.__BUILD_STAMP__;

  beforeEach(() => {
    vi.clearAllMocks();
    sidePanelOpen.clear();
    sidePanelPorts.clear();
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

  describe('handleToggleSidepanel regressions (FILE-56-02 / FILE-56-03) and onInstalled sidePanel init', () => {
    it('FILE-56-02: closing one tab sidepanel does not broadcast close_sidepanel or close other tabs', () => {
      const setOptions = vi.fn(() => Promise.resolve());
      const open = vi.fn(() => Promise.resolve());
      const sendMessage = vi.fn(() => Promise.resolve());
      g.chrome = {
        sidePanel: { setOptions, open },
        runtime: { sendMessage },
      };

      sidePanelOpen.set(10, true);
      sidePanelOpen.set(20, true);

      const sendResponse = vi.fn();
      handleToggleSidepanel({ tab: { id: 10 } as chrome.tabs.Tab }, sendResponse);

      expect(setOptions).toHaveBeenCalledWith({ tabId: 10, enabled: false });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(sidePanelOpen.get(10)).toBe(false);
      expect(sidePanelOpen.get(20)).toBe(true);
      expect(sendResponse).toHaveBeenCalledWith({ success: true });
    });

    it('FILE-56-03: responds with error instead of throwing synchronously when chrome.sidePanel API is unavailable', () => {
      g.chrome = {
        runtime: { sendMessage: vi.fn(() => Promise.resolve()) },
      };

      const sendResponse = vi.fn();
      expect(() =>
        handleToggleSidepanel({ tab: { id: 99 } as chrome.tabs.Tab }, sendResponse)
      ).not.toThrow();

      expect(sendResponse).toHaveBeenCalledWith({
        success: false,
        error: 'sidePanel API unavailable',
      });
    });

    it('FILE-56-05 (startup half): initializes default sidePanel disabled in onInstalled rather than every worker startup', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
      let installedHandler: (() => Promise<void>) | undefined;
      const setOptions = vi.fn(() => Promise.resolve());

      g.__BUILD_STAMP__ = 'test-build';
      g.self = {
        setInterval: vi.fn(() => 1),
        addEventListener: vi.fn(),
      };
      g.chrome = {
        offscreen: { hasDocument: vi.fn(async () => false) },
        runtime: {
          id: 'test-ext',
          sendMessage: vi.fn(() => Promise.resolve()),
          onInstalled: {
            addListener: vi.fn((cb: () => Promise<void>) => {
              installedHandler = cb;
            }),
          },
        },
        storage: {
          onChanged: { addListener: vi.fn() },
          local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
        },
        sidePanel: { setOptions, open: vi.fn(() => Promise.resolve()) },
        tabs: { onRemoved: { addListener: vi.fn() } },
        action: { onClicked: { addListener: vi.fn() } },
        alarms: { get: vi.fn(), create: vi.fn(), onAlarm: { addListener: vi.fn() } },
        contextMenus: {
          removeAll: vi.fn((cb: () => void) => cb()),
          create: vi.fn(),
          onClicked: { addListener: vi.fn() },
        },
      };

      initializeWorkerLifecycle();
      expect(setOptions).not.toHaveBeenCalled();
      expect(installedHandler).toBeDefined();

      await installedHandler!();
      expect(setOptions).toHaveBeenCalledWith({ enabled: false });
    });
  });

  describe('tab-scoped sidepanel health check & session persistence (XC-01-XC-01-08, FILE-56-04, FILE-56-05)', () => {
    it('FILE-56-04 / XC-01-08: scopes SIDEPANEL_HEALTH_CHECK by tabId so dead tabs clear while live tabs stay open', async () => {
      const sessionSet = vi.fn(async () => {});
      const sendMessage = vi.fn(async (msg: { action: string; tabId?: number }) => {
        if (msg.action === 'SIDEPANEL_HEALTH_CHECK' && msg.tabId === 10) {
          return { ok: true, tabId: 10 };
        }
        if (msg.action === 'SIDEPANEL_HEALTH_CHECK' && msg.tabId === 20) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        // Simulate a mismatched responder for tab 30
        return { ok: true, tabId: 10 };
      });
      g.chrome = {
        runtime: { sendMessage },
        storage: { session: { set: sessionSet } },
      };

      sidePanelOpen.set(10, true);
      sidePanelOpen.set(20, true);
      sidePanelOpen.set(30, true);

      await runSidepanelHealthCheck();

      expect(sendMessage).toHaveBeenCalledWith({ action: 'SIDEPANEL_HEALTH_CHECK', tabId: 10 });
      expect(sendMessage).toHaveBeenCalledWith({ action: 'SIDEPANEL_HEALTH_CHECK', tabId: 20 });
      expect(sendMessage).toHaveBeenCalledWith({ action: 'SIDEPANEL_HEALTH_CHECK', tabId: 30 });
      expect(sidePanelOpen.get(10)).toBe(true);
      expect(sidePanelOpen.get(20)).toBe(false);
      expect(sidePanelOpen.get(30)).toBe(false);
      expect(sessionSet).toHaveBeenLastCalledWith({ [SIDEPANEL_SESSION_KEY]: [10] });
    });

    it('FILE-56-05 / XC-01-08: persists open tabs to chrome.storage.session and hydrates them after SW restart without clobbering newer live state', async () => {
      const store: Record<string, unknown> = {};
      g.chrome = {
        storage: {
          session: {
            set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(store, items); }),
            get: vi.fn(async () => ({ ...store })),
          },
        },
      };

      setSidePanelOpen(11, true);
      setSidePanelOpen(22, true);
      expect(store[SIDEPANEL_SESSION_KEY]).toEqual([11, 22]);

      deleteSidePanelOpen(22);
      expect(store[SIDEPANEL_SESSION_KEY]).toEqual([11]);

      // Simulate MV3 SW eviction (in-memory map wiped) + one tab already closed before hydration resolves
      sidePanelOpen.clear();
      store[SIDEPANEL_SESSION_KEY] = [11, 33];
      sidePanelOpen.set(33, false); // live update arrived before hydration finished

      await hydrateSidePanelOpen();

      expect(sidePanelOpen.get(11)).toBe(true);
      expect(sidePanelOpen.get(33)).toBe(false);
    });
  });

  describe('startup OPFS stale import sweep (XC-09-XC-09-04)', () => {
    it('removes stale import-*.pdf entries while preserving active recent imports and unrelated files', async () => {
      const now = 1_700_000_600_000;
      const removed: string[] = [];
      const entriesList: Array<[string, any]> = [
        ['import-stale.pdf', { kind: 'file', getFile: async () => ({ lastModified: now - 10 * 60_000 }) }],
        ['import-active.pdf', { kind: 'file', getFile: async () => ({ lastModified: now - 30_000 }) }],
        ['import-corrupt.pdf', { kind: 'file', getFile: async () => { throw new Error('unreadable'); } }],
        ['other-file.pdf', { kind: 'file', getFile: async () => ({ lastModified: now - 99 * 60_000 }) }],
        ['import-folder.pdf', { kind: 'directory' }],
      ];

      const origNavigator = globalThis.navigator;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: {
          storage: {
            getDirectory: vi.fn(async () => ({
              async *entries() {
                for (const pair of entriesList) yield pair;
              },
              removeEntry: vi.fn(async (name: string) => { removed.push(name); }),
            })),
          },
        },
      });

      try {
        const count = await sweepStaleOpfsImports(5 * 60_000, now);
        expect(count).toBe(2);
        expect(removed).toEqual(['import-stale.pdf', 'import-corrupt.pdf']);
      } finally {
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          writable: true,
          value: origNavigator,
        });
      }
    });
  });
});
