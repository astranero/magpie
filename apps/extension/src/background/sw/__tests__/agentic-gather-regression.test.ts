import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  chatWithTools: vi.fn(),
  gatherWebSnippets: vi.fn(),
  isChatWebFallbackEnabled: vi.fn(),
  fetchRepoFileBlock: vi.fn(),
  fetchLinkBlock: vi.fn(),
}));

vi.mock('../../llm-client', () => ({
  chatWithTools: mocks.chatWithTools,
}));
vi.mock('../../deep-researcher', () => ({
  gatherWebSnippets: mocks.gatherWebSnippets,
}));
vi.mock('../media-utils', () => ({
  isChatWebFallbackEnabled: mocks.isChatWebFallbackEnabled,
}));
vi.mock('../repo-context', () => ({
  fetchRepoFileBlock: mocks.fetchRepoFileBlock,
  fetchLinkBlock: mocks.fetchLinkBlock,
}));

import { agenticGather } from '../agentic-gather';

describe('agenticGather tool content visibility and budget reporting (FILE-26-FILE-26-1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isChatWebFallbackEnabled.mockResolvedValue(false);
  });

  it('sends retrieved search_page / read_section / read_lines content to the LLM across rounds', async () => {
    const pageMarkdown = [
      '# CI Build Report',
      'Status: Failed',
      '## Logs',
      'line 1 info',
      'AssertionError: expected 200 to equal 500 at checkout.ts:42',
      'line 3 trace',
    ].join('\n');

    const roundSnapshots: Array<Array<{ role: string; tool_call_id?: string; content: string }>> = [];
    const statuses: string[] = [];

    mocks.chatWithTools
      .mockImplementationOnce(async (msgs) => {
        roundSnapshots.push(JSON.parse(JSON.stringify(msgs)));
        return {
          assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 't1' }] },
          toolCalls: [{ id: 't1', name: 'search_page', args: { query: 'AssertionError' } }],
          content: '',
        };
      })
      .mockImplementationOnce(async (msgs) => {
        roundSnapshots.push(JSON.parse(JSON.stringify(msgs)));
        return {
          assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 't2' }, { id: 't3' }] },
          toolCalls: [
            { id: 't2', name: 'read_section', args: { heading: 'Logs' } },
            { id: 't3', name: 'read_lines', args: { startLine: 4, count: 3 } },
          ],
          content: '',
        };
      })
      .mockImplementationOnce(async (msgs) => {
        roundSnapshots.push(JSON.parse(JSON.stringify(msgs)));
        return { assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' };
      });

    const result = await agenticGather({
      question: 'Why did CI fail?',
      repoRef: null,
      tree: null,
      linkRefs: [],
      pageMarkdown,
      signal: new AbortController().signal,
      onStatus: s => { statuses.push(s); },
    });

    expect(result.blocks).toHaveLength(3);
    expect(roundSnapshots).toHaveLength(3);

    // Round 2 sees actual search_page match lines instead of just "1 match(es) for..."
    const afterRound1Tool = roundSnapshots[1].find(m => m.role === 'tool' && m.tool_call_id === 't1');
    expect(afterRound1Tool?.content).toContain('AssertionError: expected 200 to equal 500 at checkout.ts:42');
    expect(afterRound1Tool?.content).toContain('--- line');

    // Round 3 sees actual read_section and read_lines content
    const sectionMsg = roundSnapshots[2].find(m => m.role === 'tool' && m.tool_call_id === 't2');
    const linesMsg = roundSnapshots[2].find(m => m.role === 'tool' && m.tool_call_id === 't3');
    expect(sectionMsg?.content).toContain('--- SECTION: Logs ---');
    expect(sectionMsg?.content).toContain('checkout.ts:42');
    expect(linesMsg?.content).toContain('--- LINES 4-6 ---');
    expect(linesMsg?.content).toContain('line 3 trace');

    // Status callback still receives concise summaries
    expect(statuses[0]).toBe('1 match(es) for "assertionerror"');
    expect(statuses[1]).toContain('read section "Logs"');
    expect(statuses[2]).toBe('read lines 4-6');
  });

  it('reports context budget full to the LLM when a page block exceeds remaining TOTAL_CTX_BUDGET', async () => {
    const bigLine = 'A'.repeat(300);
    const pageMarkdown = Array.from({ length: 200 }, (_, i) => `L${i + 1}: ${bigLine}`).join('\n');

    let round2Msgs: Array<{ role: string; tool_call_id?: string; content: string }> = [];
    mocks.chatWithTools
      .mockResolvedValueOnce({
        assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 'l1' }, { id: 'l2' }] },
        toolCalls: [
          { id: 'l1', name: 'read_lines', args: { startLine: 1, count: 100 } },
          { id: 'l2', name: 'read_lines', args: { startLine: 101, count: 100 } },
        ],
        content: '',
      })
      .mockImplementationOnce(async (msgs) => {
        round2Msgs = JSON.parse(JSON.stringify(msgs));
        return { assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' };
      });

    const result = await agenticGather({
      question: 'inspect full log',
      repoRef: null,
      tree: null,
      linkRefs: [],
      pageMarkdown,
      signal: new AbortController().signal,
    });

    // First 100 lines (~30.5k chars) fit under 40,000 budget; second 100 lines exceed it
    expect(result.blocks).toHaveLength(1);
    const toolMsgs = round2Msgs.filter(m => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[0].content).toContain('--- LINES 1-100 ---');
    expect(toolMsgs[1].content).toBe('context budget full');
  });
});

describe('agenticGather page tool validation, clamping, and O(N) heading indexing (FILE-26-FILE-26-2..4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isChatWebFallbackEnabled.mockResolvedValue(false);
  });

  it('FILE-26-FILE-26-2: rejects empty or whitespace heading and search query instead of matching unconditionally', async () => {
    const pageMarkdown = '# Intro\nHello world\n## Details\nImportant spec';
    let round2Msgs: Array<{ role: string; tool_call_id?: string; content: string }> = [];

    mocks.chatWithTools
      .mockResolvedValueOnce({
        assistantMessage: {
          role: 'assistant', content: null,
          tool_calls: [{ id: 'h1' }, { id: 'h2' }, { id: 'q1' }, { id: 'q2' }],
        },
        toolCalls: [
          { id: 'h1', name: 'read_section', args: { heading: '' } },
          { id: 'h2', name: 'read_section', args: { heading: '   ' } },
          { id: 'q1', name: 'search_page', args: { query: '' } },
          { id: 'q2', name: 'search_page', args: { query: '   \t  ' } },
        ],
        content: '',
      })
      .mockImplementationOnce(async (msgs) => {
        round2Msgs = JSON.parse(JSON.stringify(msgs));
        return { assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' };
      });

    const result = await agenticGather({
      question: 'check tools',
      repoRef: null,
      tree: null,
      linkRefs: [],
      pageMarkdown,
      signal: new AbortController().signal,
    });

    expect(result.blocks).toHaveLength(0);
    const toolMsgs = round2Msgs.filter(m => m.role === 'tool');
    expect(toolMsgs[0].content).toMatch(/heading is required/i);
    expect(toolMsgs[1].content).toMatch(/heading is required/i);
    expect(toolMsgs[2].content).toBe('query is required');
    expect(toolMsgs[3].content).toBe('query is required');
  });

  it('FILE-26-FILE-26-2: reports exact match count excluding truncation notice when search_page exceeds 10 matches', async () => {
    // Space matches 10 lines apart so context windows do not overlap
    const lines: string[] = [];
    for (let i = 0; i < 15; i++) {
      lines.push(`needle match #${i}`);
      for (let j = 0; j < 8; j++) lines.push(`filler ${i}-${j}`);
    }
    const statuses: string[] = [];

    mocks.chatWithTools
      .mockResolvedValueOnce({
        assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 's1' }] },
        toolCalls: [{ id: 's1', name: 'search_page', args: { query: 'needle' } }],
        content: '',
      })
      .mockResolvedValueOnce({ assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' });

    const result = await agenticGather({
      question: 'find needles',
      repoRef: null,
      tree: null,
      linkRefs: [],
      pageMarkdown: lines.join('\n'),
      signal: new AbortController().signal,
      onStatus: s => { statuses.push(s); },
    });

    expect(statuses[0]).toBe('10 match(es) for "needle"');
    expect(result.blocks[0]).toContain('… (more matches, refine your search)');
  });

  it('FILE-26-FILE-26-3: clamps negative and fractional count/startLine in read_lines without inverted ranges', async () => {
    const pageMarkdown = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join('\n');
    const statuses: string[] = [];

    mocks.chatWithTools
      .mockResolvedValueOnce({
        assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 'r1' }, { id: 'r2' }] },
        toolCalls: [
          { id: 'r1', name: 'read_lines', args: { startLine: 10, count: -5 } },
          { id: 'r2', name: 'read_lines', args: { startLine: -4, count: 2.9 } },
        ],
        content: '',
      })
      .mockResolvedValueOnce({ assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' });

    const result = await agenticGather({
      question: 'read lines edge',
      repoRef: null,
      tree: null,
      linkRefs: [],
      pageMarkdown,
      signal: new AbortController().signal,
      onStatus: s => { statuses.push(s); },
    });

    expect(statuses[0]).toBe('read lines 10-10');
    expect(result.blocks[0]).toContain('Line 10');
    expect(statuses[1]).toBe('read lines 1-2');
    expect(result.blocks[1]).toContain('Line 1');
    expect(result.blocks[1]).toContain('Line 2');
  });

  it('FILE-26-FILE-26-4: indexes large multi-heading pages in O(N) with exact section line numbers', async () => {
    const sections = Array.from({ length: 400 }, (_, i) => `## Section ${i + 1}\nBody for section ${i + 1}\nExtra line`);
    const pageMarkdown = sections.join('\n');

    mocks.chatWithTools
      .mockResolvedValueOnce({
        assistantMessage: { role: 'assistant', content: null, tool_calls: [{ id: 'sec' }] },
        toolCalls: [{ id: 'sec', name: 'read_section', args: { heading: 'Section 400' } }],
        content: '',
      })
      .mockResolvedValueOnce({ assistantMessage: { role: 'assistant', content: 'done' }, toolCalls: [], content: 'done' });

    const result = await agenticGather({
      question: 'read final section',
      repoRef: null,
      tree: null,
      linkRefs: [],
      pageMarkdown,
      signal: new AbortController().signal,
    });

    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0]).toContain('## Section 400');
    expect(result.blocks[0]).toContain('Body for section 400');
    expect(result.blocks[0]).not.toContain('Section 399');
  });
});
