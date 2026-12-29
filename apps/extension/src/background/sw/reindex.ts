// ─────────────────────────────────────────────
// Library Re-indexing & Embedding-Model Migration
// ─────────────────────────────────────────────

import { listDocuments, getChunksForDoc, replaceChunksForDoc } from '../../lib/db';
import { chunkDocument, makeDocShortId } from '../../lib/chunker';
import { needsReembed } from '../../lib/reindex-helper';
import { resetAllSessionIndexes } from '../../lib/vector-store';
import { sendToOffscreen } from '../../lib/offscreen-client';
import { crumb } from '../../lib/crash-log';

let reindexRunning = false;
const REINDEX_EMBED_BATCH = 64;
const EMBED_MODEL_STORAGE_KEY = 'magpie-embedding-model';
const CURRENT_EMBED_MODEL = 'multilingual-e5-small';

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

export async function runReindexPass(forceReembed: boolean): Promise<{ done: number; skipped: number; failed: number; total: number }> {
  const ch = new BroadcastChannel('ai_research_assistant_import');
  const keepAlive = setInterval(() => { chrome.runtime.getPlatformInfo?.().catch(() => {}); }, 20000);
  try {
    const docs = await listDocuments();
    let done = 0;
    let skipped = 0;
    let failed = 0;
    for (const doc of docs) {
      try {
        const outcome = await reindexSingleDocument(doc, forceReembed);
        if (outcome === 'skipped') skipped++;
        if (outcome === 'failed') failed++;
        done++;
        ch.postMessage({
          type: 'reindex-progress', done, total: docs.length, title: doc.title,
          ...(outcome === 'skipped' && doc.content ? { skipped: true } : {})
        });
      } catch (e: any) {
        failed++;
        ch.postMessage({ type: 'reindex-progress', done, total: docs.length, title: doc.title, error: e.message });
      }
      await new Promise(r => setTimeout(r, 0));
    }
    resetAllSessionIndexes();
    ch.postMessage({ type: 'reindex-complete', done, skipped, failed, total: docs.length });
    return { done, skipped, failed, total: docs.length };
  } finally {
    clearInterval(keepAlive);
    reindexRunning = false;
    ch.close();
  }
}

export async function handleReindexLibrary(request?: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (reindexRunning) return { success: false, error: 'Re-index already running' };
  reindexRunning = true;
  const forceReembed = request?.force === true;
  void runReindexPass(forceReembed);
  return { success: true, started: true };
}

async function checkEmbeddingModelMigration(): Promise<void> {
  try {
    const s = await chrome.storage.local.get([EMBED_MODEL_STORAGE_KEY]);
    if (s[EMBED_MODEL_STORAGE_KEY] === CURRENT_EMBED_MODEL) return;
    const docs = await listDocuments();
    if (docs.length === 0) {
      await chrome.storage.local.set({ [EMBED_MODEL_STORAGE_KEY]: CURRENT_EMBED_MODEL });
      return;
    }
    crumb('sw', 'embedding model changed — background re-index', { docs: docs.length });
    chrome.runtime.sendMessage({
      action: 'DEEP_RESEARCH_LOG',
      status: '[INDEX] Upgrading the search index for multilingual support… (one-time, runs in background)'
    }).catch(() => {});
    if (!reindexRunning) {
      reindexRunning = true;
      const result = await runReindexPass(true);
      if (result.failed === 0) {
        await chrome.storage.local.set({ [EMBED_MODEL_STORAGE_KEY]: CURRENT_EMBED_MODEL });
      }
    }
  } catch (e) {
    console.warn('[SW] embedding-model migration check failed', e);
  }
}

export function scheduleEmbeddingModelMigration(): void {
  setTimeout(() => { void checkEmbeddingModelMigration(); }, 8000);
}
