// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

type StorageChangedListener = (
  changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
  areaName: string,
) => void;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('i18n runtime language synchronization (XC-12-01 runtime layer)', () => {
  const storageListeners: StorageChangedListener[] = [];
  let memoryStorage: Storage;

  beforeEach(() => {
    vi.resetModules();
    storageListeners.length = 0;
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStorage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reconciles chrome.storage.local on load, mirrors to localStorage, and reacts to storage.onChanged', async () => {
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'en-US' },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({ 'magpie-ui-language': 'fi' }),
        },
        onChanged: {
          addListener: (fn: StorageChangedListener) => {
            storageListeners.push(fn);
          },
        },
      },
    });

    const mod = await import('../index');
    const i18n = mod.default;

    await Promise.resolve();
    await Promise.resolve();
    expect(i18n.language).toBe('fi');
    expect(memoryStorage.getItem('vesper-ui-language')).toBe('fi');
    expect(storageListeners).toHaveLength(1);

    // Dynamic update to 'en' via chrome.storage.onChanged
    storageListeners[0]({ 'vesper-ui-language': { oldValue: 'fi', newValue: 'en' } }, 'local');
    await Promise.resolve();
    expect(i18n.language).toBe('en');
    expect(memoryStorage.getItem('vesper-ui-language')).toBe('en');

    // Non-local storage area is ignored
    storageListeners[0]({ 'vesper-ui-language': { oldValue: 'en', newValue: 'fi' } }, 'sync');
    await Promise.resolve();
    expect(i18n.language).toBe('en');

    // Clearing the override (auto / undefined) removes stale localStorage key and falls back to browser UI language
    storageListeners[0]({ 'vesper-ui-language': { oldValue: 'en', newValue: 'fi' } }, 'local');
    await Promise.resolve();
    expect(i18n.language).toBe('fi');

    storageListeners[0]({ 'vesper-ui-language': { oldValue: 'fi', newValue: undefined } }, 'local');
    await Promise.resolve();
    expect(memoryStorage.getItem('vesper-ui-language')).toBeNull();
    expect(i18n.language).toBe('en');
  });

  it('clears stale localStorage override on load when chrome.storage.local has no override', async () => {
    memoryStorage.setItem('vesper-ui-language', 'fi');
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'en-GB' },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
        },
        onChanged: {
          addListener: vi.fn(),
        },
      },
    });

    const mod = await import('../index');
    await Promise.resolve();
    await Promise.resolve();
    expect(memoryStorage.getItem('vesper-ui-language')).toBeNull();
    expect(mod.default.language).toBe('en');
  });

  it('setLanguagePreference persists/removes vesper-ui-language and translateChatStatus translates chat.* keys (XC-12-01, XC-12-04)', async () => {
    const setMock = vi.fn().mockResolvedValue(undefined);
    const removeMock = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'en-US' },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: setMock,
          remove: removeMock,
        },
        onChanged: {
          addListener: vi.fn(),
        },
      },
    });

    const mod = await import('../index');
    await Promise.resolve();

    expect(mod.translateChatStatus('chat.searchingSources')).toBe('Searching your sources…');
    expect(mod.translateChatStatus('chat.readingPage')).toBe('Reading the page…');
    expect(mod.translateChatStatus('chat.searchingWeb')).toBe('Searching the web…');
    expect(mod.translateChatStatus('chat.writingAnswer')).toBe('Writing the answer…');
    expect(mod.translateChatStatus('Custom dynamic status…')).toBe('Custom dynamic status…');
    expect(mod.translateChatStatus(undefined)).toBe('');

    // Switch to Finnish
    expect(mod.setLanguagePreference('fi')).toBe('fi');
    await Promise.resolve();
    expect(setMock).toHaveBeenCalledWith({ 'vesper-ui-language': 'fi' });
    expect(memoryStorage.getItem('vesper-ui-language')).toBe('fi');
    expect(mod.default.language).toBe('fi');
    expect(mod.readLanguagePreference()).toBe('fi');
    expect(mod.translateChatStatus('chat.searchingSources')).toBe('Haetaan lähteistäsi…');
    expect(mod.translateChatStatus('chat.readingPage')).toBe('Luetaan sivua…');
    expect(mod.translateChatStatus('chat.searchingWeb')).toBe('Haetaan verkosta…');
    expect(mod.translateChatStatus('chat.writingAnswer')).toBe('Kirjoitetaan vastausta…');

    // Switch back to auto -> clears storage override and restores browser UI language
    expect(mod.setLanguagePreference('auto')).toBe('en');
    await Promise.resolve();
    expect(removeMock).toHaveBeenCalledWith('vesper-ui-language');
    expect(memoryStorage.getItem('vesper-ui-language')).toBeNull();
    expect(mod.readLanguagePreference()).toBe('auto');
    expect(mod.default.language).toBe('en');
  });
});
