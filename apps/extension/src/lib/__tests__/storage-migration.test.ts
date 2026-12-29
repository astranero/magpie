import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHROME_STORAGE_MIGRATION_KEY,
  IDB_MIGRATION_SENTINEL_KEY,
  migrateChromeStorageKeys,
  migrateIndexedDBIfNeeded,
  migrateLocalStorageKeys,
  normalizeLegacyThemeValue,
} from '../storage-migration';

function createMemStorage(seed: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(seed));
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

function openDbWithStores(name: string, stores: string[]): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of stores) {
        if (!db.objectStoreNames.contains(s)) {
          db.createObjectStore(s, { keyPath: s === 'settings' ? 'key' : 'id' });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function putAll(db: IDBDatabase, store: string, items: unknown[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    for (const item of items) tx.objectStore(store).put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function getAll<T>(db: IDBDatabase, store: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
}

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

describe('storage-migration — safe Magpie → Vesper migration', () => {
  const createdDbs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    delete (globalThis as { chrome?: unknown }).chrome;
    while (createdDbs.length > 0) {
      await deleteDb(createdDbs.pop()!);
    }
  });

  it('migrates legacy localStorage keys idempotently and maps village/ghibli themes to light', () => {
    expect(normalizeLegacyThemeValue('village')).toBe('light');
    expect(normalizeLegacyThemeValue('ghibli')).toBe('light');
    expect(normalizeLegacyThemeValue('dark')).toBe('dark');
    expect(normalizeLegacyThemeValue('system')).toBe('system');
    expect(normalizeLegacyThemeValue('unknown')).toBeNull();

    const store = createMemStorage({
      'magpie-theme': 'ghibli',
      'magpie-ui-language': 'fi',
      'magpie-section-import': 'false',
    });

    expect(migrateLocalStorageKeys(store)).toBe(3);
    expect(store.getItem('vesper-theme')).toBe('light');
    expect(store.getItem('vesper-ui-language')).toBe('fi');
    expect(store.getItem('vesper-section-import')).toBe('false');

    // Second run is a no-op and never clobbers updated vesper-* values.
    store.setItem('vesper-theme', 'dark');
    expect(migrateLocalStorageKeys(store)).toBe(0);
    expect(store.getItem('vesper-theme')).toBe('dark');
  });

  it('migrates legacy chrome.storage.local keys without overwriting Vesper keys or existing Drive folder', async () => {
    const backing: Record<string, unknown> = {
      'magpie-ui-language': 'fi',
      'magpie-copilot-auth': { accessToken: 'ghu_legacy' },
      'magpie-research-job': { topic: 'batteries' },
      'magpie-embedding-model': 'multilingual-e5-small',
      driveFolderName: 'Magpie',
      driveFolderId: 'drive-root-1',
    };
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (keys: string[]) => {
            const out: Record<string, unknown> = {};
            for (const k of keys) out[k] = backing[k];
            return out;
          }),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(backing, patch);
          }),
        },
      },
    };

    const migrated = await migrateChromeStorageKeys();
    expect(migrated).toBe(4);
    expect(backing['vesper-ui-language']).toBe('fi');
    expect(backing['vesper-copilot-auth']).toEqual({ accessToken: 'ghu_legacy' });
    expect(backing['vesper-research-job']).toEqual({ topic: 'batteries' });
    expect(backing['vesper-embedding-model']).toBe('multilingual-e5-small');
    expect(backing[CHROME_STORAGE_MIGRATION_KEY]).toBe(true);
    // Existing Drive folder stays untouched so sync never orphans or duplicates it.
    expect(backing.driveFolderName).toBe('Magpie');
    expect(backing.driveFolderId).toBe('drive-root-1');

    // Re-running is idempotent and respects newer Vesper values.
    backing['vesper-ui-language'] = 'en';
    expect(await migrateChromeStorageKeys()).toBe(0);
    expect(backing['vesper-ui-language']).toBe('en');
  });

  it('migrates IndexedDB records from legacy MagpieDB into VesperDB without clobbering existing Vesper data', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const legacyName = `MagpieDB_test_${suffix}`;
    const targetName = `VesperDB_test_${suffix}`;
    createdDbs.push(legacyName, targetName);

    const stores = ['projects', 'chats', 'documents', 'chunks', 'settings', 'docImages', 'chatHistory'];
    const legacyDb = await openDbWithStores(legacyName, stores);
    await putAll(legacyDb, 'projects', [
      { id: 'p1', title: 'Solid-State Batteries', documentIds: ['d1'] },
    ]);
    await putAll(legacyDb, 'documents', [
      { id: 'd1', title: 'Li-Metal Paper', content: 'body ![fig](magpie-img://p1.1)' },
      { id: 'd2', title: 'Legacy Only', content: 'legacy text' },
    ]);
    await putAll(legacyDb, 'chatHistory', [
      { id: 'm1', chatId: 'c1', role: 'user', text: 'Summarize d1' },
    ]);
    legacyDb.close();

    const targetDb = await openDbWithStores(targetName, stores);
    // Pre-existing Vesper record with same key d1 must not be overwritten.
    await putAll(targetDb, 'documents', [
      { id: 'd1', title: 'Updated in Vesper', content: 'newer content' },
    ]);

    const counts = await migrateIndexedDBIfNeeded(targetDb, { legacyDbName: legacyName, stores });
    expect(counts).toEqual({
      projects: 1,
      chats: 0,
      documents: 1,
      chunks: 0,
      settings: 0,
      docImages: 0,
      chatHistory: 1,
    });

    const docs = await getAll<{ id: string; title: string }>(targetDb, 'documents');
    expect(docs.find((d) => d.id === 'd1')?.title).toBe('Updated in Vesper');
    expect(docs.find((d) => d.id === 'd2')?.title).toBe('Legacy Only');
    const projects = await getAll<{ id: string; title: string }>(targetDb, 'projects');
    expect(projects).toHaveLength(1);
    expect(projects[0].title).toBe('Solid-State Batteries');

    // Sentinel is written and second run short-circuits immediately.
    const settings = await getAll<{ key: string }>(targetDb, 'settings');
    expect(settings.some((s) => s.key === IDB_MIGRATION_SENTINEL_KEY)).toBe(true);
    expect(await migrateIndexedDBIfNeeded(targetDb, { legacyDbName: legacyName, stores })).toBeNull();
    targetDb.close();
  });

  it('does not create a ghost legacy DB on a fresh Vesper install', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const absentLegacy = `MagpieDB_absent_${suffix}`;
    const targetName = `VesperDB_fresh_${suffix}`;
    createdDbs.push(targetName);

    const stores = ['projects', 'documents', 'settings'];
    const targetDb = await openDbWithStores(targetName, stores);
    const counts = await migrateIndexedDBIfNeeded(targetDb, { legacyDbName: absentLegacy, stores });
    expect(counts).toBeNull();

    const dbs = await indexedDB.databases();
    expect(dbs.some((d) => d.name === absentLegacy)).toBe(false);
    targetDb.close();
  });
});
