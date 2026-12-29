// ─────────────────────────────────────────────
// IndexedDB Core — Schema, Migrations & Low-Level Helpers
// ─────────────────────────────────────────────
// Extracted from db.ts to keep storage modules focused and under 600 lines.

import { BRAND } from './brand';
import type { Chunk } from './db-types';
import { migrateIndexedDBIfNeeded } from './storage-migration';

const DB_NAME = BRAND.dbNameMain;
const LEGACY_DB_NAME = BRAND.legacyDbNameMain;
const DB_VERSION = 5;
const MIGRATED_STORES = [
  'projects',
  'chats',
  'documents',
  'chunks',
  'settings',
  'docImages',
  'chatHistory',
] as const;

// ── Shared Types ──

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

export interface SaveDocumentResult {
  id: string;
  /** Chunks with their final `id` and `docId` assigned — use these for vector indexing. */
  chunks: Chunk[];
  isDuplicate?: boolean;
  existingId?: string;
}

export interface DocImage {
  /** `${docId}/${imgId}` — imgId is doc-relative ("p3.1", "md.2"). */
  id: string;
  docId: string;
  imgId: string;
  blob: Blob;
  width?: number;
  height?: number;
}

export interface SyncStats {
  synced: number;
  pending: number;
  total: number;
}

// ── Database Connection & Migrations ──

let dbInstance: IDBDatabase | null = null;
let openPromise: Promise<IDBDatabase> | null = null;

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

/**
 * Populate `project.documentIds` for any Project record where it is undefined
 * (migrated pre-v3 sessions and previously upgraded v3/v4 databases).
 */
function backfillProjectDocumentIds(transaction: IDBTransaction): void {
  const docStore = transaction.objectStore('documents');
  const projectStore = transaction.objectStore('projects');
  const docsReq = docStore.getAll();
  docsReq.onsuccess = () => {
    const docs = (docsReq.result || []) as Array<StoredDocument & { sessionId?: string }>;
    const docsByProject = new Map<string, string[]>();
    for (const doc of docs) {
      const pid = doc.projectId || doc.sessionId;
      if (!pid) continue;
      let list = docsByProject.get(pid);
      if (!list) {
        list = [];
        docsByProject.set(pid, list);
      }
      list.push(doc.id);
    }

    const projectsReq = projectStore.openCursor();
    projectsReq.onsuccess = () => {
      const cursor = projectsReq.result;
      if (!cursor) return;
      const project = cursor.value as Project;
      if (!Array.isArray(project.documentIds)) {
        project.documentIds = Array.from(new Set(docsByProject.get(project.id) ?? []));
        cursor.update(project);
      }
      cursor.continue();
    };
  };
}

function migrateLegacySessions(
  db: IDBDatabase,
  transaction: IDBTransaction,
  onDone: () => void
): void {
  if (!db.objectStoreNames.contains('sessions')) {
    onDone();
    return;
  }
  const projectStore = transaction.objectStore('projects');
  const chatStore = transaction.objectStore('chats');
  const sessionStore = transaction.objectStore('sessions');
  sessionStore.openCursor().onsuccess = (e) => {
    const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
    if (!cursor) {
      onDone();
      return;
    }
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

  if (oldVersion < 3) {
    migrateLegacySessions(db, transaction, () => {
      if (oldVersion > 0) backfillProjectDocumentIds(transaction);
    });
  } else if (oldVersion < 5) {
    backfillProjectDocumentIds(transaction);
  }
}

function attachDbLifecycleHandlers(db: IDBDatabase): void {
  db.onclose = () => {
    if (dbInstance === db) dbInstance = null;
  };
  db.onversionchange = () => {
    db.close();
    if (dbInstance === db) dbInstance = null;
  };
}

export function openDB(): Promise<IDBDatabase> {
  if (dbInstance) return Promise.resolve(dbInstance);
  if (openPromise) return openPromise;

  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (event) => {
      const req = event.target as IDBOpenDBRequest;
      upgradeDatabaseSchema(req.result, req.transaction!, event.oldVersion);
    };
    request.onblocked = () => {
      console.warn(`[DB] IndexedDB open blocked by another connection (${DB_NAME} v${DB_VERSION})`);
    };
    request.onsuccess = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      attachDbLifecycleHandlers(db);
      migrateIndexedDBIfNeeded(db, { legacyDbName: LEGACY_DB_NAME, stores: MIGRATED_STORES })
        .catch((err) => {
          console.warn('[DB] Legacy MagpieDB migration skipped:', err);
        })
        .finally(() => {
          dbInstance = db;
          if (openPromise === pending) openPromise = null;
          resolve(db);
        });
    };
    request.onerror = () => {
      if (openPromise === pending) openPromise = null;
      reject(new Error(`Failed to open IndexedDB: ${request.error?.message}`));
    };
  });

  openPromise = pending;
  return pending;
}

// ── Low-Level Transaction & Store Helpers ──

export function generateId(): string {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function tx(
  db: IDBDatabase,
  storeName: string | string[],
  mode: IDBTransactionMode = 'readonly'
): IDBTransaction {
  return db.transaction(storeName, mode);
}

export function reqToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function txComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Transaction aborted'));
  });
}

const syncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('ai_research_assistant_sync') : null;
export function notifySync(): void {
  if (syncChannel) syncChannel.postMessage('SYNC_STATE');
}

export async function getById<T>(storeName: string, id: string): Promise<T | undefined> {
  const db = await openDB();
  const transaction = tx(db, storeName);
  return reqToPromise<T | undefined>(transaction.objectStore(storeName).get(id));
}

export async function getByIndex<T>(storeName: string, indexName: string, key: string): Promise<T | undefined> {
  const db = await openDB();
  const transaction = tx(db, storeName);
  return reqToPromise<T | undefined>(transaction.objectStore(storeName).index(indexName).get(key));
}

export async function mutateRecord<T>(storeName: string, id: string, mutate: (record: T) => void): Promise<void> {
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

export function updateTimestampedField<T extends { updatedAt: string }, K extends keyof T>(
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

export async function listByIndexSorted<T>(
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

export async function deleteAllByIndexKey(store: IDBObjectStore, indexName: string, key: IDBValidKey): Promise<void> {
  const keys = await reqToPromise<IDBValidKey[]>(store.index(indexName).getAllKeys(key));
  for (const k of keys) store.delete(k);
}

export async function deleteDocRecordsInTx(transaction: IDBTransaction, docIds: string[]): Promise<void> {
  const docStore = transaction.objectStore('documents');
  const chunkStore = transaction.objectStore('chunks');
  const imgStore = transaction.objectStore('docImages');
  for (const docId of docIds) {
    docStore.delete(docId);
    await deleteAllByIndexKey(chunkStore, 'docId', docId);
    await deleteAllByIndexKey(imgStore, 'docId', docId);
  }
}

export function forEachStoreRecord<T>(
  source: IDBObjectStore | IDBIndex,
  onRecord: (value: T, cursor: IDBCursorWithValue) => void | boolean,
  query?: IDBValidKey | IDBKeyRange | null
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = query !== undefined ? source.openCursor(query) : source.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) { resolve(); return; }
      if (onRecord(cursor.value as T, cursor) === false) { resolve(); return; }
      cursor.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deleteOrphanChildrenInStore(
  store: IDBObjectStore,
  validDocIds: Set<string>
): Promise<number> {
  let deleted = 0;
  await forEachStoreRecord<{ docId?: string }>(store, (value, cursor) => {
    const docId = value?.docId;
    if (!docId || !validDocIds.has(docId)) {
      cursor.delete();
      deleted++;
    }
  });
  return deleted;
}

export async function listAllDocuments(): Promise<StoredDocument[]> {
  const db = await openDB();
  const transaction = tx(db, 'documents');
  const docs = await reqToPromise<StoredDocument[]>(transaction.objectStore('documents').getAll());
  return docs.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
}
