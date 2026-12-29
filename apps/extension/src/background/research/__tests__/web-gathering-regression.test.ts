import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  searchWithProviders: vi.fn(),
  jinaWebSearch: vi.fn(),
  getSearchApiKeys: vi.fn(),
  searchFreeAPIs: vi.fn(),
  fetchText: vi.fn(),
  isJinaEnabled: vi.fn(),
  getPage: vi.fn(),
  savePage: vi.fn(),
  recoverViaDoi: vi.fn(),
  indexResearchDoc: vi.fn(),
}));

vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: vi.fn(async () => ({ ok: false })),
}));
vi.mock('../../../lib/research-store', () => ({
  getPage: mocks.getPage,
  savePage: mocks.savePage,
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
  recoverViaDoi: mocks.recoverViaDoi,
}));
vi.mock('../indexing', () => ({
  indexResearchDoc: mocks.indexResearchDoc,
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

import { setActiveQuality } from '../runtime-state';
import {
  performWebSearch,
  gatherWebSnippets,
  runNewsAgent,
  scrapeUrl,
  scrapeUrlList,
} from '../web-gathering';

describe('web-gathering AbortError propagation (FILE-07-FILE-07-01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActiveQuality('all');
    mocks.getPage.mockResolvedValue(null);
    mocks.savePage.mockResolvedValue(undefined);
    mocks.recoverViaDoi.mockResolvedValue(null);
    mocks.indexResearchDoc.mockResolvedValue('doc-1');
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

describe('web-gathering stageCap concurrency, quality filter, redirect timeout, and host matching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActiveQuality('all');
    mocks.getPage.mockResolvedValue(null);
    mocks.savePage.mockResolvedValue(undefined);
    mocks.recoverViaDoi.mockResolvedValue(null);
    mocks.getSearchApiKeys.mockResolvedValue({ jina: 'jina-key' });
    mocks.isJinaEnabled.mockResolvedValue(true);
    mocks.searchWithProviders.mockResolvedValue([]);
    mocks.jinaWebSearch.mockResolvedValue([]);
    mocks.searchFreeAPIs.mockResolvedValue([]);
    mocks.fetchText.mockResolvedValue('');
  });

  it('never overshoots stageCap under concurrent sliding-window workers (FILE-07-FILE-07-02 & XC-05-XC-05-06)', async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `https://site${i}.example.org/post`);
    mocks.getPage.mockImplementation(async (url: string) => ({
      url,
      title: `Title ${url}`,
      markdown: 'Substantial cached article body for indexing concurrency verification.',
      label: 'WEB',
    }));

    let indexCalls = 0;
    mocks.indexResearchDoc.mockImplementation(async () => {
      const n = ++indexCalls;
      // First 4 finish quickly, 5th is slow so concurrent workers race the final slot
      await new Promise(r => setTimeout(r, n <= 4 ? 5 : 40));
      return `doc-${n}`;
    });

    const outcome = await scrapeUrlList({
      projectId: 'p1',
      urls,
      onProgress: vi.fn(),
      label: 'WEB',
      maxSources: 5,
    });

    expect(indexCalls).toBe(5);
    expect(outcome.docIds).toHaveLength(5);
    expect(outcome.sources).toHaveLength(5);
  });

  it('releases reserved in-flight slot if indexResearchDoc throws so remaining URLs fill stageCap (FILE-07-FILE-07-02)', async () => {
    const urls = ['https://a.example.org/1', 'https://b.example.org/2', 'https://c.example.org/3'];
    mocks.getPage.mockImplementation(async (url: string) => ({
      url,
      title: url,
      markdown: 'Article body text for rollback verification.',
      label: 'WEB',
    }));

    let attempt = 0;
    mocks.indexResearchDoc.mockImplementation(async () => {
      attempt++;
      await new Promise(r => setTimeout(r, 15));
      if (attempt === 1) throw new Error('Transient IDB write error');
      return `doc-${attempt}`;
    });

    const outcome = await scrapeUrlList({
      projectId: 'p1',
      urls,
      onProgress: vi.fn(),
      label: 'WEB',
      maxSources: 1,
    });

    expect(outcome.docIds).toHaveLength(1);
    expect(attempt).toBe(2);
  });

  it('enforces high-quality domain filtering across providers, Jina, and free APIs (FILE-07-FILE-07-04)', async () => {
    setActiveQuality('high');
    // Provider returns only low-quality blogs -> must return null and fall through!
    mocks.searchWithProviders.mockResolvedValue([
      { url: 'https://random-blog.example/post1' },
      { url: 'https://another-blog.example/post2' },
    ]);
    // Jina returns mixed hits -> must keep ONLY high-quality / DOI / arXiv URLs
    mocks.jinaWebSearch.mockResolvedValue([
      { url: 'https://random-blog.example/post3' },
      { url: 'https://cs.berkeley.edu/paper.html' },
      { url: 'https://arxiv.org/abs/2401.12345' },
    ]);

    const hits = await performWebSearch('consensus systems');
    expect(hits.map(h => h.url)).toEqual([
      'https://cs.berkeley.edu/paper.html',
      'https://arxiv.org/abs/2401.12345',
    ]);

    // When Jina also returns nothing high-quality, free APIs must be called with tier='high'
    mocks.jinaWebSearch.mockResolvedValue([{ url: 'https://blog.example/low' }]);
    mocks.searchFreeAPIs.mockResolvedValue([
      { url: 'https://blog.example/still-low' },
      { url: 'https://nature.com/articles/s41586-026-0001' },
    ]);

    const freeHits = await performWebSearch('biology');
    expect(mocks.searchFreeAPIs).toHaveBeenCalledWith('biology', undefined, 'high');
    expect(freeHits.map(h => h.url)).toEqual(['https://nature.com/articles/s41586-026-0001']);
    setActiveQuality('all');
  });

  it('applies timeout, cancels body, and checks CLOUDFLARE_GATED after Google News redirect (FILE-07-FILE-07-05)', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    let seenSignal: AbortSignal | undefined;
    (globalThis as any).fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return {
        ok: true,
        url: 'https://dl.acm.org/doi/10.1145/3583133.3596373',
        body: { cancel },
      };
    });
    mocks.recoverViaDoi.mockResolvedValue({
      title: 'Recovered ACM Paper',
      markdown: 'Recovered full text via DOI.',
      wordCount: 5,
    });

    const page = await scrapeUrl('https://news.google.com/rss/articles/CBMiTestToken');
    expect(seenSignal).toBeDefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(mocks.recoverViaDoi).toHaveBeenCalledWith(
      '10.1145/3583133.3596373',
      'https://dl.acm.org/doi/10.1145/3583133.3596373',
      undefined
    );
    expect(mocks.fetchText).not.toHaveBeenCalled();
    expect(page?.title).toBe('Recovered ACM Paper');
  });

  it('matches host case-insensitively in gatherWebSnippets when restrictToHost has uppercase/whitespace (FILE-07-FILE-07-06)', async () => {
    const longSnippet = 'Detailed technical documentation describing how the consensus protocol handles network partitions safely across replicas without split-brain failures.';
    mocks.searchWithProviders.mockResolvedValue([
      { url: 'https://docs.example.com/guide', title: 'Docs Guide', snippet: longSnippet },
      { url: 'https://example.com/overview', title: 'Overview', snippet: longSnippet },
      { url: 'https://other.org/guide', title: 'Other Site', snippet: longSnippet },
    ]);

    const res = await gatherWebSnippets('consensus', { restrictToHost: '  WWW.Example.COM ' });
    expect(res.sources.map(s => s.url)).toEqual([
      'https://docs.example.com/guide',
      'https://example.com/overview',
    ]);
  });
});
