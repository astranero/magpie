import React, { useState } from 'react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { getCrashLog, clearCrashLog, formatCrashLog } from '../../../lib/crash-log';
import { Section } from '../Section';
import { ToggleSwitchRow } from './ToggleRow';
import {
  guessTimezoneCity,
  saveChromeSetting,
  useChromeStorageState,
} from './storage-helpers';

type PageContextStrategy = 'semantic' | 'router' | 'agentic';

interface AnsweringState {
  webFallback: boolean;
  webDataAgent: boolean;
  jinaEnabled: boolean;
  pageCtxStrategy: PageContextStrategy;
  userLocation: string;
}

const DEFAULT_ANSWERING_STATE: AnsweringState = {
  webFallback: true,
  webDataAgent: false,
  jinaEnabled: true,
  pageCtxStrategy: 'agentic',
  userLocation: '',
};

const ANSWERING_STORAGE_KEYS = [
  'chatWebFallback',
  'webDataAgentEnabled',
  'jinaReaderEnabled',
  'pageContextStrategy',
  'userLocation',
];

function isPageContextStrategy(v: unknown): v is PageContextStrategy {
  return v === 'semantic' || v === 'router' || v === 'agentic';
}

function parseAnsweringStorage(prev: AnsweringState, r: Record<string, unknown>): AnsweringState {
  return {
    webFallback: r.chatWebFallback !== false,
    webDataAgent: r.webDataAgentEnabled === true,
    jinaEnabled: r.jinaReaderEnabled !== false,
    pageCtxStrategy: isPageContextStrategy(r.pageContextStrategy)
      ? r.pageContextStrategy
      : prev.pageCtxStrategy,
    userLocation: typeof r.userLocation === 'string' ? r.userLocation : prev.userLocation,
  };
}

const DiagnosticsControl: React.FC = () => {
  const [diagStatus, setDiagStatus] = useState('');

  const handleCopy = async () => {
    const log = await getCrashLog();
    const text = log.length ? formatCrashLog(log) : '(no breadcrumbs recorded)';
    try {
      await navigator.clipboard.writeText(text);
      setDiagStatus(`Copied ${log.length} breadcrumb(s)`);
    } catch {
      setDiagStatus('Copy failed');
    }
    setTimeout(() => setDiagStatus(''), 3000);
  };

  const handleClear = async () => {
    await clearCrashLog();
    setDiagStatus('Cleared');
    setTimeout(() => setDiagStatus(''), 2000);
  };

  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium">Diagnostics</label>
      <div className="flex gap-2 items-center">
        <button
          className="flex-1 h-8 text-xs font-medium rounded-lg border border-border hover:bg-muted transition-colors"
          onClick={handleCopy}
        >
          Copy crash log
        </button>
        <button
          className="h-8 px-3 text-xs font-medium rounded-lg text-muted-foreground hover:text-foreground"
          onClick={handleClear}
        >
          Clear
        </button>
      </div>
      {diagStatus && <p className="text-[10px] text-primary font-mono">{diagStatus}</p>}
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Breadcrumbs survive worker restarts. Share after crashes to diagnose.
      </p>
    </div>
  );
};

const AnsweringToggles: React.FC<{
  state: AnsweringState;
  onToggle: (key: 'webFallback' | 'webDataAgent' | 'jinaEnabled', storageKey: string) => void;
}> = ({ state, onToggle }) => (
  <>
    <ToggleSwitchRow
      label="Search the web when nothing matches (chat)"
      description="Query search engines in chat if your workspace and open page can't answer. /research always searches."
      checked={state.webFallback}
      title="Toggle web-search fallback"
      onToggle={() => onToggle('webFallback', 'chatWebFallback')}
    />
    <ToggleSwitchRow
      label={
        <>
          Web-data agent (<code>/data</code>)
        </>
      }
      description={
        <>
          Let <code>/data</code> discover a site's public APIs (from the page's own network calls)
          and fetch + analyze them. Credential-free — public data only. Off by default.
        </>
      }
      checked={state.webDataAgent}
      title="Toggle the web-data agent"
      onToggle={() => onToggle('webDataAgent', 'webDataAgentEnabled')}
    />
    <ToggleSwitchRow
      align="start"
      label="Jina Reader proxy for research scraping"
      description="Scrape web content through r.jina.ai for high-quality parser extraction."
      checked={state.jinaEnabled}
      title="Toggle Jina Reader proxy"
      onToggle={() => onToggle('jinaEnabled', 'jinaReaderEnabled')}
    />
  </>
);

const PageContextSelect: React.FC<{
  value: PageContextStrategy;
  onChange: (value: PageContextStrategy) => void;
}> = ({ value, onChange }) => (
  <div className="space-y-1.5">
    <label className="text-xs font-medium">Page context — gathering extra detail</label>
    <Select
      value={value}
      onValueChange={(v) => {
        if (v) onChange(v as PageContextStrategy);
      }}
    >
      <SelectTrigger className="w-full rounded-lg text-xs">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="border border-border rounded-lg shadow-card">
        <SelectItem value="semantic" className="font-mono text-xs">
          Semantic — rank &amp; load only relevant files/links (fastest)
        </SelectItem>
        <SelectItem value="router" className="font-mono text-xs">
          Router — a quick model call picks what to open (+1 step)
        </SelectItem>
        <SelectItem value="agentic" className="font-mono text-xs">
          Agentic — the model opens files/links/web on demand (strong models)
        </SelectItem>
      </SelectContent>
    </Select>
    <p className="text-[10px] text-muted-foreground font-mono leading-normal">
      Selection strategy for scanning open page links (semantic is fast; router/agentic analyze
      more).
    </p>
  </div>
);

export const AnsweringSection: React.FC = () => {
  const { state, updateField } = useChromeStorageState(
    DEFAULT_ANSWERING_STATE,
    ANSWERING_STORAGE_KEYS,
    parseAnsweringStorage,
  );
  const tzGuess = guessTimezoneCity();

  const toggleFlag = (key: 'webFallback' | 'webDataAgent' | 'jinaEnabled', storageKey: string) => {
    updateField(key, !state[key], storageKey);
  };

  return (
    <Section
      id="answering"
      title="Answering"
      subtitle="Configure response generation sources."
      defaultOpen={false}
    >
      <AnsweringToggles state={state} onToggle={toggleFlag} />
      <PageContextSelect
        value={state.pageCtxStrategy}
        onChange={(v) => updateField('pageCtxStrategy', v, 'pageContextStrategy')}
      />
      <div className="space-y-1.5">
        <label className="text-xs font-medium">Your location</label>
        <input
          type="text"
          value={state.userLocation}
          onChange={(e) => updateField('userLocation', e.target.value)}
          onBlur={() => saveChromeSetting({ userLocation: state.userLocation.trim() })}
          placeholder={tzGuess ? `e.g. ${tzGuess}` : 'City, region or country'}
          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono"
        />
        <p className="text-[10px] text-muted-foreground font-mono leading-normal">
          Used for location-dependent context (weather, time, &quot;near me&quot;). Kept on-device.
        </p>
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium">Local ONNX inference</span>
          <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-muted text-foreground">
            WASM (CPU)
          </span>
        </div>
        <p className="text-[10px] text-muted-foreground font-mono leading-normal">
          Pinned to WASM for memory stability in Chrome offscreen workers.
        </p>
      </div>
      <DiagnosticsControl />
    </Section>
  );
};
