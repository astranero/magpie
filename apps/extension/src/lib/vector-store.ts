import { create, insert, search as oramaSearch } from '@orama/orama';
import { Chunk, listDocuments, getChunksForDocs, isPrimaryCapture } from './db';
import { sendToOffscreen } from './offscreen-client';
import { crumb } from './crash-log';
import { meaningfulTokens } from './unicode-text';

// Hard ceiling on how many chunks the IN-MEMORY index holds per session. A deep
// research run indexes every scraped source's chunks live (some PDFs alone are
// 500+ chunks); unbounded, the Orama store — full text + a 384-float vector + a
// BM25 index per chunk — grew until it OOM-killed the whole MV3 service worker
// mid-gather (the confirmed crash: dies at ~source 30-40 regardless of URL). The
// chunks remain in IndexedDB (keyword/vector searchable after a capped
// rehydrate), so this only bounds the heap, matching the rehydrate cap below.
export const MAX_SESSION_CHUNKS = 3000;
const sessionChunkCount = new Map<string, number>();

export function getSessionChunkCount(sessionId: string): number {
  return sessionChunkCount.get(sessionId) ?? 0;
}

// ─────────────────────────────────────────────
// Session Vector Store (Orama BM25)
// ─────────────────────────────────────────────
// The MV3 service worker is killed after ~30s of inactivity, which wipes
// this in-memory index. `ensureProjectIndexed` transparently rehydrates
// the index from the IndexedDB chunk store on the next search.

const sessionVectorDBs = new Map<string, any>();
const sessionInitPromises = new Map<string, Promise<any>>();
// Tracks which docIds are already indexed per session, to avoid duplicate inserts.
const indexedDocIds = new Map<string, Set<string>>();

export function invalidateProjectVectorStore(sessionId: string): void {
  indexedDocIds.delete(sessionId);
  sessionVectorDBs.delete(sessionId);
  sessionInitPromises.delete(sessionId);
  sessionChunkCount.delete(sessionId);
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
        // English stemming mangles German/Finnish compounds and does nothing
        // for CJK. Exact-token matching is the language-agnostic default; the
        // vector + rerank legs supply the fuzziness.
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
  if (set) {
    set.delete(docId);
  }
}

async function insertChunks(db: any, chunks: Chunk[]) {
  let n = 0;
  for (const chunk of chunks) {
    // Bulk indexing is CPU-bound; yield a macrotask periodically so worker
    // message handlers stay responsive during research runs.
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

/**
 * Rehydrate the in-memory index with persisted chunks of the project's
 * documents that are not indexed yet (e.g. after a service worker restart).
 * Caps at maxChunks to avoid embedding thousands of chunks for large projects.
 */
// Prevent concurrent rehydration (chat question + research both calling this)
const rehydrating = new Map<string, Promise<void>>();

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

  // Re-filter synchronously AFTER async IDB reads so any doc inserted concurrently
  // via addChunksToVectorStore is never double-inserted into Orama.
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

  const docLists = Array.from(chunksByDoc.values());
  if (explicitIds.size > 0) {
    docLists.sort((a, b) => {
      const aPrio = a.length > 0 && explicitIds.has(a[0].docId) ? 1 : 0;
      const bPrio = b.length > 0 && explicitIds.has(b[0].docId) ? 1 : 0;
      return bPrio - aPrio;
    });
  }

  let maxLen = 0;
  for (const l of docLists) {
    if (l.length > maxLen) maxLen = l.length;
  }

  const orderedChunks: Chunk[] = [];
  for (let i = 0; i < maxLen; i++) {
    for (const l of docLists) {
      if (i < l.length) {
        orderedChunks.push(l[i]);
      }
    }
  }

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

/**
 * Add chunks to the in-memory index. Chunks MUST have their final `id` and
 * `docId` assigned (use the chunks returned by `saveDocument`).
 * Ephemeral chunks (deep research sources) may use a synthetic docId.
 */
export async function addChunksToVectorStore(sessionId: string, chunks: Chunk[]) {
  const db = await getSessionDB(sessionId);
  const indexed = getIndexedSet(sessionId);

  // Skip docs already indexed (e.g. rehydrated before this call landed)
  const newChunks = chunks.filter(c => !c.docId || !indexed.has(c.docId));
  if (newChunks.length === 0) return;

  // Mark docs synchronously so concurrent calls for the same docId do not double-insert.
  newChunks.forEach(c => { if (c.docId) indexed.add(c.docId); });

  // Reserve capacity synchronously BEFORE awaiting insertChunks so concurrent
  // workers (e.g. followReferences) cannot race and exceed MAX_SESSION_CHUNKS.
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
    // Log the running total every ~128 chunks so a crash shows how large the
    // in-memory store was (confirms/rules out the cumulative-memory cause).
    crumb('vector', 'session chunks', { n: nextTotal });
  }
}

export async function searchSessionChunks(
  sessionId: string,
  query: string,
  limit: number = 20,
  filterDocIds?: string[],
  opts?: {
    priority?: boolean;
    qualityBoost?: (docId: string) => number;
    priorityDocIds?: string[];
    hyde?: boolean;
    llmChatFn?: (sys: string, user: string) => Promise<string>;
  }
): Promise<Chunk[]> {
  // Rehydrate persisted chunks lost to a service worker restart. Pass the caller's
  // priority docs (e.g. the current research stage's fresh docs) so they're indexed
  // even when the session cap is already full of earlier docs.
  await ensureProjectIndexed(sessionId, MAX_SESSION_CHUNKS, opts?.priorityDocIds, filterDocIds);
  const db = await getSessionDB(sessionId);

  let searchTerms = query;
  if (opts?.hyde && opts?.llmChatFn) {
    try {
      const sys = "You are a research assistant. Write a brief, factual, hypothetical paragraph answering the query. Do not add disclaimers or preamble.";
      const hypotheticalDoc = await opts.llmChatFn(sys, `Query: ${query}`).catch(() => null);
      if (hypotheticalDoc && hypotheticalDoc.trim().length > 10) {
        searchTerms = hypotheticalDoc.trim();
        console.log(`[HyDE] Generated hypothetical document for "${query.slice(0, 40)}...": ${searchTerms.slice(0, 80)}...`);
      }
    } catch (e) {
      console.warn('[HyDE] Generation failed, falling back to original query', e);
    }
  }

  let queryVector: number[] | null = null;
  try {
    // Through the offscreen mutex (NOT raw sendMessage): a bare embed here runs
    // concurrently with a research run's ONNX batch → WASM OOM → renderer crash.
    // `priority` lets an interactive chat query jump ahead of the run's queue so
    // the panel answers in seconds instead of freezing until the run finishes.
    // Capped well below the 3-minute offscreen default: this is a live search
    // box, and lexical (BM25) search is a correct, near-instant fallback — an
    // uncached model needing a first-time network download (e.g. a fresh CI
    // profile) must not make every search wait minutes before showing results.
    const res: any = await sendToOffscreen({ action: 'OFFSCREEN_GET_EMBEDDINGS', texts: [searchTerms], kind: 'query' }, 15_000, { priority: !!opts?.priority });
    if (res?.ok && res.embeddings && res.embeddings[0]) {
      queryVector = res.embeddings[0];
    }
  } catch (e) {
    console.warn('Failed to generate query embedding, falling back to lexical search', e);
  }

  const retrieveLimit = limit * 3; // Retrieve more because we filter + rerank post-search

  // ── Strategy 1: Full query search with typo tolerance ──
  let candidateChunks = await runSearch(db, query, queryVector, retrieveLimit, 2);

  // ── Strategy 2: Keyword fallback — search individual words if full query returns few results ──
  if (candidateChunks.length < limit) {
    // Unicode-aware tokenization: split(/\s+/) saw a Japanese query as ONE word
    // and skipped the fallback entirely.
    const words = meaningfulTokens(query).filter(w => w.length > 3 || /[぀-ヿ㐀-䶿一-鿿]/.test(w));
    if (words.length > 1) {
      const existingIds = new Set(candidateChunks.map(c => (c as any).id || c.anchorId));
      for (const word of words) {
        const wordResults = await runSearch(db, word, null, Math.ceil(retrieveLimit / words.length), 1);
        for (const chunk of wordResults) {
          const cid = (chunk as any).id || chunk.anchorId;
          if (!existingIds.has(cid)) {
            candidateChunks.push(chunk);
            existingIds.add(cid);
          }
        }
      }
    }
  }

  // ── Strategy 3: Un-indexed Document Search (for large workspace libraries >2000 chunks) ──
  if (candidateChunks.length < limit) {
    try {
      const allDocs = await listDocuments(sessionId);
      const indexed = getIndexedSet(sessionId);
      const unindexedDocs = allDocs.filter(d => isPrimaryCapture(d) && !indexed.has(d.id));
      if (unindexedDocs.length > 0) {
        const queryWords = meaningfulTokens(query).map(w => w.toLowerCase()).filter(w => w.length > 2);
        const matchingDocIds = unindexedDocs.filter(d => {
          const text = `${d.title || ''} ${(d as any).summary || ''} ${d.url || ''}`.toLowerCase();
          return queryWords.some(w => text.includes(w));
        }).map(d => d.id).slice(0, 15);

        if (matchingDocIds.length > 0) {
          const freshChunks = await getChunksForDocs(matchingDocIds);
          if (freshChunks.length > 0) {
            await insertChunks(db, freshChunks.slice(0, 500));
            matchingDocIds.forEach(id => indexed.add(id));

            const newHits = await runSearch(db, query, queryVector, retrieveLimit, 2);
            const existingIds = new Set(candidateChunks.map(c => (c as any).id || c.anchorId));
            for (const chunk of newHits) {
              const cid = (chunk as any).id || chunk.anchorId;
              if (!existingIds.has(cid)) {
                candidateChunks.push(chunk);
                existingIds.add(cid);
              }
            }
          }
        }
      }
    } catch (e) {
      console.warn('Unindexed document fallback search failed:', e);
    }
  }

  // Application-level docId filtering (Orama doesn't support array IN filters)
  if (filterDocIds && filterDocIds.length > 0) {
    const docIdSet = new Set(filterDocIds);
    candidateChunks = candidateChunks.filter(c => docIdSet.has(c.docId));
  }

  if (candidateChunks.length === 0) return [];

  // Local Cross-Encoder Reranking + relevance gate (see gateRerankedChunks).
  // Through the offscreen mutex (NOT raw sendMessage): the rerank ONNX pass and
  // the query embedding above must never run at once, or the WASM heap OOMs and
  // crashes the renderer. Same interactive priority as the query embed.
  try {
    const rerankRes: any = await sendToOffscreen({
      action: 'OFFSCREEN_RERANK',
      query,
      passages: candidateChunks.map(c => c.text)
    }, undefined, { priority: !!opts?.priority });

    if (rerankRes?.ok && rerankRes.scores) {
      const scored = candidateChunks.map((chunk, idx) => ({
        chunk,
        score: rerankRes.scores[idx] ?? 0
      }));
      // Source-quality boost (citations/tier) reorders the top-k AMONG relevant
      // chunks — never admits an off-topic one (the gate stays on raw relevance).
      const boost = opts?.qualityBoost
        ? (c: Chunk) => opts.qualityBoost!((c as any).docId)
        : undefined;
      const selected = gateRerankedChunks(scored, limit, boost);
      // Tag each survivor with its rerank score so callers can judge
      // confidence (e.g. chat's web fallback fires when the best match is only
      // borderline noise). Additive field — chunk shape is otherwise unchanged.
      const scoreOf = new Map(scored.map(s => [s.chunk, s.score]));
      for (const c of selected) (c as any).rerankScore = scoreOf.get(c);
      return selected;
    }
  } catch (e) {
    console.warn('Local reranking failed, returning candidate chunks directly', e);
  }

  return candidateChunks.slice(0, limit);
}

// ── Rerank relevance gate (pure — unit tested) ──
// ms-marco-MiniLM logits: genuinely relevant pairs score ≳ 0, borderline
// sits around -4, and off-topic/boilerplate lands ≤ -8. Chunks below the
// gate are dropped entirely rather than padded up to `limit` — feeding the
// model irrelevant chunks is what produces bogus citations.
export const RERANK_MIN_SCORE = -4;
export const RERANK_JUNK_SCORE = -8;

// "Trust the workspace to answer" needs a HIGHER bar than "show this chunk".
// RERANK_MIN_SCORE (-4) is the display gate — borderline keyword overlap clears
// it, so a question like "weather tomorrow" pulls chunks that trip the citation
// refusal instead of escalating to the web. Genuine relevance is ≳ 0, so we
// only treat the workspace as authoritative when the best chunk clears 0.
export const CONFIDENT_MATCH_SCORE = 0;

/**
 * Does the retrieved set genuinely answer the query, or is it borderline
 * keyword noise? Chat uses this to decide whether to ground on the workspace
 * or fall through to a web search. Chunks carry a `rerankScore` (attached by
 * searchSessionChunks). When scores are absent the reranker was unavailable —
 * we don't second-guess a non-empty result then. Pure + unit-tested.
 */
export function isConfidentMatch(chunks: Array<{ rerankScore?: number }>): boolean {
  if (chunks.length === 0) return false;
  const scores = chunks
    .map(c => c.rerankScore)
    .filter((s): s is number => typeof s === 'number');
  if (scores.length === 0) return true; // reranker unavailable → keep the match
  return Math.max(...scores) > CONFIDENT_MATCH_SCORE;
}

/**
 * Relative "score cliff": when the top hit is confident (>0), candidates
 * scoring far below it are keyword-coincidence noise even if they clear the
 * absolute gate. Logit-space analog of the sigmoid-cliff pattern used in
 * production rerankers.
 */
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
    // Reorder the RELEVANT survivors by relevance + source-quality boost so the
    // report leans on high-citation / high-authority sources. The relevance GATE
    // above is untouched, so a high-quality but off-topic chunk still never enters.
    const ranked = boost
      ? [...relevant].sort((a, b) => (b.score + boost(b.chunk)) - (a.score + boost(a.chunk)))
      : relevant;
    return ranked.slice(0, limit).map(s => s.chunk);
  }
  // Nothing cleared the gate. Keep the 2 best only if they're at least
  // borderline — a query with no relevant sources should return none.
  return sorted
    .filter(s => s.score > RERANK_JUNK_SCORE)
    .slice(0, 2)
    .map(s => s.chunk);
}

// ── Library-wide search ──────────────────────
// A dedicated session key indexes EVERY stored document (not just one
// workspace) so the Lore view can search the whole collection. Rehydration
// is cheap: chunks carry persisted embeddings.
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
  sessionVectorDBs.delete(LIBRARY_SESSION);
  sessionInitPromises.delete(LIBRARY_SESSION);
  indexedDocIds.delete(LIBRARY_SESSION);
  sessionChunkCount.delete(LIBRARY_SESSION);
}

/**
 * Drop the in-memory index for a session. Ephemeral chunks (deep-research
 * sources) are only in memory, so this evicts them; persisted document
 * chunks are transparently rehydrated from IndexedDB on the next search.
 * Cheap: stored chunks carry their embeddings, so no re-embedding happens.
 */
export function resetSessionIndex(sessionId: string): void {
  sessionVectorDBs.delete(sessionId);
  sessionInitPromises.delete(sessionId);
  indexedDocIds.delete(sessionId);
  sessionChunkCount.delete(sessionId);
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

/**
 * Run an Orama search with optional vector and typo tolerance.
 * Uses Reciprocal Rank Fusion (RRF) to fuse separate vector and lexical runs
 * when queryVector is available.
 */
async function runSearch(db: any, term: string, queryVector: number[] | null, limit: number, tolerance: number = 1): Promise<Chunk[]> {
  try {
    // Pure Lexical Search (always run when term is non-empty, otherwise as fallback)
    const runLexical = async (): Promise<Chunk[]> => {
      if (!term.trim()) return [];
      const res = await oramaSearch(db, {
        term,
        properties: ['text', 'heading', 'sectionPath'],
        limit,
        tolerance
      });
      return res.hits.map(hit => hit.document as unknown as Chunk);
    };

    // Pure Vector Search
    const runVector = async (): Promise<Chunk[]> => {
      if (!queryVector) return [];
      const res = await oramaSearch(db, {
        mode: 'vector',
        vector: {
          value: queryVector,
          property: 'embedding'
        },
        limit
      });
      return res.hits.map(hit => hit.document as unknown as Chunk);
    };

    if (queryVector) {
      const [lexicalHits, vectorHits] = await Promise.all([
        runLexical().catch(err => { console.warn('Lexical branch failed:', err); return []; }),
        runVector().catch(err => { console.warn('Vector branch failed:', err); return []; })
      ]);
      
      if (lexicalHits.length === 0) return vectorHits;
      if (vectorHits.length === 0) return lexicalHits;
      return reciprocalRankFusion(lexicalHits, vectorHits).slice(0, limit);
    }

    return await runLexical();
  } catch (e) {
    console.warn('Orama search failed for term:', term, e);
    return [];
  }
}
