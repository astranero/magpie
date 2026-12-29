import { useState } from 'react';
import {
  THEMES,
  THEME_LABELS,
  THEME_STORAGE_KEY,
  THEME_CHANGED_EVENT,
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
export function AppearanceSection() {
  const [theme, setTheme] = useState<ThemePref>(loadInitialTheme);

  const choose = (next: ThemePref) => {
    setTheme(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* private mode — applies for this session only */
    }
    window.dispatchEvent(new Event(THEME_CHANGED_EVENT));
  };

  return (
    <div role="radiogroup" aria-label="Theme" className="grid grid-cols-2 gap-2">
      {THEMES.map((t) => {
        const active = theme === t;
        return (
          <button
            key={t}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => choose(t)}
            className={`flex flex-col items-start gap-1 rounded-md border px-3 py-2 text-left transition-colors ${
              active ? 'border-primary bg-primary/5' : 'border-border hover:bg-accent'
            }`}
          >
            <span className="flex items-center gap-1.5 text-xs font-medium">
              <ThemeSwatch theme={t} />
              {THEME_LABELS[t].label}
            </span>
            <span className="text-[10px] font-mono text-muted-foreground leading-normal">
              {THEME_LABELS[t].hint}
            </span>
          </button>
        );
      })}
    </div>
  );
}
