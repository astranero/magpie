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
});
