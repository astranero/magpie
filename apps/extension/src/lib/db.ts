// ─────────────────────────────────────────────
// IndexedDB Storage Layer — AI Research Assistant
// ─────────────────────────────────────────────
// Local-first document storage with semantic chunks.
// No external dependencies — pure IndexedDB API.

import { BRAND } from './brand';
import { sendToOffscreen } from './offscreen-client';
import { contentHasTag } from './frontmatter';
import { makeDocShortId } from './chunker';
import type { Chunk } from './db-types';
export type { Chunk };

const EMBED_CALL_BATCH = 64;
const EMBED_BATCH_TIMEOUT_MS = 45_000;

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
    return { vectors: slice.map((_, j) => emb[j] ?? null), timedOut: false };
  } catch (e) {
    const timedOut = /timed out/i.test(String((e as any)?.message || e));
    const suffix = timedOut ? ' (embedder stalled — skipping rest)' : '';
    console.warn(`[embed] batch ${startIndex}-${startIndex + slice.length} failed, chunks stored vector-less${suffix}:`, e);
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

const DB_NAME = BRAND.dbNameMain;
const DB_VERSION = 4;

// ── Types ──

export interface Project {
  id: string;
  title: string;
  documentIds?: string[];
  /** Persistent per-workspace instructions injected into every chat + research prompt. */
  rules?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Chat {
  id: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredDocument {
  id: string;
  projectId?: string;
  title: string;
  url: string;
  content: string;
  capturedAt: string;
  favicon?: string;
  wordCount: number;
  syncedToDrive: boolean;
  enabled: boolean;
  driveFileId?: string;
  bibtex?: string;
  pendingEmbed?: boolean;
  isResearchSource?: boolean;
}

export function isPrimaryCapture(doc: StoredDocument): boolean {
  if (doc.isResearchSource === true) return false;
  return true;
}

export interface ChatMessage {
  id: string;
  chatId: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  citations?: CitationRef[];
  timestamp: string;
  provider?: string;
  images?: string[];
  quiz?: any[];
  deck?: any[];
  deckTitle?: string;
  actions?: { label: string; command: string }[];
}

export interface CitationRef {
  anchorId: string;
  docId: string;
  docTitle: string;
  docUrl: string;
  chunkText: string;
  sectionPath: string;
}

// ── Database Connection & Migrations ──

let dbInstance: IDBDatabase | null = null;

interface IndexSpec {
  name: string;
  unique?: boolean;
}

function ensureStore(
  db: IDBDatabase,
  transaction: IDBTransaction,
  name: string,
  keyPath: string,
  indexes: IndexSpec[] = []
): { store: IDBObjectStore; existed: boolean } {
  const existed = db.objectStoreNames.contains(name);
  const store = existed ? transaction.objectStore(name) : db.createObjectStore(name, { keyPath });
  for (const idx of indexes) {
    if (!store.indexNames.contains(idx.name)) {
      store.createIndex(idx.name, idx.name, { unique: !!idx.unique });
    }
  }
  return { store, existed };
}

function renameLegacyField(store: IDBObjectStore, fromKey: string, toKey: string): void {
  store.openCursor().onsuccess = (e) => {
    const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
    if (!cursor) return;
    const record = cursor.value;
    if (record[fromKey] && !record[toKey]) {
      record[toKey] = record[fromKey];
      delete record[fromKey];
      cursor.update(record);
    }
    cursor.continue();
  };
}

function migrateLegacySessions(db: IDBDatabase, transaction: IDBTransaction): void {
  if (!db.objectStoreNames.contains('sessions')) return;
  const projectStore = transaction.objectStore('projects');
  const chatStore = transaction.objectStore('chats');
  const sessionStore = transaction.objectStore('sessions');
  sessionStore.openCursor().onsuccess = (e) => {
    const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
    if (!cursor) return;
    const session = cursor.value;
    projectStore.put({ id: session.id, title: session.title, createdAt: session.createdAt, updatedAt: session.updatedAt });
    chatStore.put({ id: session.id, projectId: session.id, title: 'Main Chat', createdAt: session.createdAt, updatedAt: session.updatedAt });
    cursor.continue();
  };
}

function upgradeDatabaseSchema(db: IDBDatabase, transaction: IDBTransaction, oldVersion: number): void {
  ensureStore(db, transaction, 'projects', 'id');
  ensureStore(db, transaction, 'chats', 'id', [{ name: 'projectId' }]);

  const docs = ensureStore(db, transaction, 'documents', 'id', [
    { name: 'capturedAt' },
    { name: 'url' },
    { name: 'syncedToDrive' },
    { name: 'projectId' },
  ]);
  if (docs.existed && oldVersion < 3) renameLegacyField(docs.store, 'sessionId', 'projectId');

  ensureStore(db, transaction, 'chunks', 'id', [
    { name: 'docId' },
    { name: 'anchorId', unique: true },
  ]);
  ensureStore(db, transaction, 'settings', 'key');
  // Document images store (V4): extracted PDF figures / inlined import images as Blobs.
  ensureStore(db, transaction, 'docImages', 'id', [{ name: 'docId' }]);

  const history = ensureStore(db, transaction, 'chatHistory', 'id', [
    { name: 'chatId' },
    { name: 'timestamp' },
  ]);
  if (history.existed && oldVersion < 3) renameLegacyField(history.store, 'sessionId', 'chatId');

  if (oldVersion < 3) migrateLegacySessions(db, transaction);
}

function openDB(): Promise<IDBDatabase> {
  if (dbInstance) return Promise.resolve(dbInstance);

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const req = event.target as IDBOpenDBRequest;
      upgradeDatabaseSchema(req.result, req.transaction!, event.oldVersion);
    };
    request.onsuccess = (event) => {
      dbInstance = (event.target as IDBOpenDBRequest).result;
      dbInstance.onclose = () => { dbInstance = null; };
      resolve(dbInstance);
    };
    request.onerror = () => {
      reject(new Error(`Failed to open IndexedDB: ${request.error?.message}`));
    };
  });
}

// ── Helpers ──

function generateId(): string {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function tx(
  db: IDBDatabase,
  storeName: string | string[],
  mode: IDBTransactionMode = 'readonly'
): IDBTransaction {
  return db.transaction(storeName, mode);
}

function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Transaction aborted'));
  });
}

const syncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ai_research_assistant_sync') : null;
function notifySync() {
  if (syncChannel) syncChannel.postMessage('SYNC_STATE');
}

async function getById<T>(storeName: string, id: string): Promise<T | undefined> {
  const db = await openDB();
  const transaction = tx(db, storeName);
  return reqToPromise<T | undefined>(transaction.objectStore(storeName).get(id));
}

async function getByIndex<T>(storeName: string, indexName: string, key: string): Promise<T | undefined> {
  const db = await openDB();
  const transaction = tx(db, storeName);
  return reqToPromise<T | undefined>(transaction.objectStore(storeName).index(indexName).get(key));
}

async function mutateRecord<T>(storeName: string, id: string, mutate: (record: T) => void): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, storeName, 'readwrite');
  const store = transaction.objectStore(storeName);
  const record = await reqToPromise<T | undefined>(store.get(id));
  if (record) {
    mutate(record);
    store.put(record);
  }
  await txComplete(transaction);
  notifySync();
}

function updateTimestampedField<T extends { updatedAt: string }, K extends keyof T>(
  storeName: string,
  id: string,
  field: K,
  value: T[K]
): Promise<void> {
  return mutateRecord<T>(storeName, id, (record) => {
    record[field] = value;
    record.updatedAt = new Date().toISOString();
  });
}

async function listByIndexSorted<T>(
  storeName: string,
  indexName: string,
  key: string,
  compare: (a: T, b: T) => number
): Promise<T[]> {
  const db = await openDB();
  const transaction = tx(db, storeName);
  const index = transaction.objectStore(storeName).index(indexName);
  const items = await reqToPromise<T[]>(index.getAll(key));
  return items.sort(compare);
}

async function deleteAllByIndexKey(store: IDBObjectStore, indexName: string, key: IDBValidKey): Promise<void> {
  const keys = await reqToPromise<IDBValidKey[]>(store.index(indexName).getAllKeys(key));
  for (const k of keys) store.delete(k);
}

async function deleteDocRecordsInTx(transaction: IDBTransaction, docIds: string[]): Promise<void> {
  const docStore = transaction.objectStore('documents');
  const chunkStore = transaction.objectStore('chunks');
  const imgStore = transaction.objectStore('docImages');
  for (const docId of docIds) {
    docStore.delete(docId);
    await deleteAllByIndexKey(chunkStore, 'docId', docId);
    await deleteAllByIndexKey(imgStore, 'docId', docId);
  }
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
  if (project) {
    if (!project.documentIds) project.documentIds = [];
    if (!project.documentIds.includes(documentId)) {
      project.documentIds.push(documentId);
      project.updatedAt = new Date().toISOString();
      store.put(project);
    }
  }
  const docStore = transaction.objectStore('documents');
  const doc = await reqToPromise<StoredDocument | undefined>(docStore.get(documentId));
  if (doc && doc.projectId !== projectId) {
    doc.projectId = projectId;
    docStore.put(doc);
  }
  await txComplete(transaction);
  notifySync();
}

export function unlinkDocumentFromProject(projectId: string, documentId: string): Promise<void> {
  return mutateRecord<Project>('projects', projectId, (project) => {
    if (!project.documentIds) return;
    project.documentIds = project.documentIds.filter(id => id !== documentId);
    project.updatedAt = new Date().toISOString();
  });
}

async function collectProjectDocIds(db: IDBDatabase, projectId: string): Promise<string[]> {
  const readTx = tx(db, 'projects');
  const project = await reqToPromise<Project | undefined>(readTx.objectStore('projects').get(projectId));
  const linkedDocIds: string[] = project?.documentIds ?? [];

  const legacyReadTx = tx(db, 'documents');
  const legacyDocIds = await reqToPromise<IDBValidKey[]>(
    legacyReadTx.objectStore('documents').index('projectId').getAllKeys(projectId)
  );
  return Array.from(new Set([...linkedDocIds, ...(legacyDocIds as string[])]));
}

export async function deleteProject(id: string): Promise<void> {
  const db = await openDB();
  const docIdsToDelete = await collectProjectDocIds(db, id);

  const transaction = tx(db, ['projects', 'chats', 'documents', 'chunks', 'chatHistory', 'docImages'], 'readwrite');
  transaction.objectStore('projects').delete(id);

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

async function findOrphanDocumentIds(db: IDBDatabase): Promise<string[]> {
  const projectsTx = tx(db, 'projects');
  const allProjects = await reqToPromise<Project[]>(projectsTx.objectStore('projects').getAll());
  const linkedIds = new Set<string>();
  for (const p of allProjects) {
    for (const id of p.documentIds ?? []) linkedIds.add(id);
  }

  const docReadTx = tx(db, 'documents');
  const allDocIds = await reqToPromise<IDBValidKey[]>(docReadTx.objectStore('documents').getAllKeys());
  return (allDocIds as string[]).filter(id => !linkedIds.has(id));
}

/**
 * Delete all documents not linked to any workspace (including chunks and docImages).
 * Returns the count of deleted documents.
 */
export async function deleteOrphanDocuments(): Promise<number> {
  const db = await openDB();
  const orphanIds = await findOrphanDocumentIds(db);
  if (orphanIds.length === 0) return 0;

  const writeTx = tx(db, ['documents', 'chunks', 'docImages'], 'readwrite');
  await deleteDocRecordsInTx(writeTx, orphanIds);
  await txComplete(writeTx);
  notifySync();
  return orphanIds.length;
}

// ── Chat Operations ──

export async function createChat(projectId: string, title: string): Promise<string> {
  const db = await openDB();
  const id = generateId();
  const now = new Date().toISOString();
  const chat: Chat = { id, projectId, title, createdAt: now, updatedAt: now };

  const transaction = tx(db, 'chats', 'readwrite');
  transaction.objectStore('chats').put(chat);
  await txComplete(transaction);
  notifySync();
  return id;
}

export function listChats(projectId: string): Promise<Chat[]> {
  return listByIndexSorted<Chat>('chats', 'projectId', projectId, (a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function updateChatTitle(id: string, title: string): Promise<void> {
  return updateTimestampedField<Chat, 'title'>('chats', id, 'title', title);
}

export async function deleteChat(id: string): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, ['chats', 'chatHistory'], 'readwrite');
  transaction.objectStore('chats').delete(id);
  await deleteAllByIndexKey(transaction.objectStore('chatHistory'), 'chatId', id);
  await txComplete(transaction);
  notifySync();
}

// ── Document Operations ──

export interface SaveDocumentResult {
  id: string;
  /** Chunks with their final `id` and `docId` assigned — use these for vector indexing. */
  chunks: Chunk[];
  isDuplicate?: boolean;
  existingId?: string;
}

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
  transaction.objectStore('documents').put({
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
 */
export async function replaceChunksForDoc(docId: string, chunks: Omit<Chunk, 'id' | 'docId'>[]): Promise<Chunk[]> {
  const db = await openDB();
  const finalChunks = finalizeChunksForDoc(docId, chunks);
  const transaction = tx(db, 'chunks', 'readwrite');
  const store = transaction.objectStore('chunks');
  const index = store.index('docId');
  await new Promise<void>((resolve, reject) => {
    const cursorReq = index.openCursor(IDBKeyRange.only(docId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
      else {
        for (const c of finalChunks) store.put(c);
        resolve();
      }
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
  await txComplete(transaction);
  return finalChunks;
}

/**
 * Backfill embeddings for a doc saved with `deferEmbed`.
 */
export async function embedChunksForDoc(docId: string): Promise<Chunk[]> {
  const existing = await getChunksForDoc(docId);
  if (existing.length === 0) return [];

  const embs = await embedTextsBatched(existing.map(c => c.text));
  const withVecs: Omit<Chunk, 'id' | 'docId'>[] = existing.map((c, i) => {
    const { id: _id, docId: _docId, ...rest } = c;
    return { ...rest, embedding: embs[i] ?? c.embedding };
  });
  const saved = await replaceChunksForDoc(docId, withVecs);

  try {
    const db = await openDB();
    const t = tx(db, 'documents', 'readwrite');
    const store = t.objectStore('documents');
    const doc = await reqToPromise<StoredDocument | undefined>(store.get(docId));
    if (doc?.pendingEmbed) { delete doc.pendingEmbed; store.put(doc); }
    await txComplete(t);
  } catch { /* flag is a hint, not correctness — chunks already carry vectors */ }

  return saved;
}

/**
 * Finish any captures whose background embed was cut off on worker startup.
 */
export async function resumePendingEmbeds(): Promise<number> {
  const docs = await listDocuments();
  const pending = docs.filter(d => d.pendingEmbed);
  let done = 0;
  for (const d of pending) {
    try { await embedChunksForDoc(d.id); done++; }
    catch (e) { console.warn('[embed] resume failed for', d.id, e); }
  }
  return done;
}

export async function listDocuments(projectId?: string): Promise<StoredDocument[]> {
  const db = await openDB();
  let docs: StoredDocument[] = [];

  if (projectId) {
    const project = await getProject(projectId);
    if (!project || !project.documentIds || project.documentIds.length === 0) return [];

    const transaction = tx(db, 'documents');
    const store = transaction.objectStore('documents');
    docs = (await Promise.all(
      project.documentIds.map(id => reqToPromise<StoredDocument | undefined>(store.get(id)))
    )).filter((d): d is StoredDocument => Boolean(d));
  } else {
    const transaction = tx(db, 'documents');
    docs = await reqToPromise<StoredDocument[]>(transaction.objectStore('documents').getAll());
  }

  return docs.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
}

export function getDocument(id: string): Promise<StoredDocument | undefined> {
  return getById<StoredDocument>('documents', id);
}

export async function deleteDocument(id: string): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, ['documents', 'chunks', 'docImages'], 'readwrite');
  await deleteDocRecordsInTx(transaction, [id]);
  await txComplete(transaction);
  notifySync();
}

// ── Document Images (extracted PDF figures / inlined import images) ──

export interface DocImage {
  /** `${docId}/${imgId}` — imgId is doc-relative ("p3.1", "md.2"). */
  id: string;
  docId: string;
  imgId: string;
  blob: Blob;
  width?: number;
  height?: number;
}

export async function saveDocImages(docId: string, images: Array<{ imgId: string; blob: Blob; width?: number; height?: number }>): Promise<void> {
  if (images.length === 0) return;
  const db = await openDB();
  const transaction = tx(db, 'docImages', 'readwrite');
  const store = transaction.objectStore('docImages');
  for (const img of images) {
    store.put({ id: `${docId}/${img.imgId}`, docId, imgId: img.imgId, blob: img.blob, width: img.width, height: img.height } satisfies DocImage);
  }
  await txComplete(transaction);
}

export async function getDocImage(docId: string, imgId: string): Promise<DocImage | undefined> {
  return getById<DocImage>('docImages', `${docId}/${imgId}`);
}

export async function listDocImages(docId: string): Promise<DocImage[]> {
  const db = await openDB();
  const transaction = tx(db, 'docImages');
  return reqToPromise<DocImage[]>(transaction.objectStore('docImages').index('docId').getAll(IDBKeyRange.only(docId)));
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
  const finalChunks: Chunk[] = chunks.map(chunk => ({ ...chunk, id: generateId(), docId: id }));

  const embs = await embedTextsBatched(finalChunks.map(c => c.text));
  embs.forEach((embedding, idx) => { if (embedding && finalChunks[idx]) finalChunks[idx].embedding = embedding; });

  const transaction = tx(db, ['documents', 'chunks'], 'readwrite');
  const docStore = transaction.objectStore('documents');
  const chunkStore = transaction.objectStore('chunks');

  const doc = await reqToPromise<StoredDocument | undefined>(docStore.get(id));
  if (!doc) throw new Error('Document not found');

  doc.content = content;
  doc.capturedAt = capturedAt || new Date().toISOString();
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

// ── Chunk Operations ──

export async function saveChunksOnly(chunks: Chunk[]): Promise<void> {
  if (chunks.length === 0) return;
  const db = await openDB();
  const transaction = tx(db, 'chunks', 'readwrite');
  const store = transaction.objectStore('chunks');
  for (const chunk of chunks) store.put(chunk);
  await txComplete(transaction);
}

export async function deleteChunksByDocIds(docIds: string[]): Promise<void> {
  if (docIds.length === 0) return;
  const db = await openDB();
  const transaction = tx(db, 'chunks', 'readwrite');
  const store = transaction.objectStore('chunks');
  for (const docId of docIds) await deleteAllByIndexKey(store, 'docId', docId);
  await txComplete(transaction);
}

export function getChunksForDoc(docId: string): Promise<Chunk[]> {
  return listByIndexSorted<Chunk>('chunks', 'docId', docId, (a, b) => a.chunkIndex - b.chunkIndex);
}

export async function getChunksForDocs(docIds: string[]): Promise<Chunk[]> {
  if (docIds.length === 0) return [];
  const db = await openDB();
  const transaction = tx(db, 'chunks');
  const index = transaction.objectStore('chunks').index('docId');
  const perDoc = await Promise.all(docIds.map(id => reqToPromise<Chunk[]>(index.getAll(id))));
  const all: Chunk[] = [];
  for (const chunks of perDoc) all.push(...chunks);
  return all;
}

export async function getAllChunks(): Promise<Chunk[]> {
  const db = await openDB();
  const transaction = tx(db, 'chunks');
  return reqToPromise<Chunk[]>(transaction.objectStore('chunks').getAll());
}

export function getChunkByAnchor(anchorId: string): Promise<Chunk | undefined> {
  return getByIndex<Chunk>('chunks', 'anchorId', anchorId);
}

export async function searchChunks(query: string): Promise<Chunk[]> {
  const allChunks = await getAllChunks();
  const lowerQuery = query.toLowerCase();
  const terms = lowerQuery.split(/\s+/).filter(t => t.length > 2);

  return allChunks
    .map(chunk => {
      const lowerText = chunk.text.toLowerCase();
      const lowerHeading = chunk.heading.toLowerCase();
      let score = 0;
      if (lowerText.includes(lowerQuery)) score += 10;
      if (lowerHeading.includes(lowerQuery)) score += 15;
      for (const term of terms) {
        if (lowerText.includes(term)) score += 2;
        if (lowerHeading.includes(term)) score += 3;
      }
      return { chunk, score };
    })
    .filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(r => r.chunk);
}

// ── Settings Operations ──

export async function getSetting<T = string>(key: string): Promise<T | undefined> {
  const result = await getById<{ key: string; value: T }>('settings', key);
  return result?.value;
}

export async function setSetting<T = string>(key: string, value: T): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, 'settings', 'readwrite');
  transaction.objectStore('settings').put({ key, value });
  await txComplete(transaction);
}

// ── Chat History Operations ──

export async function saveChatMessage(msg: Omit<ChatMessage, 'id'>): Promise<string> {
  const db = await openDB();
  const id = generateId();
  const transaction = tx(db, 'chatHistory', 'readwrite');
  transaction.objectStore('chatHistory').put({ ...msg, id });
  await txComplete(transaction);
  notifySync();
  return id;
}

export function getChatHistory(chatId: string): Promise<ChatMessage[]> {
  return listByIndexSorted<ChatMessage>('chatHistory', 'chatId', chatId, (a, b) => a.timestamp.localeCompare(b.timestamp));
}

export async function clearChatHistory(chatId: string): Promise<void> {
  const db = await openDB();
  const transaction = tx(db, 'chatHistory', 'readwrite');
  await deleteAllByIndexKey(transaction.objectStore('chatHistory'), 'chatId', chatId);
  await txComplete(transaction);
  notifySync();
}

export async function truncateChatFrom(chatId: string, messageId: string): Promise<number> {
  const history = await getChatHistory(chatId);
  const idx = history.findIndex(m => m.id === messageId);
  if (idx === -1) return -1;
  const doomed = history.slice(idx).map(m => m.id);

  const db = await openDB();
  const transaction = tx(db, 'chatHistory', 'readwrite');
  const store = transaction.objectStore('chatHistory');
  for (const id of doomed) store.delete(id);
  await txComplete(transaction);
  notifySync();
  return doomed.length;
}

// ── Bulk Operations ──

export function isSyncEligible(doc: Pick<StoredDocument, 'content'>, syncAll: boolean): boolean {
  return syncAll || !contentHasTag(doc.content || '', 'research-source');
}

export async function getUnsyncedDocuments(): Promise<StoredDocument[]> {
  const docs = await listDocuments();
  const s = await chrome.storage.local.get(['syncResearchSources']);
  const syncAll = !!s.syncResearchSources;
  return docs.filter(d => !d.syncedToDrive && isSyncEligible(d, syncAll));
}

export interface SyncStats {
  synced: number;
  pending: number;
  total: number;
}

export async function getSyncStats(): Promise<SyncStats> {
  const docs = await listDocuments();
  const s = await chrome.storage.local.get(['syncResearchSources']);
  const syncAll = !!s.syncResearchSources;
  let synced = 0;
  let pending = 0;
  for (const d of docs) {
    if (d.syncedToDrive) { synced++; continue; }
    if (isSyncEligible(d, syncAll)) pending++;
  }
  return { synced, pending, total: docs.length };
}

export async function getKnownDriveFileIds(): Promise<Set<string>> {
  const db = await openDB();
  const transaction = tx(db, 'documents', 'readonly');
  const store = transaction.objectStore('documents');
  const ids = new Set<string>();
  await new Promise<void>((resolve, reject) => {
    const req = store.openCursor();
    req.onsuccess = (ev) => {
      const cursor = (ev.target as any).result;
      if (!cursor) { resolve(); return; }
      const fid = cursor.value?.driveFileId;
      if (typeof fid === 'string' && fid) ids.add(fid);
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
  return ids;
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

export async function resetSyncStatus(): Promise<number> {
  const db = await openDB();
  const transaction = tx(db, 'documents', 'readwrite');
  const store = transaction.objectStore('documents');
  let resetCount = 0;

  await new Promise<void>((resolve, reject) => {
    const req = store.openCursor();
    req.onsuccess = (ev) => {
      const cursor = (ev.target as any).result;
      if (!cursor) { resolve(); return; }
      const doc = cursor.value;
      if (doc.syncedToDrive) {
        doc.syncedToDrive = false;
        cursor.update(doc);
        resetCount++;
      }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });

  await txComplete(transaction);
  notifySync();
  return resetCount;
}
