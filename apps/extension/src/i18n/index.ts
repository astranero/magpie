// ─────────────────────────────────────────────
// i18n setup — Magpie (extensible to any language)
// ─────────────────────────────────────────────
// Architecture:
//   - react-i18next for the React sidepanel (TSX components)
//   - Shared message keys also usable from the service worker via i18n.t()
//   - Both English (en) and Finnish (fi) locale bundles registered synchronously
//   - chrome.i18n.getUILanguage() as default; Settings override via
//     'magpie-ui-language' in chrome.storage.local (and localStorage mirror)

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';
import fi from './locales/fi.json';

const SUPPORTED_LANGS = new Set(['en', 'fi']);

function normalizeLang(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const short = raw.trim().toLowerCase().split(/[-_]/)[0];
  return SUPPORTED_LANGS.has(short) ? short : null;
}

// Detect preferred language: settings override > browser UI language > 'en'
function detectLanguage(): string {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const stored = normalizeLang(globalThis.localStorage.getItem('magpie-ui-language'));
      if (stored) return stored;
    }
  } catch { /* service worker or restricted storage */ }
  try {
    const ui = normalizeLang(chrome.i18n?.getUILanguage?.());
    if (ui) return ui;
  } catch { /* unavailable outside extension runtime */ }
  return 'en';
}

i18n.use(initReactI18next).init({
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
  chrome?.storage?.local?.get?.(['magpie-ui-language'])?.then?.((res) => {
    const pref = normalizeLang(res?.['magpie-ui-language']);
    if (pref && pref !== i18n.language) {
      void i18n.changeLanguage(pref);
    }
  })?.catch?.(() => {});
} catch { /* unavailable in unit tests */ }

export default i18n;
