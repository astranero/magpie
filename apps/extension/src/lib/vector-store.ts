import { create, insert, search as oramaSearch } from '@orama/orama';
import { Chunk, listDocuments, getChunksForDocs, isPrimaryCapture } from './db';
import { sendToOffscreen } from './offscreen-client';
import { crumb } from './crash-log';
import { meaningfulTokens } from './unicode-text';

// Hard ceiling on how many chunks the IN-MEMORY index holds per session so deep
// research runs cannot OOM-kill the MV3 service worker mid-gather. Chunks stay
// in IndexedDB for capped rehydration.
export const MAX_SESSION_CHUNKS = 3000;
const sessionChunkCount = new Map<string, number>();

export function getSessionChunkCount(sessionId: string): number {
  return sessionChunkCount.get(sessionId) ?? 0;
}

// ─────────────────────────────────────────────
// Session Vector Store (Orama BM25 + Vector)
// ─────────────────────────────────────────────
const sessionVectorDBs = new Map<string, any>();
const sessionInitPromises = new Map<string, Promise<any>>();
const indexedDocIds = new Map<string, Set<string>>();

export function resetSessionIndex(sessionId: string): void {
  sessionVectorDBs.delete(sessionId);
  sessionInitPromises.delete(sessionId);
  indexedDocIds.delete(sessionId);
  sessionChunkCount.delete(sessionId);
}

export function invalidateProjectVectorStore(sessionId: string): void {
  resetSessionIndex(sessionId);
}

async function initSessionDB(sessionId: string) {
  const db = await create({
    schema: {
      id: 'string',
      docId: 'string',
      anchorId: 'string',
      text: 'string',
      heading: 'string',
      sectionPath: 'string',
      embedding: 'vector[384]'
    },
    components: {
      tokenizer: {
        // Exact-token matching avoids mangling non-English compounds; vector + rerank supply fuzziness.
        stemming: false,
      }
    }
  });
  sessionVectorDBs.set(sessionId, db);
  indexedDocIds.set(sessionId, new Set());
  return db;
}

export async function getSessionDB(sessionId: string) {
  const existing = sessionVectorDBs.get(sessionId);
  if (existing) return existing;
  let pending = sessionInitPromises.get(sessionId);
  if (!pending) {
    pending = initSessionDB(sessionId).finally(() => {
      sessionInitPromises.delete(sessionId);
    });
    sessionInitPromises.set(sessionId, pending);
  }
  return pending;
}

function getIndexedSet(sessionId: string): Set<string> {
  let set = indexedDocIds.get(sessionId);
  if (!set) {
    set = new Set();
    indexedDocIds.set(sessionId, set);
  }
  return set;
}

export function invalidateDocInVectorStore(sessionId: string, docId: string): void {
  const set = indexedDocIds.get(sessionId);
  if (set) set.delete(docId);
}

async function insertChunks(db: any, chunks: Chunk[]) {
  let n = 0;
  for (const chunk of chunks) {
    if (++n % 25 === 0) await new Promise<void>(r => setTimeout(r, 0));
    await insert(db, {
      id: chunk.id ?? crypto.randomUUID(),
      docId: chunk.docId ?? '',
      anchorId: chunk.anchorId,
      text: chunk.text,
      heading: chunk.heading,
      sectionPath: chunk.sectionPath,
      embedding: chunk.embedding && chunk.embedding.length === 384 ? chunk.embedding : new Array(384).fill(0)
    });
  }
}

// Prevent concurrent rehydration (chat question + research both calling this)
const rehydrating = new Map<string, Promise<void>>();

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
  // Drain any in-flight rehydration in a loop so multiple concurrent waiters
  // cannot all wake in the same turn and launch overlapping rehydrations.
  while (rehydrating.has(projectId)) {
    await rehydrating.get(projectId);
    const indexed = getIndexedSet(projectId);
    const needed = [...(priorityDocIds || []), ...(requiredDocIds || [])].filter(id => !indexed.has(id));
    if (needed.length === 0) return;
  }

  const promise = _ensureProjectIndexedInner(projectId, maxChunks, priorityDocIds, requiredDocIds);
  rehydrating.set(projectId, promise);
  try {
    await promise;
  } finally {
    if (rehydrating.get(projectId) === promise) rehydrating.delete(projectId);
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

async function reserveAndInsertProjectChunks(
  projectId: string,
  db: any,
  indexed: Set<string>,
  orderedChunks: Chunk[],
  maxChunks: number
): Promise<void> {
  // Reserve capacity AND mark docIds synchronously BEFORE awaiting insertChunks
  // so concurrent addChunksToVectorStore calls cannot duplicate Orama chunk IDs.
  const cur = sessionChunkCount.get(projectId) ?? 0;
  const toInsert = orderedChunks.slice(0, Math.max(0, maxChunks - cur));
  if (toInsert.length === 0) return;

  const claimedDocs = new Set(toInsert.map(c => c.docId).filter(Boolean));
  claimedDocs.forEach(docId => indexed.add(docId));
  sessionChunkCount.set(projectId, cur + toInsert.length);
  try {
    await insertChunks(db, toInsert);
  } catch (err) {
    claimedDocs.forEach(docId => indexed.delete(docId));
    sessionChunkCount.set(projectId, Math.max(0, (sessionChunkCount.get(projectId) ?? 0) - toInsert.length));
    throw err;
  }
}

async function _ensureProjectIndexedInner(
  projectId: string,
  maxChunks: number,
  priorityDocIds?: string[],
  requiredDocIds?: string[]
): Promise<void> {
  const db = await getSessionDB(projectId);
  const indexed = getIndexedSet(projectId);

  const explicitIds = new Set<string>([...(priorityDocIds || []), ...(requiredDocIds || [])]);
  const allDocs = await listDocuments(projectId);
  // Keep default chat rehydration limited to primary captures, while always
  // honoring explicit research-stage filterDocIds / priorityDocIds (even when
  // tagged isResearchSource) so cross-stage retrieval never wipes out.
  const docs = allDocs.filter(d => isPrimaryCapture(d) || explicitIds.has(d.id));
  const missing = docs.filter(d => !indexed.has(d.id)).map(d => d.id);
  if (missing.length === 0) return;

  const rawChunks = await getChunksForDocs(missing);
  // Re-filter synchronously AFTER async IDB reads so concurrent adds aren't duplicated.
  const docLists = groupUnindexedChunks(rawChunks, indexed);
  const orderedChunks = interleaveDocChunks(docLists, explicitIds);
  await reserveAndInsertProjectChunks(projectId, db, indexed, orderedChunks, maxChunks);
}

/**
 * Add chunks to the in-memory index. Chunks MUST have their final `id` and
 * `docId` assigned (use the chunks returned by `saveDocument`).
 */
export async function addChunksToVectorStore(sessionId: string, chunks: Chunk[]) {
  const db = await getSessionDB(sessionId);
  const indexed = getIndexedSet(sessionId);

  const newChunks = chunks.filter(c => !c.docId || !indexed.has(c.docId));
  if (newChunks.length === 0) return;

  // Mark docs + reserve capacity synchronously BEFORE awaiting insertChunks
  // so concurrent workers cannot race and exceed MAX_SESSION_CHUNKS.
  newChunks.forEach(c => { if (c.docId) indexed.add(c.docId); });
  const cur = sessionChunkCount.get(sessionId) ?? 0;
  const room = Math.max(0, MAX_SESSION_CHUNKS - cur);
  const toInsert = newChunks.slice(0, room);
  const nextTotal = cur + toInsert.length;
  sessionChunkCount.set(sessionId, nextTotal);

  if (toInsert.length > 0) {
    try {
      await insertChunks(db, toInsert);
    } catch (err) {
      sessionChunkCount.set(sessionId, Math.max(0, (sessionChunkCount.get(sessionId) ?? 0) - toInsert.length));
      throw err;
    }
  }

  if (toInsert.length < newChunks.length) {
    crumb('vector', 'session index full — capped', { at: nextTotal, dropped: newChunks.length - toInsert.length });
  } else if ((cur >> 7) !== (nextTotal >> 7)) {
    crumb('vector', 'session chunks', { n: nextTotal });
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
  db: any,
  query: string,
  candidates: Chunk[],
  retrieveLimit: number
): Promise<void> {
  const words = meaningfulTokens(query).filter(w => w.length > 3 || /[぀-ヿ㐀-䶿一-鿿]/.test(w));
  if (words.length <= 1) return;
  const perWordLimit = Math.ceil(retrieveLimit / words.length);
  for (const word of words) {
    const wordResults = await runSearch(db, word, null, perWordLimit, 1);
    appendUniqueChunks(candidates, wordResults);
  }
}

async function runUnindexedDocFallback(
  sessionId: string,
  db: any,
  query: string,
  queryVector: number[] | null,
  candidates: Chunk[],
  retrieveLimit: number
): Promise<void> {
  try {
    const allDocs = await listDocuments(sessionId);
    const indexed = getIndexedSet(sessionId);
    const unindexedDocs = allDocs.filter(d => isPrimaryCapture(d) && !indexed.has(d.id));
    if (unindexedDocs.length === 0) return;

    const queryWords = meaningfulTokens(query).map(w => w.toLowerCase()).filter(w => w.length > 2);
    const matchingDocIds = unindexedDocs
      .filter(d => {
        const text = `${d.title || ''} ${(d as any).summary || ''} ${d.url || ''}`.toLowerCase();
        return queryWords.some(w => text.includes(w));
      })
      .map(d => d.id)
      .slice(0, 15);
    if (matchingDocIds.length === 0) return;

    const freshChunks = await getChunksForDocs(matchingDocIds);
    if (freshChunks.length === 0) return;

    await insertChunks(db, freshChunks.slice(0, 500));
    matchingDocIds.forEach(id => indexed.add(id));
    const newHits = await runSearch(db, query, queryVector, retrieveLimit, 2);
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
      for (const c of selected) (c as any).rerankScore = scoreOf.get(c);
      return selected;
    }
  } catch (e) {
    console.warn('Local reranking failed, returning candidate chunks directly', e);
  }
  return candidates.slice(0, limit);
}

export async function searchSessionChunks(
  sessionId: string,
  query: string,
  limit: number = 20,
  filterDocIds?: string[],
  opts?: SearchSessionOptions
): Promise<Chunk[]> {
  await ensureProjectIndexed(sessionId, MAX_SESSION_CHUNKS, opts?.priorityDocIds, filterDocIds);
  const db = await getSessionDB(sessionId);

  const searchTerms = await resolveHydeSearchTerms(query, opts);
  const queryVector = await fetchQueryEmbedding(searchTerms, !!opts?.priority);
  const retrieveLimit = limit * 3;

  // Strategy 1: Full query search with typo tolerance
  let candidateChunks = await runSearch(db, query, queryVector, retrieveLimit, 2);
  // Strategy 2: Individual keyword fallback
  if (candidateChunks.length < limit) {
    await runKeywordFallback(db, query, candidateChunks, retrieveLimit);
  }
  // Strategy 3: Un-indexed primary document fallback (large libraries)
  if (candidateChunks.length < limit) {
    await runUnindexedDocFallback(sessionId, db, query, queryVector, candidateChunks, retrieveLimit);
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
const LIBRARY_SESSION = '__library__';

export interface LibrarySearchHit {
  docId: string;
  anchorId: string;
  snippet: string;
}

let libraryRehydrating: Promise<void> | null = null;

async function ensureLibraryIndexed(): Promise<void> {
  if (libraryRehydrating) return libraryRehydrating;
  libraryRehydrating = (async () => {
    const db = await getSessionDB(LIBRARY_SESSION);
    const indexed = getIndexedSet(LIBRARY_SESSION);
    const docs = await listDocuments(); // no projectId → all documents
    const missing = docs.filter(d => !indexed.has(d.id)).map(d => d.id);
    if (missing.length === 0) return;
    const chunks = await getChunksForDocs(missing);
    const cur = sessionChunkCount.get(LIBRARY_SESSION) ?? 0;
    const room = Math.max(0, MAX_SESSION_CHUNKS - cur);
    const toInsert = chunks.slice(0, room);
    if (toInsert.length === 0) return;
    sessionChunkCount.set(LIBRARY_SESSION, cur + toInsert.length);
    try {
      await insertChunks(db, toInsert);
    } catch (err) {
      sessionChunkCount.set(LIBRARY_SESSION, Math.max(0, (sessionChunkCount.get(LIBRARY_SESSION) ?? 0) - toInsert.length));
      throw err;
    }
    const insertedDocs = new Set(toInsert.map(c => c.docId));
    missing.forEach(id => { if (insertedDocs.has(id)) indexed.add(id); });
  })().finally(() => {
    libraryRehydrating = null;
  });
  return libraryRehydrating;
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

/** Drop every in-memory index (project sessions + library). */
export function resetAllSessionIndexes(): void {
  sessionVectorDBs.clear();
  sessionInitPromises.clear();
  indexedDocIds.clear();
  sessionChunkCount.clear();
}

/** New captures/deletions must invalidate the library-wide index too. */
export function resetLibraryIndex(): void {
  resetSessionIndex(LIBRARY_SESSION);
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

async function runLexicalSearch(db: any, term: string, limit: number, tolerance: number): Promise<Chunk[]> {
  if (!term.trim()) return [];
  const res = await oramaSearch(db, {
    term,
    properties: ['text', 'heading', 'sectionPath'],
    limit,
    tolerance
  });
  return res.hits.map(hit => hit.document as unknown as Chunk);
}

async function runVectorSearch(db: any, queryVector: number[], limit: number): Promise<Chunk[]> {
  const res = await oramaSearch(db, {
    mode: 'vector',
    vector: { value: queryVector, property: 'embedding' },
    limit
  });
  return res.hits.map(hit => hit.document as unknown as Chunk);
}

/**
 * Run an Orama search with optional vector and typo tolerance, fused via RRF.
 */
async function runSearch(
  db: any,
  term: string,
  queryVector: number[] | null,
  limit: number,
  tolerance: number = 1
): Promise<Chunk[]> {
  try {
    if (queryVector) {
      const [lexicalHits, vectorHits] = await Promise.all([
        runLexicalSearch(db, term, limit, tolerance).catch(err => { console.warn('Lexical branch failed:', err); return []; }),
        runVectorSearch(db, queryVector, limit).catch(err => { console.warn('Vector branch failed:', err); return []; })
      ]);
      if (lexicalHits.length === 0) return vectorHits;
      if (vectorHits.length === 0) return lexicalHits;
      return reciprocalRankFusion(lexicalHits, vectorHits).slice(0, limit);
    }
    return await runLexicalSearch(db, term, limit, tolerance);
  } catch (e) {
    console.warn('Orama search failed for term:', term, e);
    return [];
  }
}
