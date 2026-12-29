import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Section } from '../Section';

function openChromeShortcuts(): void {
  if (typeof chrome !== 'undefined' && chrome.tabs) {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  }
}

export const ShortcutsSection: React.FC = () => (
  <Section
    id="shortcuts"
    title="Keyboard Shortcuts"
    subtitle="Quick access keyboard triggers."
    defaultOpen={false}
  >
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <span className="text-xs font-semibold text-foreground">Toggle Side Panel</span>
          <p className="text-[10px] text-muted-foreground font-mono mt-0.5 leading-normal">
            Press{' '}
            <kbd className="px-1.5 py-0.5 rounded bg-muted border border-border text-[9px] font-sans font-bold shadow-sm">
              Alt + M
            </kbd>{' '}
            (Mac:{' '}
            <kbd className="px-1.5 py-0.5 rounded bg-muted border border-border text-[9px] font-sans font-bold shadow-sm">
              Option + M
            </kbd>
            ).
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs shrink-0 rounded-lg border-primary/20 hover:border-primary/40 hover:bg-primary/5 text-primary font-medium"
          onClick={openChromeShortcuts}
        >
          Configure
        </Button>
      </div>

      <div className="flex items-center justify-between gap-3 pt-3 border-t border-border/40">
        <div className="min-w-0 flex-1">
          <span className="text-xs font-semibold text-foreground">Capture Page Instantly</span>
          <p className="text-[10px] text-muted-foreground font-mono mt-0.5 leading-normal">
            Press{' '}
            <kbd className="px-1.5 py-0.5 rounded bg-muted border border-border text-[9px] font-sans font-bold shadow-sm">
              Alt + C
            </kbd>{' '}
            (Mac:{' '}
            <kbd className="px-1.5 py-0.5 rounded bg-muted border border-border text-[9px] font-sans font-bold shadow-sm">
              Option + C
            </kbd>
            ) on any page to clip it to your workspace with a toast notification.
          </p>
        </div>
      </div>
    </div>
  </Section>
);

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
