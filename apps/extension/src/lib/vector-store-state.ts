import { create, insert, removeMultiple, type AnyOrama } from '@orama/orama';
import type { Chunk } from './db';

// Hard ceiling on how many chunks the IN-MEMORY index holds per session so deep
// research runs cannot OOM-kill the MV3 service worker mid-gather. Chunks stay
// in IndexedDB for capped rehydration.
export const MAX_SESSION_CHUNKS = 3000;
export const LIBRARY_SESSION = '__library__';

const sessionChunkCount = new Map<string, number>();
const sessionVectorDBs = new Map<string, AnyOrama>();
const sessionInitPromises = new Map<string, Promise<AnyOrama>>();
const indexedDocIds = new Map<string, Set<string>>();
const sessionDocChunkIds = new Map<string, Map<string, Set<string>>>();

let globalEpoch = 0;
const sessionEpoch = new Map<string, number>();
const docEpoch = new Map<string, number>();

const rehydrating = new Map<string, Promise<void>>();
let libraryRehydrating: Promise<void> | null = null;

export function currentEpoch(sessionId: string): string {
  return `${globalEpoch}:${sessionEpoch.get(sessionId) ?? 0}`;
}

function currentDocEpoch(sessionId: string, docId: string): number {
  return docEpoch.get(`${sessionId}\0${docId}`) ?? 0;
}

export function getSessionChunkCount(sessionId: string): number {
  return sessionChunkCount.get(sessionId) ?? 0;
}

export function getIndexedSet(sessionId: string): Set<string> {
  let set = indexedDocIds.get(sessionId);
  if (!set) {
    set = new Set();
    indexedDocIds.set(sessionId, set);
  }
  return set;
}

export function getRehydrating(sessionId: string): Promise<void> | undefined {
  return rehydrating.get(sessionId);
}

export function setRehydrating(sessionId: string, promise: Promise<void>): void {
  rehydrating.set(sessionId, promise);
}

export function clearRehydratingIfMatch(sessionId: string, promise: Promise<void>): void {
  if (rehydrating.get(sessionId) === promise) rehydrating.delete(sessionId);
}

export function getLibraryRehydrating(): Promise<void> | null {
  return libraryRehydrating;
}

export function setLibraryRehydrating(promise: Promise<void>): void {
  libraryRehydrating = promise;
}

export function clearLibraryRehydratingIfMatch(promise: Promise<void>): void {
  if (libraryRehydrating === promise) libraryRehydrating = null;
}

export function resetSessionIndex(sessionId: string): void {
  sessionEpoch.set(sessionId, (sessionEpoch.get(sessionId) ?? 0) + 1);
  const prefix = `${sessionId}\0`;
  for (const key of docEpoch.keys()) {
    if (key.startsWith(prefix)) docEpoch.delete(key);
  }
  sessionVectorDBs.delete(sessionId);
  sessionInitPromises.delete(sessionId);
  indexedDocIds.delete(sessionId);
  sessionChunkCount.delete(sessionId);
  sessionDocChunkIds.delete(sessionId);
  rehydrating.delete(sessionId);
  if (sessionId === LIBRARY_SESSION) libraryRehydrating = null;
}

export function invalidateProjectVectorStore(sessionId: string): void {
  resetSessionIndex(sessionId);
}

/** Drop every in-memory index (project sessions + library). */
export function resetAllSessionIndexes(): void {
  globalEpoch++;
  sessionEpoch.clear();
  docEpoch.clear();
  sessionVectorDBs.clear();
  sessionInitPromises.clear();
  indexedDocIds.clear();
  sessionChunkCount.clear();
  sessionDocChunkIds.clear();
  rehydrating.clear();
  libraryRehydrating = null;
}

/** New captures/deletions must invalidate the library-wide index too. */
export function resetLibraryIndex(): void {
  resetSessionIndex(LIBRARY_SESSION);
}

async function initSessionDB(sessionId: string, epoch: string): Promise<AnyOrama> {
  const db = await create({
    schema: {
      id: 'string',
      docId: 'enum',
      anchorId: 'string',
      text: 'string',
      heading: 'string',
      sectionPath: 'string',
      embedding: 'vector[384]',
    },
    components: {
      tokenizer: {
        // Exact-token matching avoids mangling non-English compounds; vector + rerank supply fuzziness.
        stemming: false,
      },
    },
  });
  if (currentEpoch(sessionId) === epoch) {
    sessionVectorDBs.set(sessionId, db);
    if (!indexedDocIds.has(sessionId)) indexedDocIds.set(sessionId, new Set());
  }
  return db;
}

export async function getSessionDBWithEpoch(
  sessionId: string
): Promise<{ db: AnyOrama; epoch: string }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = sessionVectorDBs.get(sessionId);
    if (existing) return { db: existing, epoch: currentEpoch(sessionId) };

    let pending = sessionInitPromises.get(sessionId);
    if (!pending) {
      const epoch = currentEpoch(sessionId);
      const created = initSessionDB(sessionId, epoch).finally(() => {
        if (sessionInitPromises.get(sessionId) === created) {
          sessionInitPromises.delete(sessionId);
        }
      });
      sessionInitPromises.set(sessionId, created);
      pending = created;
    }
    const db = await pending;
    if (sessionVectorDBs.get(sessionId) === db) {
      return { db, epoch: currentEpoch(sessionId) };
    }
  }
  const epoch = currentEpoch(sessionId);
  const db = await initSessionDB(sessionId, epoch);
  return { db, epoch };
}

export async function getSessionDB(sessionId: string): Promise<AnyOrama> {
  const { db } = await getSessionDBWithEpoch(sessionId);
  return db;
}

function adjustSessionChunkCount(sessionId: string, delta: number, epoch: string): void {
  if (delta === 0 || currentEpoch(sessionId) !== epoch) return;
  const cur = sessionChunkCount.get(sessionId) ?? 0;
  sessionChunkCount.set(sessionId, Math.max(0, cur + delta));
}

function trackDocChunkId(sessionId: string, docId: string, chunkId: string): void {
  if (!docId) return;
  let docMap = sessionDocChunkIds.get(sessionId);
  if (!docMap) {
    docMap = new Map();
    sessionDocChunkIds.set(sessionId, docMap);
  }
  let ids = docMap.get(docId);
  if (!ids) {
    ids = new Set();
    docMap.set(docId, ids);
  }
  ids.add(chunkId);
}

function untrackDocChunkId(sessionId: string, docId: string, chunkId: string): void {
  if (!docId) return;
  const ids = sessionDocChunkIds.get(sessionId)?.get(docId);
  if (ids) ids.delete(chunkId);
}

export function invalidateDocInVectorStore(sessionId: string, docId: string): void {
  const epoch = currentEpoch(sessionId);
  const key = `${sessionId}\0${docId}`;
  docEpoch.set(key, (docEpoch.get(key) ?? 0) + 1);

  const set = indexedDocIds.get(sessionId);
  if (set) set.delete(docId);

  const docMap = sessionDocChunkIds.get(sessionId);
  const tracked = docMap?.get(docId);
  if (docMap) docMap.delete(docId);

  const db = sessionVectorDBs.get(sessionId);
  if (!db || !tracked || tracked.size === 0) return;

  const removed = removeMultiple(db, Array.from(tracked));
  if (typeof removed === 'number') {
    adjustSessionChunkCount(sessionId, -removed, epoch);
  } else {
    void removed
      .then((count) => adjustSessionChunkCount(sessionId, -count, epoch))
      .catch(() => {});
  }
}

function buildOramaChunkDoc(chunk: Chunk, id: string, docId: string) {
  const embedding =
    chunk.embedding && chunk.embedding.length === 384
      ? chunk.embedding
      : new Array(384).fill(0);
  return {
    id,
    docId,
    anchorId: chunk.anchorId,
    text: chunk.text,
    heading: chunk.heading,
    sectionPath: chunk.sectionPath,
    embedding,
  };
}

function isDocInvalidated(sessionId: string, docId: string, docEpochs: Map<string, number>): boolean {
  return !!docId && currentDocEpoch(sessionId, docId) !== docEpochs.get(docId);
}

function removeFromOramaSyncOrAsync(db: AnyOrama, ids: string[]): void {
  if (ids.length === 0) return;
  const rm = removeMultiple(db, ids);
  if (typeof rm !== 'number') void rm.catch(() => {});
}

async function insertChunksTracked(
  sessionId: string,
  db: AnyOrama,
  epoch: string,
  chunks: Chunk[],
  docEpochs: Map<string, number>,
  inserted: Array<{ id: string; docId: string }>
): Promise<number> {
  let n = 0;
  let skipped = 0;
  for (const chunk of chunks) {
    if (++n % 25 === 0) await new Promise<void>(r => setTimeout(r, 0));
    if (currentEpoch(sessionId) !== epoch) return skipped;

    const docId = chunk.docId ?? '';
    if (isDocInvalidated(sessionId, docId, docEpochs)) {
      skipped++;
      continue;
    }

    const id = chunk.id ?? crypto.randomUUID();
    await insert(db, buildOramaChunkDoc(chunk, id, docId));
    if (currentEpoch(sessionId) !== epoch) return skipped;

    if (isDocInvalidated(sessionId, docId, docEpochs)) {
      removeFromOramaSyncOrAsync(db, [id]);
      skipped++;
      continue;
    }

    trackDocChunkId(sessionId, docId, id);
    inserted.push({ id, docId });
  }
  return skipped;
}

function collectClaimedDocs(
  sessionId: string,
  toInsert: Chunk[]
): { claimedDocs: Set<string>; docEpochs: Map<string, number> } {
  const claimedDocs = new Set<string>();
  const docEpochs = new Map<string, number>();
  for (const c of toInsert) {
    if (!c.docId) continue;
    claimedDocs.add(c.docId);
    if (!docEpochs.has(c.docId)) {
      docEpochs.set(c.docId, currentDocEpoch(sessionId, c.docId));
    }
  }
  return { claimedDocs, docEpochs };
}

interface RollbackInsertParams {
  sessionId: string;
  db: AnyOrama;
  epoch: string;
  claimedDocs: Set<string>;
  docEpochs: Map<string, number>;
  inserted: Array<{ id: string; docId: string }>;
  reservedCount: number;
}

function rollbackFailedInsert(params: RollbackInsertParams): void {
  const { sessionId, db, epoch, claimedDocs, docEpochs, inserted, reservedCount } = params;
  if (currentEpoch(sessionId) !== epoch) return;

  const idsToRemove: string[] = [];
  let alreadyRemovedByInvalidation = 0;
  for (const item of inserted) {
    if (isDocInvalidated(sessionId, item.docId, docEpochs)) {
      alreadyRemovedByInvalidation++;
    } else {
      idsToRemove.push(item.id);
      untrackDocChunkId(sessionId, item.docId, item.id);
    }
  }
  removeFromOramaSyncOrAsync(db, idsToRemove);

  const indexed = indexedDocIds.get(sessionId);
  if (indexed) {
    for (const docId of claimedDocs) {
      if (!isDocInvalidated(sessionId, docId, docEpochs)) indexed.delete(docId);
    }
  }

  const refund = Math.max(0, reservedCount - alreadyRemovedByInvalidation);
  adjustSessionChunkCount(sessionId, -refund, epoch);
}

export interface ReserveInsertResult {
  reserved: number;
  dropped: number;
  prevCount: number;
  nextCount: number;
}

export async function reserveAndInsertChunks(
  sessionId: string,
  db: AnyOrama,
  epoch: string,
  chunks: Chunk[],
  maxChunks: number
): Promise<ReserveInsertResult> {
  const cur = sessionChunkCount.get(sessionId) ?? 0;
  if (currentEpoch(sessionId) !== epoch || chunks.length === 0) {
    return { reserved: 0, dropped: 0, prevCount: cur, nextCount: cur };
  }

  const indexed = getIndexedSet(sessionId);
  const room = Math.max(0, maxChunks - cur);
  const toInsert = chunks.slice(0, room);
  const dropped = chunks.length - toInsert.length;
  if (toInsert.length === 0) {
    return { reserved: 0, dropped, prevCount: cur, nextCount: cur };
  }

  const { claimedDocs, docEpochs } = collectClaimedDocs(sessionId, toInsert);
  claimedDocs.forEach((docId) => indexed.add(docId));
  const nextTotal = cur + toInsert.length;
  sessionChunkCount.set(sessionId, nextTotal);

  const inserted: Array<{ id: string; docId: string }> = [];
  try {
    const skipped = await insertChunksTracked(sessionId, db, epoch, toInsert, docEpochs, inserted);
    if (skipped > 0 && currentEpoch(sessionId) === epoch) {
      adjustSessionChunkCount(sessionId, -skipped, epoch);
    }
    const finalCount = currentEpoch(sessionId) === epoch
      ? (sessionChunkCount.get(sessionId) ?? nextTotal)
      : cur;
    return { reserved: toInsert.length - skipped, dropped, prevCount: cur, nextCount: finalCount };
  } catch (err) {
    rollbackFailedInsert({
      sessionId, db, epoch, claimedDocs, docEpochs, inserted, reservedCount: toInsert.length,
    });
    throw err;
  }
}
