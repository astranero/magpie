import React, { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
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
};

const CLI_META_TEMPLATES: Record<string, string> = {
  'cli-auto': 'auto',
  'cli-claude': 'claude "{prompt}"',
  'cli-agy': 'agy chat "{prompt}"',
  'cli-copilot': 'copilot explain "{prompt}"',
};

export function buildCliModelEntries(availableClis: string[]): ModelEntry[] {
  if (availableClis.length === 0) return [];
  const entries: ModelEntry[] = [
    { model: 'Local CLI (Smart Auto-Select)', group: 'Local CLI', meta: 'cli-auto' },
  ];
  for (const key of ['claude', 'agy', 'copilot'] as const) {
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

export const CompanionTokenField: React.FC<{ visible: boolean }> = ({ visible }) => {
  const [companionToken, setCompanionToken] = useState('');

  useEffect(() => {
    chrome.storage.local
      .get(['companionToken'])
      .then((r) => {
        if (typeof r.companionToken === 'string') setCompanionToken(r.companionToken);
      })
      .catch(() => {});
  }, []);

  if (!visible) return null;

  const handleGenerate = () => {
    const token = generateCompanionToken();
    setCompanionToken(token);
    chrome.storage.local.set({ companionToken: token });
    navigator.clipboard?.writeText(token).catch(() => {});
  };

  return (
    <div className="space-y-1.5 pt-2 border-t border-border/60">
      <label className="text-xs font-medium">
        Companion token <span className="text-[10px] text-muted-foreground font-normal">(local CLI auth)</span>
      </label>
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Start the companion with the SAME value as <code>MAGPIE_COMPANION_TOKEN</code>. Without it,
        any web page you visit can drive the companion's shell-exec endpoint.
      </p>
      <div className="flex gap-2">
        <Input
          type="password"
          value={companionToken}
          onChange={(e) => setCompanionToken(e.target.value)}
          onBlur={() => chrome.storage.local.set({ companionToken: companionToken.trim() })}
          placeholder="Generate one, then pass it to the companion"
          className="rounded-lg text-xs flex-1"
        />
        <Button
          variant="secondary"
          size="sm"
          className="rounded-lg font-medium text-xs shrink-0"
          onClick={handleGenerate}
        >
          Generate + copy
        </Button>
      </div>
    </div>
  );
};
