import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as researchStore from '../research-store';
import type { ResearchJob } from '../research-store';

let mockStorage: Map<string, any>;
let setMock: ReturnType<typeof vi.fn>;

function makeJob(over: Partial<ResearchJob> = {}): ResearchJob {
  return {
    projectId: 'test',
    topic: 'topic',
    effectiveTopic: 'topic',
    mode: 'quick',
    startedAt: new Date().toISOString(),
    phase: 'planning',
    logs: [],
    ...over,
  };
}

beforeEach(() => {
  mockStorage = new Map<string, any>();
  setMock = vi.fn(async (items: Record<string, any>) => {
    Object.entries(items).forEach(([key, value]) => {
      mockStorage.set(key, value);
    });
    return items;
  }) as ReturnType<typeof vi.fn>;

  (globalThis as any).chrome = {
    storage: {
      local: {
        get: (keys: string[]) => {
          const result: Record<string, any> = {};
          const list = Array.isArray(keys) ? keys : [keys as unknown as string];
          list.forEach(key => {
            if (mockStorage.has(key)) result[key] = mockStorage.get(key);
          });
          return Promise.resolve(result);
        },
        set: setMock,
        remove: (key: string) => {
          mockStorage.delete(key);
          return Promise.resolve();
        },
      },
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  (globalThis as any).chrome = undefined;
});

describe('research-store heartbeat & resume gate', () => {
  it('updateHeartbeat writes lastHeartbeatAt', async () => {
    const now = Date.now();
    vi.setSystemTime(now);
    mockStorage.set(researchStore.JOB_KEY, makeJob({ active: true, lastHeartbeatAt: 0 }));

    await researchStore.updateHeartbeat();

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      [researchStore.JOB_KEY]: expect.objectContaining({ lastHeartbeatAt: now, active: true }),
    }));
  });

  it('markJobFinished sets active false', async () => {
    const now = Date.now();
    vi.setSystemTime(now);
    mockStorage.set(researchStore.JOB_KEY, makeJob({ active: true }));

    await researchStore.markJobFinished();

    expect(setMock).toHaveBeenCalledWith(expect.objectContaining({
      [researchStore.JOB_KEY]: expect.objectContaining({ active: false }),
    }));
  });

  it('isJobStale returns true for old heartbeat', async () => {
    const now = Date.now();
    vi.setSystemTime(now);
    mockStorage.set(researchStore.JOB_KEY, makeJob({
      lastHeartbeatAt: now - researchStore.HEARTBEAT_STALE_MS - 1,
      active: true,
      startedAt: new Date(now - 1000 * 60 * 61).toISOString(),
    }));
    const stale = await researchStore.isJobStale();
    expect(stale).toBe(true);
  });

  it('isJobStale returns false for fresh heartbeat', async () => {
    const now = Date.now();
    vi.setSystemTime(now);
    mockStorage.set(researchStore.JOB_KEY, makeJob({
      lastHeartbeatAt: now - researchStore.HEARTBEAT_STALE_MS + 1000,
      active: true,
      startedAt: new Date(now - 1000 * 60 * 30).toISOString(),
    }));
    const stale = await researchStore.isJobStale();
    expect(stale).toBe(false);
  });

  it('isJobStale false if active false even when heartbeat old', async () => {
    const now = Date.now();
    vi.setSystemTime(now);
    mockStorage.set(researchStore.JOB_KEY, makeJob({
      lastHeartbeatAt: now - researchStore.HEARTBEAT_STALE_MS - 1000,
      active: false,
      startedAt: new Date(now - 1000 * 60 * 61).toISOString(),
    }));
    const stale = await researchStore.isJobStale();
    expect(stale).toBe(false);
  });

  it('Job older than 12h is considered stale', async () => {
    const now = Date.now();
    vi.setSystemTime(now);
    mockStorage.set(researchStore.JOB_KEY, makeJob({
      lastHeartbeatAt: now,
      startedAt: '2020-01-01T00:00:00Z',
      active: true,
    }));
    const stale = await researchStore.isJobStale();
    expect(stale).toBe(true);
  });

  it('incrementResumeAttempts increments and returns new count', async () => {
    mockStorage.set(researchStore.JOB_KEY, makeJob({ resumeAttempts: 1, active: true }));
    const count = await researchStore.incrementResumeAttempts();
    expect(count).toBe(2);
    expect(setMock).toHaveBeenCalledTimes(1);
  });

  it('incrementResumeAttempts returns 0 if no job', async () => {
    const count = await researchStore.incrementResumeAttempts();
    expect(count).toBe(0);
  });
});

describe('SOTA checkpoint fields round-trip (outline / drafts / docIds / spec)', () => {
  it('updateJob merge-patches the new cross-stage fields and getJob returns them', async () => {
    mockStorage.set(researchStore.JOB_KEY, makeJob({ currentStage: 2 }));
    const outline = { version: 2, sections: [{ id: 's1', heading: 'H', goal: 'g', keyTerms: ['k'], evidenceNotes: ['n [d1.s1.p1]'], status: 'thin' as const }] };
    await researchStore.updateJob({
      outline,
      handoffContext: '## Established Facts\n- f',
      researchSpec: '{"scope":"x"}',
      gatheredDocIds: ['doc-a', 'doc-b'],
      sectionDrafts: { s1: '## H\n\ndraft text' },
    });
    const job = (await researchStore.getJob())!;
    expect(job.currentStage).toBe(2);              // merge, not replace
    expect(job.outline).toEqual(outline);
    expect(job.handoffContext).toContain('Established Facts');
    expect(job.researchSpec).toBe('{"scope":"x"}');
    expect(job.gatheredDocIds).toEqual(['doc-a', 'doc-b']);
    expect(job.sectionDrafts).toEqual({ s1: '## H\n\ndraft text' });
  });
});

describe('sourceMode checkpointing (/academic must survive resume)', () => {
  it('startJob persists sourceMode; later merge-patches keep it', async () => {
    await researchStore.startJob({ projectId: 'p', topic: 't', effectiveTopic: 't', mode: 'deep', sourceMode: 'academic' });
    expect((await researchStore.getJob())?.sourceMode).toBe('academic');

    await researchStore.updateJob({ phase: 'gathering', currentStage: 1 });
    const job = (await researchStore.getJob())!;
    expect(job.sourceMode).toBe('academic');
    expect(job.mode).toBe('deep');
  });

  it('jobs without sourceMode read back as undefined (auto — older checkpoints)', async () => {
    mockStorage.set(researchStore.JOB_KEY, makeJob({ mode: 'deep' }));
    expect((await researchStore.getJob())?.sourceMode).toBeUndefined();
  });
});

describe('scraped page cache IDB resilience (FILE-59-001 & FILE-59-002)', () => {
  const originalIndexedDB = (globalThis as any).indexedDB;

  afterEach(() => {
    (globalThis as any).indexedDB = originalIndexedDB;
    vi.resetModules();
  });

  function makeMockDb(opts: { abortMode?: boolean } = {}) {
    const records = new Map<string, researchStore.CachedPage>();
    const db: any = {
      objectStoreNames: { contains: () => true },
      createObjectStore: vi.fn(),
      close: vi.fn(),
      onclose: null as null | (() => void),
      onversionchange: null as null | (() => void),
      transaction: vi.fn((_store: string, _mode: string) => {
        const tx: any = {
          error: null,
          oncomplete: null as null | (() => void),
          onerror: null as null | (() => void),
          onabort: null as null | (() => void),
          objectStore: () => ({
            put: (page: researchStore.CachedPage) => {
              queueMicrotask(() => {
                if (opts.abortMode) {
                  tx.error = new Error('QuotaExceededError');
                  tx.onabort?.();
                } else {
                  records.set(page.url, page);
                  tx.oncomplete?.();
                }
              });
            },
            clear: () => {
              queueMicrotask(() => {
                if (opts.abortMode) {
                  tx.error = new Error('Evicted');
                  tx.onabort?.();
                } else {
                  records.clear();
                  tx.oncomplete?.();
                }
              });
            },
            get: (url: string) => {
              const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                if (opts.abortMode) {
                  tx.error = new Error('Aborted read');
                  tx.onabort?.();
                } else {
                  req.result = records.get(url);
                  req.onsuccess?.();
                }
              });
              return req;
            },
            getAll: () => {
              const req: any = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                if (opts.abortMode) {
                  tx.error = new Error('Aborted list');
                  tx.onabort?.();
                } else {
                  req.result = Array.from(records.values());
                  req.onsuccess?.();
                }
              });
              return req;
            },
          }),
        };
        return tx;
      }),
    };
    return db;
  }

  it('FILE-59-001: resets dbPromise on open error and invalidates on onclose/onversionchange', async () => {
    vi.resetModules();
    const db1 = makeMockDb();
    const db2 = makeMockDb();
    const db3 = makeMockDb();
    let attempt = 0;

    const openSpy = vi.fn(() => {
      attempt++;
      const req: any = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        if (attempt === 1) {
          req.error = new Error('Transient IDB lock');
          req.onerror?.();
        } else if (attempt === 2) {
          req.result = db1;
          req.onsuccess?.();
        } else if (attempt === 3) {
          req.result = db2;
          req.onsuccess?.();
        } else {
          req.result = db3;
          req.onsuccess?.();
        }
      });
      return req;
    });
    (globalThis as any).indexedDB = { open: openSpy };

    const freshStore = await import('../research-store');

    // First open fails -> must NOT poison dbPromise
    await expect(freshStore.listPages()).rejects.toThrow(/Transient IDB lock/);

    // Second call retries open and succeeds with db1
    const page = { url: 'https://a.test', title: 'A', markdown: 'hi', label: 'WEB' };
    await freshStore.savePage(page);
    expect(await freshStore.getPage(page.url)).toEqual(page);
    expect(openSpy).toHaveBeenCalledTimes(2);

    // Chrome closes idle connection -> dbPromise invalidated -> re-opens db2
    db1.onclose?.();
    await freshStore.listPages();
    expect(openSpy).toHaveBeenCalledTimes(3);

    // Version change closes db2 and invalidates dbPromise -> re-opens db3
    db2.onversionchange?.();
    expect(db2.close).toHaveBeenCalledTimes(1);
    await freshStore.listPages();
    expect(openSpy).toHaveBeenCalledTimes(4);
  });

  it('FILE-59-002: rejects on tx.onabort in all cache operations and never deadlocks startJob mutationChain', async () => {
    vi.resetModules();
    const abortingDb = makeMockDb({ abortMode: true });
    (globalThis as any).indexedDB = {
      open: vi.fn(() => {
        const req: any = { result: abortingDb, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      }),
    };

    const freshStore = await import('../research-store');

    await expect(freshStore.savePage({ url: 'https://x.test', title: 'X', markdown: 'm', label: 'WEB' }))
      .rejects.toThrow(/QuotaExceededError/);
    await expect(freshStore.clearPages()).rejects.toThrow(/Evicted/);
    await expect(freshStore.getPage('https://x.test')).rejects.toThrow(/Aborted read/);
    await expect(freshStore.listPages()).rejects.toThrow(/Aborted list/);

    // startJob awaits clearPages().catch(() => {}) inside serialized(); abort must not deadlock mutationChain.
    await freshStore.startJob({ projectId: 'p1', topic: 't', effectiveTopic: 't', mode: 'quick' });
    await freshStore.appendJobLog('[PLANNING] started');
    const job = await freshStore.getJob();
    expect(job?.logs).toEqual(['[PLANNING] started']);
  });
});
