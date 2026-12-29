import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  chatWithTools: vi.fn(),
  scrapeUrl: vi.fn(),
  gatherWebSnippets: vi.fn(),
  fetchJson: vi.fn(),
}));

vi.mock('../../llm-client', () => ({
  chatWithTools: mocks.chatWithTools,
}));
vi.mock('../../deep-researcher', () => ({
  scrapeUrl: mocks.scrapeUrl,
  gatherWebSnippets: mocks.gatherWebSnippets,
}));
vi.mock('../../../lib/fetch-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/fetch-guard')>();
  return {
    ...actual,
    fetchJson: mocks.fetchJson,
  };
});

import { agenticDataGather } from '../agentic-data';

describe('agenticDataGather tool payload visibility and budget reporting (FILE-32-FILE32-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends retrieved tool payloads to the LLM across rounds while passing short summaries to onStatus', async () => {
    const snapshots: Array<Array<{ role: string; tool_call_id?: string; content: string }>> = [];
    const statuses: string[] = [];

    mocks.fetchJson.mockResolvedValue({
      ok: true,
      status: 200,
      json: { items: [{ id: 1, price: 499 }], nextPage: 'https://shop.example.com/api/items?page=2' },
    });
    mocks.scrapeUrl.mockResolvedValue({
      title: 'Listings Page',
      markdown: 'Listing A — $299 https://shop.example.com/item/a',
      wordCount: 6,
    });
    mocks.gatherWebSnippets.mockResolvedValue({
      context: '[W1] Shop Guide\nURL: https://shop.example.com/guide\nBest deals live at /api/items.',
      sources: [{ title: 'Shop Guide', url: 'https://shop.example.com/guide' }],
    });

    mocks.chatWithTools
      .mockImplementationOnce(async (msgs) => {
        snapshots.push(JSON.parse(JSON.stringify(msgs)));
        return {
          assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }, { id: 'c4' }] },
          toolCalls: [
            { id: 'c1', name: 'list_page_api_calls', args: {} },
            { id: 'c2', name: 'http_get', args: { url: 'https://shop.example.com/api/items?page=1' } },
            { id: 'c3', name: 'fetch_page', args: { url: 'https://shop.example.com/search?q=bike' } },
            { id: 'c4', name: 'search_web', args: { query: 'cheapest bikes' } },
          ],
          content: '',
        };
      })
      .mockImplementationOnce(async (msgs) => {
        snapshots.push(JSON.parse(JSON.stringify(msgs)));
        return { assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' };
      });

    const res = await agenticDataGather({
      question: 'Find cheapest bikes',
      observed: ['GET https://shop.example.com/api/items?page=1'],
      discovered: ['https://shop.example.com/api/categories.json'],
      host: 'shop.example.com',
      signal: new AbortController().signal,
      onStatus: s => { statuses.push(s); },
    });

    expect(res.blocks).toHaveLength(4);
    expect(snapshots).toHaveLength(2);

    const round2ToolMsgs = snapshots[1].filter(m => m.role === 'tool');
    expect(round2ToolMsgs).toHaveLength(4);
    expect(round2ToolMsgs[0].content).toContain('https://shop.example.com/api/items?page=1');
    expect(round2ToolMsgs[0].content).toContain('https://shop.example.com/api/categories.json');
    expect(round2ToolMsgs[1].content).toContain('"nextPage":"https://shop.example.com/api/items?page=2"');
    expect(round2ToolMsgs[2].content).toContain('Listing A — $299');
    expect(round2ToolMsgs[3].content).toContain('Best deals live at /api/items.');

    expect(statuses[0]).toBe('1 observed + 1 from source');
    expect(statuses[1]).toContain('fetched https://shop.example.com/api/items?page=1');
    expect(statuses[2]).toContain('read page https://shop.example.com/search?q=bike');
    expect(statuses[3]).toBe('web results added');
  });

  it('reports skipped: context budget full to the LLM when a fetched block overflows TOTAL_CTX_BUDGET', async () => {
    const bigPage = 'X'.repeat(16_000);
    mocks.scrapeUrl.mockResolvedValue({ title: 'Big Page', markdown: bigPage, wordCount: 1 });

    let round2Msgs: Array<{ role: string; tool_call_id?: string; content: string }> = [];
    mocks.chatWithTools
      .mockResolvedValueOnce({
        assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }] },
        toolCalls: [
          { id: 'p1', name: 'fetch_page', args: { url: 'https://a.example.com/1' } },
          { id: 'p2', name: 'fetch_page', args: { url: 'https://b.example.com/2' } },
          { id: 'p3', name: 'fetch_page', args: { url: 'https://c.example.com/3' } },
        ],
        content: '',
      })
      .mockImplementationOnce(async (msgs) => {
        round2Msgs = JSON.parse(JSON.stringify(msgs));
        return { assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' };
      });

    const res = await agenticDataGather({
      question: 'compare pages',
      observed: [],
      discovered: [],
      host: 'example.com',
      signal: new AbortController().signal,
    });

    // 2 * ~16k fits under 40,000 budget; 3rd (~48k total) must be dropped and reported
    expect(res.blocks).toHaveLength(2);
    const toolMsgs = round2Msgs.filter(m => m.role === 'tool');
    expect(toolMsgs).toHaveLength(3);
    expect(toolMsgs[0].content).toContain('PAGE https://a.example.com/1');
    expect(toolMsgs[1].content).toContain('PAGE https://b.example.com/2');
    expect(toolMsgs[2].content).toBe('skipped: context budget full');
  });
});
