import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('pdf-parser offscreen lifecycle concurrency', () => {
  const origChrome = (globalThis as any).chrome;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetModules();
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as any).chrome = origChrome;
    vi.restoreAllMocks();
  });

  it('ensureOffscreen waits for recreateOffscreen teardown and 1500ms settle delay before creating', async () => {
    let docAlive = true;
    const events: string[] = [];
    const closeGate = deferred<void>();

    (globalThis as any).chrome = {
      offscreen: {
        hasDocument: vi.fn(async () => docAlive),
        closeDocument: vi.fn(async () => {
          events.push('close:start');
          await closeGate.promise;
          docAlive = false;
          events.push('close:done');
        }),
        createDocument: vi.fn(async () => {
          events.push('create');
          docAlive = true;
        }),
      },
    };

    const { ensureOffscreen, recreateOffscreen } = await import('../pdf-parser');

    const recreatePromise = recreateOffscreen();
    // Flush microtasks so closeDocument starts
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['close:start']);

    // Concurrent ensureOffscreen during teardown MUST NOT call createDocument prematurely
    const ensurePromise = ensureOffscreen();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['close:start']);

    // Finish closing — still in the 1500ms settle window
    closeGate.resolve();
    await vi.advanceTimersByTimeAsync(500);
    expect(events).toEqual(['close:start', 'close:done']);

    // Still before 1500ms settle finishes
    await vi.advanceTimersByTimeAsync(900);
    expect(events).toEqual(['close:start', 'close:done']);

    // Complete 1500ms settle delay
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([recreatePromise, ensurePromise]);
    expect(events).toEqual(['close:start', 'close:done', 'create']);

    // Subsequent ensureOffscreen should see the newly created doc and NOT call createDocument again
    await ensureOffscreen();
    expect((globalThis as any).chrome.offscreen.createDocument).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent ensureOffscreen calls when cached document vanished (stale offscreenReady)', async () => {
    let docAlive = false;
    const hasGate = deferred<boolean>();
    let useGate = false;

    const createDocument = vi.fn(async () => {
      docAlive = true;
    });
    const hasDocument = vi.fn(async () => {
      if (useGate) return hasGate.promise;
      return docAlive;
    });

    (globalThis as any).chrome = {
      offscreen: { hasDocument, createDocument, closeDocument: vi.fn(async () => { docAlive = false; }) },
    };

    const { ensureOffscreen } = await import('../pdf-parser');

    // Initial creation populates offscreenReady
    await ensureOffscreen();
    expect(createDocument).toHaveBeenCalledTimes(1);
    expect(docAlive).toBe(true);

    // Simulate idle watchdog closing the document behind our back
    docAlive = false;
    useGate = true;

    // Fire two concurrent ensureOffscreen() calls while hasDocument() is pending
    const p1 = ensureOffscreen();
    const p2 = ensureOffscreen();
    await vi.advanceTimersByTimeAsync(0);

    // Stale check should be deduplicated
    useGate = false;
    hasGate.resolve(false);
    await Promise.all([p1, p2]);

    // Exactly ONE recreate (total 2 createDocument calls, never 3)
    expect(createDocument).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent cold-start ensureOffscreen calls while createDocument is in flight', async () => {
    let docAlive = false;
    const createGate = deferred<void>();

    const createDocument = vi.fn(async () => {
      await createGate.promise;
      docAlive = true;
    });
    const hasDocument = vi.fn(async () => docAlive);

    (globalThis as any).chrome = {
      offscreen: { hasDocument, createDocument, closeDocument: vi.fn(async () => {}) },
    };

    const { ensureOffscreen } = await import('../pdf-parser');

    const p1 = ensureOffscreen();
    await vi.advanceTimersByTimeAsync(0);
    // p1 is inside createDocument() so hasDocument() is still false!
    const p2 = ensureOffscreen();
    const p3 = ensureOffscreen();
    await vi.advanceTimersByTimeAsync(0);

    createGate.resolve();
    await Promise.all([p1, p2, p3]);

    expect(createDocument).toHaveBeenCalledTimes(1);
  });

  it('serializes recreateOffscreen called mid-createDocument and lets waiting ensureOffscreen finish with a fresh doc', async () => {
    let docAlive = false;
    const firstCreateGate = deferred<void>();
    let createCount = 0;

    const createDocument = vi.fn(async () => {
      createCount++;
      if (createCount === 1) {
        await firstCreateGate.promise;
      }
      docAlive = true;
    });
    const closeDocument = vi.fn(async () => {
      docAlive = false;
    });
    const hasDocument = vi.fn(async () => docAlive);

    (globalThis as any).chrome = {
      offscreen: { hasDocument, createDocument, closeDocument },
    };

    const { ensureOffscreen, recreateOffscreen } = await import('../pdf-parser');

    const ensureP = ensureOffscreen();
    await vi.advanceTimersByTimeAsync(0);
    expect(createDocument).toHaveBeenCalledTimes(1);

    // Trigger recreate while first createDocument is still in flight
    const recreateP = recreateOffscreen();
    await vi.advanceTimersByTimeAsync(0);
    expect(closeDocument).not.toHaveBeenCalled();

    // Complete first create -> recreate closes it -> settles 1500ms -> ensureP loops and creates fresh doc
    firstCreateGate.resolve();
    await vi.advanceTimersByTimeAsync(1600);
    await Promise.all([recreateP, ensureP]);

    expect(closeDocument).toHaveBeenCalledTimes(1);
    expect(createDocument).toHaveBeenCalledTimes(2);
    expect(docAlive).toBe(true);
  });

  it('deduplicates concurrent recreateOffscreen calls and recovers cleanly after a createDocument failure', async () => {
    let docAlive = true;
    let shouldFailCreate = true;
    const closeDocument = vi.fn(async () => { docAlive = false; });
    const createDocument = vi.fn(async () => {
      if (shouldFailCreate) {
        shouldFailCreate = false;
        throw new Error('transient create error');
      }
      docAlive = true;
    });
    const hasDocument = vi.fn(async () => docAlive);

    (globalThis as any).chrome = {
      offscreen: { hasDocument, createDocument, closeDocument },
    };

    const { ensureOffscreen, recreateOffscreen } = await import('../pdf-parser');

    const r1 = recreateOffscreen();
    const r2 = recreateOffscreen();
    expect(r1).toBe(r2);
    await vi.advanceTimersByTimeAsync(1600);
    await Promise.all([r1, r2]);
    expect(closeDocument).toHaveBeenCalledTimes(1);

    await expect(ensureOffscreen()).rejects.toThrow(/transient create error/);
    await ensureOffscreen();
    expect(createDocument).toHaveBeenCalledTimes(2);
    expect(docAlive).toBe(true);
  });

  it('XC-04-XC-04-06: closeOffscreenDocument clears offscreenReady and gates concurrent ensureOffscreen until closed', async () => {
    let docAlive = false;
    const events: string[] = [];
    const closeGate = deferred<void>();

    const hasDocument = vi.fn(async () => docAlive);
    const createDocument = vi.fn(async () => {
      events.push('create');
      docAlive = true;
    });
    const closeDocument = vi.fn(async () => {
      events.push('close:start');
      await closeGate.promise;
      docAlive = false;
      events.push('close:done');
    });

    (globalThis as any).chrome = {
      offscreen: { hasDocument, createDocument, closeDocument },
    };

    const { ensureOffscreen, closeOffscreenDocument } = await import('../pdf-parser');

    await ensureOffscreen();
    expect(events).toEqual(['create']);

    const closeP = closeOffscreenDocument();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['create', 'close:start']);

    // ensureOffscreen starting during idle close must wait for close to finish, then create a fresh doc
    const ensureP = ensureOffscreen();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(['create', 'close:start']);

    closeGate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([closeP, ensureP]);

    expect(events).toEqual(['create', 'close:start', 'close:done', 'create']);
    expect(createDocument).toHaveBeenCalledTimes(2);
    expect(docAlive).toBe(true);
  });
});
