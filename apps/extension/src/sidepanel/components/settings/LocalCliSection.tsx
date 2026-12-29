import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { generateCompanionToken } from '../../../lib/settings';
import type { ModelEntry } from '../ModelSelect';

interface CliSpec {
  label: string;
  template: string;
  modelLabel: string;
  meta: string;
}

const CLI_SPECS: Record<string, CliSpec> = {
  claude: {
    label: 'Claude',
    template: 'claude "{prompt}"',
    modelLabel: 'Local CLI (Claude)',
    meta: 'cli-claude',
  },
  agy: {
    label: 'Antigravity',
    template: 'agy chat "{prompt}"',
    modelLabel: 'Local CLI (Antigravity)',
    meta: 'cli-agy',
  },
  copilot: {
    label: 'GitHub Copilot',
    template: 'copilot explain "{prompt}"',
    modelLabel: 'Local CLI (GitHub Copilot)',
    meta: 'cli-copilot',
  },
  gh: {
    label: 'GitHub Copilot (gh)',
    template: 'gh copilot explain "{prompt}"',
    modelLabel: 'Local CLI (GitHub Copilot via gh)',
    meta: 'cli-gh',
  },
};

const CLI_META_TEMPLATES: Record<string, string> = {
  'cli-auto': 'auto',
  'cli-claude': 'claude "{prompt}"',
  'cli-agy': 'agy chat "{prompt}"',
  'cli-copilot': 'copilot explain "{prompt}"',
  'cli-gh': 'gh copilot explain "{prompt}"',
};

export function buildCliModelEntries(availableClis: string[]): ModelEntry[] {
  if (availableClis.length === 0) return [];
  const entries: ModelEntry[] = [
    { model: 'Local CLI (Smart Auto-Select)', group: 'Local CLI', meta: 'cli-auto' },
  ];
  for (const key of ['claude', 'agy', 'copilot', 'gh'] as const) {
    if (availableClis.includes(key)) {
      const spec = CLI_SPECS[key];
      entries.push({ model: spec.modelLabel, group: 'Local CLI', meta: spec.meta });
    }
  }
  return entries;
}

export function resolveCliDisplayValue(cliCommandTemplate: string): string {
  if (cliCommandTemplate === 'auto') return 'Local CLI (Smart Auto-Select)';
  if (cliCommandTemplate.startsWith('claude')) return 'Local CLI (Claude)';
  if (cliCommandTemplate.startsWith('agy')) return 'Local CLI (Antigravity)';
  if (cliCommandTemplate.startsWith('gh')) return 'Local CLI (GitHub Copilot via gh)';
  return 'Local CLI (GitHub Copilot)';
}

export function resolveCliTemplate(meta: string): string {
  return CLI_META_TEMPLATES[meta] || 'copilot explain "{prompt}"';
}

function getCliSpec(cli: string): CliSpec {
  return CLI_SPECS[cli] || CLI_SPECS.copilot;
}

export interface DetectedCliOptionsProps {
  availableClis: string[];
  routeChatThroughCli: string;
  cliCommandTemplate: string;
  onSelectCliTemplate: (template: string) => void;
}

export const DetectedCliOptions: React.FC<DetectedCliOptionsProps> = ({
  availableClis,
  routeChatThroughCli,
  cliCommandTemplate,
  onSelectCliTemplate,
}) => {
  if (availableClis.length === 0) return null;

  const isEnabled = routeChatThroughCli !== 'disabled';
  const isAuto = isEnabled && cliCommandTemplate === 'auto';

  return (
    <div className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2.5 space-y-2">
      <div className="text-[10px] font-semibold text-primary uppercase tracking-wider">
        Detected Local Options
      </div>
      {availableClis.map((cli) => {
        const spec = getCliSpec(cli);
        const isCurrent = isEnabled && cliCommandTemplate === spec.template;
        return (
          <button
            type="button"
            key={cli}
            className={`w-full text-left rounded-md border px-2.5 py-1.5 text-xs transition-colors flex flex-col ${
              isCurrent ? 'border-primary bg-primary/10' : 'border-border bg-card hover:border-primary'
            }`}
            onClick={() => onSelectCliTemplate(spec.template)}
          >
            <span className="font-semibold flex items-center gap-1.5">
              Use Local CLI ({spec.label})
              {isCurrent && <span className="text-[10px] text-primary">● Active</span>}
            </span>
            <span className="text-[10px] text-muted-foreground">
              Routes chat directly to your local `{cli}` command.
            </span>
          </button>
        );
      })}
      <button
        type="button"
        className={`w-full text-left rounded-md border px-2.5 py-1.5 text-xs transition-colors flex flex-col ${
          isAuto ? 'border-primary bg-primary/10' : 'border-border bg-card hover:border-primary'
        }`}
        onClick={() => onSelectCliTemplate('auto')}
      >
        <span className="font-semibold flex items-center gap-1.5">
          Use Smart CLI Auto-Select
          {isAuto && <span className="text-[10px] text-primary">● Active</span>}
        </span>
        <span className="text-[10px] text-muted-foreground">
          Automatically routes to the best available local CLI (Claude, AGY, or Copilot).
        </span>
      </button>
    </div>
  );
};

type TokenCopyStatus = 'idle' | 'copied' | 'failed';

export async function copyTokenToClipboard(token: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(token);
    return true;
  } catch {
    return false;
  }
}

const CompanionTokenStatus: React.FC<{ status: TokenCopyStatus }> = ({ status }) => {
  if (status === 'copied') {
    return (
      <p role="status" className="text-[10px] font-mono text-emerald-700 dark:text-emerald-400">
        Token generated and copied to clipboard.
      </p>
    );
  }
  if (status === 'failed') {
    return (
      <p role="alert" className="text-[10px] font-mono text-amber-700 dark:text-amber-400">
        Could not copy to clipboard — token revealed so you can copy it manually.
      </p>
    );
  }
  return null;
};

function saveCompanionToken(token: string): void {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    chrome.storage.local.set({ companionToken: token });
  }
}

async function readCompanionToken(): Promise<string | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return null;
  try {
    const r = await chrome.storage.local.get(['companionToken']);
    return typeof r.companionToken === 'string' ? r.companionToken : null;
  } catch {
    return null;
  }
}

function clearTimerRef(timerRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>): void {
  if (timerRef.current === null) return;
  clearTimeout(timerRef.current);
  timerRef.current = null;
}

function useCompanionToken() {
  const [companionToken, setCompanionToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [copyStatus, setCopyStatus] = useState<TokenCopyStatus>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    let alive = true;
    mountedRef.current = true;
    readCompanionToken().then((saved) => {
      if (alive && saved !== null) setCompanionToken(saved);
    });
    return () => {
      alive = false;
      mountedRef.current = false;
      clearTimerRef(copyTimerRef);
    };
  }, []);

  const applyCopyResult = (copied: boolean) => {
    if (!mountedRef.current) return;
    if (!copied) {
      setCopyStatus('failed');
      setShowToken(true);
      return;
    }
    setCopyStatus('copied');
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopyStatus('idle');
    }, 3000);
  };

  const handleGenerate = () => {
    const token = generateCompanionToken();
    setCompanionToken(token);
    saveCompanionToken(token);
    clearTimerRef(copyTimerRef);
    copyTokenToClipboard(token).then(applyCopyResult);
  };

  const handleChange = (value: string) => {
    clearTimerRef(copyTimerRef);
    setCopyStatus('idle');
    setCompanionToken(value);
  };

  const handleBlur = () => saveCompanionToken(companionToken.trim());
  const toggleShowToken = () => setShowToken((prev) => !prev);

  return { companionToken, showToken, copyStatus, handleGenerate, handleChange, handleBlur, toggleShowToken };
}

export const CompanionTokenField: React.FC<{ visible: boolean }> = ({ visible }) => {
  const {
    companionToken,
    showToken,
    copyStatus,
    handleGenerate,
    handleChange,
    handleBlur,
    toggleShowToken,
  } = useCompanionToken();

  if (!visible) return null;

  return (
    <div className="space-y-1.5 pt-2 border-t border-border/60">
      <label htmlFor="companion-token-input" className="text-xs font-medium">
        Companion token <span className="text-[10px] text-muted-foreground font-normal">(local CLI auth)</span>
      </label>
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Paste the ephemeral token printed by <code>companion-mcp.js</code> at startup, or generate
        one here and start the companion with the same <code>VESPER_COMPANION_TOKEN</code> (legacy{' '}
        <code>MAGPIE_COMPANION_TOKEN</code> also supported).
      </p>
      <div className="flex gap-1.5">
        <Input
          id="companion-token-input"
          type={showToken ? 'text' : 'password'}
          value={companionToken}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={handleBlur}
          placeholder="Paste startup token or generate one"
          className="rounded-lg text-xs flex-1"
        />
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          className="rounded-lg shrink-0"
          aria-label={showToken ? 'Hide companion token' : 'Show companion token'}
          aria-pressed={showToken}
          title={showToken ? 'Hide token' : 'Show token'}
          onClick={toggleShowToken}
        >
          {showToken ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          className="rounded-lg font-medium text-xs shrink-0"
          onClick={handleGenerate}
        >
          {copyStatus === 'copied' ? 'Copied!' : 'Generate + copy'}
        </Button>
      </div>
      <CompanionTokenStatus status={copyStatus} />
    </div>
  );
};
