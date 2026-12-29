// @vitest-environment jsdom
import { describe, it, expect, beforeAll, vi } from 'vitest';

interface NetEntry {
  method: string;
  url: string;
  t: number;
}

const origFetchMock = vi.fn().mockResolvedValue({ ok: true });

beforeAll(async () => {
  window.history.replaceState({}, '', '/dashboard');
  (window as unknown as Record<string, unknown>).fetch = origFetchMock;
  await import('../net-observer');
});

function readNetLog(): NetEntry[] {
  return (window as unknown as { __magpieNet: NetEntry[] }).__magpieNet;
}

describe('net-observer regressions (FILE-48-4, FILE-48-5)', () => {
  it('FILE-48-4: records fetch(new URL(...)) calls alongside string and Request inputs', async () => {
    await window.fetch(new URL('https://api.example.com/v1/items?page=2'), { method: 'POST' });
    await window.fetch('https://api.example.com/v1/users');
    await window.fetch({ url: 'https://api.example.com/v1/projects', method: 'PUT' } as unknown as Request);

    const urls = readNetLog().map((e) => `${e.method} ${e.url}`);
    expect(urls).toContain('POST https://api.example.com/v1/items?page=2');
    expect(urls).toContain('GET https://api.example.com/v1/users');
    expect(urls).toContain('PUT https://api.example.com/v1/projects');
  });

  it('FILE-48-5: filters static assets by pathname only so API query/hash asset suffixes are preserved', async () => {
    await window.fetch('https://api.example.com/api/export?file=chart.png');
    await window.fetch('https://api.example.com/api/asset?name=app.js#preview.css');
    await window.fetch('https://cdn.example.com/static/app.js?v=123');
    await window.fetch('https://cdn.example.com/images/logo.png');

    const urls = readNetLog().map((e) => e.url);
    expect(urls).toContain('https://api.example.com/api/export?file=chart.png');
    expect(urls).toContain('https://api.example.com/api/asset?name=app.js');
    expect(urls.some((u) => u.includes('/static/app.js'))).toBe(false);
    expect(urls.some((u) => u.includes('/images/logo.png'))).toBe(false);
  });

  it('preserves security invariants: non-enumerable accessor and sensitive query param redaction', async () => {
    const desc = Object.getOwnPropertyDescriptor(window, '__magpieNet');
    expect(desc?.enumerable).toBe(false);
    expect(desc?.configurable).toBe(false);

    await window.fetch('https://user:pass@api.example.com/v1/data?api_key=secret123&ok=1#frag');
    const entry = readNetLog().find((e) => e.url.includes('/v1/data'));
    expect(entry).toBeDefined();
    expect(entry!.url).not.toContain('secret123');
    expect(entry!.url).not.toContain('user:pass');
    expect(entry!.url).not.toContain('#frag');
    expect(entry!.url).toContain('api_key=%5BREDACTED%5D');
  });
});
