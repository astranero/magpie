import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  scrapeUrl: vi.fn(),
  sendToOffscreen: vi.fn(),
}));

vi.mock('../../deep-researcher', () => ({
  scrapeUrl: mocks.scrapeUrl,
}));

vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: mocks.sendToOffscreen,
}));

import { INTENT_LLM_TIMEOUT_MS } from '../state';
import { PAGE_CONTEXT_CACHE_MAX, PAGE_CONTEXT_TTL_MS, pageContextCache } from '../page-context';
import { fetchLinkBlock, getRepoTree, selectPageContext } from '../repo-context';
import type { RepoRef } from '../../../lib/query-intent';

function jsonResponse(body: unknown, status = 200, contentType = 'application/json'): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': contentType },
  });
}

describe('repo-context regression guards', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    pageContextCache.clear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    pageContextCache.clear();
  });

  describe('selectRouter abort handling and timeout (FILE-38-FILE-38-1, FILE-38-FILE-38-3)', () => {
    it('rethrows AbortError in selectRouter without falling back to offscreen rerank', async () => {
      const controller = new AbortController();
      const llmChat = vi.fn(async (_sys: string, _hist: unknown[], _user: string, signal?: AbortSignal) => {
        controller.abort();
        expect(signal?.aborted).toBe(true);
        throw new DOMException('Aborted', 'AbortError');
      });

      await expect(
        selectPageContext({
          strategy: 'router',
          question: 'How is authentication implemented?',
          filePaths: ['src/auth.ts', 'src/index.ts'],
          links: [{ url: 'https://example.com/auth', anchorText: 'Auth Guide' }],
          llmChat,
          signal: controller.signal,
        })
      ).rejects.toThrow();

      expect(mocks.sendToOffscreen).not.toHaveBeenCalled();
    });

    it('skips semantic offscreen reranking when signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();

      const selection = await selectPageContext({
        strategy: 'semantic',
        question: 'How does caching work?',
        filePaths: ['src/cache.ts'],
        links: [{ url: 'https://example.com/cache', anchorText: 'Cache' }],
        llmChat: vi.fn(),
        signal: controller.signal,
      });

      expect(selection).toEqual({ files: [], links: [] });
      expect(mocks.sendToOffscreen).not.toHaveBeenCalled();
    });

    it('times out stalled selectRouter LLM calls after INTENT_LLM_TIMEOUT_MS and falls back to semantic', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mocks.sendToOffscreen.mockResolvedValue({ ok: true, scores: [2.5] });

      try {
        let passedSignal: AbortSignal | undefined;
        const hangingLlm = vi.fn((_sys: string, _hist: unknown[], _user: string, signal?: AbortSignal) => {
          passedSignal = signal;
          return new Promise<string>(() => {});
        });

        const promise = selectPageContext({
          strategy: 'router',
          question: 'How does billing work?',
          filePaths: ['src/billing.ts'],
          links: [],
          llmChat: hangingLlm,
          signal: new AbortController().signal,
        });

        await vi.advanceTimersByTimeAsync(INTENT_LLM_TIMEOUT_MS + 50);
        const selection = await promise;

        expect(passedSignal?.aborted).toBe(true);
        expect(selection.files).toEqual(['src/billing.ts']);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('tree fetcher pagination integrity and timeout signals (FILE-38-FILE-38-2, FILE-38-FILE-38-3)', () => {
    it('passes an AbortSignal timeout on GitHub and Azure tree fetches', async () => {
      const signals: Array<AbortSignal | null | undefined> = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal);
        const url = String(input);
        if (url.includes('/repos/octo/timeout-gh') && !url.includes('/git/trees/')) {
          return jsonResponse({ default_branch: 'main' });
        }
        if (url.includes('/git/trees/main')) {
          return jsonResponse({ tree: [{ path: 'README.md', type: 'blob' }] });
        }
        if (url.includes('dev.azure.com')) {
          return jsonResponse({ value: [{ path: '/src/app.ts', isFolder: false }] });
        }
        return jsonResponse({}, 404);
      }) as unknown as typeof fetch;

      const ghRef: RepoRef = { provider: 'github', owner: 'octo', repo: 'timeout-gh', label: 'octo/timeout-gh' };
      const azRef: RepoRef = { provider: 'azure', owner: 'org', project: 'proj', repo: 'timeout-az', label: 'org/proj/timeout-az' };

      const ghTree = await getRepoTree(ghRef);
      const azTree = await getRepoTree(azRef);

      expect(ghTree?.paths).toEqual(['README.md']);
      expect(azTree?.paths).toEqual(['src/app.ts']);
      expect(signals).toHaveLength(3);
      for (const sig of signals) expect(sig).toBeInstanceOf(AbortSignal);
    });

    it('rejects and does not cache GitLab tree on mid-pagination HTTP error', async () => {
      let page2Fails = true;
      const signals: Array<AbortSignal | null | undefined> = [];

      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal);
        const url = String(input);
        if (url.includes('page=1&')) {
          return jsonResponse(Array.from({ length: 100 }, (_, i) => ({ path: `p1/f${i}.ts`, type: 'blob' })));
        }
        if (url.includes('page=2&')) {
          if (page2Fails) return new Response('Server Error', { status: 500 });
          return jsonResponse([{ path: 'p2/last.ts', type: 'blob' }]);
        }
        return jsonResponse([], 200);
      }) as unknown as typeof fetch;

      const ref: RepoRef = { provider: 'gitlab', owner: 'gl', repo: 'mid-err', branch: 'main', label: 'gl/mid-err' };
      expect(await getRepoTree(ref)).toBeNull();

      // Must NOT have cached the partial page-1 tree — recovery succeeds on next call
      page2Fails = false;
      const recovered = await getRepoTree(ref);
      expect(recovered?.paths).toHaveLength(101);
      for (const sig of signals) expect(sig).toBeInstanceOf(AbortSignal);
    });

    it('supports GitLab repos beyond 30 pages and returns null when exceeding REPO_TREE_MAX_ENTRIES', async () => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const page = Number(new URL(url).searchParams.get('page') || 1);
        if (url.includes('gl%2Flarge-valid')) {
          if (page <= 32) {
            return jsonResponse(Array.from({ length: 100 }, (_, i) => ({ path: `p${page}/f${i}.ts`, type: 'blob' })));
          }
          return jsonResponse(Array.from({ length: 25 }, (_, i) => ({ path: `last/f${i}.ts`, type: 'blob' })));
        }
        // Always returns 100 items -> exceeds 8,000 entries
        return jsonResponse(Array.from({ length: 100 }, (_, i) => ({ path: `p${page}/f${i}.ts`, type: 'blob' })));
      }) as unknown as typeof fetch;

      const validRef: RepoRef = { provider: 'gitlab', owner: 'gl', repo: 'large-valid', branch: 'main', label: 'gl/large-valid' };
      const overflowRef: RepoRef = { provider: 'gitlab', owner: 'gl', repo: 'monorepo-overflow', branch: 'main', label: 'gl/monorepo-overflow' };

      const validTree = await getRepoTree(validRef);
      expect(validTree?.paths).toHaveLength(3225);

      const overflowTree = await getRepoTree(overflowRef);
      expect(overflowTree).toBeNull();
    });

    it('rejects Bitbucket trees on mid-pagination errors or page-cap overflow, and fetches >20 pages cleanly', async () => {
      const signals: Array<AbortSignal | null | undefined> = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal);
        const url = String(input);

        if (url.includes('/bb/mid-err/')) {
          if (!url.includes('cursor=')) {
            return jsonResponse({
              values: [{ path: 'a.ts', type: 'commit_file' }],
              next: 'https://api.bitbucket.org/2.0/repositories/bb/mid-err/src/main/?cursor=2',
            });
          }
          return new Response('Bad Gateway', { status: 502 });
        }

        if (url.includes('/bb/valid-25/')) {
          const m = url.match(/cursor=(\d+)/);
          const page = m ? Number(m[1]) : 1;
          return jsonResponse({
            values: Array.from({ length: 100 }, (_, i) => ({ path: `p${page}/f${i}.ts`, type: 'commit_file' })),
            next: page < 25 ? `https://api.bitbucket.org/2.0/repositories/bb/valid-25/src/main/?cursor=${page + 1}` : null,
          });
        }

        if (url.includes('/bb/page-cap/')) {
          const m = url.match(/cursor=(\d+)/);
          const page = m ? Number(m[1]) : 1;
          return jsonResponse({
            values: [{ path: `p${page}/only-one.ts`, type: 'commit_file' }],
            next: `https://api.bitbucket.org/2.0/repositories/bb/page-cap/src/main/?cursor=${page + 1}`,
          });
        }

        return jsonResponse({}, 404);
      }) as unknown as typeof fetch;

      const midErrRef: RepoRef = { provider: 'bitbucket', owner: 'bb', repo: 'mid-err', branch: 'main', label: 'bb/mid-err' };
      const valid25Ref: RepoRef = { provider: 'bitbucket', owner: 'bb', repo: 'valid-25', branch: 'main', label: 'bb/valid-25' };
      const capRef: RepoRef = { provider: 'bitbucket', owner: 'bb', repo: 'page-cap', branch: 'main', label: 'bb/page-cap' };

      expect(await getRepoTree(midErrRef)).toBeNull();
      const tree25 = await getRepoTree(valid25Ref);
      expect(tree25?.paths).toHaveLength(2500);
      expect(await getRepoTree(capRef)).toBeNull();
      for (const sig of signals) expect(sig).toBeInstanceOf(AbortSignal);
    });
  });

  describe('fetchLinkBlock pageContextCache pruning and cap (FILE-36-FILE-36-08)', () => {
    it('deletes expired cache entries and enforces PAGE_CONTEXT_CACHE_MAX cap on insert', async () => {
      const now = Date.now();
      pageContextCache.set('https://example.com/expired', {
        ctx: { title: 'Old', url: 'https://example.com/expired', markdown: 'stale' },
        ts: now - PAGE_CONTEXT_TTL_MS - 1000,
      });
      for (let i = 0; i < PAGE_CONTEXT_CACHE_MAX; i++) {
        pageContextCache.set(`https://example.com/live-${i}`, {
          ctx: { title: `Live ${i}`, url: `https://example.com/live-${i}`, markdown: 'fresh' },
          ts: now,
        });
      }

      mocks.scrapeUrl.mockResolvedValue({ title: 'Fresh Page', markdown: 'new content' });
      const res = await fetchLinkBlock('https://example.com/new-link', 'New Link', new AbortController().signal);

      expect(res?.source.title).toBe('Fresh Page');
      expect(pageContextCache.has('https://example.com/expired')).toBe(false);
      expect(pageContextCache.size).toBe(PAGE_CONTEXT_CACHE_MAX);
      expect(pageContextCache.has('https://example.com/new-link')).toBe(true);
    });
  });
});
