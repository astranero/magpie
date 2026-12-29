// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n, { UI_LANGUAGE_STORAGE_KEY } from '../../../../i18n';
import { THEME_STORAGE_KEY } from '../../../../lib/theme';
import { AppearanceSection } from '../AppearanceSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => { map.delete(k); },
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
  };
}

describe('AppearanceSection radiogroup roving tabIndex and arrow-key navigation (FILE-71-3)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let memStorage: Storage;

  beforeEach(() => {
    memStorage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: memStorage, configurable: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    container.remove();
    memStorage.clear();
  });

  it('maintains roving tabIndex and navigates themes with Arrow keys, Home, and End', () => {
    act(() => {
      root.render(React.createElement(AppearanceSection));
    });

    const radios = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    expect(radios).toHaveLength(5);

    // Default theme is 'system' (index 0): only index 0 is in the tab order.
    expect(radios.map((r) => r.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    expect(radios[0].getAttribute('aria-checked')).toBe('true');

    radios[0].focus();

    // ArrowRight moves focus and selects 'light' (index 1).
    act(() => {
      radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, 0, -1, -1, -1]);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');

    // End jumps to last theme ('ghibli', index 4).
    act(() => {
      radios[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[4]);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('ghibli');

    // ArrowDown wraps around to index 0 ('system').
    act(() => {
      radios[4].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[0]);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');

    // ArrowLeft wraps backward to index 4 ('ghibli').
    act(() => {
      radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[4]);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('ghibli');

    // Home jumps back to index 0 ('system').
    act(() => {
      radios[4].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(radios[0]);
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('system');
  });

  it('persists UI language selection (auto/en/fi) and updates i18n theme/language labels live (XC-12-01, XC-12-02)', async () => {
    const setMock = vi.fn().mockResolvedValue(undefined);
    const removeMock = vi.fn().mockResolvedValue(undefined);
    const listeners: Array<(changes: Record<string, chrome.storage.StorageChange>, area: string) => void> = [];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      i18n: { getUILanguage: () => 'en-US' },
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
          set: setMock,
          remove: removeMock,
        },
        onChanged: {
          addListener: vi.fn((fn) => listeners.push(fn)),
          removeListener: vi.fn((fn) => {
            const idx = listeners.indexOf(fn);
            if (idx !== -1) listeners.splice(idx, 1);
          }),
        },
      },
    };

    try {
      await i18n.changeLanguage('en');
      await act(async () => {
        root.render(React.createElement(AppearanceSection));
        await Promise.resolve();
      });

      const themeGroup = container.querySelector('[role="radiogroup"]');
      expect(themeGroup?.getAttribute('aria-label')).toBe('Theme');
      expect(container.querySelectorAll('[role="radio"]')).toHaveLength(5);

      const langGroup = container.querySelector('[role="group"][aria-label="Language"]');
      expect(langGroup).not.toBeNull();
      const langButtons = Array.from(langGroup!.querySelectorAll<HTMLButtonElement>('button'));
      expect(langButtons.map((b) => b.textContent?.trim())).toEqual(['Auto', 'English', 'Suomi']);
      expect(langButtons[0].getAttribute('aria-pressed')).toBe('true');

      // Select Suomi -> persists 'fi' and switches UI labels to Finnish
      await act(async () => {
        langButtons[2].click();
        await Promise.resolve();
      });
      expect(setMock).toHaveBeenCalledWith({ [UI_LANGUAGE_STORAGE_KEY]: 'fi' });
      expect(localStorage.getItem(UI_LANGUAGE_STORAGE_KEY)).toBe('fi');
      expect(i18n.language).toBe('fi');
      expect(container.querySelector('[role="radiogroup"]')?.getAttribute('aria-label')).toBe('Teema');
      expect(container.textContent).toContain('Järjestelmä');
      expect(container.textContent).toContain('Vaalea');
      expect(container.textContent).toContain('Tumma');
      expect(container.textContent).toContain('Kieli');
      expect(langButtons[0].textContent?.trim()).toBe('Automaattinen');
      expect(langButtons[2].getAttribute('aria-pressed')).toBe('true');

      // Select English -> persists 'en' and switches back
      await act(async () => {
        langButtons[1].click();
        await Promise.resolve();
      });
      expect(setMock).toHaveBeenCalledWith({ [UI_LANGUAGE_STORAGE_KEY]: 'en' });
      expect(localStorage.getItem(UI_LANGUAGE_STORAGE_KEY)).toBe('en');
      expect(i18n.language).toBe('en');

      // Select Auto -> removes override from both storages
      await act(async () => {
        langButtons[0].click();
        await Promise.resolve();
      });
      expect(removeMock).toHaveBeenCalledWith(UI_LANGUAGE_STORAGE_KEY);
      expect(localStorage.getItem(UI_LANGUAGE_STORAGE_KEY)).toBeNull();
      expect(langButtons[0].getAttribute('aria-pressed')).toBe('true');

      // External storage.onChanged updates active selection
      await act(async () => {
        listeners.forEach((fn) => fn({ [UI_LANGUAGE_STORAGE_KEY]: { newValue: 'fi' } }, 'local'));
        await Promise.resolve();
      });
      expect(langButtons[2].getAttribute('aria-pressed')).toBe('true');
    } finally {
      delete (globalThis as unknown as { chrome?: unknown }).chrome;
      await i18n.changeLanguage('en');
    }
  });
});
