// ─────────────────────────────────────────────
// IndexedDB Records — Chats, Settings & Drive Sync Bulk Helpers
// ─────────────────────────────────────────────
// Extracted from db.ts to keep storage modules modular and under 600 lines.

import { contentHasTag } from './frontmatter';
import type { Chunk } from './db-types';
import {
  openDB,
  generateId,
  tx,
  reqToPromise,
  txComplete,
  notifySync,
  getById,
  getByIndex,
  updateTimestampedField,
  listByIndexSorted,
  deleteAllByIndexKey,
  listAllDocuments,
  type Chat,
  type ChatMessage,
  type DocImage,
  type StoredDocument,
  type SyncStats,
} from './db-core';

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

// ── Bulk / Sync Operations ──

export function isSyncEligible(doc: Pick<StoredDocument, 'content'>, syncAll: boolean): boolean {
  return syncAll || !contentHasTag(doc.content || '', 'research-source');
}

export async function getUnsyncedDocuments(): Promise<StoredDocument[]> {
  const docs = await listAllDocuments();
  const s = await chrome.storage.local.get(['syncResearchSources']);
  const syncAll = !!s.syncResearchSources;
  return docs.filter(d => !d.syncedToDrive && isSyncEligible(d, syncAll));
}

export async function getSyncStats(): Promise<SyncStats> {
  const docs = await listAllDocuments();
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

// ── Document Images (extracted PDF figures / inlined import images) ──

export async function saveDocImages(
  docId: string,
  images: Array<{ imgId: string; blob: Blob; width?: number; height?: number }>
): Promise<void> {
  if (images.length === 0) return;
  const db = await openDB();
  const transaction = tx(db, 'docImages', 'readwrite');
  const store = transaction.objectStore('docImages');
  for (const img of images) {
    store.put({
      id: `${docId}/${img.imgId}`,
      docId,
      imgId: img.imgId,
      blob: img.blob,
      width: img.width,
      height: img.height,
    } satisfies DocImage);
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
