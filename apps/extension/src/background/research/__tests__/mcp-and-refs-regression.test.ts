import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMcpServers: vi.fn(),
  listTools: vi.fn(),
  callTool: vi.fn(),
  indexResearchDoc: vi.fn(),
}));

vi.mock('../../../lib/offscreen-client', () => ({
  sendToOffscreen: vi.fn(async () => ({ ok: false })),
}));
vi.mock('../../../lib/research-store', () => ({
  getPage: vi.fn(async () => null),
  savePage: vi.fn(async () => {}),
}));
vi.mock('../../../lib/quality-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/quality-gate')>();
  return {
    ...actual,
    checkContentQuality: vi.fn(() => ({ pass: true })),
  };
});
vi.mock('../../../lib/mcp-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/mcp-client')>();
  class MockMcpConnection {
    listTools = mocks.listTools;
    callTool = mocks.callTool;
  }
  return {
    ...actual,
    getMcpServers: mocks.getMcpServers,
    McpConnection: MockMcpConnection,
  };
});
vi.mock('../academic-api', () => ({
  fetchArxivFullText: vi.fn(async () => null),
}));
vi.mock('../indexing', () => ({
  indexResearchDoc: mocks.indexResearchDoc,
}));
vi.mock('../web-gathering', () => ({
  scrapeUrl: vi.fn(async () => null),
}));

import { buildMcpResultUrl, runMcpAgent } from '../mcp-and-refs';
import { canonicalSourceKey, dedupeSourceRecords } from '../sources';

describe('MCP per-tool / per-run URL uniqueness (FILE-55-FILE-55-2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives distinct URLs and canonical keys to two tools on the same MCP server', async () => {
    mocks.getMcpServers.mockResolvedValue([
      { id: 'srv-1', name: 'DocsMCP', url: 'https://mcp.example.com/sse?token=secret', enabled: true },
    ]);
    mocks.listTools.mockResolvedValue([
      {
        name: 'search_docs',
        description: 'Search documentation',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
      {
        name: 'find_examples',
        description: 'Search code examples',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
    ]);
    mocks.callTool
      .mockResolvedValueOnce('Tool one returned rich documentation text about architecture and performance.')
      .mockResolvedValueOnce('Tool two returned code examples demonstrating pagination and caching patterns.');

    let seq = 0;
    const seenUrls = new Set<string>();
    mocks.indexResearchDoc.mockImplementation(async (_proj: string, _title: string, url: string) => {
      // Simulate saveDocument URL deduplication behavior
      if (seenUrls.has(url)) return 'DUPLICATE-COLLISION';
      seenUrls.add(url);
      return `doc-${++seq}`;
    });

    const outcome = await runMcpAgent('proj-1', 'WebSockets scaling', vi.fn());

    expect(outcome.docIds).toEqual(['doc-1', 'doc-2']);
    expect(outcome.sources).toHaveLength(2);
    const [u1, u2] = outcome.sources.map(s => s.url);
    expect(u1).not.toBe(u2);
    expect(u1).not.toBe('https://mcp.example.com/sse?token=secret');
    expect(u1).not.toContain('token=secret');
    expect(u2).not.toContain('token=secret');
    expect(u1).toContain('/tool/search_docs/');
    expect(u2).toContain('/tool/find_examples/');
    expect(canonicalSourceKey(u1)).not.toBe(canonicalSourceKey(u2));
    expect(dedupeSourceRecords(outcome.sources)).toHaveLength(2);
  });

  it('produces distinct URLs across separate research runs on the same server and tool', () => {
    const run1 = buildMcpResultUrl('https://mcp.example.com/mcp', 'search_docs', 'Rust async');
    const run2 = buildMcpResultUrl('https://mcp.example.com/mcp', 'search_docs', 'Rust async');
    const run3 = buildMcpResultUrl('https://mcp.example.com/mcp', 'search_docs', 'Go concurrency');

    expect(new Set([run1, run2, run3]).size).toBe(3);
    expect(new Set([run1, run2, run3].map(canonicalSourceKey)).size).toBe(3);
  });

  it('propagates AbortError from queryMcpServer instead of logging unreachable (FILE-55-FILE-55-3)', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('Cancelled MCP run'), { name: 'AbortError' });
    mocks.getMcpServers.mockResolvedValue([
      { id: 'srv-1', name: 'DocsMCP', url: 'https://mcp.example.com/mcp', enabled: true },
    ]);
    mocks.listTools.mockResolvedValue([
      {
        name: 'search_docs',
        description: 'Search docs',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
      {
        name: 'find_examples',
        description: 'Search examples',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      },
    ]);
    mocks.callTool.mockImplementationOnce(async () => {
      ac.abort(abortErr);
      return 'Rich documentation text returned before cancellation was checked.';
    });

    const progress: string[] = [];
    await expect(
      runMcpAgent('proj-1', 'abort mcp', s => progress.push(s), ac.signal)
    ).rejects.toThrow('Cancelled MCP run');

    expect(progress.some(p => p.includes('unreachable'))).toBe(false);
    expect(mocks.callTool).toHaveBeenCalledTimes(1);
  });
});
