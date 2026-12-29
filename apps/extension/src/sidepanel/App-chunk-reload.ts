export const CHUNK_RELOAD_KEY = 'magpie-chunk-reload';

export interface ChunkReloadDeps {
  getStorage?: () => Storage | null;
  reload?: () => void;
  getBuildStamp?: () => string;
}

function defaultGetStorage(): Storage | null {
  return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
}

function defaultReload(): void {
  if (typeof location !== 'undefined') location.reload();
}

function defaultGetBuildStamp(): string {
  return typeof __BUILD_STAMP__ === 'string' && __BUILD_STAMP__ ? __BUILD_STAMP__ : '1';
}

function safeRemoveItem(storage: Storage | null, key: string): void {
  try { storage?.removeItem(key); } catch { /* ignore */ }
}

function safeSetItem(storage: Storage | null, key: string, value: string): void {
  try { storage?.setItem(key, value); } catch { /* ignore */ }
}

function tryMarkChunkReload(storage: Storage | null, storageKey: string, stamp: string): boolean {
  if (!storage) return false;
  try {
    if (storage.getItem(storageKey) === stamp) return false;
    storage.setItem(storageKey, stamp);
    return true;
  } catch {
    // Private mode or blocked storage: cannot persist guard, so never reload-loop.
    return false;
  }
}

interface ReloadState {
  reloading: boolean;
  getStorage: () => Storage | null;
  reload: () => void;
  canTriggerReload: () => boolean;
}

function handleChunkFailure<T>(state: ReloadState, storageKey: string, stamp: string, err: unknown): Promise<T> {
  if (state.reloading) {
    safeSetItem(state.getStorage(), storageKey, stamp);
    return new Promise<T>(() => {});
  }
  if (state.canTriggerReload() && tryMarkChunkReload(state.getStorage(), storageKey, stamp)) {
    state.reloading = true;
    state.reload();
    return new Promise<T>(() => {});
  }
  throw err;
}

/**
 * Self-heal stale lazy-chunk hashes after an extension rebuild by reloading
 * the panel ONCE per chunk per build stamp.
 * - Per-chunk storage keys prevent sibling chunks resolving on startup from
 *   clearing another failing chunk's reload guard.
 * - Storing `__BUILD_STAMP__` guarantees each build self-heals at most once
 *   per chunk, while a subsequent update gets a fresh self-heal attempt.
 * - A module-level `reloading` flag prevents concurrent rejections from
 *   throwing into ErrorBoundary (or double-reloading) while reload is pending.
 */
export function createReloadableImport(deps: ChunkReloadDeps = {}) {
  const getBuildStamp = deps.getBuildStamp ?? defaultGetBuildStamp;
  const state: ReloadState = {
    reloading: false,
    getStorage: deps.getStorage ?? defaultGetStorage,
    reload: deps.reload ?? defaultReload,
    canTriggerReload: () => Boolean(deps.reload) || typeof location !== 'undefined',
  };

  return function reloadableImport<T>(chunkKey: string, factory: () => Promise<T>): Promise<T> {
    const storageKey = `${CHUNK_RELOAD_KEY}:${chunkKey}`;
    const stamp = getBuildStamp();
    return factory().then(
      (mod) => {
        if (!state.reloading) safeRemoveItem(state.getStorage(), storageKey);
        return mod;
      },
      (err) => handleChunkFailure<T>(state, storageKey, stamp, err),
    );
  };
}

export const reloadableImport = createReloadableImport();
