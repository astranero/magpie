import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Chunk, StoredDocument } from '../db';

const mockDocs = new Map<string, StoredDocument[]>();
const mockChunks = new Map<string, Chunk[]>();
let listDocumentsHook: ((projectId?: string) => Promise<StoredDocument[]>) | null = null;
let getChunksHook: ((ids: string[], maxChunks?: number) => Promise<Chunk[]>) | null = null;

const listDocumentsMock = vi.fn(async (projectId?: string) => {
  if (listDocumentsHook) return listDocumentsHook(projectId);
  if (!projectId) return Array.from(mockDocs.values()).flat();
  return mockDocs.get(projectId) || [];
});
const listDocumentIdsMock = vi.fn(async () => {
  if (listDocumentsHook) return (await listDocumentsHook(undefined)).map((d) => d.id);
  return Array.from(mockDocs.values()).flat().map((d) => d.id);
});
const getChunksForDocsMock = vi.fn(async (ids: string[], maxChunks?: number) => {
  if (getChunksHook) return getChunksHook(ids, maxChunks);
  const all = ids.flatMap((id) => mockChunks.get(id) || []);
  return maxChunks !== undefined ? all.slice(0, maxChunks) : all;
});

vi.mock('../db', () => ({
  isPrimaryCapture: (d: StoredDocument) => d.isResearchSource !== true,
  listDocuments: (...args: [string?]) => listDocumentsMock(...args),
  listDocumentIds: () => listDocumentIdsMock(),
  getChunksForDocs: (...args: [string[], number?]) => getChunksForDocsMock(...args),
}));

const sendToOffscreenMock = vi.fn(
  async (_msg?: unknown, _timeout?: unknown, _opts?: unknown): Promise<Record<string, unknown>> => ({ ok: false })
);

vi.mock('../offscreen-client', () => ({
  sendToOffscreen: (msg?: unknown, timeout?: unknown, opts?: unknown) =>
    sendToOffscreenMock(msg, timeout, opts),
}));

import {
  addChunksToVectorStore,
  ensureProjectIndexed,
  getSessionChunkCount,
  invalidateDocInVectorStore,
  isConfidentMatch,
  MAX_SESSION_CHUNKS,
  resetAllSessionIndexes,
  resetLibraryIndex,
  resetSessionIndex,
  searchLibrary,
  searchSessionChunks,
} from '../vector-store';

function makeDoc(id: string, title: string, extra?: Partial<StoredDocument>): StoredDocument {
  return {
    id,
    title,
    url: `https://example.com/${id}`,
    content: title,
    capturedAt: new Date().toISOString(),
    wordCount: 20,
    syncedToDrive: false,
    enabled: true,
    ...extra,
  };
}

function makeChunk(
  docId: string,
  index: number,
  text: string,
  embedding?: number[],
  idOverride?: string
): Chunk {
  return {
    id: idOverride ?? `${docId}-c-${index}`,
    docId,
    chunkIndex: index,
    text,
    heading: 'Heading',
    sectionPath: 'Heading',
    paragraphIndex: index,
    anchorId: `${docId}.s0.p${index}`,
    charStart: 0,
    charEnd: text.length,
    embedding,
  };
}

function unitVec(axis: number): number[] {
  const v = new Array(384).fill(0);
  v[axis] = 1;
  return v;
}

describe('vector-store regression tests', () => {
  beforeEach(() => {
    mockDocs.clear();
    mockChunks.clear();
    listDocumentsHook = null;
    getChunksHook = null;
    listDocumentsMock.mockClear();
    listDocumentIdsMock.mockClear();
    getChunksForDocsMock.mockClear();
    sendToOffscreenMock.mockReset();
    sendToOffscreenMock.mockResolvedValue({ ok: false });
    resetAllSessionIndexes();
  });

  it('invalidateDocInVectorStore removes stale Orama chunks, decrements count, and permits same-ID re-insert', async () => {
    const session = 'proj-invalidate';
    const docId = 'doc-yt-1';
    const v1 = [
      makeChunk(docId, 0, 'rawtranscript uniquetokenold alpha', undefined, 'same-id-0'),
      makeChunk(docId, 1, 'rawtranscript uniquetokenold beta', undefined, 'same-id-1'),
    ];
    const other = [makeChunk('doc-other', 0, 'unrelated keepme gamma', undefined, 'other-0')];

    await addChunksToVectorStore(session, v1);
    await addChunksToVectorStore(session, other);
    expect(getSessionChunkCount(session)).toBe(3);

    invalidateDocInVectorStore(session, docId);
    expect(getSessionChunkCount(session)).toBe(1);

    // Stale chunks must no longer be searchable
    const staleHits = await searchSessionChunks(session, 'uniquetokenold', 5);
    expect(staleHits).toHaveLength(0);

    // Re-inserting with the EXACT same chunk IDs must succeed without DOCUMENT_ALREADY_EXISTS
    const v2 = [
      makeChunk(docId, 0, 'synthesized uniquetokennew delta', undefined, 'same-id-0'),
      makeChunk(docId, 1, 'synthesized uniquetokennew epsilon', undefined, 'same-id-1'),
    ];
    await addChunksToVectorStore(session, v2);
    expect(getSessionChunkCount(session)).toBe(3);

    const freshHits = await searchSessionChunks(session, 'uniquetokennew', 5);
    expect(freshHits.map(c => c.id)).toEqual(expect.arrayContaining(['same-id-0', 'same-id-1']));
    const oldAfterReinsert = await searchSessionChunks(session, 'uniquetokenold', 5);
    expect(oldAfterReinsert).toHaveLength(0);
  });

  it('invalidateDocInVectorStore reclaims MAX_SESSION_CHUNKS budget when session is at capacity', async () => {
    const session = 'proj-budget';
    const baseChunks = Array.from({ length: 2950 }, (_, i) =>
      makeChunk(`bulk-${Math.floor(i / 50)}`, i % 50, `bulk filler ${i}`)
    );
    const replaceable = Array.from({ length: 50 }, (_, i) =>
      makeChunk('doc-replace', i, `oldversion marker ${i}`)
    );
    await addChunksToVectorStore(session, baseChunks);
    await addChunksToVectorStore(session, replaceable);
    expect(getSessionChunkCount(session)).toBe(MAX_SESSION_CHUNKS);

    invalidateDocInVectorStore(session, 'doc-replace');
    expect(getSessionChunkCount(session)).toBe(2950);

    const updated = Array.from({ length: 50 }, (_, i) =>
      makeChunk('doc-replace', i, `newversion refreshedmarker ${i}`, undefined, `doc-replace-new-${i}`)
    );
    await addChunksToVectorStore(session, updated);
    expect(getSessionChunkCount(session)).toBe(MAX_SESSION_CHUNKS);

    const hits = await searchSessionChunks(session, 'refreshedmarker', 5, ['doc-replace']);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every(c => c.docId === 'doc-replace')).toBe(true);
  });

  it('filterDocIds pushes filter into Orama for both lexical and vector search without starvation', async () => {
    const session = 'proj-filter';
    const floodChunks = Array.from({ length: 80 }, (_, i) =>
      makeChunk('doc-flood', i, `superconductors superconductors superconductors dominant ${i}`, unitVec(0))
    );
    const targetChunk = makeChunk(
      'doc-target',
      0,
      'brief note on superconductors in ceramic oxides',
      unitVec(0)
    );

    await addChunksToVectorStore(session, floodChunks);
    await addChunksToVectorStore(session, [targetChunk]);

    // Lexical-only targeted search (limit=2 => retrieveLimit=6, far below 80 flood chunks)
    const lexHits = await searchSessionChunks(session, 'superconductors', 2, ['doc-target']);
    expect(lexHits.map(c => c.docId)).toEqual(['doc-target']);

    // Hybrid lexical + vector targeted search
    sendToOffscreenMock.mockImplementation(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'OFFSCREEN_GET_EMBEDDINGS') {
        return { ok: true, embeddings: [unitVec(0)] };
      }
      return { ok: false };
    });
    const vecHits = await searchSessionChunks(session, 'superconductors', 2, ['doc-target']);
    expect(vecHits.map(c => c.docId)).toEqual(['doc-target']);
  });

  it('runUnindexedDocFallback respects filterDocIds, enforces MAX_SESSION_CHUNKS, and keeps truncated docs unindexed', async () => {
    const session = 'proj-fallback';
    const docA = makeDoc('doc-a', 'Photonics waveguide report');
    const docB = makeDoc('doc-b', 'Photonics laser appendix');
    const docOther = makeDoc('doc-other', 'Photonics excluded doc');

    // docA has 500 chunks, docB has 40 chunks => total 540 > 500 fallback slice
    mockChunks.set('doc-a', Array.from({ length: 500 }, (_, i) =>
      makeChunk('doc-a', i, `photonics waveguide detail ${i}`)
    ));
    mockChunks.set('doc-b', Array.from({ length: 40 }, (_, i) =>
      makeChunk('doc-b', i, `photonics laser uniqueappendix ${i}`)
    ));
    mockChunks.set('doc-other', [makeChunk('doc-other', 0, 'photonics excludedcontent')]);

    // Reveal docs only AFTER ensureProjectIndexed finishes (when fetchQueryEmbedding runs)
    // so Strategy 3 (runUnindexedDocFallback) is genuinely exercised.
    let revealDocs = false;
    let activeDocs: StoredDocument[] = [docA, docB, docOther];
    listDocumentsHook = async () => (revealDocs ? activeDocs : []);
    sendToOffscreenMock.mockImplementation(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'OFFSCREEN_GET_EMBEDDINGS') revealDocs = true;
      return { ok: false };
    });

    const h1 = await searchSessionChunks(session, 'photonics waveguide', 5, ['doc-a', 'doc-b']);
    expect(h1.some(c => c.docId === 'doc-a')).toBe(true);
    // Count must reflect exact 500-chunk fallback slice (doc-a only; doc-other excluded; doc-b truncated)
    expect(getSessionChunkCount(session)).toBe(500);

    // doc-b was truncated past 500 in the first fallback, so it MUST NOT be falsely marked indexed:
    // reveal again during Strategy 3 so fallback loads doc-b cleanly.
    revealDocs = false;
    const bHits = await searchSessionChunks(session, 'photonics laser uniqueappendix', 5, ['doc-b']);
    expect(bHits.some(c => c.docId === 'doc-b')).toBe(true);
    expect(getSessionChunkCount(session)).toBe(540);

    // doc-other was excluded by filterDocIds and must never have been indexed
    revealDocs = false;
    activeDocs = [];
    const otherHits = await searchSessionChunks(session, 'excludedcontent', 5);
    expect(otherHits).toHaveLength(0);

    // When near MAX_SESSION_CHUNKS, fallback must NEVER exceed MAX_SESSION_CHUNKS
    const filler = Array.from({ length: MAX_SESSION_CHUNKS - 540 - 10 }, (_, i) =>
      makeChunk(`filler-${Math.floor(i / 50)}`, i % 50, `filler text ${i}`)
    );
    await addChunksToVectorStore(session, filler);
    expect(getSessionChunkCount(session)).toBe(MAX_SESSION_CHUNKS - 10);

    const docCap = makeDoc('doc-cap', 'Photonics overflow test');
    mockChunks.set('doc-cap', Array.from({ length: 100 }, (_, i) =>
      makeChunk('doc-cap', i, `photonics overflowtoken ${i}`)
    ));
    revealDocs = false;
    activeDocs = [docA, docB, docOther, docCap];

    await searchSessionChunks(session, 'photonics overflowtoken', 5, ['doc-cap']);
    expect(getSessionChunkCount(session)).toBe(MAX_SESSION_CHUNKS);
  });

  it('runUnindexedDocFallback handles concurrent Promise.all searches without duplicate-ID collisions', async () => {
    const session = 'proj-fallback-race';
    const docRace = makeDoc('doc-race', 'Graphene heterostructure analysis');
    mockChunks.set('doc-race', Array.from({ length: 40 }, (_, i) =>
      makeChunk('doc-race', i, `graphene heterostructure detail ${i}`)
    ));

    let revealDocs = false;
    listDocumentsHook = async () => (revealDocs ? [docRace] : []);
    sendToOffscreenMock.mockImplementation(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'OFFSCREEN_GET_EMBEDDINGS') revealDocs = true;
      return { ok: false };
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const [h1, h2, h3] = await Promise.all([
        searchSessionChunks(session, 'graphene heterostructure', 5, ['doc-race']),
        searchSessionChunks(session, 'graphene heterostructure', 5, ['doc-race']),
        searchSessionChunks(session, 'graphene heterostructure', 5, ['doc-race']),
      ]);
      expect(h1.length + h2.length + h3.length).toBeGreaterThan(0);
      expect(getSessionChunkCount(session)).toBe(40);
      const fallbackErrors = warnSpy.mock.calls.filter(c =>
        String(c[0]).includes('Unindexed document fallback search failed')
      );
      expect(fallbackErrors).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('resetSessionIndex racing with in-flight rehydration avoids count drift and never returns empty index to waiters', async () => {
    const session = 'proj-reset-race';
    const doc1 = makeDoc('doc-1', 'Alpha');
    const doc2 = makeDoc('doc-2', 'Beta');
    mockChunks.set('doc-1', [makeChunk('doc-1', 0, 'preResetToken one'), makeChunk('doc-1', 1, 'preResetToken two')]);
    mockChunks.set('doc-2', [makeChunk('doc-2', 0, 'postResetToken fresh')]);

    let callNum = 0;
    let releaseFirstList!: () => void;
    const firstListGate = new Promise<void>(r => { releaseFirstList = r; });

    listDocumentsHook = async () => {
      callNum++;
      if (callNum === 1) {
        await firstListGate;
        return [doc1];
      }
      return [doc2];
    };

    // Start two concurrent callers without priorityDocIds/requiredDocIds
    const p1 = ensureProjectIndexed(session);
    const p2 = ensureProjectIndexed(session);

    // Wait until listDocuments call 1 is in flight, then reset mid-flight
    await new Promise(r => setTimeout(r, 10));
    resetSessionIndex(session);
    releaseFirstList();

    await Promise.all([p1, p2]);

    // Stale doc-1 (2 chunks) must NOT have drifted count or entered the post-reset index;
    // fresh doc-2 (1 chunk) MUST be indexed and searchable!
    expect(getSessionChunkCount(session)).toBe(1);
    const freshHits = await searchSessionChunks(session, 'postResetToken', 5);
    expect(freshHits.map(c => c.docId)).toEqual(['doc-2']);
    const staleHits = await searchSessionChunks(session, 'preResetToken', 5);
    expect(staleHits).toHaveLength(0);
  });

  it('resetLibraryIndex and concurrent addChunksToVectorStore("__library__") do not collide or leak stale library chunks', async () => {
    const docOld = makeDoc('lib-old', 'Old Library Entry');
    const docNew = makeDoc('lib-new', 'New Library Entry');
    mockChunks.set('lib-old', [makeChunk('lib-old', 0, 'oldlibtoken legacy')]);
    mockChunks.set('lib-new', [makeChunk('lib-new', 0, 'newlibtoken synthesized')]);

    let callNum = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>(r => { releaseFirst = r; });

    listDocumentsHook = async (projectId?: string) => {
      if (projectId) return [];
      callNum++;
      if (callNum === 1) {
        await gate;
        return [docOld];
      }
      return [docNew];
    };

    const searchPromise = searchLibrary('newlibtoken', 5);
    await new Promise(r => setTimeout(r, 10));

    // Reset library mid-rehydration and concurrently add docNew via addChunksToVectorStore
    resetLibraryIndex();
    releaseFirst();

    const [hits] = await Promise.all([
      searchPromise,
      addChunksToVectorStore('__library__', mockChunks.get('lib-new')!),
    ]);

    expect(getSessionChunkCount('__library__')).toBe(1);
    expect(hits.some(h => h.docId === 'lib-new')).toBe(true);
    const oldHits = await searchLibrary('oldlibtoken', 5);
    expect(oldHits).toHaveLength(0);
  });

  it('resetSessionIndex mid-insert stops stale addChunksToVectorStore from drifting new-epoch count', async () => {
    const session = 'proj-add-reset';
    // 60 chunks forces insertChunksTracked to yield via setTimeout(0) after chunk 25
    const staleChunks = Array.from({ length: 60 }, (_, i) =>
      makeChunk('doc-stale', i, `stalechunktoken ${i}`)
    );
    const addPromise = addChunksToVectorStore(session, staleChunks);
    // Reset while insertChunksTracked is mid-batch
    resetSessionIndex(session);
    await addPromise;

    expect(getSessionChunkCount(session)).toBe(0);
    const hits = await searchSessionChunks(session, 'stalechunktoken', 5);
    expect(hits).toHaveLength(0);
  });

  it('resetAllSessionIndexes invalidates in-flight rehydration and prevents stale count drift', async () => {
    const session = 'proj-reset-all';
    const docOld = makeDoc('doc-old-all', 'Old');
    const docNew = makeDoc('doc-new-all', 'New');
    mockChunks.set('doc-old-all', [makeChunk('doc-old-all', 0, 'oldalltoken'), makeChunk('doc-old-all', 1, 'oldalltoken')]);
    mockChunks.set('doc-new-all', [makeChunk('doc-new-all', 0, 'newalltoken')]);

    let callNum = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    listDocumentsHook = async () => {
      callNum++;
      if (callNum === 1) {
        await gate;
        return [docOld];
      }
      return [docNew];
    };

    const rehydrate = ensureProjectIndexed(session);
    await new Promise(r => setTimeout(r, 10));
    resetAllSessionIndexes();
    release();
    await rehydrate;

    expect(getSessionChunkCount(session)).toBe(1);
    const fresh = await searchSessionChunks(session, 'newalltoken', 5);
    expect(fresh.map(c => c.docId)).toEqual(['doc-new-all']);
  });

  it('FILE-01-005: rerankCandidateChunks clones selected chunks instead of mutating Orama documents in-place', async () => {
    const session = 'proj-rerank-immutability';
    await addChunksToVectorStore(session, [
      makeChunk('doc-rerank', 0, 'quantum entanglement protocol benchmark alpha'),
    ]);

    // First search: reranker returns a low negative score (-2, > RERANK_MIN_SCORE -4 so chunk is kept).
    sendToOffscreenMock.mockImplementation(async (msg: unknown) => {
      const m = msg as { action?: string };
      if (m.action === 'OFFSCREEN_RERANK') return { ok: true, scores: [-2] };
      return { ok: false };
    });
    const firstHits = await searchSessionChunks(session, 'quantum entanglement', 5);
    expect(firstHits).toHaveLength(1);
    expect((firstHits[0] as Chunk & { rerankScore?: number }).rerankScore).toBe(-2);
    expect(isConfidentMatch(firstHits as Array<{ rerankScore?: number }>)).toBe(false);

    // Second search: reranker fails and falls back to returning candidates directly.
    // Must NOT carry stale rerankScore = -2 from Orama's cached document object.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      sendToOffscreenMock.mockImplementation(async (msg: unknown) => {
        const m = msg as { action?: string };
        if (m.action === 'OFFSCREEN_RERANK') throw new Error('reranker unavailable');
        return { ok: false };
      });
      const fallbackHits = await searchSessionChunks(session, 'quantum entanglement', 5);
      expect(fallbackHits).toHaveLength(1);
      expect((fallbackHits[0] as Chunk & { rerankScore?: number }).rerankScore).toBeUndefined();
      expect(isConfidentMatch(fallbackHits as Array<{ rerankScore?: number }>)).toBe(true);
      expect(fallbackHits[0]).not.toBe(firstHits[0]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('XC-03-XC-03-9: bounds getChunksForDocs reads to remaining MAX_SESSION_CHUNKS budget and uses listDocumentIds for library indexing', async () => {
    const session = 'proj-bounded-read';
    // Pre-fill 2800 chunks so only 200 slots remain in the session budget
    await addChunksToVectorStore(
      session,
      Array.from({ length: 2800 }, (_, i) => makeChunk(`pre-${Math.floor(i / 50)}`, i % 50, `prefill ${i}`))
    );
    expect(getSessionChunkCount(session)).toBe(2800);

    const docNew = makeDoc('doc-budget-new', 'Budgeted Doc');
    mockDocs.set(session, [docNew]);
    mockChunks.set('doc-budget-new', Array.from({ length: 600 }, (_, i) => makeChunk('doc-budget-new', i, `budgeted ${i}`)));

    await ensureProjectIndexed(session);
    expect(getChunksForDocsMock).toHaveBeenCalledWith(['doc-budget-new'], 200);
    expect(getSessionChunkCount(session)).toBe(MAX_SESSION_CHUNKS);

    // Library indexing must call listDocumentIds() instead of whole-store listDocuments() and bound chunk reads
    listDocumentsMock.mockClear();
    listDocumentIdsMock.mockClear();
    getChunksForDocsMock.mockClear();
    mockDocs.set('other', [makeDoc('lib-doc-1', 'Lib Doc 1')]);
    mockChunks.set('lib-doc-1', [makeChunk('lib-doc-1', 0, 'library bounded search token')]);

    const hits = await searchLibrary('library bounded search token', 5);
    expect(hits.some(h => h.docId === 'lib-doc-1')).toBe(true);
    expect(listDocumentIdsMock).toHaveBeenCalledTimes(1);
    expect(listDocumentsMock.mock.calls.some(([pid]) => pid === undefined)).toBe(false);
    expect(getChunksForDocsMock).toHaveBeenCalledWith(expect.any(Array), MAX_SESSION_CHUNKS);
  });
});
