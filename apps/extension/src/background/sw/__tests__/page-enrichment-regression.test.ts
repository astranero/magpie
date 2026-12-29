import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  chatWithCustom: vi.fn(),
  gatherWebSnippets: vi.fn(),
  getRepoTree: vi.fn(),
  getPageContextStrategy: vi.fn(),
  selectPageContext: vi.fn(),
  fetchRepoFileBlock: vi.fn(),
  fetchLinkBlock: vi.fn(),
  agenticGather: vi.fn(),
}));

vi.mock('../../llm-client', () => ({
  chatWithCustom: mocks.chatWithCustom,
}));

vi.mock('../../deep-researcher', () => ({
  gatherWebSnippets: mocks.gatherWebSnippets,
  isJunkUrl: () => false,
}));

vi.mock('../repo-context', () => ({
  getRepoTree: mocks.getRepoTree,
  getPageContextStrategy: mocks.getPageContextStrategy,
  selectPageContext: mocks.selectPageContext,
  fetchRepoFileBlock: mocks.fetchRepoFileBlock,
  fetchLinkBlock: mocks.fetchLinkBlock,
}));

vi.mock('../agentic-gather', () => ({
  agenticGather: mocks.agenticGather,
}));

import { appendPageContextAndEnrichment } from '../page-enrichment';

describe('page-enrichment regression guards', () => {
  const g = globalThis as Record<string, unknown>;
  const originalChrome = g.chrome;

  beforeEach(() => {
    vi.clearAllMocks();
    g.chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
        },
      },
    };
    mocks.getRepoTree.mockResolvedValue(null);
    mocks.gatherWebSnippets.mockResolvedValue({ context: '', sources: [] });
  });

  afterEach(() => {
    g.chrome = originalChrome;
  });

  describe('AbortError propagation and fetch cancellation (FILE-61-FILE-61-001)', () => {
    it('rethrows abort from agenticGather without falling back to semantic or same-site search', async () => {
      const controller = new AbortController();
      mocks.getPageContextStrategy.mockResolvedValue('agentic');
      mocks.agenticGather.mockImplementation(async () => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      });

      await expect(
        appendPageContextAndEnrichment({
          pageContext: {
            title: 'Docs Page',
            url: 'https://docs.example.com/guide',
            markdown: '# Guide\nSee [Pricing](https://docs.example.com/pricing) for details.',
          },
          effectiveQuery: 'What does the pricing tier include?',
          signal: controller.signal,
          chatWebFallback: true,
        })
      ).rejects.toThrow();

      expect(mocks.selectPageContext).not.toHaveBeenCalled();
      expect(mocks.fetchLinkBlock).not.toHaveBeenCalled();
      expect(mocks.gatherWebSnippets).not.toHaveBeenCalled();
    });

    it('rethrows abort from router strategy without fetching links or running same-site fallback', async () => {
      const controller = new AbortController();
      mocks.getPageContextStrategy.mockResolvedValue('router');
      mocks.selectPageContext.mockImplementation(async () => {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      });

      await expect(
        appendPageContextAndEnrichment({
          pageContext: {
            title: 'Docs Page',
            url: 'https://docs.example.com/guide',
            markdown: '# Guide\nSee [API](https://docs.example.com/api).',
          },
          effectiveQuery: 'How does authentication work?',
          signal: controller.signal,
          chatWebFallback: true,
        })
      ).rejects.toThrow();

      expect(mocks.fetchLinkBlock).not.toHaveBeenCalled();
      expect(mocks.gatherWebSnippets).not.toHaveBeenCalled();
    });

    it('forwards caller abort signal into fetchLinkBlock and aborts before same-site fallback', async () => {
      const controller = new AbortController();
      let capturedSignal: AbortSignal | undefined;

      mocks.getPageContextStrategy.mockResolvedValue('semantic');
      mocks.selectPageContext.mockResolvedValue({
        files: [],
        links: [{ url: 'https://docs.example.com/api', title: 'API' }],
      });
      mocks.fetchLinkBlock.mockImplementation(async (_url: string, _title: string, sig: AbortSignal) => {
        capturedSignal = sig;
        controller.abort();
        return null;
      });

      await expect(
        appendPageContextAndEnrichment({
          pageContext: {
            title: 'Docs Page',
            url: 'https://docs.example.com/guide',
            markdown: '# Guide\nSee [API](https://docs.example.com/api).',
          },
          effectiveQuery: 'How does the API authenticate?',
          signal: controller.signal,
          chatWebFallback: true,
        })
      ).rejects.toThrow();

      expect(capturedSignal?.aborted).toBe(true);
      expect(mocks.gatherWebSnippets).not.toHaveBeenCalled();
    });
  });

  describe('same-site web fallback gating on gathered blocks (FILE-61-FILE-61-002)', () => {
    it('skips same-site web search when agenticGather extracted current-page blocks with empty sources', async () => {
      mocks.getPageContextStrategy.mockResolvedValue('agentic');
      mocks.agenticGather.mockResolvedValue({
        blocks: ['\n\n--- SECTION: Architecture ---\nMagpie uses IndexedDB.\n--- END SECTION ---\n'],
        sources: [],
      });
      mocks.gatherWebSnippets.mockResolvedValue({
        context: '[W1] Elsewhere on site',
        sources: [{ title: 'Other', url: 'https://docs.example.com/other' }],
      });

      const extra = await appendPageContextAndEnrichment({
        pageContext: {
          title: 'Long Architecture Doc',
          url: 'https://docs.example.com/arch',
          markdown: '# Intro\n' + 'x'.repeat(5000) + '\n## Architecture\nMagpie uses IndexedDB.',
        },
        effectiveQuery: 'Which database does architecture use?',
        signal: new AbortController().signal,
        chatWebFallback: true,
      });

      expect(mocks.gatherWebSnippets).not.toHaveBeenCalled();
      expect(extra).toContain('SECTION: Architecture');
      expect(extra).not.toContain("The current page didn't cover this.");
    });

    it('runs same-site web fallback when enrichment gathered neither blocks nor sources', async () => {
      mocks.getPageContextStrategy.mockResolvedValue('agentic');
      mocks.agenticGather.mockResolvedValue({ blocks: [], sources: [] });
      mocks.gatherWebSnippets.mockResolvedValue({
        context: '[W1] Pricing page explains tiers.',
        sources: [{ title: 'Pricing', url: 'https://docs.example.com/pricing' }],
      });

      const extra = await appendPageContextAndEnrichment({
        pageContext: {
          title: 'Overview',
          url: 'https://docs.example.com/overview',
          markdown: '# Overview\nGeneral intro text.',
        },
        effectiveQuery: 'What are the enterprise pricing tiers?',
        signal: new AbortController().signal,
        chatWebFallback: true,
      });

      expect(mocks.gatherWebSnippets).toHaveBeenCalledTimes(1);
      expect(extra).toContain('ELSEWHERE ON docs.example.com');
    });

    it('emits chat.readingPage i18n key via onStatus instead of hardcoded English (XC-12-04)', async () => {
      mocks.getPageContextStrategy.mockResolvedValue('semantic');
      mocks.selectPageContext.mockResolvedValue({ files: [], links: [] });
      const statuses: string[] = [];

      await appendPageContextAndEnrichment({
        pageContext: {
          title: 'Overview',
          url: 'https://docs.example.com/overview',
          markdown: '# Overview\nGeneral intro text.',
        },
        effectiveQuery: 'What is on this page?',
        signal: new AbortController().signal,
        chatWebFallback: false,
        onStatus: (s) => statuses.push(s),
      });

      expect(statuses[0]).toBe('chat.readingPage');
      expect(statuses).not.toContain('Reading the page…');
    });
  });
});
