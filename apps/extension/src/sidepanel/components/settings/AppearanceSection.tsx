import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Monitor, Moon, Sun } from 'lucide-react';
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
  loadStoredThemePref,
  type ThemePref,
} from '../../../lib/theme';

const THEME_PREVIEW: Record<ThemePref, { bg: string; surface: string; accent: string }> = {
  dark:   { bg: '#0D0E12', surface: '#181B22', accent: '#808FFF' },
  light:  { bg: '#F8F9FB', surface: '#FFFFFF', accent: '#3B4BD8' },
  system: { bg: 'linear-gradient(135deg, #0D0E12 50%, #F8F9FB 50%)', surface: '#181B22', accent: '#7B8AFF' },
};

const THEME_ICON: Record<ThemePref, typeof Moon> = {
  dark: Moon,
  light: Sun,
  system: Monitor,
};

function ThemeMiniPreview({ theme }: { theme: ThemePref }) {
  const palette = THEME_PREVIEW[theme];
  return (
    <span
      aria-hidden="true"
      className="relative flex h-6 w-full items-center justify-between rounded-md border border-foreground/10 px-1.5 overflow-hidden"
      style={{ background: palette.bg }}
    >
      <span
        className="h-1.5 w-6 rounded-full opacity-80"
        style={{ background: theme === 'light' ? '#151823' : '#EAECF0' }}
      />
      <span className="h-2 w-2 rounded-full" style={{ background: palette.accent }} />
    </span>
  );
}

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
    <div className="space-y-2 pt-3 border-t border-border/60">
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
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? 'border-primary/70 bg-primary/10 text-foreground'
                  : 'border-border/75 bg-card/60 text-muted-foreground hover:bg-accent hover:text-foreground'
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

function ThemeCardButton({
  themeOpt,
  active,
  label,
  buttonRef,
  onSelect,
  onKeyDown,
}: {
  themeOpt: ThemePref;
  active: boolean;
  label: string;
  buttonRef: (el: HTMLButtonElement | null) => void;
  onSelect: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const Icon = THEME_ICON[themeOpt];
  return (
    <button
      ref={buttonRef}
      type="button"
      role="radio"
      aria-checked={active}
      tabIndex={active ? 0 : -1}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      className={`flex flex-col items-start gap-2 rounded-xl border p-2.5 text-left transition-all ${
        active
          ? 'border-primary/75 bg-primary/10 shadow-sm'
          : 'border-border/75 bg-card/60 hover:bg-accent/70 hover:border-border'
      }`}
    >
      <ThemeMiniPreview theme={themeOpt} />
      <div className="space-y-0.5 w-full min-w-0">
        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Icon size={11} className={active ? 'text-primary' : 'text-muted-foreground'} aria-hidden="true" />
          <span className="truncate">{label}</span>
        </span>
        <span className="block text-[10px] text-muted-foreground truncate">
          {THEME_LABELS[themeOpt].hint}
        </span>
      </div>
    </button>
  );
}

export function AppearanceSection() {
  const { t } = useTranslation();
  const [theme, setTheme] = useState<ThemePref>(() => loadStoredThemePref());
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
      <div role="radiogroup" aria-label={t('settings.theme')} className="grid grid-cols-3 gap-2">
        {THEMES.map((themeOpt, idx) => (
          <ThemeCardButton
            key={themeOpt}
            themeOpt={themeOpt}
            active={theme === themeOpt}
            label={getThemeLabel(themeOpt, t)}
            buttonRef={(el) => { buttonRefs.current[idx] = el; }}
            onSelect={() => choose(themeOpt)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
          />
        ))}
      </div>
      <LanguagePicker />
    </div>
  );
}
