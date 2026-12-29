import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  searchWithProviders: vi.fn(),
  jinaWebSearch: vi.fn(),
  getSearchApiKeys: vi.fn(),
  searchFreeAPIs: vi.fn(),
  fetchText: vi.fn(),
  isJinaEnabled: vi.fn(),
}));

vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: vi.fn(async () => ({ ok: false })),
}));
vi.mock('../../../lib/research-store', () => ({
  getPage: vi.fn(async () => null),
  savePage: vi.fn(async () => {}),
}));
vi.mock('../../../lib/search-providers', () => ({
  searchWithProviders: mocks.searchWithProviders,
  jinaWebSearch: mocks.jinaWebSearch,
  getSearchApiKeys: mocks.getSearchApiKeys,
}));
vi.mock('../../../lib/free-apis', () => ({
  searchFreeAPIs: mocks.searchFreeAPIs,
}));
vi.mock('../academic-api', () => ({
  recoverViaDoi: vi.fn(async () => null),
}));
vi.mock('../indexing', () => ({
  indexResearchDoc: vi.fn(async () => 'doc-1'),
}));
vi.mock('../fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../fetch-utils')>();
  return {
    ...actual,
    fetchText: mocks.fetchText,
    isJinaEnabled: mocks.isJinaEnabled,
    parseHtmlOffscreen: vi.fn(async () => null),
  };
});

import { performWebSearch, gatherWebSnippets, runNewsAgent } from '../web-gathering';

describe('web-gathering AbortError propagation (FILE-07-FILE-07-01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSearchApiKeys.mockResolvedValue({ jina: 'jina-key' });
    mocks.isJinaEnabled.mockResolvedValue(true);
    mocks.searchWithProviders.mockResolvedValue([]);
    mocks.jinaWebSearch.mockResolvedValue([]);
    mocks.searchFreeAPIs.mockResolvedValue([]);
    mocks.fetchText.mockResolvedValue('');
  });

  it('performWebSearch throws immediately when signal is pre-aborted without calling any provider', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Already cancelled'), { name: 'AbortError' });
    ac.abort(err);

    await expect(performWebSearch('test query', ac.signal)).rejects.toThrow('Already cancelled');
    expect(mocks.searchWithProviders).not.toHaveBeenCalled();
    expect(mocks.jinaWebSearch).not.toHaveBeenCalled();
    expect(mocks.searchFreeAPIs).not.toHaveBeenCalled();
    expect(mocks.fetchText).not.toHaveBeenCalled();
  });

  it('performWebSearch stops fallback chain when aborted during provider search', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Cancelled in provider'), { name: 'AbortError' });
    mocks.searchWithProviders.mockImplementation(async () => {
      ac.abort(err);
      throw err;
    });

    await expect(performWebSearch('test query', ac.signal)).rejects.toThrow('Cancelled in provider');
    expect(mocks.jinaWebSearch).not.toHaveBeenCalled();
    expect(mocks.searchFreeAPIs).not.toHaveBeenCalled();
    expect(mocks.fetchText).not.toHaveBeenCalled();
  });

  it('performWebSearch stops fallback chain even when searchFreeAPIs swallows abort and returns []', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Cancelled in free-api'), { name: 'AbortError' });
    mocks.searchFreeAPIs.mockImplementation(async () => {
      ac.abort(err);
      return [];
    });

    await expect(performWebSearch('test query', ac.signal)).rejects.toThrow('Cancelled in free-api');
    expect(mocks.fetchText).not.toHaveBeenCalled();
  });

  it('performWebSearch stops DDG/Jina retries when aborted during DDG fetch', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Cancelled in DDG'), { name: 'AbortError' });
    mocks.fetchText.mockImplementation(async () => {
      ac.abort(err);
      throw err;
    });

    await expect(performWebSearch('site:example.com test query', ac.signal)).rejects.toThrow('Cancelled in DDG');
    expect(mocks.fetchText).toHaveBeenCalledTimes(1);
  });

  it('gatherWebSnippets propagates caller abort instead of returning empty results', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('Caller aborted'), { name: 'AbortError' });
    mocks.jinaWebSearch.mockImplementation(async () => {
      ac.abort(err);
      throw err;
    });

    await expect(gatherWebSnippets('test query', { signal: ac.signal })).rejects.toThrow('Caller aborted');
  });

  it('runNewsAgent propagates abort during Google News RSS fetch', async () => {
    const ac = new AbortController();
    const err = Object.assign(new Error('News aborted'), { name: 'AbortError' });
    mocks.fetchText.mockImplementation(async () => {
      ac.abort(err);
      throw err;
    });

    await expect(
      runNewsAgent({ projectId: 'p1', topic: 'breaking news', onProgress: vi.fn(), signal: ac.signal })
    ).rejects.toThrow('News aborted');
  });

  it('still falls back to DDG on non-abort provider errors', async () => {
    mocks.searchWithProviders.mockRejectedValue(new Error('provider 503'));
    mocks.jinaWebSearch.mockRejectedValue(new Error('jina 429'));
    mocks.searchFreeAPIs.mockRejectedValue(new Error('free api down'));
    mocks.fetchText.mockResolvedValue('uddg=https%3A%2F%2Fexample.com%2Farticle');

    const hits = await performWebSearch('fallback test');
    expect(hits).toEqual([{ url: 'https://example.com/article' }]);
  });
});
