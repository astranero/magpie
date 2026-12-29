// ─────────────────────────────────────────────
// IndexedDB Storage Layer — AI Research Assistant
// ─────────────────────────────────────────────
// Local-first document storage with semantic chunks.
// No external dependencies — pure IndexedDB API.

import { sendToOffscreen } from './offscreen-client';
import { makeDocShortId } from './chunker';
import type { Chunk } from './db-types';
import {
  openDB, generateId, tx, reqToPromise, txComplete, notifySync,
  getById, getByIndex, mutateRecord, updateTimestampedField,
  deleteAllByIndexKey, deleteDocRecordsInTx, deleteOrphanChildrenInStore,
  forEachStoreRecord, listAllDocuments,
  type Project, type Chat, type StoredDocument, type SaveDocumentResult,
} from './db-core';
import { getChunksForDoc } from './db-records';

export type { Chunk };
export { isPrimaryCapture } from './db-core';
export type {
  Project, Chat, StoredDocument, ChatMessage,
  CitationRef, SaveDocumentResult, DocImage, SyncStats,
} from './db-core';
export {
  createChat, listChats, updateChatTitle, deleteChat,
  getSetting, setSetting,
  saveChatMessage, getChatHistory, clearChatHistory, truncateChatFrom,
  isSyncEligible, getUnsyncedDocuments, getSyncStats, getKnownDriveFileIds, resetSyncStatus,
  saveDocImages, getDocImage, listDocImages,
  saveChunksOnly, deleteChunksByDocIds, getChunksForDoc, getChunksForDocs,
  getAllChunks, getChunkByAnchor, searchChunks,
} from './db-records';

const EMBED_CALL_BATCH = 64;
const EMBED_BATCH_TIMEOUT_MS = 45_000;

function isValidEmbeddingVector(v: unknown): v is number[] {
  return Array.isArray(v) && v.length > 0;
}

async function embedBatchSlice(
  slice: string[],
  startIndex: number
): Promise<{ vectors: (number[] | null)[]; timedOut: boolean }> {
  try {
    const res: any = await sendToOffscreen(
      { action: 'OFFSCREEN_GET_EMBEDDINGS', texts: slice },
      EMBED_BATCH_TIMEOUT_MS
    );
    const emb: any[] = res?.ok && Array.isArray(res.embeddings) ? res.embeddings : [];
    return {
      vectors: slice.map((_, j) => (isValidEmbeddingVector(emb[j]) ? emb[j] : null)),
      timedOut: false,
    };
  } catch (e) {
    const timedOut = /timed out/i.test(String((e as any)?.message || e));
    const suffix = timedOut ? ' (embedder stalled — skipping rest)' : '';
    console.warn('[embed] batch %d-%d failed, chunks stored vector-less%s:', startIndex, startIndex + slice.length, suffix, e);
    return { vectors: new Array<null>(slice.length).fill(null), timedOut };
  }
}

async function embedTextsBatched(texts: string[]): Promise<(number[] | null)[]> {
  const out: (number[] | null)[] = [];
  let stalled = false;
  for (let i = 0; i < texts.length; i += EMBED_CALL_BATCH) {
    const slice = texts.slice(i, i + EMBED_CALL_BATCH);
    if (stalled) {
      out.push(...new Array<null>(slice.length).fill(null));
      continue;
    }
    const { vectors, timedOut } = await embedBatchSlice(slice, i);
    out.push(...vectors);
    if (timedOut) stalled = true;
  }
  return out;
}

// ── Project Operations ──

export async function createProject(title: string): Promise<string> {
  const db = await openDB();
  const id = generateId();
  const now = new Date().toISOString();
  const project: Project = { id, title, documentIds: [], createdAt: now, updatedAt: now };
  const chat: Chat = { id, projectId: id, title: 'Main Chat', createdAt: now, updatedAt: now };

  const transaction = tx(db, ['projects', 'chats'], 'readwrite');
  transaction.objectStore('projects').put(project);
  transaction.objectStore('chats').put(chat);
  await txComplete(transaction);
  notifySync();
  return id;
}

export async function listProjects(): Promise<Project[]> {
  const db = await openDB();
  const transaction = tx(db, 'projects');
  const projects = await reqToPromise<Project[]>(transaction.objectStore('projects').getAll());
  return projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getProject(id: string): Promise<Project | undefined> {
  return getById<Project>('projects', id);
}

export function updateProjectTitle(id: string, title: string): Promise<void> {
  return updateTimestampedField<Project, 'title'>('projects', id, 'title', title);
}

/** Set the persistent instructions/context for a workspace. */
export function updateProjectRules(id: string, rules: string): Promise<void> {
  return updateTimestampedField<Project, 'rules'>('projects', id, 'rules', rules);
}

export async function linkDocumentToProject(projectId: string, documentId: string): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, ['projects', 'documents'], 'readwrite');
  const store = transaction.objectStore('projects');
  const project = await reqToPromise<Project | undefined>(store.get(projectId));
  if (!project) {
    await txComplete(transaction);
    return;
  }
  const docStore = transaction.objectStore('documents');
  const doc = await reqToPromise<StoredDocument | undefined>(docStore.get(documentId));
  if (!doc) {
    await txComplete(transaction);
    return;
  }
  let changed = false;
  if (!project.documentIds) project.documentIds = [];
  if (!project.documentIds.includes(documentId)) {
    project.documentIds.push(documentId);
    project.updatedAt = new Date().toISOString();
    store.put(project);
    changed = true;
  }
  if (doc.projectId !== projectId) {
    doc.projectId = projectId;
    docStore.put(doc);
    changed = true;
  }
  await txComplete(transaction);
  if (changed) notifySync();
}

export async function unlinkDocumentFromProject(projectId: string, documentId: string): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, ['projects', 'documents'], 'readwrite');
  const projectStore = transaction.objectStore('projects');
  const docStore = transaction.objectStore('documents');

  const project = await reqToPromise<Project | undefined>(projectStore.get(projectId));
  if (project?.documentIds?.includes(documentId)) {
    project.documentIds = project.documentIds.filter(id => id !== documentId);
    project.updatedAt = new Date().toISOString();
    projectStore.put(project);
  }

  const doc = await reqToPromise<StoredDocument | undefined>(docStore.get(documentId));
  if (doc && doc.projectId === projectId) {
    const allProjects = await reqToPromise<Project[]>(projectStore.getAll());
    const fallback = allProjects.find(p => p.id !== projectId && p.documentIds?.includes(documentId));
    if (fallback) {
      doc.projectId = fallback.id;
    } else {
      delete doc.projectId;
    }
    docStore.put(doc);
  }

  await txComplete(transaction);
  notifySync();
}

async function resolveProjectDocDeletion(
  transaction: IDBTransaction,
  deletedProjectId: string,
  allProjects: Project[]
): Promise<string[]> {
  const target = allProjects.find(p => p.id === deletedProjectId);
  const otherProjects = allProjects.filter(p => p.id !== deletedProjectId);
  const otherProjectIds = new Set(otherProjects.map(p => p.id));
  const otherOwnerByDocId = new Map<string, string>();
  for (const p of otherProjects) {
    for (const docId of p.documentIds ?? []) {
      if (!otherOwnerByDocId.has(docId)) otherOwnerByDocId.set(docId, p.id);
    }
  }

  const docStore = transaction.objectStore('documents');
  const legacyDocIds = await reqToPromise<IDBValidKey[]>(
    docStore.index('projectId').getAllKeys(deletedProjectId)
  );
  const candidates = new Set<string>([
    ...(target?.documentIds ?? []),
    ...(legacyDocIds as string[]),
  ]);

  const deletable: string[] = [];
  for (const docId of candidates) {
    const doc = await reqToPromise<StoredDocument | undefined>(docStore.get(docId));
    const survivingOwner = otherOwnerByDocId.get(docId)
      ?? (doc?.projectId && otherProjectIds.has(doc.projectId) ? doc.projectId : undefined);
    if (survivingOwner) {
      if (doc && doc.projectId === deletedProjectId) {
        doc.projectId = survivingOwner;
        docStore.put(doc);
      }
    } else {
      deletable.push(docId);
    }
  }
  return deletable;
}

export async function deleteProject(id: string): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, ['projects', 'chats', 'documents', 'chunks', 'chatHistory', 'docImages'], 'readwrite');
  const projectStore = transaction.objectStore('projects');
  const allProjects = await reqToPromise<Project[]>(projectStore.getAll());
  const docIdsToDelete = await resolveProjectDocDeletion(transaction, id, allProjects);

  projectStore.delete(id);

  const chatStore = transaction.objectStore('chats');
  const chatHistoryStore = transaction.objectStore('chatHistory');
  const chatKeys = await reqToPromise<IDBValidKey[]>(chatStore.index('projectId').getAllKeys(id));
  for (const cKey of chatKeys) {
    chatStore.delete(cKey);
    await deleteAllByIndexKey(chatHistoryStore, 'chatId', cKey);
  }

  await deleteDocRecordsInTx(transaction, docIdsToDelete);
  await txComplete(transaction);
  notifySync();
}

/**
 * Delete all documents not linked to any workspace (by `Project.documentIds` or
 * a valid `doc.projectId`), plus any orphaned chunks/docImages whose parent
 * document no longer exists. Returns the count of deleted documents.
 */
export async function deleteOrphanDocuments(): Promise<number> {
  const db = await openDB();
  const writeTx = tx(db, ['projects', 'documents', 'chunks', 'docImages'], 'readwrite');
  const allProjects = await reqToPromise<Project[]>(writeTx.objectStore('projects').getAll());
  const projectIds = new Set(allProjects.map(p => p.id));
  const linkedDocIds = new Set<string>();
  for (const p of allProjects) {
    for (const docId of p.documentIds ?? []) linkedDocIds.add(docId);
  }

  const docStore = writeTx.objectStore('documents');
  const validDocIds = new Set<string>();
  let deletedDocs = 0;

  await forEachStoreRecord<StoredDocument>(docStore, (doc, cursor) => {
    const isLinked = linkedDocIds.has(doc.id) || Boolean(doc.projectId && projectIds.has(doc.projectId));
    if (isLinked) {
      validDocIds.add(doc.id);
    } else {
      cursor.delete();
      deletedDocs++;
    }
  });

  const orphanChunks = await deleteOrphanChildrenInStore(writeTx.objectStore('chunks'), validDocIds);
  const orphanImages = await deleteOrphanChildrenInStore(writeTx.objectStore('docImages'), validDocIds);

  await txComplete(writeTx);
  if (deletedDocs > 0 || orphanChunks > 0 || orphanImages > 0) notifySync();
  return deletedDocs;
}

// ── Document Operations ──

export function findExistingDocumentByUrl(url: string): Promise<StoredDocument | undefined> {
  return getByIndex<StoredDocument>('documents', 'url', url);
}

function finalizeChunksForDoc(docId: string, chunks: Omit<Chunk, 'id' | 'docId'>[]): Chunk[] {
  const anchorPrefix = makeDocShortId(docId) + '.';
  return chunks.map(chunk => ({
    ...chunk,
    id: generateId(),
    docId,
    anchorId: chunk.anchorId.replace(/^[^.]+\./, anchorPrefix),
  }));
}

export async function saveDocument(
  doc: Omit<StoredDocument, 'id' | 'enabled'> & { enabled?: boolean },
  chunks: Omit<Chunk, 'id' | 'docId'>[],
  opts: { deferEmbed?: boolean } = {}
): Promise<SaveDocumentResult> {
  if (doc.url) {
    const existing = await findExistingDocumentByUrl(doc.url);
    if (existing) {
      console.log(`[DB] Document with URL already exists, skipping: ${doc.url}`);
      return { id: existing.id, chunks: [], isDuplicate: true, existingId: existing.id };
    }
  }

  const db = await openDB();
  const id = generateId();
  const finalChunks = finalizeChunksForDoc(id, chunks);

  if (!opts.deferEmbed) {
    const embs = await embedTextsBatched(finalChunks.map(c => c.text));
    embs.forEach((embedding, idx) => { if (embedding && finalChunks[idx]) finalChunks[idx].embedding = embedding; });
  }

  const transaction = tx(db, ['documents', 'chunks'], 'readwrite');
  const docStore = transaction.objectStore('documents');
  if (doc.url) {
    const existing = await reqToPromise<StoredDocument | undefined>(docStore.index('url').get(doc.url));
    if (existing) {
      await txComplete(transaction);
      console.log(`[DB] Document with URL already exists, skipping: ${doc.url}`);
      return { id: existing.id, chunks: [], isDuplicate: true, existingId: existing.id };
    }
  }
  docStore.put({
    ...doc,
    id,
    enabled: doc.enabled ?? true,
    ...(opts.deferEmbed ? { pendingEmbed: true } : {}),
  });
  const chunkStore = transaction.objectStore('chunks');
  for (const chunk of finalChunks) chunkStore.put(chunk);

  await txComplete(transaction);
  notifySync();
  return { id, chunks: finalChunks };
}

/**
 * Replace ALL chunks of a document (re-chunk/re-embed pass).
 * Aborts without writing if the parent document was deleted in the meantime.
 */
export async function replaceChunksForDoc(docId: string, chunks: Omit<Chunk, 'id' | 'docId'>[]): Promise<Chunk[]> {
  const db = await openDB();
  const finalChunks = finalizeChunksForDoc(docId, chunks);
  const transaction = tx(db, ['documents', 'chunks'], 'readwrite');
  const doc = await reqToPromise<StoredDocument | undefined>(transaction.objectStore('documents').get(docId));
  if (!doc) {
    await txComplete(transaction);
    return [];
  }

  const store = transaction.objectStore('chunks');
  await deleteAllByIndexKey(store, 'docId', docId);
  for (const c of finalChunks) store.put(c);
  await txComplete(transaction);
  return finalChunks;
}

/**
 * Backfill embeddings for a doc saved with `deferEmbed`.
 * Throws if all embedding batches fail so `pendingEmbed` stays set for retry,
 * and verifies atomically that the document and its chunk snapshot were not
 * deleted or concurrently replaced before writing.
 */
export async function embedChunksForDoc(docId: string): Promise<Chunk[]> {
  const existing = await getChunksForDoc(docId);
  if (existing.length === 0) return [];
  const expectedIds = existing.map(c => c.id);

  const embs = await embedTextsBatched(existing.map(c => c.text));
  if (!embs.some(isValidEmbeddingVector)) {
    throw new Error('Embedding failed for all chunks');
  }

  const withVecs: Omit<Chunk, 'id' | 'docId'>[] = existing.map((c, i) => {
    const { id: _id, docId: _docId, ...rest } = c;
    return { ...rest, embedding: embs[i] ?? c.embedding };
  });
  const finalChunks = finalizeChunksForDoc(docId, withVecs);

  const db = await openDB();
  const transaction = tx(db, ['documents', 'chunks'], 'readwrite');
  const docStore = transaction.objectStore('documents');
  const chunkStore = transaction.objectStore('chunks');

  const doc = await reqToPromise<StoredDocument | undefined>(docStore.get(docId));
  if (!doc) {
    await txComplete(transaction);
    return [];
  }

  const currentChunks = (await reqToPromise<Chunk[]>(chunkStore.index('docId').getAll(docId)))
    .sort((a, b) => a.chunkIndex - b.chunkIndex);
  const snapshotMatches = currentChunks.length === expectedIds.length
    && currentChunks.every((c, idx) => c.id === expectedIds[idx]);
  if (!snapshotMatches) {
    await txComplete(transaction);
    return [];
  }

  for (const c of currentChunks) chunkStore.delete(c.id);
  for (const c of finalChunks) chunkStore.put(c);

  if (doc.pendingEmbed && finalChunks.every(c => isValidEmbeddingVector(c.embedding))) {
    delete doc.pendingEmbed;
    docStore.put(doc);
  }
  await txComplete(transaction);
  return finalChunks;
}

/**
 * Stream over all documents one record at a time via an IDB cursor and return
 * only IDs matching `predicate`, avoiding holding all bodies in heap together.
 */
export async function findDocumentIds(
  predicate: (doc: StoredDocument) => boolean
): Promise<string[]> {
  const db = await openDB();
  const matched: string[] = [];
  await forEachStoreRecord<StoredDocument>(tx(db, 'documents', 'readonly').objectStore('documents'), (doc) => {
    if (predicate(doc)) matched.push(doc.id);
  });
  return matched;
}

/**
 * Return all document IDs ordered newest-first by `capturedAt` using a key-only
 * cursor (never deserializes document bodies), appending any unindexed legacy keys.
 */
export async function listDocumentIds(): Promise<string[]> {
  const db = await openDB();
  const store = tx(db, 'documents', 'readonly').objectStore('documents');
  const ids: string[] = [];
  const seen = new Set<string>();
  await new Promise<void>((resolve, reject) => {
    const req = store.index('capturedAt').openKeyCursor(null, 'prev');
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve(); return; }
      const id = String(cursor.primaryKey);
      seen.add(id);
      ids.push(id);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  const allKeys = await reqToPromise<IDBValidKey[]>(store.getAllKeys());
  for (const key of allKeys) {
    const id = String(key);
    if (!seen.has(id)) ids.push(id);
  }
  return ids;
}

/**
 * Finish any captures whose background embed was cut off on worker startup.
 * Streams only pending document IDs via an IDB cursor to avoid loading all
 * document bodies into service-worker memory.
 */
export async function resumePendingEmbeds(): Promise<number> {
  const pendingIds = await findDocumentIds((doc) => Boolean(doc.pendingEmbed));
  let done = 0;
  for (const docId of pendingIds) {
    try {
      const embedded = await embedChunksForDoc(docId);
      if (embedded.every(c => isValidEmbeddingVector(c.embedding))) done++;
    } catch (e) {
      console.warn('[embed] resume failed for', docId, e);
    }
  }
  return done;
}

export async function listDocuments(projectId?: string): Promise<StoredDocument[]> {
  if (!projectId) return listAllDocuments();

  const project = await getProject(projectId);
  if (!project || !project.documentIds || project.documentIds.length === 0) return [];

  const db = await openDB();
  const transaction = tx(db, 'documents');
  const store = transaction.objectStore('documents');
  const docs = (await Promise.all(
    project.documentIds.map(id => reqToPromise<StoredDocument | undefined>(store.get(id)))
  )).filter((d): d is StoredDocument => Boolean(d));

  return docs.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
}

export function getDocument(id: string): Promise<StoredDocument | undefined> {
  return getById<StoredDocument>('documents', id);
}

export async function deleteDocument(id: string): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, ['projects', 'documents', 'chunks', 'docImages'], 'readwrite');
  await deleteDocRecordsInTx(transaction, [id]);

  const projectStore = transaction.objectStore('projects');
  const allProjects = await reqToPromise<Project[]>(projectStore.getAll());
  const now = new Date().toISOString();
  for (const project of allProjects) {
    if (!project.documentIds?.includes(id)) continue;
    project.documentIds = project.documentIds.filter(docId => docId !== id);
    project.updatedAt = now;
    projectStore.put(project);
  }

  await txComplete(transaction);
  notifySync();
}

export function updateDocumentSync(
  id: string,
  syncedToDrive: boolean,
  driveFileId?: string
): Promise<void> {
  return mutateRecord<StoredDocument>('documents', id, (doc) => {
    doc.syncedToDrive = syncedToDrive;
    if (driveFileId) doc.driveFileId = driveFileId;
  });
}

export function updateDocumentSelection(id: string, enabled: boolean): Promise<void> {
  return mutateRecord<StoredDocument>('documents', id, (doc) => {
    doc.enabled = enabled;
  });
}

export async function updateDocumentContent(
  id: string,
  content: string,
  chunks: Omit<Chunk, 'id' | 'docId'>[],
  capturedAt?: string
): Promise<Chunk[]> {
  const db = await openDB();
  const finalChunks = finalizeChunksForDoc(id, chunks);

  const embs = await embedTextsBatched(finalChunks.map(c => c.text));
  embs.forEach((embedding, idx) => { if (embedding && finalChunks[idx]) finalChunks[idx].embedding = embedding; });

  const transaction = tx(db, ['documents', 'chunks'], 'readwrite');
  const docStore = transaction.objectStore('documents');
  const chunkStore = transaction.objectStore('chunks');

  const doc = await reqToPromise<StoredDocument | undefined>(docStore.get(id));
  if (!doc) throw new Error('Document not found');

  doc.content = content;
  doc.capturedAt = capturedAt || new Date().toISOString();
  doc.syncedToDrive = false;
  if (doc.pendingEmbed && finalChunks.every(c => isValidEmbeddingVector(c.embedding))) {
    delete doc.pendingEmbed;
  }
  docStore.put(doc);

  await deleteAllByIndexKey(chunkStore, 'docId', id);
  for (const chunk of finalChunks) chunkStore.put(chunk);

  await txComplete(transaction);
  notifySync();
  return finalChunks;
}

export async function getDocumentCount(): Promise<number> {
  const db = await openDB();
  const transaction = tx(db, 'documents');
  return reqToPromise<number>(transaction.objectStore('documents').count());
}

export async function getDocumentWithChunks(docId: string): Promise<{
  doc: StoredDocument;
  chunks: Chunk[];
} | undefined> {
  const doc = await getDocument(docId);
  if (!doc) return undefined;
  const chunks = await getChunksForDoc(docId);
  return { doc, chunks };
}
