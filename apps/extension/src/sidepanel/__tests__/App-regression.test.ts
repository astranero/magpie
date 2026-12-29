import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHUNK_RELOAD_KEY, createReloadableImport } from '../App-chunk-reload';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

describe('App reloadableImport chunk reload guard (FILE-67-1 & XC-16-03)', () => {
  it('does not loop when sibling chunks succeed after a failing chunk triggers reload', async () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();

    // Boot 1: ChatView and LoreView succeed; SettingsView fails -> reloads ONCE.
    const boot1 = createReloadableImport({
      getStorage: () => storage,
      reload,
      getBuildStamp: () => 'build-1',
    });
    await expect(boot1('ChatView', async () => 'chat')).resolves.toBe('chat');
    await expect(boot1('LoreView', async () => 'lore')).resolves.toBe('lore');

    let settingsSettled = false;
    void boot1('SettingsView', async () => { throw new Error('chunk 404'); })
      .then(() => { settingsSettled = true; }, () => { settingsSettled = true; });
    await Promise.resolve();
    await Promise.resolve();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(settingsSettled).toBe(false);
    expect(storage.getItem(`${CHUNK_RELOAD_KEY}:SettingsView`)).toBe('build-1');

    // Boot 2 (after reload on same build): ChatView & LoreView load first and must NOT
    // clear SettingsView's guard. When SettingsView fails again, it must throw, not reload.
    const boot2 = createReloadableImport({
      getStorage: () => storage,
      reload,
      getBuildStamp: () => 'build-1',
    });
    await expect(boot2('ChatView', async () => 'chat')).resolves.toBe('chat');
    await expect(boot2('LoreView', async () => 'lore')).resolves.toBe('lore');
    expect(storage.getItem(`${CHUNK_RELOAD_KEY}:SettingsView`)).toBe('build-1');

    await expect(
      boot2('SettingsView', async () => { throw new Error('chunk 404 again'); })
    ).rejects.toThrow('chunk 404 again');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('prevents concurrent rejections from throwing to ErrorBoundary or double-reloading', async () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    const importer = createReloadableImport({
      getStorage: () => storage,
      reload,
      getBuildStamp: () => 'build-1',
    });

    const loreRejected = vi.fn();
    const chatRejected = vi.fn();
    void importer('LoreView', () => Promise.reject(new Error('stale lore'))).catch(loreRejected);
    void importer('ChatView', () => Promise.reject(new Error('stale chat'))).catch(chatRejected);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(loreRejected).not.toHaveBeenCalled();
    expect(chatRejected).not.toHaveBeenCalled();
    expect(storage.getItem(`${CHUNK_RELOAD_KEY}:LoreView`)).toBe('build-1');
    expect(storage.getItem(`${CHUNK_RELOAD_KEY}:ChatView`)).toBe('build-1');
  });

  it('allows a fresh self-heal reload when __BUILD_STAMP__ advances after an update', async () => {
    const storage = createMemoryStorage();
    storage.setItem(`${CHUNK_RELOAD_KEY}:SettingsView`, 'build-1');
    const reload = vi.fn();

    const nextBuild = createReloadableImport({
      getStorage: () => storage,
      reload,
      getBuildStamp: () => 'build-2',
    });

    void nextBuild('SettingsView', () => Promise.reject(new Error('stale chunk on build-2')));
    await Promise.resolve();
    await Promise.resolve();

    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(`${CHUNK_RELOAD_KEY}:SettingsView`)).toBe('build-2');
  });

  it('clears a chunk guard only when that specific chunk subsequently succeeds', async () => {
    const storage = createMemoryStorage();
    storage.setItem(`${CHUNK_RELOAD_KEY}:SettingsView`, 'build-1');
    storage.setItem(`${CHUNK_RELOAD_KEY}:DeckView`, 'build-1');
    const importer = createReloadableImport({
      getStorage: () => storage,
      reload: vi.fn(),
      getBuildStamp: () => 'build-1',
    });

    await expect(importer('SettingsView', async () => 'ok')).resolves.toBe('ok');
    expect(storage.getItem(`${CHUNK_RELOAD_KEY}:SettingsView`)).toBeNull();
    expect(storage.getItem(`${CHUNK_RELOAD_KEY}:DeckView`)).toBe('build-1');
  });

  it('does not reload-loop when sessionStorage throws (private mode)', async () => {
    const reload = vi.fn();
    const brokenStorage = {
      getItem: () => { throw new Error('SecurityError'); },
      setItem: () => { throw new Error('SecurityError'); },
      removeItem: () => { throw new Error('SecurityError'); },
    } as unknown as Storage;

    const importer = createReloadableImport({
      getStorage: () => brokenStorage,
      reload,
      getBuildStamp: () => 'build-1',
    });

    await expect(
      importer('ChatView', () => Promise.reject(new Error('network error')))
    ).rejects.toThrow('network error');
    expect(reload).not.toHaveBeenCalled();
  });

  it('App.tsx passes a unique chunk key to every reloadableImport call', () => {
    const appPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'App.tsx');
    const src = readFileSync(appPath, 'utf8');
    const keys = [...src.matchAll(/reloadableImport\(\s*'([^']+)'/g)].map(m => m[1]);
    expect(keys.length).toBeGreaterThanOrEqual(7);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
