// ─────────────────────────────────────────────
// Library Re-indexing & Embedding-Model Migration
// ─────────────────────────────────────────────

import { getDocument, getDocumentCount, listDocumentIds, getChunksForDoc, replaceChunksForDoc } from '../../lib/db';
import { chunkDocument, makeDocShortId } from '../../lib/chunker';
import { needsReembed } from '../../lib/reindex-helper';
import { resetAllSessionIndexes } from '../../lib/vector-store';
import { sendToOffscreen } from '../../lib/offscreen-client';
import { crumb } from '../../lib/crash-log';

let reindexRunning = false;
let pendingEmbeddingMigration = false;
let migrationRunning = false;
const REINDEX_EMBED_BATCH = 64;
const EMBED_MODEL_STORAGE_KEY = 'vesper-embedding-model';
const LEGACY_EMBED_MODEL_STORAGE_KEY = 'magpie-embedding-model';
const CURRENT_EMBED_MODEL = 'multilingual-e5-small';

function formatReindexError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function embedRawChunksBatched(texts: string[]): Promise<{ embeddings: (number[] | undefined)[]; hadFailure: boolean }> {
  const embeddings: (number[] | undefined)[] = [];
  let hadFailure = false;
  for (let i = 0; i < texts.length; i += REINDEX_EMBED_BATCH) {
    const slice = texts.slice(i, i + REINDEX_EMBED_BATCH);
    try {
      const res: any = await sendToOffscreen({ action: 'OFFSCREEN_GET_EMBEDDINGS', texts: slice }, 90_000);
      const batch = res?.ok && Array.isArray(res.embeddings) ? res.embeddings : [];
      if (!res?.ok || batch.length < slice.length) hadFailure = true;
      for (let j = 0; j < slice.length; j++) embeddings.push(batch[j]);
    } catch {
      hadFailure = true;
      for (let j = 0; j < slice.length; j++) embeddings.push(undefined);
    }
  }
  return { embeddings, hadFailure };
}

async function reindexSingleDocument(
  doc: { id: string; title: string; content?: string },
  forceReembed: boolean
): Promise<'skipped' | 'reindexed' | 'failed'> {
  if (!doc.content) return 'skipped';
  const raw = chunkDocument({ docShortId: makeDocShortId(doc.id), content: doc.content });
  const existing = await getChunksForDoc(doc.id);
  if (!needsReembed(existing, raw, forceReembed)) return 'skipped';

  const { embeddings, hadFailure } = await embedRawChunksBatched(raw.map(c => c.text));
  const hasAnyVec = embeddings.some(e => Array.isArray(e) && e.length === 384);
  if (!hadFailure || hasAnyVec || existing.length === 0) {
    const withVecs = raw.map((c, i) => ({ ...c, embedding: embeddings[i] }));
    await replaceChunksForDoc(doc.id, withVecs);
  }
  return hadFailure ? 'failed' : 'reindexed';
}

async function processDocumentIdForReindex(
  docId: string,
  forceReembed: boolean,
  total: number,
  counts: { done: number; skipped: number; failed: number },
  ch: BroadcastChannel
): Promise<void> {
  let title = docId;
  try {
    const doc = await getDocument(docId);
    if (!doc) {
      counts.skipped++;
      counts.done++;
      return;
    }
    title = doc.title;
    const outcome = await reindexSingleDocument(doc, forceReembed);
    if (outcome === 'skipped') counts.skipped++;
    if (outcome === 'failed') counts.failed++;
    counts.done++;
    ch.postMessage({
      type: 'reindex-progress', done: counts.done, total, title,
      ...(outcome === 'skipped' && doc.content ? { skipped: true } : {})
    });
  } catch (e: unknown) {
    counts.failed++;
    counts.done++;
    ch.postMessage({
      type: 'reindex-progress', done: counts.done, total, title, error: formatReindexError(e)
    });
  }
}

async function runEmbeddingMigrationPass(): Promise<void> {
  if (migrationRunning) return;
  if (reindexRunning) {
    pendingEmbeddingMigration = true;
    return;
  }
  reindexRunning = true;
  migrationRunning = true;
  try {
    const result = await runReindexPass(true);
    if (result.failed === 0) {
      await chrome.storage.local.set({ [EMBED_MODEL_STORAGE_KEY]: CURRENT_EMBED_MODEL });
    }
  } catch (e) {
    console.warn('[SW] embedding-model migration pass failed', e);
  } finally {
    migrationRunning = false;
  }
}

export async function runReindexPass(forceReembed: boolean): Promise<{ done: number; skipped: number; failed: number; total: number }> {
  reindexRunning = true;
  let ch: BroadcastChannel | null = null;
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo?.().catch(() => {}); }, 20000);
  try {
    ch = new BroadcastChannel('ai_research_assistant_import');
    const docIds = await listDocumentIds();
    const counts = { done: 0, skipped: 0, failed: 0 };
    for (const docId of docIds) {
      await processDocumentIdForReindex(docId, forceReembed, docIds.length, counts, ch);
      await new Promise(r => setTimeout(r, 0));
    }
    resetAllSessionIndexes();
    ch.postMessage({ type: 'reindex-complete', ...counts, total: docIds.length });
    return { ...counts, total: docIds.length };
  } catch (e: unknown) {
    const errMsg = formatReindexError(e);
    console.warn('[SW] reindex pass failed:', e);
    ch?.postMessage({ type: 'reindex-progress', done: 0, total: 0, title: 'Library', error: errMsg });
    return { done: 0, skipped: 0, failed: 1, total: 0 };
  } finally {
    clearInterval(keepAlive);
    reindexRunning = false;
    ch?.close();
    if (pendingEmbeddingMigration && !migrationRunning) {
      pendingEmbeddingMigration = false;
      queueMicrotask(() => { void runEmbeddingMigrationPass(); });
    }
  }
}

export async function handleReindexLibrary(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (reindexRunning) return { success: false, error: 'Re-index already running' };
  reindexRunning = true;
  const forceReembed = request?.force === true;
  void runReindexPass(forceReembed).catch((e) => {
    console.warn('[SW] unhandled reindex failure:', e);
  });
  return { success: true, started: true };
}

export async function checkEmbeddingModelMigration(): Promise<void> {
  try {
    const s = await chrome.storage.local.get([EMBED_MODEL_STORAGE_KEY, LEGACY_EMBED_MODEL_STORAGE_KEY]);
    if (s[EMBED_MODEL_STORAGE_KEY] === CURRENT_EMBED_MODEL || s[LEGACY_EMBED_MODEL_STORAGE_KEY] === CURRENT_EMBED_MODEL) {
      if (s[EMBED_MODEL_STORAGE_KEY] !== CURRENT_EMBED_MODEL) {
        await chrome.storage.local.set({ [EMBED_MODEL_STORAGE_KEY]: CURRENT_EMBED_MODEL });
      }
      return;
    }
    const docCount = await getDocumentCount();
    if (docCount === 0) {
      await chrome.storage.local.set({ [EMBED_MODEL_STORAGE_KEY]: CURRENT_EMBED_MODEL });
      return;
    }
    crumb('sw', 'embedding model changed — background re-index', { docs: docCount });
    chrome.runtime.sendMessage({
      action: 'DEEP_RESEARCH_LOG',
      status: '[INDEX] Upgrading the search index for multilingual support… (one-time, runs in background)'
    }).catch(() => {});
    if (reindexRunning) {
      pendingEmbeddingMigration = true;
      return;
    }
    await runEmbeddingMigrationPass();
  } catch (e) {
    console.warn('[SW] embedding-model migration check failed', e);
  }
}

export function scheduleEmbeddingModelMigration(): void {
  setTimeout(() => { void checkEmbeddingModelMigration(); }, 8000);
}
