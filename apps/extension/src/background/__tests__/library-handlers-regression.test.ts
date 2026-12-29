import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const listDocuments = vi.fn();
const getChunksForDocs = vi.fn();
const getProject = vi.fn();
const linkDocumentToProject = vi.fn();
const searchLibrary = vi.fn();
const resetSessionIndex = vi.fn();
const buildDocMeta = vi.fn();
const scoreDocsByMetadata = vi.fn();
const rrfFuse = vi.fn();

vi.mock('../../lib/db', () => ({
  listDocuments: (...a: unknown[]) => listDocuments(...a),
  getChunksForDocs: (...a: unknown[]) => getChunksForDocs(...a),
  getProject: (...a: unknown[]) => getProject(...a),
  linkDocumentToProject: (...a: unknown[]) => linkDocumentToProject(...a),
}));
vi.mock('../../lib/vector-store', () => ({
  searchLibrary: (...a: unknown[]) => searchLibrary(...a),
  resetSessionIndex: (...a: unknown[]) => resetSessionIndex(...a),
}));
vi.mock('../../lib/doc-meta-index', () => ({
  buildDocMeta: (...a: unknown[]) => buildDocMeta(...a),
  scoreDocsByMetadata: (...a: unknown[]) => scoreDocsByMetadata(...a),
  rrfFuse: (...a: unknown[]) => rrfFuse(...a),
}));

const { handleRecallDocs, handleSearchLibrary } = await import('../library-handlers');

const DOCS = [
  { id: 'doc-1', title: 'Distributed Consensus Notes', url: '', capturedAt: '2026-01-01', wordCount: 200, content: 'Raft consensus' },
  { id: 'doc-2', title: 'Already Linked Doc', url: '', capturedAt: '2026-01-02', wordCount: 150, content: 'Paxos' },
];

describe('handleRecallDocs reliability regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listDocuments.mockResolvedValue(DOCS);
    getChunksForDocs.mockResolvedValue([]);
    getProject.mockResolvedValue({ id: 'proj-1', documentIds: ['doc-2'] });
    linkDocumentToProject.mockResolvedValue(undefined);
    buildDocMeta.mockImplementation((d: { id: string }) => ({ docId: d.id }));
    scoreDocsByMetadata.mockReturnValue([{ docId: 'doc-1' }, { docId: 'doc-2' }]);
    rrfFuse.mockImplementation((lists: string[][]) => Array.from(new Set(lists.flat())));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('degrades gracefully to metadata hits when searchLibrary rejects', async () => {
    searchLibrary.mockRejectedValue(new Error('embedder crashed'));

    const res = await handleRecallDocs({ query: 'consensus', projectId: 'proj-1' }) as {
      linked: Array<{ id: string; title: string; snippet: string }>;
      considered: number;
    };

    expect(res.linked).toEqual([{ id: 'doc-1', title: 'Distributed Consensus Notes', snippet: '' }]);
    expect(res.considered).toBe(2);
    expect(linkDocumentToProject).toHaveBeenCalledWith('proj-1', 'doc-1');
    expect(resetSessionIndex).toHaveBeenCalledWith('proj-1');
  });

  it('does not hang when searchLibrary stalls indefinitely — returns metadata hits after timeout', async () => {
    vi.useFakeTimers();
    searchLibrary.mockReturnValue(new Promise(() => { /* intentionally unsettled */ }));

    const pending = handleRecallDocs({ query: 'consensus', projectId: 'proj-1' }) as Promise<{
      linked: Array<{ id: string; title: string; snippet: string }>;
      considered: number;
    }>;

    await vi.advanceTimersByTimeAsync(6001);
    const res = await pending;

    expect(res.linked).toEqual([{ id: 'doc-1', title: 'Distributed Consensus Notes', snippet: '' }]);
    expect(linkDocumentToProject).toHaveBeenCalledTimes(1);
    expect(resetSessionIndex).toHaveBeenCalledWith('proj-1');
  });

  it('fuses semantic hits with metadata hits when searchLibrary succeeds', async () => {
    searchLibrary.mockResolvedValue([{ docId: 'doc-1', anchorId: 'a1', snippet: 'Raft leader election' }]);

    const res = await handleRecallDocs({ query: 'consensus', projectId: 'proj-1' }) as {
      linked: Array<{ id: string; title: string; snippet: string }>;
      considered: number;
    };

    expect(res.linked).toEqual([{ id: 'doc-1', title: 'Distributed Consensus Notes', snippet: 'Raft leader election' }]);
    expect(res.considered).toBe(3);
  });

  it('FILE-57-4: returns empty result without linking when target project does not exist', async () => {
    getProject.mockResolvedValue(undefined);
    searchLibrary.mockResolvedValue([{ docId: 'doc-1', anchorId: 'a1', snippet: 'Raft' }]);

    const res = await handleRecallDocs({ query: 'consensus', projectId: 'missing-proj' }) as {
      linked: unknown[];
      considered: number;
    };

    expect(res).toEqual({ linked: [], considered: 0 });
    expect(searchLibrary).not.toHaveBeenCalled();
    expect(linkDocumentToProject).not.toHaveBeenCalled();
    expect(resetSessionIndex).not.toHaveBeenCalled();
  });

  it('FILE-57-4: skips stale deleted docIds returned by searchLibrary instead of linking Untitled ghosts', async () => {
    searchLibrary.mockResolvedValue([
      { docId: 'ghost-deleted', anchorId: 'g1', snippet: 'stale hit' },
      { docId: 'doc-1', anchorId: 'a1', snippet: 'Raft leader election' },
    ]);

    const res = await handleRecallDocs({ query: 'consensus', projectId: 'proj-1' }) as {
      linked: Array<{ id: string; title: string; snippet: string }>;
      considered: number;
    };

    expect(res.linked).toEqual([{ id: 'doc-1', title: 'Distributed Consensus Notes', snippet: 'Raft leader election' }]);
    expect(linkDocumentToProject).toHaveBeenCalledTimes(1);
    expect(linkDocumentToProject).toHaveBeenCalledWith('proj-1', 'doc-1');
  });
});

describe('handleSearchLibrary regressions (FILE-57-3, FILE-57-5, FILE-57-6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getChunksForDocs.mockResolvedValue([]);
    searchLibrary.mockResolvedValue([]);
  });

  it('FILE-57-3: collapses whitespace before slicing snippet so matches after long whitespace are preserved', async () => {
    const padded = `${'\n   '.repeat(120)}Target phrase quorum consensus appears here clearly.`;
    listDocuments.mockResolvedValue([
      { id: 'ws-doc', title: 'Whitespace Heavy', url: '', capturedAt: '2026-01-01', wordCount: 20, content: padded },
    ]);

    const res = await handleSearchLibrary({ query: 'quorum consensus' }) as {
      results: Array<{ id: string; snippet: string }>;
    };

    expect(res.results).toHaveLength(1);
    expect(res.results[0].snippet).toContain('quorum consensus');
  });

  it('FILE-57-5: reads listDocuments() only once per search query', async () => {
    listDocuments.mockResolvedValue([
      { id: 'd1', title: 'Single Read', url: '', capturedAt: '2026-01-01', wordCount: 10, content: 'exact target phrase here' },
    ]);

    const res = await handleSearchLibrary({ query: 'target phrase' }) as {
      results: Array<{ id: string }>;
    };

    expect(res.results).toHaveLength(1);
    expect(listDocuments).toHaveBeenCalledTimes(1);
  });

  it('FILE-57-6: prioritizes exact-phrase matches ahead of scattered-word matches before slicing to limit', async () => {
    const scattered = Array.from({ length: 12 }, (_, i) => ({
      id: `scatter-${i}`,
      title: `Scattered ${i}`,
      url: '',
      capturedAt: '2026-01-01',
      wordCount: 10,
      content: `alpha appears early and far later beta shows up in doc ${i}`,
    }));
    const exact = {
      id: 'exact-late',
      title: 'Exact Phrase Late',
      url: '',
      capturedAt: '2026-01-01',
      wordCount: 10,
      content: 'This document contains the exact alpha beta sequence.',
    };
    listDocuments.mockResolvedValue([...scattered, exact]);

    const res = await handleSearchLibrary({ query: 'alpha beta' }) as {
      results: Array<{ id: string }>;
    };

    expect(res.results).toHaveLength(10);
    expect(res.results[0].id).toBe('exact-late');
  });
});
