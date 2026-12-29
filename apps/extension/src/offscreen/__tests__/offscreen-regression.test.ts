import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  prestripHtml,
  readResponseBytesWithLimit,
} from '../offscreen-helpers';

vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'mock-pdf-worker.js' }));
vi.mock('../pdf-image-helpers', () => ({
  processPdfPage: vi.fn(async () => 'PDF page text'),
  cleanupPdfPage: vi.fn(),
  broadcastPdfProgress: vi.fn(),
}));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  OPS: {},
  getDocument: vi.fn(() => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: vi.fn(async () => ({})),
      cleanup: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
    }),
  })),
}));

function makeStreamResponse(
  chunks: Uint8Array[],
  opts: { contentLength?: number; onCancel?: () => void } = {},
): { res: Response; pulls: () => number } {
  let index = 0;
  let pullCount = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pullCount++;
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      opts.onCancel?.();
    },
  });
  const headers = new Headers();
  if (opts.contentLength !== undefined) {
    headers.set('content-length', String(opts.contentLength));
  }
  return {
    res: new Response(stream, { status: 200, headers }),
    pulls: () => pullCount,
  };
}

describe('offscreen-helpers regression tests', () => {
  describe('FILE-08-01: readResponseBytesWithLimit', () => {
    it('reads chunked streams within the byte limit and concatenates bytes accurately', async () => {
      const c1 = new Uint8Array([1, 2, 3]);
      const c2 = new Uint8Array([4, 5]);
      const { res } = makeStreamResponse([c1, c2]);

      const bytes = await readResponseBytesWithLimit(res, 10);
      expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5]);
    });

    it('rejects immediately on oversize GET Content-Length without pulling body chunks', async () => {
      const onCancel = vi.fn();
      const { res, pulls } = makeStreamResponse([new Uint8Array(100)], {
        contentLength: 40 * 1024 * 1024,
        onCancel,
      });

      await expect(readResponseBytesWithLimit(res, 30 * 1024 * 1024))
        .rejects.toThrow(/PDF too large to parse safely \(40 MB\)/);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(pulls()).toBe(0);
    });

    it('cancels chunked stream as soon as cumulative bytes exceed limit (never buffers whole stream)', async () => {
      const onCancel = vi.fn();
      // 10 chunks of 400 bytes = 4000 bytes total; limit is 1000 bytes -> must abort at chunk 3.
      const chunks = Array.from({ length: 10 }, () => new Uint8Array(400).fill(7));
      const { res, pulls } = makeStreamResponse(chunks, { onCancel });

      await expect(readResponseBytesWithLimit(res, 1000))
        .rejects.toThrow(/PDF too large to parse safely/);
      expect(onCancel).toHaveBeenCalledTimes(1);
      // Should stop right after exceeding 1000 bytes (3 chunks = 1200 bytes), far before all 10 chunks.
      expect(pulls()).toBeLessThanOrEqual(4);
    });
  });

  describe('XC-09-01: prestripHtml preserves JSON-LD while stripping executable scripts', () => {
    it('preserves inline application/ld+json script blocks and strips regular/external scripts', () => {
      const html = `
        <html>
          <head>
            <script src="https://cdn.example.com/app.js"></script>
            <script>window.evil = true;</script>
            <script id="ld" type="application/ld+json">{"@type":"Product","name":"Magpie Bike","price":"1299"}</script>
            <script type='application/ld+json; charset=utf-8'>{"@type":"Offer","availability":"InStock"}</script>
            <script type="application/ld+json" src="https://evil.example/ld.js">{"should":"strip"}</script>
            <script src="self-closing.js" />
            <style>body { color: red; }</style>
            <link rel="stylesheet" href="a.css">
          </head>
          <body>
            <!-- secret comment -->
            <p>Main article body</p>
            <svg><path d="M0 0"/></svg>
            <template><div>ignored</div></template>
          </body>
        </html>
      `;

      const stripped = prestripHtml(html);
      expect(stripped).toContain('<script type="application/ld+json">{"@type":"Product","name":"Magpie Bike","price":"1299"}</script>');
      expect(stripped).toContain('<script type="application/ld+json">{"@type":"Offer","availability":"InStock"}</script>');
      expect(stripped).not.toContain('window.evil');
      expect(stripped).not.toContain('cdn.example.com');
      expect(stripped).not.toContain('evil.example');
      expect(stripped).not.toContain('self-closing.js');
      expect(stripped).not.toContain('<style>');
      expect(stripped).not.toContain('<link');
      expect(stripped).not.toContain('<svg>');
      expect(stripped).not.toContain('<template>');
      expect(stripped).not.toContain('secret comment');
      expect(stripped).toContain('<p>Main article body</p>');
    });

    it('strips unclosed script tags at truncation boundary without eating surrounding markup', () => {
      const html = '<p>Before</p><script type="application/ld+json">{"truncated": true';
      const stripped = prestripHtml(html);
      expect(stripped).toContain('<p>Before</p>');
      expect(stripped).not.toContain('<script');
    });
  });
});

class FakeWorker {
  url: string;
  onmessage: ((e: MessageEvent<any>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;
  posted: any[] = [];
  onPost?: (msg: any, worker: FakeWorker) => void;

  constructor(url: URL | string) {
    this.url = String(url);
  }

  postMessage(msg: any): void {
    this.posted.push(msg);
    this.onPost?.(msg, this);
  }

  terminate(): void {
    this.terminated = true;
  }
}

interface OffscreenHarness {
  listener: (req: any, sender: any, sendResponse: (res: any) => void) => boolean;
  parseWorkers: FakeWorker[];
  sentMessages: any[];
  extensionSender: { id: string; url: string };
}

async function bootOffscreen(onParsePost?: (msg: any, w: FakeWorker, index: number) => void): Promise<OffscreenHarness> {
  vi.resetModules();
  const parseWorkers: FakeWorker[] = [];
  const sentMessages: any[] = [];
  let listener!: OffscreenHarness['listener'];

  (globalThis as any).Worker = class extends FakeWorker {
    constructor(url: URL | string) {
      super(url);
      if (this.url.includes('parse.worker')) {
        const idx = parseWorkers.length;
        parseWorkers.push(this);
        this.onPost = (msg, w) => onParsePost?.(msg, w, idx);
      }
    }
  };

  (globalThis as any).chrome = {
    runtime: {
      id: 'ext-test-id',
      getURL: (p: string) => `chrome-extension://ext-test-id/${p}`,
      sendMessage: vi.fn((msg: any) => {
        sentMessages.push(msg);
        return Promise.resolve({});
      }),
      onMessage: {
        addListener: vi.fn((fn: OffscreenHarness['listener']) => {
          listener = fn;
        }),
      },
    },
  };

  await import('../offscreen');
  return {
    listener,
    parseWorkers,
    sentMessages,
    extensionSender: { id: 'ext-test-id', url: 'chrome-extension://ext-test-id/background.js' },
  };
}

function sendMsg(
  harness: OffscreenHarness,
  request: Record<string, unknown>,
): Promise<{ handled: boolean; response: any }> {
  return new Promise((resolve) => {
    let settled = false;
    const handled = harness.listener(request, harness.extensionSender, (response) => {
      settled = true;
      resolve({ handled: true, response });
    });
    if (!handled && !settled) resolve({ handled: false, response: undefined });
  });
}

describe('offscreen.ts lifecycle & reliability regression tests', () => {
  const originalWorker = globalThis.Worker;
  const originalChrome = (globalThis as any).chrome;
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).Worker = originalWorker;
    (globalThis as any).chrome = originalChrome;
    globalThis.fetch = originalFetch;
  });

  it('FILE-08-03 & XC-04-07: recycles a timed-out parseWorker so the next parse succeeds immediately', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const harness = await bootOffscreen((msg, worker, idx) => {
      // Worker #0 hangs forever (simulates infinite loop); worker #1 replies normally.
      if (idx >= 1) {
        queueMicrotask(() => {
          worker.onmessage?.({
            data: { id: msg.id, ok: true, title: 'Fresh Worker', markdown: 'Recovered content', wordCount: 2 },
          } as MessageEvent);
        });
      }
    });

    expect(harness.parseWorkers).toHaveLength(1);
    const hungWorker = harness.parseWorkers[0];

    // First call hits 30s timeout -> falls back to cheap extract AND recycles hung worker.
    const firstPromise = sendMsg(harness, {
      action: 'OFFSCREEN_PARSE_HTML',
      html: '<html><head><title>Hung Page</title></head><body><p>Body text</p></body></html>',
      url: 'https://example.com/hung',
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const first = await firstPromise;
    expect(first.response.ok).toBe(true);
    expect(first.response.title).toBe('Hung Page');

    // Hung worker MUST have been terminated and replaced by a fresh worker.
    expect(hungWorker.terminated).toBe(true);
    expect(harness.parseWorkers).toHaveLength(2);
    expect(harness.parseWorkers[1].terminated).toBe(false);

    // Second call uses the fresh worker immediately without stalling 30s.
    const second = await sendMsg(harness, {
      action: 'OFFSCREEN_PARSE_HTML',
      html: '<p>Next page</p>',
      url: 'https://example.com/next',
    });
    expect(second.response.ok).toBe(true);
    expect(second.response.title).toBe('Fresh Worker');
    expect(second.response.markdown).toBe('Recovered content');
  }, 15_000);

  it('FILE-08-03: enforces canRespawn cap across repeated parseWorker timeouts inside a 60s window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const windowAnchor = 1_700_000_000_000;
    vi.setSystemTime(windowAnchor);
    const harness = await bootOffscreen(() => {});

    // 1 initial worker + 5 timeout-driven respawns = 6 workers total; the 6th timeout hits the cap.
    for (let i = 0; i < 6; i++) {
      // Keep wall-clock Date.now inside the same 60s limiter window across each 30s timeout.
      vi.setSystemTime(windowAnchor + i * 1_000);
      const p = sendMsg(harness, {
        action: 'OFFSCREEN_PARSE_HTML',
        html: `<html><head><title>Hang ${i}</title></head><body><p>Body ${i}</p></body></html>`,
        url: `https://example.com/hang-${i}`,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      const res = await p;
      expect(res.response.ok).toBe(true);
      expect(res.response.title).toBe(`Hang ${i}`);
    }
    expect(harness.parseWorkers).toHaveLength(6);
    expect(harness.parseWorkers.every(w => w.terminated)).toBe(true);

    // 7th parse fails fast into cheapHtmlToText without waiting 30s or respawning past the cap.
    vi.setSystemTime(windowAnchor + 10_000);
    const fastFallback = await sendMsg(harness, {
      action: 'OFFSCREEN_PARSE_HTML',
      html: '<html><head><title>Fast</title></head><body><p>Fallback</p></body></html>',
      url: 'https://example.com/fast',
    });
    expect(fastFallback.response.ok).toBe(true);
    expect(fastFallback.response.title).toBe('Fast');
    expect(harness.parseWorkers).toHaveLength(6);
  }, 15_000);

  it('FILE-08-02: passes a bounded AbortSignal timeout to the HEAD probe in parsePdfUrl', async () => {
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      if (init?.method === 'HEAD') {
        expect(init.signal).toBeInstanceOf(AbortSignal);
        throw new DOMException('The operation timed out.', 'TimeoutError');
      }
      return new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 });
    }) as any;

    const harness = await bootOffscreen();
    const res = await sendMsg(harness, {
      action: 'OFFSCREEN_PARSE_PDF_URL',
      url: 'https://example.com/paper.pdf',
      silent: true,
    });

    expect(res.response.ok).toBe(true);
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0].init?.method).toBe('HEAD');
    expect(fetchCalls[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchCalls[1].init?.signal).toBeInstanceOf(AbortSignal);
  }, 15_000);

  it('FILE-08-04: malformed payloads respond with ok:false instead of throwing synchronously or leaking inFlight', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const harness = await bootOffscreen();

    const badPayloads = [
      { action: 'OFFSCREEN_PARSE_HTML', html: undefined, url: undefined },
      { action: 'OFFSCREEN_GET_EMBEDDINGS', texts: null },
      { action: 'OFFSCREEN_RERANK', query: 'q', passages: null },
      { action: 'OFFSCREEN_NLI', pairs: 'not-an-array' },
      { action: 'OFFSCREEN_PARSE_PDF_OPFS', opfsName: '' },
    ];

    for (const payload of badPayloads) {
      const res = await sendMsg(harness, payload);
      expect(res.handled).toBe(true);
      expect(res.response.ok).toBe(false);
      expect(typeof res.response.error).toBe('string');
      expect(res.response.error.length).toBeGreaterThan(0);
    }

    // If inFlight had leaked, the 60s idle watchdog would NEVER send CLOSE_OFFSCREEN_DOCUMENT.
    const closesBefore = harness.sentMessages.filter(m => m?.action === 'CLOSE_OFFSCREEN_DOCUMENT').length;
    expect(closesBefore).toBe(0);

    await vi.advanceTimersByTimeAsync(90_000);
    const closesAfter = harness.sentMessages.filter(m => m?.action === 'CLOSE_OFFSCREEN_DOCUMENT').length;
    expect(closesAfter).toBeGreaterThanOrEqual(1);
  }, 15_000);

  it('XC-09-XC-09-04: parsePdfOpfs deletes OPFS temp entry right after arrayBuffer() BEFORE parsePdfData finishes', async () => {
    const events: string[] = [];
    const removeEntry = vi.fn(async (name: string) => {
      events.push(`remove:${name}`);
    });
    const origNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        storage: {
          getDirectory: vi.fn(async () => ({
            getFileHandle: vi.fn(async () => ({
              getFile: vi.fn(async () => ({
                arrayBuffer: vi.fn(async () => {
                  events.push('arrayBuffer');
                  return new Uint8Array([37, 80, 68, 70]).buffer;
                }),
              })),
            })),
            removeEntry,
          })),
        },
      },
    });

    try {
      const pdfjs = await import('pdfjs-dist');
      vi.mocked(pdfjs.getDocument).mockImplementationOnce(() => {
        events.push('parsePdfData:start');
        return { promise: Promise.reject(new Error('mid-parse crash')) } as any;
      });

      const harness = await bootOffscreen();
      const res = await sendMsg(harness, {
        action: 'OFFSCREEN_PARSE_PDF_OPFS',
        opfsName: 'import-midcrash.pdf',
        silent: true,
      });

      expect(res.response.ok).toBe(false);
      expect(events).toEqual([
        'arrayBuffer',
        'remove:import-midcrash.pdf',
        'parsePdfData:start',
      ]);
      expect(removeEntry).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: origNavigator,
      });
    }
  }, 15_000);

  it('XC-04-XC-04-06: idle watchdog resets activity window when SW declines CLOSE_OFFSCREEN_DOCUMENT because it is busy', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const harness = await bootOffscreen();
    let closeAttempts = 0;
    (globalThis as any).chrome.runtime.sendMessage = vi.fn((msg: any) => {
      harness.sentMessages.push(msg);
      if (msg?.action === 'CLOSE_OFFSCREEN_DOCUMENT') {
        closeAttempts++;
        return Promise.resolve({ success: true, closed: false });
      }
      return Promise.resolve({});
    });

    // At 60s -> first idle close attempt, SW returns closed: false -> lastActivity resets
    await vi.advanceTimersByTimeAsync(60_000);
    expect(closeAttempts).toBe(1);

    // At 90s (only 30s after reset, < 60s IDLE_CLOSE_MS) -> must NOT spam another close yet
    await vi.advanceTimersByTimeAsync(30_000);
    expect(closeAttempts).toBe(1);

    // At 120s (full 60s idle again) -> retries cleanly
    await vi.advanceTimersByTimeAsync(30_000);
    expect(closeAttempts).toBe(2);
  }, 15_000);
});
