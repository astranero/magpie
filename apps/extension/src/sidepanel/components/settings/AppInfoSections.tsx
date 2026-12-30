import React, { useEffect, useState } from 'react';
import { Button } from '../../../components/ui/button';
import { detectBrowserTarget } from '../../../lib/browser-compat';
import { Section } from '../Section';

const KBD_CLASS =
  'px-1.5 py-0.5 rounded bg-muted border border-border text-[9px] font-sans font-bold shadow-sm';

const PANEL_SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ['Cmd/Ctrl + 1 / 2 / 3', 'Switch Chat · Sources · Settings'],
  ['Cmd/Ctrl + K', 'Jump to Chat composer'],
  ['Cmd/Ctrl + F', 'Find inside Document Reader'],
  ['Esc', 'Return from Document / Flashcards'],
];

const SHORTCUT_HINTS = {
  firefox: 'In Firefox, open about:addons → ⚙️ → Manage Extension Shortcuts.',
  safari: 'In Safari, customize extension permissions under Safari → Settings → Extensions.',
  chromium: 'Open chrome://extensions/shortcuts in your address bar to customize shortcuts.',
} as const;

/** Attempt to open the browser's native shortcut settings; return an inline hint if manual navigation is required. */
export function openBrowserShortcuts(): string | null {
  const target = detectBrowserTarget();
  if (target === 'safari') return SHORTCUT_HINTS.safari;
  // Firefox forbids WebExtensions from opening privileged `about:` URLs via tabs.create.
  if (target === 'firefox') return SHORTCUT_HINTS.firefox;
  if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    try {
      const maybePromise = chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }) as unknown as Promise<unknown> | undefined;
      maybePromise?.catch?.(() => {});
      return null;
    } catch {
      return SHORTCUT_HINTS.chromium;
    }
  }
  return SHORTCUT_HINTS.chromium;
}

const PanelShortcutsList: React.FC = () => (
  <div className="pt-3 border-t border-border/40 space-y-2">
    <span className="text-xs font-semibold text-foreground">Inside Vesper</span>
    <dl className="space-y-1.5 text-[10.5px]">
      {PANEL_SHORTCUTS.map(([keys, desc]) => (
        <div key={keys} className="flex items-center justify-between gap-2">
          <dt className="text-muted-foreground">{desc}</dt>
          <dd className="shrink-0">
            <kbd className={KBD_CLASS}>{keys}</kbd>
          </dd>
        </div>
      ))}
    </dl>
  </div>
);

export const ShortcutsSection: React.FC = () => {
  const [hint, setHint] = useState<string | null>(null);
  const handleConfigure = () => { setHint(openBrowserShortcuts()); };

  return (
    <Section id="shortcuts" title="Keyboard Shortcuts" subtitle="Quick access keyboard triggers." defaultOpen={false}>
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <span className="text-xs font-semibold text-foreground">Toggle Side Panel</span>
            <p className="text-[10px] text-muted-foreground font-mono mt-0.5 leading-normal">
              Press <kbd className={KBD_CLASS}>Alt + V</kbd> (Mac: <kbd className={KBD_CLASS}>Option + V</kbd>).
            </p>
            {hint && (
              <p className="text-[10px] text-primary font-mono mt-1">
                {hint}
              </p>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs shrink-0 rounded-lg border-primary/20 hover:border-primary/40 hover:bg-primary/5 text-primary font-medium"
            onClick={handleConfigure}
          >
            Configure
          </Button>
        </div>

        <div className="flex items-center justify-between gap-3 pt-3 border-t border-border/40">
          <div className="min-w-0 flex-1">
            <span className="text-xs font-semibold text-foreground">Capture Page Instantly</span>
            <p className="text-[10px] text-muted-foreground font-mono mt-0.5 leading-normal">
              Press <kbd className={KBD_CLASS}>Alt + C</kbd> (Mac: <kbd className={KBD_CLASS}>Option + C</kbd>) on any page to clip it to your workspace.
            </p>
          </div>
        </div>
        <PanelShortcutsList />
      </div>
    </Section>
  );
};

function useWorkerBuild(): string {
  // Asked from the worker rather than read locally: the point is to compare the
  // two, which only works if each reports its OWN build.
  const [workerBuild, setWorkerBuild] = useState('');

  useEffect(() => {
    try {
      chrome.runtime.sendMessage({ action: 'GET_BUILD_INFO' }, (r: { build?: string } | undefined) => {
        if (chrome.runtime.lastError) {
          setWorkerBuild('unavailable');
          return;
        }
        setWorkerBuild(r?.build || 'unknown');
      });
    } catch {
      setWorkerBuild('unavailable');
    }
  }, []);

  return workerBuild;
}

export const AboutSection: React.FC = () => {
  const workerBuild = useWorkerBuild();

  return (
    <Section id="about" title="About" subtitle="Which build is actually running." defaultOpen={false}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px] font-mono">
        <dt className="text-muted-foreground">Version</dt>
        <dd>{chrome.runtime?.getManifest?.().version || '—'}</dd>
        <dt className="text-muted-foreground">Panel build</dt>
        <dd>{__BUILD_STAMP__}</dd>
        <dt className="text-muted-foreground">Worker build</dt>
        <dd>{workerBuild || 'asking…'}</dd>
      </dl>
      <p className="text-[10px] text-muted-foreground leading-normal">
        The panel and the service worker are loaded separately. Reopening the panel picks up panel
        changes; worker changes need a reload on chrome://extensions. If these two stamps disagree,
        that is what happened.
      </p>
    </Section>
  );
};
