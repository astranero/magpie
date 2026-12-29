import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface StorageChangeListener {
  (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string): void;
}

interface OnMessageListener {
  (req: any, sender: any): unknown;
}

function createMockChrome(opts: {
  extensionId?: string;
  withStorage?: boolean;
  rejectSendMessage?: boolean;
  rejectStorageSet?: boolean;
} = {}) {
  const extId = opts.extensionId ?? 'ext-magpie-123';
  const backing: Record<string, unknown> = {};
  const storageListeners: StorageChangeListener[] = [];
  const messageListeners: OnMessageListener[] = [];

  const emitStorageChange = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => {
    for (const l of storageListeners) l(changes, 'local');
  };

  const storageLocal = {
    get: vi.fn(async (keys?: string | string[]) => {
      if (!keys) return { ...backing };
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (k in backing) out[k] = backing[k];
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      if (opts.rejectStorageSet) throw new Error('QUOTA_BYTES exceeded');
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const [k, v] of Object.entries(items)) {
        changes[k] = { oldValue: backing[k], newValue: v };
        backing[k] = v;
      }
      emitStorageChange(changes);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
      for (const k of list) {
        if (k in backing) {
          changes[k] = { oldValue: backing[k], newValue: undefined };
          delete backing[k];
        }
      }
      if (Object.keys(changes).length) emitStorageChange(changes);
    }),
  };

  const sendMessage = vi.fn((msg: unknown) => {
    if (opts.rejectSendMessage) return Promise.reject(new Error('Could not establish connection'));
    return Promise.resolve(msg);
  });

  const chromeMock: Record<string, unknown> = {
    runtime: {
      id: extId,
      sendMessage,
      onMessage: {
        addListener: vi.fn((fn: OnMessageListener) => { messageListeners.push(fn); }),
      },
    },
  };

  if (opts.withStorage !== false) {
    chromeMock.storage = {
      local: storageLocal,
      onChanged: {
        addListener: vi.fn((fn: StorageChangeListener) => { storageListeners.push(fn); }),
      },
    };
  }

  return { chromeMock, backing, storageLocal, sendMessage, messageListeners, emitStorageChange };
}

describe('crash-log — cross-context sync, rejection safety, and sender validation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reads fresh breadcrumbs from storage in getCrashLog and respects external clearCrashLog without resurrection', async () => {
    vi.useFakeTimers();
    const { chromeMock, backing, storageLocal } = createMockChrome();
    vi.stubGlobal('chrome', chromeMock);

    const mod = await import('../crash-log');
    mod.crumb('sw', 'step-1');
    await vi.advanceTimersByTimeAsync(2500);
    expect(Array.isArray(backing.crashLog)).toBe(true);
    expect((backing.crashLog as any[]).length).toBe(1);

    // Another context writes a new breadcrumb directly to storage — getCrashLog
    // must read fresh storage instead of returning a stale cached buffer.
    backing.crashLog = [
      ...(backing.crashLog as any[]),
      { t: Date.now(), s: 'other', m: 'from-storage' },
    ];
    const fresh = await mod.getCrashLog();
    expect(fresh.map(c => c.m)).toEqual(['step-1', 'from-storage']);

    // Simulate sidepanel clearing storage while SW previously cached entries.
    await storageLocal.remove(['crashLog', 'crashLastOp']);
    expect(backing.crashLog).toBeUndefined();

    // Next SW crumb must NOT resurrect the previously cleared entries.
    mod.crumb('sw', 'after-clear');
    await vi.advanceTimersByTimeAsync(2500);
    const afterClear = await mod.getCrashLog();
    expect(afterClear.map(c => c.m)).toEqual(['after-clear']);
  });

  it('forwards crumbs from document contexts (sidepanel) via sendMessage instead of overwriting SW storage', async () => {
    const { chromeMock, sendMessage, storageLocal } = createMockChrome();
    vi.stubGlobal('chrome', chromeMock);
    vi.stubGlobal('document', {}); // emulate sidepanel DOM context

    const mod = await import('../crash-log');
    mod.crumb('sidepanel', 'mem', { heapMB: 42 });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CRASH_CRUMB',
      crumb: expect.objectContaining({ s: 'sidepanel', m: 'mem' }),
    }));
    expect(storageLocal.set).not.toHaveBeenCalled();
  });

  it('catches async rejections from sendMessage and scheduleRingFlush without unhandled rejections', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1) Offscreen (no storage) with rejecting chrome.runtime.sendMessage
      const offscreenMock = createMockChrome({ withStorage: false, rejectSendMessage: true });
      vi.stubGlobal('chrome', offscreenMock.chromeMock);
      const offscreenMod = await import('../crash-log');
      offscreenMod.crumb('offscreen', 'embed start');
      await vi.advanceTimersByTimeAsync(50);

      // 2) SW storage.set rejecting during debounced ring flush
      vi.resetModules();
      const swMock = createMockChrome({ withStorage: true, rejectStorageSet: true });
      vi.stubGlobal('chrome', swMock.chromeMock);
      const swMod = await import('../crash-log');
      swMod.crumb('sw', 'disk full');
      await vi.advanceTimersByTimeAsync(2500);

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('guards installCrashHandlers against re-entrant error loops', async () => {
    const listeners: Record<string, (e: any) => void> = {};
    const { chromeMock } = createMockChrome({ withStorage: false });
    // Trigger an error event synchronously inside sendMessage to test re-entrancy guard.
    let sendCalls = 0;
    (chromeMock.runtime as any).sendMessage = vi.fn(() => {
      sendCalls++;
      if (sendCalls < 5) listeners.unhandledrejection?.({ reason: new Error('loop') });
      return Promise.resolve();
    });
    vi.stubGlobal('chrome', chromeMock);
    vi.stubGlobal('self', {
      addEventListener: (event: string, fn: (e: any) => void) => { listeners[event] = fn; },
    });

    const mod = await import('../crash-log');
    mod.installCrashHandlers('offscreen');
    listeners.unhandledrejection?.({ reason: new Error('initial') });
    expect(sendCalls).toBe(1);
  });

  it('validates sender origin and crumb payload in installCrumbReceiver to block untrusted pages and RangeError DoS', async () => {
    vi.useFakeTimers();
    const { chromeMock, messageListeners } = createMockChrome({ extensionId: 'ext-magpie-123' });
    vi.stubGlobal('chrome', chromeMock);

    const mod = await import('../crash-log');
    mod.installCrumbReceiver();
    expect(messageListeners.length).toBe(1);
    const handler = messageListeners[0];

    const validSender = { id: 'ext-magpie-123' };
    const contentScriptSender = { id: 'ext-magpie-123', tab: { id: 7 }, url: 'https://evil.example/page' };
    const foreignExtSender = { id: 'other-extension-id' };

    // Untrusted web-page content script and foreign extension must be rejected.
    handler({ action: 'CRASH_CRUMB', crumb: { t: Date.now(), s: 'evil', m: 'spoofed' } }, contentScriptSender);
    handler({ action: 'CRASH_CRUMB', crumb: { t: Date.now(), s: 'evil', m: 'foreign' } }, foreignExtSender);
    handler({ action: 'CRASH_CRUMB', crumb: { t: Date.now(), s: 'evil', m: 'no-sender' } }, undefined);

    // Invalid timestamp payloads that would throw RangeError in toISOString() must be rejected.
    handler({ action: 'CRASH_CRUMB', crumb: { t: Number.NaN, s: 'offscreen', m: 'nan-ts' } }, validSender);
    handler({ action: 'CRASH_CRUMB', crumb: { t: 1e20, s: 'offscreen', m: 'huge-ts' } }, validSender);
    handler({ action: 'CRASH_CRUMB', crumb: { t: Date.now(), s: '', m: 'empty-scope' } }, validSender);

    // Valid extension-origin crumb with oversized fields gets accepted and truncated.
    handler({
      action: 'CRASH_CRUMB',
      crumb: {
        t: Date.UTC(2026, 0, 1, 12, 30, 45),
        s: 'offscreen-' + 'x'.repeat(200),
        m: 'msg-' + 'y'.repeat(500),
        d: 'd'.repeat(1000),
      },
    }, validSender);

    await vi.advanceTimersByTimeAsync(2500);
    const log = await mod.getCrashLog();
    expect(log.length).toBe(1);
    expect(log[0].s.length).toBeLessThanOrEqual(64);
    expect(log[0].m.length).toBeLessThanOrEqual(200);
    expect(log[0].d?.length).toBeLessThanOrEqual(500);
    expect(() => mod.formatCrashLog(log)).not.toThrow();
    // formatCrashLog also never throws even on corrupt timestamps
    expect(() => mod.formatCrashLog([{ t: Number.NaN, s: 'bad', m: 'corrupt' }])).not.toThrow();
  });

  it('preserves concurrent cold-start breadcrumbs and prevents clearCrashLog races from resurrecting entries (FILE-72-FILE-72-3)', async () => {
    vi.useFakeTimers();
    const { chromeMock, backing, storageLocal } = createMockChrome();
    backing.crashLog = [{ t: 1000, s: 'prev', m: 'seeded' }];

    // Defer the very first storage.get(crashLog) so multiple cold-start crumbs overlap before hydration.
    let resolveInitialGet!: (val: Record<string, unknown>) => void;
    let firstGetPending = true;
    const origGet = storageLocal.get;
    storageLocal.get = vi.fn((keys?: string | string[]) => {
      if (firstGetPending && (keys === 'crashLog' || (Array.isArray(keys) && keys.includes('crashLog')))) {
        firstGetPending = false;
        return new Promise(r => { resolveInitialGet = r; });
      }
      return origGet(keys);
    });
    vi.stubGlobal('chrome', chromeMock);

    const mod = await import('../crash-log');
    mod.crumb('sw', 'cold-1');
    mod.crumb('sw', 'cold-2');
    mod.crumb('sw', 'cold-3');
    await vi.advanceTimersByTimeAsync(10);

    resolveInitialGet({ crashLog: [{ t: 1000, s: 'prev', m: 'seeded' }] });
    await vi.advanceTimersByTimeAsync(2500);
    const hydrated = await mod.getCrashLog();
    expect(hydrated.map(c => c.m)).toEqual(['seeded', 'cold-1', 'cold-2', 'cold-3']);

    // Now test clearCrashLog while a flush timer is pending AND while a cold load is in-flight.
    vi.resetModules();
    const second = createMockChrome();
    second.backing.crashLog = [{ t: 1000, s: 'old', m: 'stale-before-clear' }];
    let releaseGet!: (val: Record<string, unknown>) => void;
    let intercept = true;
    const baseGet = second.storageLocal.get;
    second.storageLocal.get = vi.fn((keys?: string | string[]) => {
      if (intercept && keys === 'crashLog') {
        intercept = false;
        return new Promise(r => { releaseGet = r; });
      }
      return baseGet(keys);
    });
    vi.stubGlobal('chrome', second.chromeMock);

    const mod2 = await import('../crash-log');
    mod2.crumb('sw', 'queued-before-clear');
    await vi.advanceTimersByTimeAsync(10);

    // Clear while store.get('crashLog') is still pending.
    await mod2.clearCrashLog();
    releaseGet({ crashLog: [{ t: 1000, s: 'old', m: 'stale-before-clear' }] });
    await vi.advanceTimersByTimeAsync(2500);
    expect(second.backing.crashLog).toBeUndefined();

    // Next crumb after clear must NOT resurrect stale-before-clear.
    mod2.crumb('sw', 'fresh-after-clear');
    await vi.advanceTimersByTimeAsync(2500);
    const after = await mod2.getCrashLog();
    expect(after.map(c => c.m)).toEqual(['fresh-after-clear']);
  });
});
