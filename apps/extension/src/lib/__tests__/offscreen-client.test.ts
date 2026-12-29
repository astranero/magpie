import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  sendToOffscreen,
  setEnsureOffscreen,
  setRecreateOffscreen,
  setLocalOffscreenHandler,
  hasLocalOffscreenHandler,
  recreateOffscreenSafe,
  closeOffscreenIfIdle,
  isOffscreenBusy,
} from '../offscreen-client';

/**
 * The offscreen doc runs ONE ONNX/WASM context. Two embedding batches in flight
 * at once (deep research + a chat query typed mid-run) OOM the WASM heap and
 * crash the renderer. sendToOffscreen must therefore serialize every call.
 */
describe('sendToOffscreen serialization mutex', () => {
  beforeEach(() => {
    setLocalOffscreenHandler(null);
    setEnsureOffscreen(async () => {});
  });

  it('never runs two offscreen calls concurrently', async () => {
    let active = 0;
    let maxActive = 0;
    // Stub chrome.runtime.sendMessage: each call is "in flight" for a tick.
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise(r => setTimeout(r, 5));
          active--;
          return { ok: true };
        })
      }
    };

    // Fire a burst concurrently — simulating research + chat hitting the embedder.
    await Promise.all(
      Array.from({ length: 8 }, (_, i) => sendToOffscreen({ action: 'OFFSCREEN_GET_EMBEDDINGS', i }))
    );

    expect(maxActive).toBe(1);
    expect((globalThis as any).chrome.runtime.sendMessage).toHaveBeenCalledTimes(8);
  });

  it('a failing call still releases the queue for the next one', async () => {
    const order: string[] = [];
    let n = 0;
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async () => {
          const id = n++;
          order.push(`start${id}`);
          await new Promise(r => setTimeout(r, 3));
          if (id === 0) throw new Error('boom'); // first call fails
          order.push(`ok${id}`);
          return { ok: true };
        })
      }
    };

    const first = sendToOffscreen({ action: 'A' }).catch(() => 'caught');
    const second = sendToOffscreen({ action: 'B' });
    await expect(first).resolves.toBe('caught');
    await expect(second).resolves.toEqual({ ok: true });
    // The second call ran AFTER the first finished (serialized), not interleaved.
    expect(order).toEqual(['start0', 'start1', 'ok1']);
  });

  it('a priority call jumps ahead of already-queued normal calls', async () => {
    const order: number[] = [];
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (m: any) => {
          order.push(m.i);
          await new Promise(r => setTimeout(r, 3));
          return { ok: true };
        })
      }
    };

    // First call holds the lock. While it runs, enqueue two normals then a
    // priority one. The priority call must run BEFORE the earlier-queued
    // normals — this is what keeps a chat query from freezing behind a whole
    // research run's worth of queued embedding batches.
    const running = sendToOffscreen({ action: 'X', i: 0 });
    await Promise.resolve(); // let the first call acquire the lock
    const n1 = sendToOffscreen({ action: 'X', i: 1 });
    const n2 = sendToOffscreen({ action: 'X', i: 2 });
    const hi = sendToOffscreen({ action: 'X', i: 9 }, undefined, { priority: true });
    await Promise.all([running, n1, n2, hi]);

    expect(order[0]).toBe(0);   // the in-flight call finishes first
    expect(order[1]).toBe(9);   // priority jumps the two waiting normals
    expect(order.slice(2)).toEqual([1, 2]); // normals keep FIFO among themselves
  });

  it('priority calls preserve FIFO among themselves', async () => {
    const order: number[] = [];
    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (m: any) => {
          order.push(m.i);
          await new Promise(r => setTimeout(r, 3));
          return { ok: true };
        })
      }
    };
    const running = sendToOffscreen({ action: 'X', i: 0 });
    await Promise.resolve();
    const a = sendToOffscreen({ action: 'X', i: 1 }, undefined, { priority: true });
    const b = sendToOffscreen({ action: 'X', i: 2 }, undefined, { priority: true });
    await Promise.all([running, a, b]);
    expect(order).toEqual([0, 1, 2]);
  });

  it('FILE-50-FILE-50-003: recreateOffscreenSafe serializes behind in-flight calls and blocks subsequent sends until done', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    let releaseRecreate!: () => void;
    let sendCount = 0;

    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (m: any) => {
          sendCount++;
          events.push(`send:${m.tag}:start`);
          if (sendCount === 1) {
            await new Promise<void>(r => { releaseFirst = r; });
          }
          events.push(`send:${m.tag}:end`);
          return { ok: true };
        }),
      },
    };
    setRecreateOffscreen(async () => {
      events.push('recreate:start');
      await new Promise<void>(r => { releaseRecreate = r; });
      events.push('recreate:end');
    });

    const first = sendToOffscreen({ action: 'EMBED', tag: 'first' });
    await Promise.resolve();
    expect(isOffscreenBusy()).toBe(true);

    const recreate = recreateOffscreenSafe();
    const second = sendToOffscreen({ action: 'EMBED', tag: 'second' });
    await Promise.resolve();

    // Recreate MUST NOT have started while `first` is still in flight
    expect(events).toEqual(['send:first:start']);

    releaseFirst();
    await first;
    await Promise.resolve();
    await Promise.resolve();

    // Recreate runs after `first` finishes, and `second` waits behind recreate
    expect(events).toEqual(['send:first:start', 'send:first:end', 'recreate:start']);

    releaseRecreate();
    await Promise.all([recreate, second]);

    expect(events).toEqual([
      'send:first:start',
      'send:first:end',
      'recreate:start',
      'recreate:end',
      'send:second:start',
      'send:second:end',
    ]);
    expect(isOffscreenBusy()).toBe(false);
  });

  it('XC-04-XC-04-06: closeOffscreenIfIdle skips when busy and blocks new sends while closing', async () => {
    const events: string[] = [];
    let releaseSend!: () => void;

    (globalThis as any).chrome = {
      runtime: {
        sendMessage: vi.fn(async (m: any) => {
          events.push(`send:${m.tag}:start`);
          if (m.tag === 'active') {
            await new Promise<void>(r => { releaseSend = r; });
          }
          events.push(`send:${m.tag}:end`);
          return { ok: true };
        }),
      },
    };

    const inFlight = sendToOffscreen({ action: 'EMBED', tag: 'active' });
    await Promise.resolve();
    expect(isOffscreenBusy()).toBe(true);

    const closeWhileBusy = vi.fn(async () => { events.push('close-busy'); });
    await expect(closeOffscreenIfIdle(closeWhileBusy)).resolves.toBe(false);
    expect(closeWhileBusy).not.toHaveBeenCalled();

    releaseSend();
    await inFlight;
    expect(isOffscreenBusy()).toBe(false);

    // When idle, closeOffscreenIfIdle claims the lock synchronously so a send started
    // mid-close waits for teardown to complete before issuing ensureOffscreen/sendMessage.
    let releaseClose!: () => void;
    const closePromise = closeOffscreenIfIdle(async () => {
      events.push('idle-close:start');
      await new Promise<void>(r => { releaseClose = r; });
      events.push('idle-close:end');
    });
    expect(isOffscreenBusy()).toBe(true);

    const afterClose = sendToOffscreen({ action: 'EMBED', tag: 'after' });
    await Promise.resolve();
    expect(events).toEqual(['send:active:start', 'send:active:end', 'idle-close:start']);

    releaseClose();
    await expect(closePromise).resolves.toBe(true);
    await afterClose;
    expect(events).toEqual([
      'send:active:start',
      'send:active:end',
      'idle-close:start',
      'idle-close:end',
      'send:after:start',
      'send:after:end',
    ]);
    expect(isOffscreenBusy()).toBe(false);
  });

  it('dispatches directly to local in-process handler for Firefox/Safari background pages without chrome.runtime.sendMessage', async () => {
    const sendMessageSpy = vi.fn();
    (globalThis as any).chrome = { runtime: { sendMessage: sendMessageSpy } };

    let active = 0;
    let maxActive = 0;
    const localHandler = vi.fn(async (msg: Record<string, unknown>) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 4));
      active--;
      return { ok: true, echoed: msg.action };
    });

    setLocalOffscreenHandler(localHandler);
    expect(hasLocalOffscreenHandler()).toBe(true);

    const results = await Promise.all([
      sendToOffscreen({ action: 'OFFSCREEN_GET_EMBEDDINGS' }),
      sendToOffscreen({ action: 'OFFSCREEN_PARSE_HTML' }),
    ]);

    expect(results).toEqual([
      { ok: true, echoed: 'OFFSCREEN_GET_EMBEDDINGS' },
      { ok: true, echoed: 'OFFSCREEN_PARSE_HTML' },
    ]);
    expect(maxActive).toBe(1);
    expect(localHandler).toHaveBeenCalledTimes(2);
    expect(sendMessageSpy).not.toHaveBeenCalled();

    setLocalOffscreenHandler(null);
    expect(hasLocalOffscreenHandler()).toBe(false);
  });
});
