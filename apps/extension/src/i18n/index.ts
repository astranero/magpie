// ─────────────────────────────────────────────
// i18n setup — Vesper (extensible to any language)
// ─────────────────────────────────────────────
// Architecture:
//   - react-i18next for the React sidepanel (TSX components)
//   - Shared locale bundles also usable from the service worker without React
//   - Both English (en) and Finnish (fi) locale bundles registered synchronously
//   - chrome.i18n.getUILanguage() as default; Settings override via
//     'vesper-ui-language' in chrome.storage.local (with legacy 'magpie-ui-language' fallback)

import i18n from 'i18next';
import * as reactI18next from 'react-i18next';
import en from './locales/en.json';
import fi from './locales/fi.json';

export const UI_LANGUAGE_STORAGE_KEY = 'vesper-ui-language';
export const LEGACY_UI_LANGUAGE_STORAGE_KEY = 'magpie-ui-language';
export type UiLanguagePref = 'auto' | 'en' | 'fi';
const SUPPORTED_LANGS = new Set(['en', 'fi']);

function normalizeLang(raw: unknown): 'en' | 'fi' | null {
  if (typeof raw !== 'string') return null;
  const short = raw.trim().toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_LANGS.has(short) ? (short as 'en' | 'fi') : null;
}

export function normalizeLanguagePref(raw: unknown): UiLanguagePref {
  return normalizeLang(raw) ?? 'auto';
}

export function readLanguagePreference(): UiLanguagePref {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const stored =
        globalThis.localStorage.getItem(UI_LANGUAGE_STORAGE_KEY) ??
        globalThis.localStorage.getItem(LEGACY_UI_LANGUAGE_STORAGE_KEY);
      return normalizeLanguagePref(stored);
    }
  } catch { /* service worker or restricted storage */ }
  return 'auto';
}

function detectBrowserLanguage(): string {
  try {
    const ui = normalizeLang(chrome.i18n?.getUILanguage?.());
    if (ui) return ui;
  } catch { /* unavailable outside extension runtime */ }
  return 'en';
}

function mirrorLanguageToLocalStorage(lang: string | null): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    if (lang) {
      globalThis.localStorage.setItem(UI_LANGUAGE_STORAGE_KEY, lang);
    } else {
      globalThis.localStorage.removeItem(UI_LANGUAGE_STORAGE_KEY);
      globalThis.localStorage.removeItem(LEGACY_UI_LANGUAGE_STORAGE_KEY);
    }
  } catch { /* service worker or restricted storage */ }
}

// Detect preferred language: settings override > browser UI language > 'en'
function detectLanguage(): string {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const raw =
        globalThis.localStorage.getItem(UI_LANGUAGE_STORAGE_KEY) ??
        globalThis.localStorage.getItem(LEGACY_UI_LANGUAGE_STORAGE_KEY);
      const stored = normalizeLang(raw);
      if (stored) return stored;
    }
  } catch { /* service worker or restricted storage */ }
  return detectBrowserLanguage();
}

export function applyLanguagePreference(raw: unknown): string {
  const pref = normalizeLang(raw);
  mirrorLanguageToLocalStorage(pref);
  const nextLang = pref ?? detectBrowserLanguage();
  if (nextLang !== i18n.language) {
    void i18n.changeLanguage(nextLang);
  }
  return nextLang;
}

export function setLanguagePreference(pref: UiLanguagePref): string {
  try {
    const localArea = chrome?.storage?.local;
    if (pref === 'auto') {
      void Promise.resolve(localArea?.remove?.(UI_LANGUAGE_STORAGE_KEY)).catch(() => {});
      void Promise.resolve(localArea?.remove?.(LEGACY_UI_LANGUAGE_STORAGE_KEY)).catch(() => {});
    } else {
      void Promise.resolve(localArea?.set?.({ [UI_LANGUAGE_STORAGE_KEY]: pref })).catch(() => {});
    }
  } catch { /* unavailable outside extension runtime */ }
  return applyLanguagePreference(pref === 'auto' ? null : pref);
}

export function translateChatStatus(text: string | undefined): string {
  if (!text) return '';
  if (text.startsWith('chat.') && i18n.exists(text)) {
    return i18n.t(text);
  }
  return text;
}

try {
  if (reactI18next.initReactI18next) {
    i18n.use(reactI18next.initReactI18next);
  }
} catch { /* partial react-i18next mock in unit tests */ }

i18n.init({
  resources: {
    en: { translation: en },
    fi: { translation: fi },
  },
  lng: detectLanguage(),
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

// Reconcile persisted preference from chrome.storage.local when available
try {
  chrome?.storage?.local?.get?.([UI_LANGUAGE_STORAGE_KEY, LEGACY_UI_LANGUAGE_STORAGE_KEY])?.then?.((res) => {
    applyLanguagePreference(res?.[UI_LANGUAGE_STORAGE_KEY] ?? res?.[LEGACY_UI_LANGUAGE_STORAGE_KEY]);
  })?.catch?.(() => {});
} catch { /* unavailable in unit tests */ }

// Keep runtime language & localStorage mirror synchronized on storage updates
try {
  chrome?.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName !== 'local') return;
    if (Object.prototype.hasOwnProperty.call(changes, UI_LANGUAGE_STORAGE_KEY)) {
      applyLanguagePreference(changes[UI_LANGUAGE_STORAGE_KEY]?.newValue);
    } else if (Object.prototype.hasOwnProperty.call(changes, LEGACY_UI_LANGUAGE_STORAGE_KEY)) {
      applyLanguagePreference(changes[LEGACY_UI_LANGUAGE_STORAGE_KEY]?.newValue);
    }
  });
} catch { /* unavailable in unit tests */ }

export default i18n;
