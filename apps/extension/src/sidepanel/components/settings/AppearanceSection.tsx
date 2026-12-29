import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  UI_LANGUAGE_STORAGE_KEY,
  normalizeLanguagePref,
  readLanguagePreference,
  setLanguagePreference,
  type UiLanguagePref,
} from '../../../i18n';
import {
  THEMES,
  THEME_LABELS,
  THEME_STORAGE_KEY,
  THEME_CHANGED_EVENT,
  getThemeLabel,
  readThemePref,
  type ThemePref,
} from '../../../lib/theme';

const THEME_SWATCH_DOTS: Record<ThemePref, [string, string, string]> = {
  system: ['hsl(210 33% 98%)', 'hsl(228 24% 8%)', 'hsl(200 85% 34%)'],
  light: ['hsl(210 33% 98%)', 'hsl(200 85% 34%)', 'hsl(262 65% 56%)'],
  dark: ['hsl(228 24% 8%)', 'hsl(197 75% 58%)', 'hsl(262 70% 68%)'],
  village: ['hsl(38 42% 95%)', 'hsl(145 26% 34%)', 'hsl(345 48% 62%)'],
  ghibli: ['hsl(196 52% 95%)', 'hsl(203 58% 39%)', 'hsl(43 82% 55%)'],
};

function loadInitialTheme(): ThemePref {
  try {
    return readThemePref(localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

/** Three dots of each palette — background, primary, signature rule. */
function ThemeSwatch({ theme }: { theme: ThemePref }) {
  // Literal colors, not tokens: a swatch must show the palette you are NOT
  // currently in, so it cannot read var(--primary) off the live theme.
  return (
    <span className="inline-flex" aria-hidden="true">
      {THEME_SWATCH_DOTS[theme].map((c, i) => (
        <span
          key={i}
          className="h-2.5 w-2.5 rounded-full border border-foreground/15"
          style={{ background: c, marginLeft: i ? -3 : 0 }}
        />
      ))}
    </span>
  );
}

/**
 * Theme picker. The preference has existed (and been applied on boot) all
 * along, but nothing ever WROTE it — so the app silently followed the OS and
 * the light/dark tokens were unreachable. This is the missing writer.
 *
 * Self-contained on purpose: it owns its own storage read/write and notifies
 * the applier in main.tsx by event, so no theme state has to be threaded
 * through SettingsView's already-large prop surface.
 */
function getNextRadioIndex(key: string, current: number, count: number): number | null {
  if (key === 'ArrowRight' || key === 'ArrowDown') return (current + 1) % count;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (current - 1 + count) % count;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  return null;
}

const LANGUAGE_OPTIONS: ReadonlyArray<{ value: UiLanguagePref; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'en', label: 'English' },
  { value: 'fi', label: 'Suomi' },
];

function readStoredLanguageAsync(onValue: (pref: UiLanguagePref) => void): void {
  try {
    chrome?.storage?.local?.get?.([UI_LANGUAGE_STORAGE_KEY])?.then?.((res) => {
      onValue(normalizeLanguagePref(res?.[UI_LANGUAGE_STORAGE_KEY]));
    })?.catch?.(() => {});
  } catch { /* unavailable outside extension runtime */ }
}

function subscribeLanguageChanges(onValue: (pref: UiLanguagePref) => void): () => void {
  const handleChange = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
  ) => {
    if (areaName !== 'local') return;
    if (!Object.prototype.hasOwnProperty.call(changes, UI_LANGUAGE_STORAGE_KEY)) return;
    onValue(normalizeLanguagePref(changes[UI_LANGUAGE_STORAGE_KEY]?.newValue));
  };

  try {
    chrome?.storage?.onChanged?.addListener?.(handleChange);
  } catch { /* unavailable outside extension runtime */ }

  return () => {
    try {
      chrome?.storage?.onChanged?.removeListener?.(handleChange);
    } catch { /* unavailable outside extension runtime */ }
  };
}

function useLanguagePreferenceState(): {
  langPref: UiLanguagePref;
  chooseLanguage: (next: UiLanguagePref) => void;
} {
  const [langPref, setLangPref] = useState<UiLanguagePref>(readLanguagePreference);

  useEffect(() => {
    let alive = true;
    readStoredLanguageAsync((pref) => {
      if (alive) setLangPref(pref);
    });
    const unsubscribe = subscribeLanguageChanges(setLangPref);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  const chooseLanguage = (next: UiLanguagePref) => {
    setLangPref(next);
    setLanguagePreference(next);
  };

  return { langPref, chooseLanguage };
}

function LanguagePicker() {
  const { t } = useTranslation();
  const { langPref, chooseLanguage } = useLanguagePreferenceState();

  return (
    <div className="space-y-1.5 pt-2 border-t border-border/60">
      <div className="text-xs font-medium text-foreground">{t('settings.language')}</div>
      <div role="group" aria-label={t('settings.language')} className="grid grid-cols-3 gap-1.5">
        {LANGUAGE_OPTIONS.map((opt) => {
          const active = langPref === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={active}
              onClick={() => chooseLanguage(opt.value)}
              className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? 'border-primary bg-primary/5 text-foreground'
                  : 'border-border text-muted-foreground hover:bg-accent hover:text-foreground'
              }`}
            >
              {opt.value === 'auto' ? t('settings.languageAuto') : opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AppearanceSection() {
  const { t } = useTranslation();
  const [theme, setTheme] = useState<ThemePref>(loadInitialTheme);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const choose = (next: ThemePref) => {
    setTheme(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* private mode — applies for this session only */
    }
    window.dispatchEvent(new Event(THEME_CHANGED_EVENT));
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    const nextIdx = getNextRadioIndex(e.key, idx, THEMES.length);
    if (nextIdx === null) return;
    e.preventDefault();
    choose(THEMES[nextIdx]);
    buttonRefs.current[nextIdx]?.focus();
  };

  return (
    <div className="space-y-3">
      <div role="radiogroup" aria-label={t('settings.theme')} className="grid grid-cols-2 gap-2">
        {THEMES.map((themeOpt, idx) => {
          const active = theme === themeOpt;
          return (
            <button
              key={themeOpt}
              ref={(el) => { buttonRefs.current[idx] = el; }}
              type="button"
              role="radio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              onClick={() => choose(themeOpt)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              className={`flex flex-col items-start gap-1 rounded-md border px-3 py-2 text-left transition-colors ${
                active ? 'border-primary bg-primary/5' : 'border-border hover:bg-accent'
              }`}
            >
              <span className="flex items-center gap-1.5 text-xs font-medium">
                <ThemeSwatch theme={themeOpt} />
                {getThemeLabel(themeOpt, t)}
              </span>
              <span className="text-[10px] font-mono text-muted-foreground leading-normal">
                {THEME_LABELS[themeOpt].hint}
              </span>
            </button>
          );
        })}
      </div>
      <LanguagePicker />
    </div>
  );
}
