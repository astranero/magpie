import { describe, it, expect, vi, beforeEach } from 'vitest';

const listDocumentsMock = vi.fn();
const getChatHistoryMock = vi.fn();
const getProjectMock = vi.fn();
const searchSessionChunksMock = vi.fn();
const gatherWebSnippetsMock = vi.fn();
const wikipediaSearchMock = vi.fn();
const wikipediaPageSummaryMock = vi.fn();
const agenticDataGatherMock = vi.fn();
const getObservedApiCallsMock = vi.fn();
const discoverPageEndpointsMock = vi.fn();
const resolveQuestionIntentMock = vi.fn();
const isQuestionAboutPageMock = vi.fn();
const expandQueryMock = vi.fn();

vi.mock('../../lib/db', () => ({
  listDocuments: (...a: unknown[]) => listDocumentsMock(...a),
  getChatHistory: (...a: unknown[]) => getChatHistoryMock(...a),
  getProject: (...a: unknown[]) => getProjectMock(...a),
  isPrimaryCapture: () => true,
}));

vi.mock('../../lib/vector-store', () => ({
  searchSessionChunks: (...a: unknown[]) => searchSessionChunksMock(...a),
  isConfidentMatch: (chunks: any[]) => chunks.length > 0,
}));

vi.mock('../../lib/free-apis', () => ({
  wikipediaSearch: (...a: unknown[]) => wikipediaSearchMock(...a),
  wikipediaPageSummary: (...a: unknown[]) => wikipediaPageSummaryMock(...a),
}));

vi.mock('../deep-researcher', () => ({
  gatherWebSnippets: (...a: unknown[]) => gatherWebSnippetsMock(...a),
}));

vi.mock('../sw/agentic-data', () => ({
  getObservedApiCalls: (...a: unknown[]) => getObservedApiCallsMock(...a),
  discoverPageEndpoints: (...a: unknown[]) => discoverPageEndpointsMock(...a),
  agenticDataGather: (...a: unknown[]) => agenticDataGatherMock(...a),
}));

vi.mock('../sw/chat-prompts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../sw/chat-prompts')>();
  return {
    ...actual,
    resolveQuestionIntent: (...a: unknown[]) => resolveQuestionIntentMock(...a),
    isQuestionAboutPage: (...a: unknown[]) => isQuestionAboutPageMock(...a),
    expandQuery: (...a: unknown[]) => expandQueryMock(...a),
  };
});

vi.mock('../sw/page-enrichment', () => ({
  appendPageContextAndEnrichment: vi.fn(async () => '\n--- PAGE ---\n'),
}));

import { buildChatRequest } from '../sw/chat-request';

function installChromeStorage(data: Record<string, unknown>, tabsQuerySpy = vi.fn(async () => [{ id: 1 }])) {
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: vi.fn(async (keys: string[] | string) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (k in data) out[k] = data[k];
          }
          return out;
        }),
      },
    },
    tabs: {
      query: tabsQuerySpy,
    },
  };
  return tabsQuerySpy;
}

describe('chat-request regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listDocumentsMock.mockResolvedValue([
      { id: 'doc-1', title: 'Acme Q4 Report', enabled: true },
    ]);
    getChatHistoryMock.mockResolvedValue([]);
    getProjectMock.mockResolvedValue({ id: 'proj-1', title: 'Work' });
    resolveQuestionIntentMock.mockImplementation(async (p: string) => p);
    isQuestionAboutPageMock.mockResolvedValue(false);
    expandQueryMock.mockResolvedValue([]);
    searchSessionChunksMock.mockResolvedValue([
      { id: 'c1', docId: 'doc-1', anchorId: 'd1.s0.p0', text: 'Jane Doe is the CEO of Acme Corp.', rerankScore: 4.2 },
    ]);
    gatherWebSnippetsMock.mockResolvedValue({ context: '[W1] Web result', sources: [{ title: 'Web', url: 'https://example.com' }] });
    wikipediaSearchMock.mockResolvedValue([]);
    getObservedApiCallsMock.mockResolvedValue([]);
    discoverPageEndpointsMock.mockResolvedValue({ candidates: [], host: 'example.com' });
    agenticDataGatherMock.mockResolvedValue({
      blocks: ['[API] price: 100'],
      sources: [{ title: 'API', url: 'https://api.example.com/items' }],
    });
  });

  it('XC-19-01: blocks /data web-data agent by default when webDataAgentEnabled is unset or false', async () => {
    const tabsQuerySpy = installChromeStorage({ chatWebFallback: true });

    const res = await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: '/data cheapest bikes on nettimoto',
      signal: new AbortController().signal,
    });

    expect(agenticDataGatherMock).not.toHaveBeenCalled();
    expect(gatherWebSnippetsMock).not.toHaveBeenCalled();
    expect(tabsQuerySpy).not.toHaveBeenCalled();
    expect(res.branch).toBe('general');
    expect(res.systemPrompt).toMatch(/disabled in Settings/i);
    expect(res.systemPrompt).toMatch(/Settings → Answering/);
  });

  it('XC-19-01: runs /data web-data agent when webDataAgentEnabled is explicitly true', async () => {
    installChromeStorage({ webDataAgentEnabled: true, chatWebFallback: true });

    const res = await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: '/data cheapest bikes on nettimoto',
      signal: new AbortController().signal,
    });

    expect(agenticDataGatherMock).toHaveBeenCalledTimes(1);
    expect(res.branch).toBe('web');
    expect(res.systemPrompt).toContain('[API] price: 100');
  });

  it('FILE02-01: sourceMode === "sources" never bypasses workspace retrieval for general-knowledge regex matches', async () => {
    installChromeStorage({ chatWebFallback: true });

    const res = await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'who is the CEO of Acme?',
      signal: new AbortController().signal,
      sourceMode: 'sources',
    });

    expect(gatherWebSnippetsMock).not.toHaveBeenCalled();
    expect(wikipediaSearchMock).not.toHaveBeenCalled();
    expect(searchSessionChunksMock).toHaveBeenCalled();
    expect(res.grounded).toBe(true);
    expect(res.branch).toBe('citation');
    expect(res.systemPrompt).toContain('Jane Doe is the CEO of Acme Corp.');
  });

  it('FILE02-01: sourceMode === "sources" stays workspace-only for definitions and location-dependent queries even when workspace is empty', async () => {
    installChromeStorage({ chatWebFallback: true });
    listDocumentsMock.mockResolvedValue([]);
    searchSessionChunksMock.mockResolvedValue([]);

    const res = await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'what is the definition of quorum?',
      signal: new AbortController().signal,
      sourceMode: 'sources',
    });

    expect(gatherWebSnippetsMock).not.toHaveBeenCalled();
    expect(wikipediaSearchMock).not.toHaveBeenCalled();
    expect(res.grounded).toBe(true);
    expect(res.systemPrompt).toContain('no documents were found in their research workspace');
  });

  it('FILE02-01: sourceMode === "auto" still routes general-knowledge questions to handleGeneralKnowledgeBranch', async () => {
    installChromeStorage({ chatWebFallback: true });

    const res = await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'who is the CEO of Acme?',
      signal: new AbortController().signal,
      sourceMode: 'auto',
    });

    expect(gatherWebSnippetsMock).toHaveBeenCalledTimes(1);
    expect(searchSessionChunksMock).not.toHaveBeenCalled();
    expect(res.branch).toBe('web');
  });

  it('FILE02-02: sourceMode === "web" is not hijacked by pageContext, skips workspace RAG, and searches even with chatWebFallback=false', async () => {
    installChromeStorage({ chatWebFallback: false });
    isQuestionAboutPageMock.mockResolvedValue(true);
    const statuses: string[] = [];

    const res = await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'latest pricing benchmarks for GPUs',
      signal: new AbortController().signal,
      sourceMode: 'web',
      pageContext: { title: 'Some Open Page', url: 'https://example.com/p', markdown: '# Page\ncontent' },
      onStatus: (s) => { statuses.push(s); },
    });

    expect(isQuestionAboutPageMock).not.toHaveBeenCalled();
    expect(searchSessionChunksMock).not.toHaveBeenCalled();
    expect(statuses).not.toContain('Searching your sources…');
    expect(statuses).not.toContain('chat.searchingSources');
    expect(gatherWebSnippetsMock).toHaveBeenCalledTimes(1);
    expect(res.branch).toBe('web');
  });

  it('FILE02-02: sourceMode === "auto" with explicit web_search intent skips workspace retrieval', async () => {
    installChromeStorage({ chatWebFallback: true });
    const statuses: string[] = [];

    const res = await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'search the web for TypeScript 5.8 release notes',
      signal: new AbortController().signal,
      sourceMode: 'auto',
      onStatus: (s) => { statuses.push(s); },
    });

    expect(searchSessionChunksMock).not.toHaveBeenCalled();
    expect(statuses).not.toContain('Searching your sources…');
    expect(statuses).not.toContain('chat.searchingSources');
    expect(gatherWebSnippetsMock).toHaveBeenCalledTimes(1);
    expect(res.branch).toBe('web');
  });

  it('FILE02-03: aborted /data turn propagates AbortError without running fallback web search', async () => {
    installChromeStorage({ webDataAgentEnabled: true, chatWebFallback: true });
    const controller = new AbortController();
    agenticDataGatherMock.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });

    await expect(buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: '/data cheapest bikes',
      signal: controller.signal,
    })).rejects.toThrow(/Aborted/);

    expect(gatherWebSnippetsMock).not.toHaveBeenCalled();
  });

  it('FILE02-03: aborted /data fallback gatherWebSnippets propagates AbortError instead of resolving fallback prompt', async () => {
    installChromeStorage({ webDataAgentEnabled: true, chatWebFallback: true });
    const controller = new AbortController();
    agenticDataGatherMock.mockResolvedValue({ blocks: [], sources: [] });
    gatherWebSnippetsMock.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });

    await expect(buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: '/data cheapest bikes',
      signal: controller.signal,
    })).rejects.toThrow(/Aborted/);
  });

  it('FILE02-04: aborting during expandQuery or variant retrieval propagates AbortError and stops further searches', async () => {
    installChromeStorage({ chatWebFallback: true });
    const controller = new AbortController();
    listDocumentsMock.mockResolvedValue([
      { id: 'doc-1', title: 'Doc 1', enabled: true },
      { id: 'doc-2', title: 'Doc 2', enabled: true },
    ]);
    // Return < 5 chunks so expandSparseChunks triggers
    searchSessionChunksMock.mockResolvedValueOnce([
      { id: 'c1', docId: 'doc-1', anchorId: 'd1.s0.p0', text: 'Sparse hit', rerankScore: 3.0 },
    ]);
    expandQueryMock.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });

    await expect(buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'detailed architecture tradeoffs in workspace',
      signal: controller.signal,
      sourceMode: 'sources',
    })).rejects.toThrow(/Aborted/);

    // Only the initial search ran; coverMissingWorkspaceDocs did not run after abort
    expect(searchSessionChunksMock).toHaveBeenCalledTimes(1);
  });

  it('FILE02-05: coverMissingWorkspaceDocs uses a single bounded search capped at 12 uncovered docs instead of N sequential calls', async () => {
    installChromeStorage({ chatWebFallback: false });
    const docs = Array.from({ length: 25 }, (_, i) => ({
      id: `doc-${i + 1}`,
      title: `Report ${i + 1}`,
      enabled: true,
    }));
    listDocumentsMock.mockResolvedValue(docs);
    // Initial search returns >= 5 chunks all from doc-1 (skips expandSparseChunks, leaves 24 uncovered docs)
    searchSessionChunksMock
      .mockResolvedValueOnce(
        Array.from({ length: 6 }, (_, i) => ({
          id: `c-${i}`, docId: 'doc-1', anchorId: `d1.s0.p${i}`, text: `Match ${i}`, rerankScore: 4.0,
        }))
      )
      .mockResolvedValueOnce([
        { id: 'extra-1', docId: 'doc-2', anchorId: 'd2.s0.p0', text: 'Second doc fact', rerankScore: 3.8 },
      ]);

    await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'summarize workspace reports',
      signal: new AbortController().signal,
      sourceMode: 'sources',
    });

    // 1 initial search + 1 bounded missing-docs search (NOT 1 + 24 = 25)
    expect(searchSessionChunksMock).toHaveBeenCalledTimes(2);
    const missingDocsArg = searchSessionChunksMock.mock.calls[1][3] as string[];
    expect(missingDocsArg).toHaveLength(12);
    expect(missingDocsArg).not.toContain('doc-1');
  });

  it('FILE02-06: aborted gatherWebSnippets in handleGeneralKnowledgeBranch propagates AbortError without calling Wikipedia', async () => {
    installChromeStorage({ chatWebFallback: true });
    const controller = new AbortController();
    gatherWebSnippetsMock.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    });

    await expect(buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'who is the CEO of Acme?',
      signal: controller.signal,
      sourceMode: 'auto',
    })).rejects.toThrow(/Aborted/);

    expect(wikipediaSearchMock).not.toHaveBeenCalled();
  });

  it('XC-12-04: emits i18n chat.* keys for source search, web search, and answer writing statuses', async () => {
    installChromeStorage({ chatWebFallback: true });

    const sourceStatuses: string[] = [];
    await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'Summarize the Q4 report',
      signal: new AbortController().signal,
      sourceMode: 'sources',
      onStatus: (s) => sourceStatuses.push(s),
    });
    expect(sourceStatuses).toContain('chat.searchingSources');
    expect(sourceStatuses).toContain('chat.writingAnswer');

    const webStatuses: string[] = [];
    await buildChatRequest({
      chatId: 'c1',
      projectId: 'proj-1',
      prompt: 'latest pricing benchmarks for GPUs',
      signal: new AbortController().signal,
      sourceMode: 'web',
      onStatus: (s) => webStatuses.push(s),
    });
    expect(webStatuses).toContain('chat.searchingWeb');
    expect(webStatuses).toContain('chat.writingAnswer');
  });
});
