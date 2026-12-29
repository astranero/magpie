import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setEnsureOffscreen, setRecreateOffscreen } from '../../../lib/offscreen-client';
import { ensureOffscreen, recreateOffscreen } from '../../../lib/pdf-parser';
import { fetchText, parseHtmlOffscreen, resetS2Cooldown, s2Fetch } from '../fetch-utils';

function installChromeOffscreenMock(initialHasDoc: boolean) {
  let hasDoc = initialHasDoc;
  const createDocument = vi.fn(async () => {
    hasDoc = true;
  });
  const closeDocument = vi.fn(async () => {
    hasDoc = false;
  });
  const hasDocument = vi.fn(async () => hasDoc);
  const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
    if (!hasDoc) throw new Error('Receiving end does not exist');
    if (msg.action === 'OFFSCREEN_PARSE_HTML') {
      return { ok: true, title: 'Parsed Title', markdown: '# Hello\n\nParsed body', wordCount: 3 };
    }
    return { ok: false };
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    offscreen: {
      Reason: { DOM_PARSER: 'DOM_PARSER' },
      hasDocument,
      createDocument,
      closeDocument,
    },
    runtime: {
      sendMessage,
    },
  };

  return {
    createDocument,
    closeDocument,
    hasDocument,
    sendMessage,
    simulateIdleClose: () => { hasDoc = false; },
  };
}

describe('parseHtmlOffscreen offscreen lifecycle (FILE-66-FILE-66-1 & XC-02-XC02-001)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setEnsureOffscreen(ensureOffscreen);
    setRecreateOffscreen(recreateOffscreen);
  });

  it('recreates the offscreen document after idle close instead of using a stale cached promise', async () => {
    const env = installChromeOffscreenMock(false);

    const first = await parseHtmlOffscreen('<html><body>A</body></html>', 'https://example.com/1');
    expect(first).toEqual({ title: 'Parsed Title', markdown: '# Hello\n\nParsed body', wordCount: 3 });
    expect(env.createDocument).toHaveBeenCalledTimes(1);

    // Offscreen idle watchdog closes the document behind our back
    env.simulateIdleClose();

    const second = await parseHtmlOffscreen('<html><body>B</body></html>', 'https://example.com/2');
    expect(second).toEqual({ title: 'Parsed Title', markdown: '# Hello\n\nParsed body', wordCount: 3 });
    expect(env.createDocument).toHaveBeenCalledTimes(2);
    expect(env.sendMessage).toHaveBeenCalledWith({
      action: 'OFFSCREEN_PARSE_HTML',
      html: '<html><body>B</body></html>',
      url: 'https://example.com/2',
    });
  });

  it('recreates the offscreen document cleanly after recreateOffscreen() closes it', async () => {
    const env = installChromeOffscreenMock(false);

    const first = await parseHtmlOffscreen('<p>stage 1</p>', 'https://example.com/s1');
    expect(first?.markdown).toContain('Parsed body');
    expect(env.createDocument).toHaveBeenCalledTimes(1);

    await recreateOffscreen();
    expect(env.closeDocument).toHaveBeenCalledTimes(1);

    const second = await parseHtmlOffscreen('<p>stage 2</p>', 'https://example.com/s2');
    expect(second?.markdown).toContain('Parsed body');
    expect(env.createDocument).toHaveBeenCalledTimes(2);
  });

  it('serializes through sendToOffscreen custom ensure hook and propagates real failures', async () => {
    const env = installChromeOffscreenMock(true);
    const customEnsure = vi.fn(async () => {});
    setEnsureOffscreen(customEnsure);

    const res = await parseHtmlOffscreen('<p>ok</p>', 'https://example.com/ok');
    expect(res?.title).toBe('Parsed Title');
    expect(customEnsure).toHaveBeenCalledTimes(1);

    env.sendMessage.mockRejectedValueOnce(new Error('Offscreen crashed'));
    await expect(parseHtmlOffscreen('<p>fail</p>', 'https://example.com/fail')).rejects.toThrow('Offscreen crashed');
  });
});

describe('fetchText case-insensitive Content-Type check (FILE-66-FILE-66-4)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts uppercase and mixed-case HTML/text/XML Content-Type headers and rejects binary types', async () => {
    for (const ct of ['TEXT/HTML; charset=UTF-8', 'Application/XML', 'TEXT/PLAIN']) {
      (globalThis as any).fetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': ct }),
        text: async () => '<ok>body</ok>',
      }));
      const text = await fetchText('https://example.com/doc', 5000);
      expect(text).toBe('<ok>body</ok>');
    }

    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/octet-stream' }),
      text: async () => 'binary',
    }));
    await expect(fetchText('https://example.com/bin', 5000)).rejects.toThrow('Unsupported content-type');
  });
});

describe('s2Fetch abort-aware sleep, Retry-After: 0 fallback, and shared 429 cooldown (XC-05-XC-05-09)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.restoreAllMocks();
    resetS2Cooldown();
    (globalThis as any).chrome = {
      storage: { local: { get: vi.fn(async () => ({})) } },
    };
  });

  it('aborts immediately during Retry-After sleep without waiting out the delay', async () => {
    const ac = new AbortController();
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': '10' }),
    }));

    const promise = s2Fetch('https://api.semanticscholar.org/graph/v1/paper/search?query=test', ac.signal);
    const rejection = expect(promise).rejects.toThrow('User stopped');
    await vi.advanceTimersByTimeAsync(100);
    ac.abort(Object.assign(new Error('User stopped'), { name: 'AbortError' }));

    await rejection;
    expect((globalThis as any).fetch).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('falls back to backoff delay when Retry-After is 0 instead of zero-waiting', async () => {
    const fetchTimes: number[] = [];
    let calls = 0;
    (globalThis as any).fetch = vi.fn(async () => {
      fetchTimes.push(Date.now());
      calls++;
      if (calls === 1) {
        return { ok: false, status: 429, headers: new Headers({ 'retry-after': '0' }) };
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ data: ['ok'] }) };
    });

    const promise = s2Fetch('https://api.semanticscholar.org/graph/v1/paper/search?query=zero');
    await vi.advanceTimersByTimeAsync(1500);
    expect(calls).toBe(1); // must NOT have retried immediately at 0ms
    await vi.advanceTimersByTimeAsync(600);
    const res = await promise;
    expect(res).toEqual({ data: ['ok'] });
    expect(fetchTimes[1] - fetchTimes[0]).toBeGreaterThanOrEqual(2000);
    vi.useRealTimers();
  });

  it('shares a module-level 429 cooldown across concurrent s2Fetch callers', async () => {
    const callTimes: Array<{ url: string; at: number }> = [];
    let firstDone = false;
    (globalThis as any).fetch = vi.fn(async (url: string) => {
      callTimes.push({ url, at: Date.now() });
      if (!firstDone) {
        firstDone = true;
        return { ok: false, status: 429, headers: new Headers({ 'retry-after': '4' }) };
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ ok: true }) };
    });

    const p1 = s2Fetch('https://api.semanticscholar.org/graph/v1/paper/1');
    await vi.advanceTimersByTimeAsync(100);
    // Second caller arrives while 4s cooldown from p1 is active
    const p2 = s2Fetch('https://api.semanticscholar.org/graph/v1/paper/2');
    await vi.advanceTimersByTimeAsync(2000);
    // Neither p1 retry nor p2 should have hit fetch during the 4s cooldown window
    expect(callTimes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2500);
    await Promise.all([p1, p2]);
    expect(callTimes).toHaveLength(3);
    expect(callTimes[1].at - callTimes[0].at).toBeGreaterThanOrEqual(4000);
    expect(callTimes[2].at - callTimes[0].at).toBeGreaterThanOrEqual(4000);
    vi.useRealTimers();
  });
});
