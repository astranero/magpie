import { describe, it, expect, vi, afterEach } from 'vitest';
import { jinaWebSearch, searchWithProviders } from '../search-providers';

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as any).chrome;
});

describe('jinaWebSearch', () => {
  it('parses s.jina.ai results into SearchHit[] with snippets', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        code: 200,
        data: [
          { title: 'Best game engines 2026', url: 'https://a.example/engines', description: 'Unity and Godot compared for mobile.' },
          { title: 'Godot mobile guide', url: 'https://b.example/godot', description: 'Exporting to Android and iOS.' },
        ],
      }),
    }));
    (globalThis as any).fetch = fetchMock;

    const hits = await jinaWebSearch('mobile game engines', 5);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({ url: 'https://a.example/engines', title: 'Best game engines 2026', snippet: 'Unity and Godot compared for mobile.' });
    // no-content mode: fast metadata request
    const [, init] = fetchMock.mock.calls[0] as any;
    expect(init.headers['X-Respond-With']).toBe('no-content');
    expect(init.headers.Authorization).toBeUndefined();
  });

  it('sends a Bearer header when a key is provided', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) }));
    (globalThis as any).fetch = fetchMock;
    await jinaWebSearch('x', 3, undefined, 'jina_key');
    const [, init] = fetchMock.mock.calls[0] as any;
    expect(init.headers.Authorization).toBe('Bearer jina_key');
  });

  it('throws on a non-ok response so callers fall back', async () => {
    (globalThis as any).fetch = vi.fn(async () => ({ ok: false, status: 429, json: async () => ({}) }));
    await expect(jinaWebSearch('x', 3)).rejects.toThrow(/429/);
  });
});

describe('searchWithProviders abort handling (FILE-51-1)', () => {
  function mockKeys(keys: Record<string, string>) {
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({ searchApiKeys: keys })),
        },
      },
    };
  }

  it('rethrows AbortError immediately and does not invoke remaining providers', async () => {
    mockKeys({ tavily: 'tv-key', brave: 'br-key', serper: 'sp-key' });
    const ac = new AbortController();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('tavily')) {
        ac.abort();
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        throw err;
      }
      throw new Error(`Should not have called ${url}`);
    });
    (globalThis as any).fetch = fetchMock;

    await expect(searchWithProviders('test query', 5, ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('tavily');
  });

  it('rejects immediately without calling fetch when signal is already aborted', async () => {
    mockKeys({ tavily: 'tv-key', brave: 'br-key' });
    const ac = new AbortController();
    ac.abort();
    const fetchMock = vi.fn();
    (globalThis as any).fetch = fetchMock;

    await expect(searchWithProviders('test query', 5, ac.signal)).rejects.toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still falls back to the next provider on non-abort errors', async () => {
    mockKeys({ tavily: 'tv-key', brave: 'br-key' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('tavily')) return { ok: false, status: 500, json: async () => ({}) };
      return {
        ok: true,
        json: async () => ({
          web: { results: [{ url: 'https://brave.example/1', title: 'Hit', description: 'Snippet' }] },
        }),
      };
    });
    (globalThis as any).fetch = fetchMock;

    const hits = await searchWithProviders('test query', 5, new AbortController().signal);
    expect(hits).toEqual([{ url: 'https://brave.example/1', title: 'Hit', snippet: 'Snippet' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });
});
