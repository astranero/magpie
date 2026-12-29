// ─────────────────────────────────────────────
// Theme preference → the classes on <html>
// ─────────────────────────────────────────────
// Vesper is dark-first (Linear / Arc precision) with a crisp light mode and
// OS-synced `system` option. Legacy `magpie-theme` values (including retired
// `village` and `ghibli` light palettes) migrate safely without wedging the UI.

export const THEME_STORAGE_KEY = 'vesper-theme';
export const LEGACY_THEME_STORAGE_KEY = 'magpie-theme';
export const THEME_CHANGED_EVENT = 'vesper-theme-changed';

export const THEMES = ['dark', 'light', 'system'] as const;
export type ThemePref = (typeof THEMES)[number];

export type ThemeLabelKey = 'settings.themeSystem' | 'settings.themeLight' | 'settings.themeDark';

export const THEME_LABELS: Record<ThemePref, { label: string; hint: string; labelKey: ThemeLabelKey }> = {
  dark:   { label: 'Dark',   hint: 'Obsidian precision', labelKey: 'settings.themeDark' },
  light:  { label: 'Light',  hint: 'Crisp daylight',     labelKey: 'settings.themeLight' },
  system: { label: 'System', hint: 'Match OS setting',   labelKey: 'settings.themeSystem' },
};

export function getThemeLabel(
  pref: ThemePref,
  t?: (key: string, opts?: { defaultValue?: string }) => string,
): string {
  const entry = THEME_LABELS[pref];
  if (t && entry.labelKey) {
    return t(entry.labelKey, { defaultValue: entry.label });
  }
  return entry.label;
}

/**
 * Parse a stored theme preference.
 * - Absent/unknown values default to `dark` (dark-first).
 * - Legacy Magpie illustrated light palettes (`village`, `ghibli`) map to `light`.
 */
export function readThemePref(raw: string | null | undefined): ThemePref {
  if (raw === 'dark' || raw === 'light' || raw === 'system') return raw;
  if (raw === 'village' || raw === 'ghibli') return 'light';
  return 'dark';
}

/** Read theme from storage with automatic fallback to legacy `magpie-theme`. */
export function loadStoredThemePref(storage?: Storage): ThemePref {
  const store = storage ?? (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : undefined);
  if (!store) return 'dark';
  try {
    const direct = store.getItem(THEME_STORAGE_KEY);
    if (direct !== null) return readThemePref(direct);
    const legacy = store.getItem(LEGACY_THEME_STORAGE_KEY);
    if (legacy !== null) return readThemePref(legacy);
  } catch {
    /* private mode */
  }
  return 'dark';
}

/** Whether `<html>` should carry the `.dark` class. */
export function resolveTheme(pref: ThemePref, prefersDark: boolean): { dark: boolean } {
  return { dark: pref === 'dark' || (pref === 'system' && prefersDark) };
}
