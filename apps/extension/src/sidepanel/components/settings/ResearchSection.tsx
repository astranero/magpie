import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from '../../../components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../components/ui/select';
import { REPORT_LENGTH_SPECS } from '../../../lib/research-limits';
import { SearchApiKeys, getSearchApiKeys, saveSearchApiKeys } from '../../../lib/search-providers';
import { Section } from '../Section';
import { extractErrorMessage, saveChromeSetting, useChromeStorageState } from './storage-helpers';

type ResearchDepth = 'standard' | 'deep' | 'exhaustive';
type ReportLength = 'concise' | 'standard' | 'comprehensive';
type SourceQuality = 'all' | 'high';
type AcademicDepth = 'abstract' | 'full';

interface ResearchState {
  researchDepth: ResearchDepth;
  reportLength: ReportLength;
  sourceQuality: SourceQuality;
  academicDepth: AcademicDepth;
  contextTokens: string;
  s2ApiKey: string;
}

const DEFAULT_RESEARCH_STATE: ResearchState = {
  researchDepth: 'standard',
  reportLength: 'standard',
  sourceQuality: 'all',
  academicDepth: 'full',
  contextTokens: '32768',
  s2ApiKey: '',
};

const RESEARCH_STORAGE_KEYS = [
  'researchDepth',
  'reportLength',
  'contextTokens',
  's2ApiKey',
  'sourceQuality',
  'academicDepth',
];

const SEARCH_API_FIELDS: ReadonlyArray<readonly [keyof SearchApiKeys, string, string]> = [
  ['tavily', 'Tavily', 'tvly-…'],
  ['brave', 'Brave Search', 'BSA…'],
  ['serper', 'Serper (Google)', '40-char key'],
  ['jina', 'Jina (s.jina.ai)', 'jina_…'],
  ['trustpilot', 'Trustpilot Reviews', 'free key from developers.trustpilot.com'],
  ['youtube', 'YouTube Comments', 'free Google Cloud API key'],
  ['redditId', 'Reddit Client ID', 'from reddit.com/prefs/apps (script)'],
  ['redditSecret', 'Reddit Secret', 'from same Reddit app'],
];

const DEPTH_OPTIONS = [
  { value: 'standard', label: 'Standard — up to 40 sources' },
  { value: 'deep', label: 'Deep — up to 160 sources' },
  { value: 'exhaustive', label: 'Exhaustive — up to 240 sources' },
];

const REPORT_LENGTH_OPTIONS = (['concise', 'standard', 'comprehensive'] as const).map((k) => ({
  value: k,
  label: `${k.charAt(0).toUpperCase() + k.slice(1)} — ~${REPORT_LENGTH_SPECS[k].total} words`,
}));

const SOURCE_QUALITY_OPTIONS = [
  { value: 'all', label: 'All sources — includes blogs/forums' },
  { value: 'high', label: 'High-authority only — journals, cited papers' },
];

const ACADEMIC_DEPTH_OPTIONS = [
  { value: 'abstract', label: 'Abstracts only — fast and stable' },
  { value: 'full', label: 'Full text — rich synthesis (long PDFs)' },
];

function parseResearchDepth(v: unknown, fallback: ResearchDepth): ResearchDepth {
  return v === 'deep' || v === 'exhaustive' ? v : fallback;
}

function parseReportLength(v: unknown, fallback: ReportLength): ReportLength {
  return v === 'concise' || v === 'comprehensive' ? v : fallback;
}

function parseResearchStorage(prev: ResearchState, r: Record<string, unknown>): ResearchState {
  return {
    researchDepth: parseResearchDepth(r.researchDepth, prev.researchDepth),
    reportLength: parseReportLength(r.reportLength, prev.reportLength),
    sourceQuality: r.sourceQuality === 'high' ? 'high' : prev.sourceQuality,
    academicDepth: r.academicDepth === 'abstract' ? 'abstract' : prev.academicDepth,
    contextTokens: r.contextTokens ? String(r.contextTokens) : prev.contextTokens,
    s2ApiKey: typeof r.s2ApiKey === 'string' && r.s2ApiKey ? r.s2ApiKey : prev.s2ApiKey,
  };
}

export function normalizeContextTokens(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed === 0) return 32768;
  return Math.max(2048, Math.round(parsed));
}

const ResearchSelectField: React.FC<{
  label: string;
  value: string;
  hint: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}> = ({ label, value, hint, options, onChange }) => {
  const selectId = useId();
  return (
    <div className="space-y-1.5">
      <label htmlFor={selectId} className="text-xs font-medium">
        {label}
      </label>
      <Select
        value={value}
        onValueChange={(v) => {
          if (v) onChange(v);
        }}
      >
        <SelectTrigger id={selectId} className="w-full rounded-lg text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="border border-border rounded-lg shadow-card">
          {options.map((opt) => (
            <SelectItem key={opt.value} value={opt.value} className="font-mono text-xs">
              {opt.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">{hint}</p>
    </div>
  );
};

const ResearchAdvancedInputs: React.FC<{
  contextTokens: string;
  s2ApiKey: string;
  onContextTokensChange: (val: string) => void;
  onS2ApiKeyChange: (val: string) => void;
}> = ({ contextTokens, s2ApiKey, onContextTokensChange, onS2ApiKeyChange }) => {
  const contextTokensId = useId();
  const s2ApiKeyId = useId();

  const handleContextTokensBlur = () => {
    const clamped = normalizeContextTokens(contextTokens);
    onContextTokensChange(String(clamped));
    saveChromeSetting({ contextTokens: clamped });
  };

  return (
    <>
      <div className="space-y-1.5">
        <label htmlFor={contextTokensId} className="text-xs font-medium">
          Model context window (tokens)
        </label>
        <Input
          id={contextTokensId}
          type="number"
          min={2048}
          step={1024}
          value={contextTokens}
          onChange={(e) => onContextTokensChange(e.target.value)}
          onBlur={handleContextTokensBlur}
          className="rounded-lg text-xs"
        />
        <p className="text-[10px] text-muted-foreground font-mono leading-normal">
          Synthesis tokens budget. Match model's true window.
        </p>
      </div>
      <div className="space-y-1.5">
        <label htmlFor={s2ApiKeyId} className="text-xs font-medium">
          Semantic Scholar API key (optional)
        </label>
        <Input
          id={s2ApiKeyId}
          type="password"
          placeholder="Key for higher academic rate limits"
          value={s2ApiKey}
          onChange={(e) => onS2ApiKeyChange(e.target.value)}
          onBlur={() => saveChromeSetting({ s2ApiKey: s2ApiKey.trim() })}
          className="rounded-lg text-xs"
        />
      </div>
    </>
  );
};

export const ResearchSection: React.FC = () => {
  const { t } = useTranslation();
  const { state, updateField } = useChromeStorageState(
    DEFAULT_RESEARCH_STATE,
    RESEARCH_STORAGE_KEYS,
    parseResearchStorage,
  );

  return (
    <Section
      id="research"
      title={t('settings.research')}
      subtitle="Configure deep research parameters."
      defaultOpen={false}
    >
      <ResearchSelectField
        label="Research depth"
        value={state.researchDepth}
        options={DEPTH_OPTIONS}
        hint="Scales query stages for /research and /deepresearch."
        onChange={(v) => updateField('researchDepth', v as ResearchDepth, 'researchDepth')}
      />
      <ResearchSelectField
        label="Report length"
        value={state.reportLength}
        options={REPORT_LENGTH_OPTIONS}
        hint="Shapes report synthesis compression."
        onChange={(v) => updateField('reportLength', v as ReportLength, 'reportLength')}
      />
      <ResearchSelectField
        label="Source quality"
        value={state.sourceQuality}
        options={SOURCE_QUALITY_OPTIONS}
        hint="High-quality filters keep reputable domains and highly cited papers only."
        onChange={(v) => updateField('sourceQuality', v as SourceQuality, 'sourceQuality')}
      />
      <ResearchSelectField
        label="Academic paper depth"
        value={state.academicDepth}
        options={ACADEMIC_DEPTH_OPTIONS}
        hint="Abstracts are fallback if local PDF processing exceeds memory limits."
        onChange={(v) => updateField('academicDepth', v as AcademicDepth, 'academicDepth')}
      />
      <ResearchAdvancedInputs
        contextTokens={state.contextTokens}
        s2ApiKey={state.s2ApiKey}
        onContextTokensChange={(v) => updateField('contextTokens', v)}
        onS2ApiKeyChange={(v) => updateField('s2ApiKey', v)}
      />
    </Section>
  );
};

function cleanSearchKeys(keys: SearchApiKeys): SearchApiKeys {
  const clean: SearchApiKeys = {};
  for (const [id] of SEARCH_API_FIELDS) {
    const value = (keys[id] || '').trim();
    if (value) clean[id] = value;
  }
  return clean;
}

export const ResearchApisSection: React.FC = () => {
  const fieldPrefix = useId();
  const [searchKeys, setSearchKeys] = useState<SearchApiKeys>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    getSearchApiKeys().then((keys) => {
      if (active) setSearchKeys(keys);
    });
    return () => {
      active = false;
      mountedRef.current = false;
    };
  }, []);

  const setSearchKey = (provider: keyof SearchApiKeys, value: string) => {
    setSaveError(null);
    setSearchKeys((prev) => ({ ...prev, [provider]: value }));
  };

  const persistSearchKeys = () => {
    saveSearchApiKeys(cleanSearchKeys(searchKeys))
      .then(() => {
        if (mountedRef.current) setSaveError(null);
      })
      .catch((err) => {
        console.error('[Magpie] Failed to save search API keys:', err);
        if (mountedRef.current) {
          setSaveError(
            `Could not save search API keys: ${extractErrorMessage(err, 'storage write failed')}`,
          );
        }
      });
  };

  return (
    <Section
      id="research-apis"
      title="Research APIs"
      subtitle="API search keys for agent retrieval."
      defaultOpen={false}
    >
      {SEARCH_API_FIELDS.map(([id, label, ph]) => {
        const inputId = `${fieldPrefix}-${id}`;
        return (
          <div key={id} className="space-y-1.5">
            <label htmlFor={inputId} className="text-xs font-medium">
              {label}
            </label>
            <Input
              id={inputId}
              type="password"
              value={searchKeys[id] || ''}
              onChange={(e) => setSearchKey(id, e.target.value)}
              onBlur={persistSearchKeys}
              placeholder={ph}
              className="rounded-lg text-xs"
            />
          </div>
        );
      })}
      {saveError && (
        <p role="alert" className="text-[10px] text-destructive font-mono leading-normal">
          {saveError}
        </p>
      )}
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Preferred over keyless DuckDuckGo scraping. Keys stay local.
      </p>
    </Section>
  );
};
