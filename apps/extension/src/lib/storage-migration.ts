// ─────────────────────────────────────────────
// Safe Data Migration: Magpie → Vesper
// ─────────────────────────────────────────────
// Idempotently carries forward existing IndexedDB records, localStorage prefs,
// and chrome.storage.local keys from Magpie to Vesper without overwriting any
// already-created Vesper state or disrupting an existing Google Drive folder.

export const IDB_MIGRATION_SENTINEL_KEY = '__vesper_migrated_from_magpie__';
export const CHROME_STORAGE_MIGRATION_KEY = 'vesper-migrated-from-magpie';

export const LEGACY_LOCAL_STORAGE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['magpie-theme', 'vesper-theme'],
  ['magpie-ui-language', 'vesper-ui-language'],
  ['magpie-section-import', 'vesper-section-import'],
  ['magpie-chunk-reload', 'vesper-chunk-reload'],
];

export const LEGACY_CHROME_STORAGE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['magpie-ui-language', 'vesper-ui-language'],
  ['magpie-copilot-auth', 'vesper-copilot-auth'],
  ['magpie-copilot-pending', 'vesper-copilot-pending'],
  ['magpie-research-job', 'vesper-research-job'],
  ['magpie-embedding-model', 'vesper-embedding-model'],
  ['magpie_sidepanel_open_tabs', 'vesper_sidepanel_open_tabs'],
];

/** Map legacy theme identifiers (including retired scene palettes) onto Vesper themes. */
export function normalizeLegacyThemeValue(raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (raw === 'dark' || raw === 'light' || raw === 'system') return raw;
  if (raw === 'village' || raw === 'ghibli') return 'light';
  return null;
}

/** Idempotently copy legacy `magpie-*` localStorage preferences to `vesper-*`. */
export function migrateLocalStorageKeys(storage?: Storage): number {
  const store = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);
  if (!store) return 0;

  let migrated = 0;
  for (const [legacyKey, nextKey] of LEGACY_LOCAL_STORAGE_PAIRS) {
    try {
      if (store.getItem(nextKey) !== null) continue;
      const legacyVal = store.getItem(legacyKey);
      if (legacyVal === null) continue;
      const nextVal = legacyKey === 'magpie-theme'
        ? (normalizeLegacyThemeValue(legacyVal) ?? 'dark')
        : legacyVal;
      store.setItem(nextKey, nextVal);
      migrated++;
    } catch {
      /* restricted / private storage */
    }
  }
  return migrated;
}

/**
 * Idempotently migrate `magpie-*` keys in `chrome.storage.local` to `vesper-*`.
 * Preserves any existing user's `driveFolderName` (e.g. "Magpie") untouched so
 * Google Drive sync never orphans or duplicates an existing library folder.
 */
export async function migrateChromeStorageKeys(): Promise<number> {
  const localArea = typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
  if (!localArea?.get || !localArea?.set) return 0;

  const keysToRead = [
    CHROME_STORAGE_MIGRATION_KEY,
    ...LEGACY_CHROME_STORAGE_PAIRS.flatMap(([legacy, next]) => [legacy, next]),
  ];

  const data = (await localArea.get(keysToRead)) as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  let migrated = 0;

  for (const [legacyKey, nextKey] of LEGACY_CHROME_STORAGE_PAIRS) {
    if (data[nextKey] === undefined && data[legacyKey] !== undefined) {
      patch[nextKey] = data[legacyKey];
      migrated++;
    }
  }

  if (migrated > 0 || !data[CHROME_STORAGE_MIGRATION_KEY]) {
    patch[CHROME_STORAGE_MIGRATION_KEY] = true;
    await localArea.set(patch);
  }
  return migrated;
}

function idbReq<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function waitTx(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Transaction aborted'));
  });
}

async function legacyDatabaseExists(legacyDbName: string): Promise<boolean> {
  if (typeof indexedDB === 'undefined') return false;
  const listFn = (indexedDB as IDBFactory & { databases?: () => Promise<Array<{ name?: string }>> }).databases;
  if (typeof listFn !== 'function') return false;
  try {
    const list = await listFn.call(indexedDB);
    return Array.isArray(list) && list.some((entry) => entry?.name === legacyDbName);
  } catch {
    return false;
  }
}

function openExistingLegacyDb(legacyDbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(legacyDbName);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error(`Failed to open legacy DB ${legacyDbName}`));
  });
}

async function hasSentinel(db: IDBDatabase, storeName: string, key: string): Promise<boolean> {
  if (!db.objectStoreNames.contains(storeName)) return false;
  const tx = db.transaction(storeName, 'readonly');
  const existing = await idbReq(tx.objectStore(storeName).get(key));
  return Boolean(existing);
}

async function writeSentinel(db: IDBDatabase, storeName: string, key: string, copiedCounts: Record<string, number>): Promise<void> {
  if (!db.objectStoreNames.contains(storeName)) return;
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put({
    key,
    value: { migratedAt: new Date().toISOString(), copiedCounts },
  });
  await waitTx(tx);
}

async function copyStoreRecords(
  legacyDb: IDBDatabase,
  targetDb: IDBDatabase,
  storeName: string,
): Promise<number> {
  if (!legacyDb.objectStoreNames.contains(storeName) || !targetDb.objectStoreNames.contains(storeName)) {
    return 0;
  }
  const readTx = legacyDb.transaction(storeName, 'readonly');
  const records = await idbReq<unknown[]>(readTx.objectStore(storeName).getAll());
  if (!records.length) return 0;

  const writeTx = targetDb.transaction(storeName, 'readwrite');
  const targetStore = writeTx.objectStore(storeName);
  const existingKeys = new Set(await idbReq<IDBValidKey[]>(targetStore.getAllKeys()));
  const keyPath = typeof targetStore.keyPath === 'string' ? targetStore.keyPath : null;

  let copied = 0;
  for (const record of records) {
    const key = keyPath && record && typeof record === 'object'
      ? (record as Record<string, unknown>)[keyPath] as IDBValidKey | undefined
      : undefined;
    if (key !== undefined && existingKeys.has(key)) continue;
    targetStore.put(record);
    copied++;
  }
  await waitTx(writeTx);
  return copied;
}

export interface MigrateIdbOptions {
  legacyDbName: string;
  stores: readonly string[];
  sentinelStore?: string;
  sentinelKey?: string;
}

/**
 * Idempotently migrate records from a legacy Magpie IndexedDB into the new
 * Vesper IndexedDB. Never creates a ghost legacy DB, never overwrites existing
 * Vesper records with the same key, and keeps the legacy DB intact as a backup.
 */
export async function migrateIndexedDBIfNeeded(
  targetDb: IDBDatabase,
  opts: MigrateIdbOptions,
): Promise<Record<string, number> | null> {
  const sentinelStore = opts.sentinelStore ?? 'settings';
  const sentinelKey = opts.sentinelKey ?? IDB_MIGRATION_SENTINEL_KEY;

  if (await hasSentinel(targetDb, sentinelStore, sentinelKey)) {
    return null;
  }

  const exists = await legacyDatabaseExists(opts.legacyDbName);
  if (!exists) {
    await writeSentinel(targetDb, sentinelStore, sentinelKey, {});
    return null;
  }

  const legacyDb = await openExistingLegacyDb(opts.legacyDbName);
  const copiedCounts: Record<string, number> = {};
  try {
    for (const storeName of opts.stores) {
      copiedCounts[storeName] = await copyStoreRecords(legacyDb, targetDb, storeName);
    }
  } finally {
    legacyDb.close();
  }

  await writeSentinel(targetDb, sentinelStore, sentinelKey, copiedCounts);
  return copiedCounts;
}
