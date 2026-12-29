import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const listDocuments = vi.fn();
const getProject = vi.fn();
const linkDocumentToProject = vi.fn();
const searchLibrary = vi.fn();
const resetSessionIndex = vi.fn();
const buildDocMeta = vi.fn();
const scoreDocsByMetadata = vi.fn();
const rrfFuse = vi.fn();

vi.mock('../../lib/db', () => ({
  listDocuments: (...a: unknown[]) => listDocuments(...a),
  getChunksForDocs: vi.fn().mockResolvedValue([]),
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

const { handleRecallDocs } = await import('../library-handlers');

const DOCS = [
  { id: 'doc-1', title: 'Distributed Consensus Notes', url: '', capturedAt: '2026-01-01', wordCount: 200, content: 'Raft consensus' },
  { id: 'doc-2', title: 'Already Linked Doc', url: '', capturedAt: '2026-01-02', wordCount: 150, content: 'Paxos' },
];

describe('handleRecallDocs reliability regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listDocuments.mockResolvedValue(DOCS);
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
});
