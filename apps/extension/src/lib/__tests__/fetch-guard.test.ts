import { describe, it, expect, vi } from 'vitest';
import { isAllowedFetchUrl, redactObservedUrl, fetchJson } from '../fetch-guard';

describe('isAllowedFetchUrl', () => {
  it('allows https to any host', () => {
    expect(isAllowedFetchUrl('https://www.nettimoto.com/api/search?make=110')).toBe(true);
    expect(isAllowedFetchUrl('https://www.reddit.com/r/motorcycles/search.json?q=v-strom')).toBe(true);
  });
  it('allows http only to loopback', () => {
    expect(isAllowedFetchUrl('http://localhost:3920/api')).toBe(true);
    expect(isAllowedFetchUrl('http://127.0.0.1:8080/x')).toBe(true);
    expect(isAllowedFetchUrl('http://example.com/api')).toBe(false); // public http denied
  });
  it('rejects non-http(s) schemes', () => {
    expect(isAllowedFetchUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedFetchUrl('ftp://x/y')).toBe(false);
    expect(isAllowedFetchUrl('not a url')).toBe(false);
  });
  it('rejects static assets and tracking hosts', () => {
    expect(isAllowedFetchUrl('https://cdn.site.com/app.js')).toBe(false);
    expect(isAllowedFetchUrl('https://cdn.site.com/app.js?v=1')).toBe(false);
    expect(isAllowedFetchUrl('https://site.com/logo.png')).toBe(false);
    expect(isAllowedFetchUrl('https://www.google-analytics.com/collect?x=1')).toBe(false);
    expect(isAllowedFetchUrl('https://sentry.io/api/1/store/')).toBe(false);
  });
  it('allows API URLs whose query parameter values end in asset extensions', () => {
    expect(isAllowedFetchUrl('https://api.site.com/items?thumb=avatar.png')).toBe(true);
    expect(isAllowedFetchUrl('https://api.site.com/render?file=bundle.js&format=json')).toBe(true);
  });
});

describe('redactObservedUrl', () => {
  it('redacts token-like values by key name', () => {
    const out = redactObservedUrl('https://api.site.com/v1/list?token=abc123&page=2&make=110');
    expect(out).toContain('token=%E2%80%B9redacted%E2%80%BA');
    expect(out).toContain('page=2');       // pagination kept
    expect(out).toContain('make=110');      // filter kept
  });
  it('redacts high-entropy values even under a benign key', () => {
    const out = redactObservedUrl('https://api.site.com/x?ref=8f3a2b1c9d4e5f60718293a4b5c6d7e8');
    expect(out).toContain('ref=%E2%80%B9redacted%E2%80%BA');
  });
  it('strips fragment and userinfo, keeps ordinary params', () => {
    const out = redactObservedUrl('https://u:p@api.site.com/x?q=v-strom#frag');
    expect(out).not.toContain('#frag');
    expect(out).not.toContain('u:p@');
    expect(out).toContain('q=v-strom');
  });

  it('redacts padded Base64 tokens ending in = or == under benign parameter names', () => {
    const outDoublePad = redactObservedUrl('https://api.site.com/cb?state=c2VjcmV0dG9rZW52YWx1ZTEyMzQ1Ng==&page=1');
    expect(outDoublePad).toContain('state=%E2%80%B9redacted%E2%80%BA');
    expect(outDoublePad).not.toContain('c2VjcmV0');
    expect(outDoublePad).toContain('page=1');

    const outEncodedPad = redactObservedUrl('https://api.site.com/cb?ref=YWJjZGVmZ2hpamtsbW5vcHFycw%3D%3D');
    expect(outEncodedPad).toContain('ref=%E2%80%B9redacted%E2%80%BA');
    expect(outEncodedPad).not.toContain('YWJjZGVm');

    const outSinglePad = redactObservedUrl('https://api.site.com/cb?id=YWJjZGVmZ2hpamtsbW5vcHFyc3R1dg=');
    expect(outSinglePad).toContain('id=%E2%80%B9redacted%E2%80%BA');
  });
});

describe('fetchJson', () => {
  const jsonResp = (obj: any, status = 200) => new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json' },
  });

  it('blocks a disallowed URL without fetching', async () => {
    const doFetch = vi.fn();
    const r = await fetchJson('http://evil.com/x', { doFetch: doFetch as any });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/policy/i);
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('returns parsed JSON, never sends credentials, and disables auto-redirects', async () => {
    const doFetch = vi.fn(async () => jsonResp({ items: [1, 2, 3] })) as any;
    const r = await fetchJson('https://api.site.com/list', { doFetch });
    expect(r.json).toEqual({ items: [1, 2, 3] });
    expect(doFetch).toHaveBeenCalledWith(
      'https://api.site.com/list',
      expect.objectContaining({ credentials: 'omit', redirect: 'error' })
    );
  });

  it('rejects redirected responses and responses whose final res.url violates fetch policy', async () => {
    const opaqueResp = {
      ok: false,
      status: 0,
      type: 'opaqueredirect',
      url: '',
      headers: new Headers(),
      body: null,
      text: async () => '',
    };
    const r1 = await fetchJson('https://api.site.com/r', { doFetch: vi.fn(async () => opaqueResp) as any });
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/redirect/i);

    const ssrfResp = {
      ok: true,
      status: 200,
      type: 'basic',
      url: 'http://169.254.169.254/latest/meta-data/',
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: null,
      text: async () => 'secret-metadata',
    };
    const r2 = await fetchJson('https://api.site.com/r', { doFetch: vi.fn(async () => ssrfResp) as any });
    expect(r2.ok).toBe(false);
    expect(r2.text).toBeUndefined();
    expect(r2.error).toMatch(/policy|redirect/i);
  });

  it('caps an oversized body', async () => {
    const big = 'x'.repeat(200_000);
    const doFetch = vi.fn(async () => new Response(big, { status: 200, headers: { 'content-type': 'text/plain' } })) as any;
    const r = await fetchJson('https://api.site.com/big', { maxChars: 1000, doFetch });
    expect(r.text!.length).toBe(1000);
  });

  it('streams res.body and cancels reader as soon as maxChars is reached (no unbounded buffering)', async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled > 100) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode('a'.repeat(500)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const doFetch = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    })) as any;

    const r = await fetchJson('https://api.site.com/stream', { maxChars: 1000, doFetch });
    expect(r.ok).toBe(true);
    expect(r.text).toBe('a'.repeat(1000));
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(4);
  });

  it('enforces the 16 MB hard byte cap on chunked responses without Content-Length', async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const oneMb = new Uint8Array(1024 * 1024).fill(65); // 'A'
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled > 30) {
          controller.close();
          return;
        }
        controller.enqueue(oneMb);
      },
      cancel() {
        cancelled = true;
      },
    });
    const doFetch = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    })) as any;

    const r = await fetchJson('https://api.site.com/huge', { maxChars: 20 * 1024 * 1024, doFetch });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/too large/i);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(18);
  });

  it('decodes multi-byte UTF-8 split across chunks and falls back to res.text() when res.body is null', async () => {
    const bytes = new TextEncoder().encode('{"city":"Jyväskylä","note":"🚀"}');
    // Split directly inside the multi-byte ä (bytes 12-13) and emoji
    const split1 = bytes.subarray(0, 12);
    const split2 = bytes.subarray(12);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(split1);
        controller.enqueue(split2);
        controller.close();
      },
    });
    const r1 = await fetchJson('https://api.site.com/utf8', {
      doFetch: vi.fn(async () => new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as any,
    });
    expect(r1.ok).toBe(true);
    expect(r1.json).toEqual({ city: 'Jyväskylä', note: '🚀' });

    const nullBodyResp = {
      ok: true,
      status: 200,
      type: 'basic',
      url: 'https://api.site.com/fallback',
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: null,
      text: async () => 'fallback-body-text',
    };
    const r2 = await fetchJson('https://api.site.com/fallback', {
      maxChars: 8,
      doFetch: vi.fn(async () => nullBodyResp) as any,
    });
    expect(r2.ok).toBe(true);
    expect(r2.text).toBe('fallback');
  });

  it('returns immediately without calling doFetch when opts.signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const doFetch = vi.fn();
    const r = await fetchJson('https://api.site.com/list', {
      signal: ac.signal,
      timeoutMs: 15_000,
      doFetch: doFetch as any,
    });
    expect(r).toEqual({ ok: false, status: 0, error: 'timed out or aborted' });
    expect(doFetch).not.toHaveBeenCalled();
  });
});
