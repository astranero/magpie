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
