import { search as oramaSearch, type AnyOrama } from '@orama/orama';
import { Chunk, listDocuments, listDocumentIds, getChunksForDocs, isPrimaryCapture } from './db';
import { sendToOffscreen } from './offscreen-client';
import { crumb } from './crash-log';
import { meaningfulTokens } from './unicode-text';
import {
  MAX_SESSION_CHUNKS,
  LIBRARY_SESSION,
  currentEpoch,
  getSessionChunkCount,
  getIndexedSet,
  getRehydrating,
  setRehydrating,
  clearRehydratingIfMatch,
  getLibraryRehydrating,
  setLibraryRehydrating,
  clearLibraryRehydratingIfMatch,
  resetSessionIndex,
  invalidateProjectVectorStore,
  resetAllSessionIndexes,
  resetLibraryIndex,
  getSessionDB,
  getSessionDBWithEpoch,
  invalidateDocInVectorStore,
  reserveAndInsertChunks,
} from './vector-store-state';

export {
  MAX_SESSION_CHUNKS,
  getSessionChunkCount,
  resetSessionIndex,
  invalidateProjectVectorStore,
  resetAllSessionIndexes,
  resetLibraryIndex,
  getSessionDB,
  invalidateDocInVectorStore,
};

async function waitForInflightRehydration(
  projectId: string,
  priorityDocIds?: string[],
  requiredDocIds?: string[]
): Promise<boolean> {
  while (getRehydrating(projectId)) {
    const epochBefore = currentEpoch(projectId);
    await getRehydrating(projectId);
    if (currentEpoch(projectId) !== epochBefore) continue;

    const indexed = getIndexedSet(projectId);
    const needed = [...(priorityDocIds || []), ...(requiredDocIds || [])].filter(id => !indexed.has(id));
    if (needed.length === 0) return true;
  }
  return false;
}

/**
 * Rehydrate the in-memory index with persisted chunks of the project's
 * documents that are not indexed yet (e.g. after a service worker restart).
 */
export async function ensureProjectIndexed(
  projectId: string,
  maxChunks = MAX_SESSION_CHUNKS,
  priorityDocIds?: string[],
  requiredDocIds?: string[]
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const doneWhileWaiting = await waitForInflightRehydration(projectId, priorityDocIds, requiredDocIds);
    if (doneWhileWaiting) return;

    const epoch = currentEpoch(projectId);
    const promise = _ensureProjectIndexedInner(projectId, maxChunks, epoch, priorityDocIds, requiredDocIds);
    setRehydrating(projectId, promise);
    try {
      await promise;
    } finally {
      clearRehydratingIfMatch(projectId, promise);
    }
    if (currentEpoch(projectId) === epoch) return;
  }
}

function groupUnindexedChunks(rawChunks: Chunk[], indexed: Set<string>): Chunk[][] {
  const chunksByDoc = new Map<string, Chunk[]>();
  for (const c of rawChunks) {
    if (c.docId && indexed.has(c.docId)) continue;
    let list = chunksByDoc.get(c.docId);
    if (!list) {
      list = [];
      chunksByDoc.set(c.docId, list);
    }
    list.push(c);
  }
  return Array.from(chunksByDoc.values());
}

function interleaveDocChunks(docLists: Chunk[][], explicitIds: Set<string>): Chunk[] {
  if (explicitIds.size > 0) {
    docLists.sort((a, b) => {
      const aPrio = a.length > 0 && explicitIds.has(a[0].docId) ? 1 : 0;
      const bPrio = b.length > 0 && explicitIds.has(b[0].docId) ? 1 : 0;
      return bPrio - aPrio;
    });
  }
  const maxLen = docLists.reduce((m, l) => Math.max(m, l.length), 0);
  const ordered: Chunk[] = [];
  for (let i = 0; i < maxLen; i++) {
    for (const list of docLists) {
      if (i < list.length) ordered.push(list[i]);
    }
  }
  return ordered;
}

async function _ensureProjectIndexedInner(
  projectId: string,
  maxChunks: number,
  epoch: string,
  priorityDocIds?: string[],
  requiredDocIds?: string[]
): Promise<void> {
  const db = await getSessionDB(projectId);
  if (currentEpoch(projectId) !== epoch) return;

  const remainingBeforeList = Math.max(0, maxChunks - getSessionChunkCount(projectId));
  if (remainingBeforeList === 0) return;

  const indexed = getIndexedSet(projectId);
  const explicitIds = new Set<string>([...(priorityDocIds || []), ...(requiredDocIds || [])]);
  const allDocs = await listDocuments(projectId);
  if (currentEpoch(projectId) !== epoch) return;

  // Keep default chat rehydration limited to primary captures, while always
  // honoring explicit research-stage filterDocIds / priorityDocIds (even when
  // tagged isResearchSource) so cross-stage retrieval never wipes out.
  const docs = allDocs.filter(d => isPrimaryCapture(d) || explicitIds.has(d.id));
  const missing = docs.filter(d => !indexed.has(d.id)).map(d => d.id);
  if (missing.length === 0) return;

  const remainingBudget = Math.max(0, maxChunks - getSessionChunkCount(projectId));
  if (remainingBudget === 0) return;

  const orderedMissing = explicitIds.size > 0
    ? [...missing].sort((a, b) => (explicitIds.has(b) ? 1 : 0) - (explicitIds.has(a) ? 1 : 0))
    : missing;
  const rawChunks = await getChunksForDocs(orderedMissing, remainingBudget);
  if (currentEpoch(projectId) !== epoch) return;

  // Re-filter synchronously AFTER async IDB reads so concurrent adds aren't duplicated.
  const docLists = groupUnindexedChunks(rawChunks, indexed);
  const orderedChunks = interleaveDocChunks(docLists, explicitIds);
  await reserveAndInsertChunks(projectId, db, epoch, orderedChunks, maxChunks);
}

/**
 * Add chunks to the in-memory index. Chunks MUST have their final `id` and
 * `docId` assigned (use the chunks returned by `saveDocument`).
 */
export async function addChunksToVectorStore(sessionId: string, chunks: Chunk[]) {
  const epoch = currentEpoch(sessionId);
  const db = await getSessionDB(sessionId);
  if (currentEpoch(sessionId) !== epoch) return;

  const indexed = getIndexedSet(sessionId);
  const newChunks = chunks.filter(c => !c.docId || !indexed.has(c.docId));
  if (newChunks.length === 0) return;

  const res = await reserveAndInsertChunks(sessionId, db, epoch, newChunks, MAX_SESSION_CHUNKS);
  if (currentEpoch(sessionId) !== epoch) return;

  if (res.dropped > 0) {
    crumb('vector', 'session index full — capped', { at: res.nextCount, dropped: res.dropped });
  } else if ((res.prevCount >> 7) !== (res.nextCount >> 7)) {
    crumb('vector', 'session chunks', { n: res.nextCount });
  }
}

interface SearchSessionOptions {
  priority?: boolean;
  qualityBoost?: (docId: string) => number;
  priorityDocIds?: string[];
  hyde?: boolean;
  llmChatFn?: (sys: string, user: string) => Promise<string>;
}

async function resolveHydeSearchTerms(query: string, opts?: SearchSessionOptions): Promise<string> {
  if (!opts?.hyde || !opts?.llmChatFn) return query;
  try {
    const sys = 'You are a research assistant. Write a brief, factual, hypothetical paragraph answering the query. Do not add disclaimers or preamble.';
    const hypotheticalDoc = await opts.llmChatFn(sys, `Query: ${query}`).catch(() => null);
    if (hypotheticalDoc && hypotheticalDoc.trim().length > 10) {
      const trimmed = hypotheticalDoc.trim();
      console.log(`[HyDE] Generated hypothetical document for "${query.slice(0, 40)}...": ${trimmed.slice(0, 80)}...`);
      return trimmed;
    }
  } catch (e) {
    console.warn('[HyDE] Generation failed, falling back to original query', e);
  }
  return query;
}

async function fetchQueryEmbedding(searchTerms: string, priority: boolean): Promise<number[] | null> {
  try {
    const res: any = await sendToOffscreen(
      { action: 'OFFSCREEN_GET_EMBEDDINGS', texts: [searchTerms], kind: 'query' },
      15_000,
      { priority }
    );
    if (res?.ok && res.embeddings && res.embeddings[0]) return res.embeddings[0];
  } catch (e) {
    console.warn('Failed to generate query embedding, falling back to lexical search', e);
  }
  return null;
}

function appendUniqueChunks(target: Chunk[], incoming: Chunk[]): void {
  const existingIds = new Set(target.map(c => (c as any).id || c.anchorId));
  for (const chunk of incoming) {
    const cid = (chunk as any).id || chunk.anchorId;
    if (!existingIds.has(cid)) {
      target.push(chunk);
      existingIds.add(cid);
    }
  }
}

async function runKeywordFallback(
  db: AnyOrama,
  query: string,
  candidates: Chunk[],
  retrieveLimit: number,
  filterDocIds?: string[]
): Promise<void> {
  const words = meaningfulTokens(query).filter(w => w.length > 3 || /[぀-ヿ㐀-䶿一-鿿]/.test(w));
  if (words.length <= 1) return;
  const perWordLimit = Math.ceil(retrieveLimit / words.length);
  for (const word of words) {
    const wordResults = await runSearch(db, word, null, perWordLimit, 1, filterDocIds);
    appendUniqueChunks(candidates, wordResults);
  }
}

interface UnindexedFallbackContext {
  sessionId: string;
  db: AnyOrama;
  epoch: string;
  query: string;
  queryVector: number[] | null;
  candidates: Chunk[];
  retrieveLimit: number;
  filterDocIds?: string[];
}

function selectMatchingUnindexedDocIds(
  allDocs: Awaited<ReturnType<typeof listDocuments>>,
  indexed: Set<string>,
  query: string,
  filterDocIds?: string[]
): string[] {
  const filterSet = filterDocIds?.length ? new Set(filterDocIds) : null;
  const unindexedDocs = allDocs.filter(
    d => !indexed.has(d.id) && (filterSet ? filterSet.has(d.id) : isPrimaryCapture(d))
  );
  if (unindexedDocs.length === 0) return [];

  const queryWords = meaningfulTokens(query).map(w => w.toLowerCase()).filter(w => w.length > 2);
  return unindexedDocs
    .filter(d => {
      const text = `${d.title || ''} ${(d as any).summary || ''} ${d.url || ''}`.toLowerCase();
      return queryWords.some(w => text.includes(w));
    })
    .map(d => d.id)
    .slice(0, 15);
}

async function runUnindexedDocFallback(ctx: UnindexedFallbackContext): Promise<void> {
  const { sessionId, db, epoch, query, queryVector, candidates, retrieveLimit, filterDocIds } = ctx;
  try {
    const allDocs = await listDocuments(sessionId);
    if (currentEpoch(sessionId) !== epoch) return;

    const indexed = getIndexedSet(sessionId);
    const matchingDocIds = selectMatchingUnindexedDocIds(allDocs, indexed, query, filterDocIds);
    if (matchingDocIds.length === 0) return;

    const fallbackCap = Math.min(MAX_SESSION_CHUNKS, getSessionChunkCount(sessionId) + 500);
    const remainingBudget = Math.max(0, fallbackCap - getSessionChunkCount(sessionId));
    if (remainingBudget === 0) return;

    const freshChunks = await getChunksForDocs(matchingDocIds, remainingBudget);
    if (currentEpoch(sessionId) !== epoch || freshChunks.length === 0) return;

    const boundedChunks = groupUnindexedChunks(freshChunks, indexed).flat();
    await reserveAndInsertChunks(sessionId, db, epoch, boundedChunks, fallbackCap);
    if (currentEpoch(sessionId) !== epoch) return;

    const newHits = await runSearch(db, query, queryVector, retrieveLimit, 2, filterDocIds);
    appendUniqueChunks(candidates, newHits);
  } catch (e) {
    console.warn('Unindexed document fallback search failed:', e);
  }
}

async function rerankCandidateChunks(
  query: string,
  candidates: Chunk[],
  limit: number,
  opts?: SearchSessionOptions
): Promise<Chunk[]> {
  try {
    const rerankRes: any = await sendToOffscreen(
      { action: 'OFFSCREEN_RERANK', query, passages: candidates.map(c => c.text) },
      undefined,
      { priority: !!opts?.priority }
    );
    if (rerankRes?.ok && rerankRes.scores) {
      const scored = candidates.map((chunk, idx) => ({ chunk, score: rerankRes.scores[idx] ?? 0 }));
      const boost = opts?.qualityBoost ? (c: Chunk) => opts.qualityBoost!((c as any).docId) : undefined;
      const selected = gateRerankedChunks(scored, limit, boost);
      const scoreOf = new Map(scored.map(s => [s.chunk, s.score]));
      return selected.map(c => ({ ...c, rerankScore: scoreOf.get(c) }) as Chunk & { rerankScore?: number });
    }
  } catch (e) {
    console.warn('Local reranking failed, returning candidate chunks directly', e);
  }
  return candidates.slice(0, limit).map(c => ({ ...c }));
}

export async function searchSessionChunks(
  sessionId: string,
  query: string,
  limit: number = 20,
  filterDocIds?: string[],
  opts?: SearchSessionOptions
): Promise<Chunk[]> {
  await ensureProjectIndexed(sessionId, MAX_SESSION_CHUNKS, opts?.priorityDocIds, filterDocIds);
  const { db, epoch } = await getSessionDBWithEpoch(sessionId);

  const searchTerms = await resolveHydeSearchTerms(query, opts);
  const queryVector = await fetchQueryEmbedding(searchTerms, !!opts?.priority);
  const retrieveLimit = limit * 3;

  // Strategy 1: Full query search with typo tolerance
  let candidateChunks = await runSearch(db, query, queryVector, retrieveLimit, 2, filterDocIds);
  // Strategy 2: Individual keyword fallback
  if (candidateChunks.length < limit) {
    await runKeywordFallback(db, query, candidateChunks, retrieveLimit, filterDocIds);
  }
  // Strategy 3: Un-indexed primary document fallback (large libraries)
  if (candidateChunks.length < limit) {
    await runUnindexedDocFallback({
      sessionId, db, epoch, query, queryVector, candidates: candidateChunks, retrieveLimit, filterDocIds,
    });
  }

  if (filterDocIds && filterDocIds.length > 0) {
    const docIdSet = new Set(filterDocIds);
    candidateChunks = candidateChunks.filter(c => docIdSet.has(c.docId));
  }
  if (candidateChunks.length === 0) return [];

  return rerankCandidateChunks(query, candidateChunks, limit, opts);
}

// ── Rerank relevance gate (pure — unit tested) ──
export const RERANK_MIN_SCORE = -4;
export const RERANK_JUNK_SCORE = -8;
export const CONFIDENT_MATCH_SCORE = 0;

/**
 * Does the retrieved set genuinely answer the query, or is it borderline
 * keyword noise? Pure + unit-tested.
 */
export function isConfidentMatch(chunks: Array<{ rerankScore?: number }>): boolean {
  if (chunks.length === 0) return false;
  const scores = chunks
    .map(c => c.rerankScore)
    .filter((s): s is number => typeof s === 'number');
  if (scores.length === 0) return true; // reranker unavailable → keep the match
  return Math.max(...scores) > CONFIDENT_MATCH_SCORE;
}

const RERANK_CLIFF = 7;

export function gateRerankedChunks<T>(
  scored: Array<{ chunk: T; score: number }>,
  limit: number,
  boost?: (chunk: T) => number,
): T[] {
  const sorted = [...scored].sort((a, b) => b.score - a.score);
  let relevant = sorted.filter(s => s.score > RERANK_MIN_SCORE);
  if (relevant.length > 0 && relevant[0].score > 0) {
    relevant = relevant.filter(s => s.score > relevant[0].score - RERANK_CLIFF);
  }
  if (relevant.length > 0) {
    const ranked = boost
      ? [...relevant].sort((a, b) => (b.score + boost(b.chunk)) - (a.score + boost(a.chunk)))
      : relevant;
    return ranked.slice(0, limit).map(s => s.chunk);
  }
  return sorted
    .filter(s => s.score > RERANK_JUNK_SCORE)
    .slice(0, 2)
    .map(s => s.chunk);
}

// ── Library-wide search ──────────────────────
export interface LibrarySearchHit {
  docId: string;
  anchorId: string;
  snippet: string;
}

async function _ensureLibraryIndexedInner(epoch: string): Promise<void> {
  const db = await getSessionDB(LIBRARY_SESSION);
  if (currentEpoch(LIBRARY_SESSION) !== epoch) return;

  const remainingBeforeList = Math.max(0, MAX_SESSION_CHUNKS - getSessionChunkCount(LIBRARY_SESSION));
  if (remainingBeforeList === 0) return;

  const indexed = getIndexedSet(LIBRARY_SESSION);
  const docIds = typeof listDocumentIds === 'function'
    ? await listDocumentIds()
    : (await listDocuments()).map(d => d.id);
  if (currentEpoch(LIBRARY_SESSION) !== epoch) return;

  const missing = docIds.filter(id => !indexed.has(id));
  if (missing.length === 0) return;

  const remainingBudget = Math.max(0, MAX_SESSION_CHUNKS - getSessionChunkCount(LIBRARY_SESSION));
  if (remainingBudget === 0) return;

  const rawChunks = await getChunksForDocs(missing, remainingBudget);
  if (currentEpoch(LIBRARY_SESSION) !== epoch) return;

  const unindexedChunks = groupUnindexedChunks(rawChunks, indexed).flat();
  await reserveAndInsertChunks(LIBRARY_SESSION, db, epoch, unindexedChunks, MAX_SESSION_CHUNKS);
}

async function ensureLibraryIndexed(): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    while (getLibraryRehydrating()) {
      const epochBefore = currentEpoch(LIBRARY_SESSION);
      await getLibraryRehydrating();
      if (currentEpoch(LIBRARY_SESSION) === epochBefore) return;
    }
    const epoch = currentEpoch(LIBRARY_SESSION);
    const promise = _ensureLibraryIndexedInner(epoch);
    setLibraryRehydrating(promise);
    try {
      await promise;
    } finally {
      clearLibraryRehydratingIfMatch(promise);
    }
    if (currentEpoch(LIBRARY_SESSION) === epoch) return;
  }
}

/**
 * Search the entire library; returns one hit per document (best chunk),
 * ranked by the hybrid+rerank pipeline. `limit` = max documents.
 */
export async function searchLibrary(query: string, limit: number = 8): Promise<LibrarySearchHit[]> {
  await ensureLibraryIndexed();
  const chunks = await searchSessionChunks(LIBRARY_SESSION, query, limit * 3);
  const perDoc = new Map<string, LibrarySearchHit>();
  for (const c of chunks) {
    if (!c.docId || perDoc.has(c.docId)) continue;
    perDoc.set(c.docId, {
      docId: c.docId,
      anchorId: c.anchorId,
      snippet: c.text.replace(/\s+/g, ' ').slice(0, 220)
    });
    if (perDoc.size >= limit) break;
  }
  return [...perDoc.values()];
}

/**
 * Reciprocal Rank Fusion (RRF) combines lexical (BM25) and vector search ranks.
 * Constant k = 60 is standard in information retrieval research.
 */
export function reciprocalRankFusion(lexicalHits: Chunk[], vectorHits: Chunk[], k = 60): Chunk[] {
  const scores = new Map<string, { chunk: Chunk; score: number }>();

  const addHits = (hits: Chunk[]) => {
    hits.forEach((chunk, index) => {
      const key = chunk.id || chunk.anchorId || '';
      if (!key) return;
      const rank = index + 1;
      const current = scores.get(key) || { chunk, score: 0 };
      current.score += 1 / (k + rank);
      scores.set(key, current);
    });
  };

  addHits(lexicalHits);
  addHits(vectorHits);

  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .map(x => x.chunk);
}

function buildDocWhere(filterDocIds?: string[]): { docId: { in: string[] } } | undefined {
  return filterDocIds && filterDocIds.length > 0 ? { docId: { in: filterDocIds } } : undefined;
}

async function runLexicalSearch(
  db: AnyOrama,
  term: string,
  limit: number,
  tolerance: number,
  filterDocIds?: string[]
): Promise<Chunk[]> {
  if (!term.trim()) return [];
  const where = buildDocWhere(filterDocIds);
  const res = await oramaSearch(db, {
    term,
    properties: ['text', 'heading', 'sectionPath'],
    limit,
    tolerance,
    ...(where ? { where } : {}),
  });
  return res.hits.map(hit => hit.document as unknown as Chunk);
}

async function runVectorSearch(
  db: AnyOrama,
  queryVector: number[],
  limit: number,
  filterDocIds?: string[]
): Promise<Chunk[]> {
  const where = buildDocWhere(filterDocIds);
  const res = await oramaSearch(db, {
    mode: 'vector',
    vector: { value: queryVector, property: 'embedding' },
    limit,
    ...(where ? { where } : {}),
  });
  return res.hits.map(hit => hit.document as unknown as Chunk);
}

/**
 * Run an Orama search with optional vector and typo tolerance, fused via RRF.
 */
async function runSearch(
  db: AnyOrama,
  term: string,
  queryVector: number[] | null,
  limit: number,
  tolerance: number = 1,
  filterDocIds?: string[]
): Promise<Chunk[]> {
  try {
    if (queryVector) {
      const [lexicalHits, vectorHits] = await Promise.all([
        runLexicalSearch(db, term, limit, tolerance, filterDocIds).catch(err => {
          console.warn('Lexical branch failed:', err);
          return [];
        }),
        runVectorSearch(db, queryVector, limit, filterDocIds).catch(err => {
          console.warn('Vector branch failed:', err);
          return [];
        }),
      ]);
      if (lexicalHits.length === 0) return vectorHits;
      if (vectorHits.length === 0) return lexicalHits;
      return reciprocalRankFusion(lexicalHits, vectorHits).slice(0, limit);
    }
    return await runLexicalSearch(db, term, limit, tolerance, filterDocIds);
  } catch (e) {
    console.warn('Orama search failed for term:', term, e);
    return [];
  }
}
