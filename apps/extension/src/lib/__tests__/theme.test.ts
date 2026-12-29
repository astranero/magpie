import { describe, it, expect } from 'vitest';
import {
  getThemeLabel,
  LEGACY_THEME_STORAGE_KEY,
  loadStoredThemePref,
  readThemePref,
  resolveTheme,
  THEMES,
  THEME_LABELS,
  THEME_STORAGE_KEY,
} from '../theme';

describe('readThemePref', () => {
  it('accepts every declared theme', () => {
    for (const t of THEMES) expect(readThemePref(t)).toBe(t);
  });

  it('defaults to dark (dark-first) for absent or unknown values', () => {
    expect(readThemePref(null)).toBe('dark');
    expect(readThemePref(undefined)).toBe('dark');
    expect(readThemePref('')).toBe('dark');
    expect(readThemePref('sepia')).toBe('dark');
  });

  it('migrates legacy Magpie illustrated light palettes (village, ghibli) safely to light', () => {
    expect(readThemePref('village')).toBe('light');
    expect(readThemePref('ghibli')).toBe('light');
  });
});

describe('loadStoredThemePref', () => {
  function memStorage(seed: Record<string, string>): Storage {
    const map = new Map(Object.entries(seed));
    return {
      get length() { return map.size; },
      clear: () => map.clear(),
      getItem: (k: string) => map.get(k) ?? null,
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      removeItem: (k: string) => { map.delete(k); },
      setItem: (k: string, v: string) => { map.set(k, v); },
    };
  }

  it('prefers vesper-theme over legacy magpie-theme and falls back when unset', () => {
    expect(loadStoredThemePref(memStorage({}))).toBe('dark');
    expect(loadStoredThemePref(memStorage({ [LEGACY_THEME_STORAGE_KEY]: 'ghibli' }))).toBe('light');
    expect(loadStoredThemePref(memStorage({ [LEGACY_THEME_STORAGE_KEY]: 'system' }))).toBe('system');
    expect(
      loadStoredThemePref(memStorage({ [LEGACY_THEME_STORAGE_KEY]: 'light', [THEME_STORAGE_KEY]: 'dark' })),
    ).toBe('dark');
  });
});

describe('resolveTheme', () => {
  it('follows the OS only for system', () => {
    expect(resolveTheme('system', true)).toEqual({ dark: true });
    expect(resolveTheme('system', false)).toEqual({ dark: false });
  });

  it('honours an explicit light/dark choice over the OS', () => {
    expect(resolveTheme('dark', false)).toEqual({ dark: true });
    expect(resolveTheme('light', true)).toEqual({ dark: false });
  });
});

describe('THEME_LABELS', () => {
  it('covers every theme, so the picker can never render a blank row', () => {
    for (const t of THEMES) {
      expect(THEME_LABELS[t].label).toBeTruthy();
      expect(THEME_LABELS[t].hint).toBeTruthy();
    }
  });
});

describe('getThemeLabel (XC-12-02)', () => {
  it('translates dark/light/system via settings.theme* keys', () => {
    const fiMap: Record<string, string> = {
      'settings.themeSystem': 'Järjestelmä',
      'settings.themeLight': 'Vaalea',
      'settings.themeDark': 'Tumma',
    };
    const t = (key: string, opts?: { defaultValue?: string }) => fiMap[key] ?? opts?.defaultValue ?? key;

    expect(getThemeLabel('system', t)).toBe('Järjestelmä');
    expect(getThemeLabel('light', t)).toBe('Vaalea');
    expect(getThemeLabel('dark', t)).toBe('Tumma');
    expect(getThemeLabel('dark')).toBe('Dark');
  });
});
