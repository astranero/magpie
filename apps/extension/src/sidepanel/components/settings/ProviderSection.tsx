import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Section } from '../Section';
import { ModelSelect, type ModelEntry } from '../ModelSelect';
import { useAvailableClis } from './cli-check';
import {
  CompanionTokenField,
  DetectedCliOptions,
  buildCliModelEntries,
  resolveCliDisplayValue,
  resolveCliTemplate,
} from './LocalCliSection';
import type { SettingsViewProps } from './types';

export type ProviderSectionProps = Pick<
  SettingsViewProps,
  | 'customUrl'
  | 'setCustomUrl'
  | 'customKey'
  | 'setCustomKey'
  | 'customModel'
  | 'visionModel'
  | 'setVisionModel'
  | 'classificationModel'
  | 'setClassificationModel'
  | 'customModels'
  | 'copilotModels'
  | 'byokModels'
  | 'activateProviderModel'
  | 'fetchCustomModels'
  | 'saveSettings'
  | 'routeChatThroughCli'
  | 'setRouteChatThroughCli'
  | 'cliCommandTemplate'
  | 'setCliCommandTemplate'
  | 'localMcpCompanionUrl'
>;

function parseHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url || '';
  }
}

function describeActiveBackend(
  customUrl: string,
  customKey: string,
  routeChatThroughCli: string,
  cliCommandTemplate: string,
): { label: string; ok: boolean; showModel: boolean } {
  if (routeChatThroughCli !== 'disabled') {
    const cliName = cliCommandTemplate === 'auto' ? 'auto' : cliCommandTemplate.split(' ')[0];
    return { label: `Local CLI (${cliName})`, ok: true, showModel: false };
  }
  const host = parseHost(customUrl);
  if (customKey === '__copilot_sso__') {
    return { label: `GitHub Copilot — ${host || 'api.githubcopilot.com'}`, ok: true, showModel: false };
  }
  return {
    label: host ? `Custom provider — ${host}` : 'Not configured',
    ok: Boolean(host),
    showModel: true,
  };
}

function buildAuxiliaryModelEntries(
  defaultLabel: string,
  byokModels: string[],
  copilotModels: string[],
  customModels: string[],
): ModelEntry[] {
  const entries: ModelEntry[] = [
    { model: defaultLabel, group: 'Default', meta: 'unset' },
    ...byokModels.map((m) => ({ model: m, group: 'AI Provider' })),
    ...copilotModels.map((m) => ({ model: m, group: 'GitHub Copilot' })),
  ];
  if (!byokModels.length && !copilotModels.length) {
    entries.push(...customModels.map((m) => ({ model: m, group: 'Models' })));
  }
  return entries;
}

const ActiveBackendBanner: React.FC<{
  customUrl: string;
  customKey: string;
  customModel: string;
  routeChatThroughCli: string;
  cliCommandTemplate: string;
}> = ({ customUrl, customKey, customModel, routeChatThroughCli, cliCommandTemplate }) => {
  // Which backend will actually receive the next request — computed from the
  // SAME settings the client reads, so it can't lie.
  const info = describeActiveBackend(customUrl, customKey, routeChatThroughCli, cliCommandTemplate);

  return (
    <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
      <span
        className={`w-2 h-2 rounded-full shrink-0 ${info.ok ? 'bg-emerald-500' : 'bg-amber-500'}`}
        aria-hidden="true"
      />
      <span className="text-xs font-medium">Active:</span>
      <span className="text-xs font-mono text-muted-foreground truncate" title={customUrl}>
        {info.label}
      </span>
      {info.showModel && customModel && (
        <span className="ml-auto text-[10px] font-mono text-muted-foreground/70 truncate">
          {customModel}
        </span>
      )}
    </div>
  );
};

const MainModelField: React.FC<{
  byokModels: string[];
  customModels: string[];
  availableClis: string[];
  customModel: string;
  routeChatThroughCli: string;
  cliCommandTemplate: string;
  fetchCustomModels: () => void;
  onSelectCliTemplate: (template: string) => void;
  onSelectByokModel: (model: string) => void;
}> = ({
  byokModels,
  customModels,
  availableClis,
  customModel,
  routeChatThroughCli,
  cliCommandTemplate,
  fetchCustomModels,
  onSelectCliTemplate,
  onSelectByokModel,
}) => {
  const providerList = byokModels.length ? byokModels : customModels;
  const entries: ModelEntry[] = [
    ...providerList.map((m) => ({ model: m, group: 'Provider models', meta: 'model' })),
    ...buildCliModelEntries(availableClis),
  ];
  const value =
    routeChatThroughCli !== 'disabled' ? resolveCliDisplayValue(cliCommandTemplate) : customModel;

  const handleSelect = (e: ModelEntry) => {
    const meta = String(e.meta || '');
    if (meta.startsWith('cli-')) {
      onSelectCliTemplate(resolveCliTemplate(meta));
      return;
    }
    onSelectByokModel(e.model);
  };

  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium">Model</label>
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Your API-provider catalog. Selecting here makes this provider active — it never touches your
        Copilot setup above.
      </p>
      <div className="flex gap-2">
        <ModelSelect
          aria-label="AI provider model"
          entries={entries}
          value={value}
          allowCustom
          placeholder="Select or type a model id…"
          onSelect={handleSelect}
        />
        <Button
          variant="secondary"
          size="sm"
          onClick={fetchCustomModels}
          className="rounded-lg font-medium text-xs shrink-0"
        >
          Fetch
        </Button>
      </div>
    </div>
  );
};

const FastModelField: React.FC<{
  classificationModel: string;
  setClassificationModel: (val: string) => void;
  byokModels: string[];
  copilotModels: string[];
  customModels: string[];
}> = ({ classificationModel, setClassificationModel, byokModels, copilotModels, customModels }) => {
  const entries = buildAuxiliaryModelEntries(
    '— Use Main Model —',
    byokModels,
    copilotModels,
    customModels,
  );
  return (
    <div className="space-y-1.5 pt-2 border-t border-border/60">
      <label className="text-xs font-medium">
        Fast Model <span className="text-[10px] text-muted-foreground font-normal">(classification)</span>
      </label>
      <p className="text-[10px] text-muted-foreground font-mono leading-normal">
        Used for intent rewriting, routing decisions, and page-relevance checks. A smaller model
        here speeds up chat. Falls back to your main model when empty.
      </p>
      <ModelSelect
        aria-label="Fast classification model"
        entries={entries}
        value={classificationModel || '— Use Main Model —'}
        allowCustom
        placeholder="Select a fast model…"
        onSelect={(e: ModelEntry) => {
          const v = e.meta === 'unset' ? '' : e.model;
          setClassificationModel(v);
          chrome.storage.local.set({ classificationModel: v });
        }}
      />
    </div>
  );
};

const VisionModelField: React.FC<{
  visionModel: string;
  setVisionModel: (val: string) => void;
  saveSettings: () => void;
  byokModels: string[];
  copilotModels: string[];
  customModels: string[];
}> = ({ visionModel, setVisionModel, saveSettings, byokModels, copilotModels, customModels }) => {
  const entries = buildAuxiliaryModelEntries(
    '— Use Text Model —',
    byokModels,
    copilotModels,
    customModels,
  );
  return (
    <div className="space-y-1.5">
      <label className="text-xs font-medium">Vision Model</label>
      <ModelSelect
        aria-label="Vision model"
        entries={entries}
        value={visionModel || '— Use Text Model —'}
        allowCustom
        placeholder="Select a vision model…"
        onSelect={(e: ModelEntry) => {
          setVisionModel(e.meta === 'unset' ? '' : e.model);
          setTimeout(saveSettings, 0);
        }}
      />
      <p className="text-[10px] text-muted-foreground font-mono">
        Used for reading images &amp; scanned PDFs (uses text model if blank).
      </p>
    </div>
  );
};

const ProviderCredentialsFields: React.FC<{
  customUrl: string;
  setCustomUrl: (val: string) => void;
  customKey: string;
  setCustomKey: (val: string) => void;
  saveSettings: () => void;
}> = ({ customUrl, setCustomUrl, customKey, setCustomKey, saveSettings }) => (
  <>
    <div className="space-y-1.5">
      <label className="text-xs font-medium">Base URL</label>
      <Input
        type="text"
        placeholder="https://openrouter.ai/api/v1"
        value={customUrl}
        onChange={(e) => setCustomUrl(e.target.value)}
        onBlur={saveSettings}
        className="rounded-lg text-xs"
      />
    </div>
    <div className="space-y-1.5">
      <label className="text-xs font-medium">API Key</label>
      <Input
        type="password"
        placeholder="sk-..."
        value={customKey}
        onChange={(e) => setCustomKey(e.target.value)}
        onBlur={saveSettings}
        className="rounded-lg text-xs"
      />
    </div>
  </>
);

const ProviderModelsBlock: React.FC<{
  props: ProviderSectionProps;
  availableClis: string[];
  onSelectCliTemplate: (template: string) => void;
  onSelectByokModel: (model: string) => void;
}> = ({ props, availableClis, onSelectCliTemplate, onSelectByokModel }) => (
  <>
    <MainModelField
      byokModels={props.byokModels}
      customModels={props.customModels}
      availableClis={availableClis}
      customModel={props.customModel}
      routeChatThroughCli={props.routeChatThroughCli}
      cliCommandTemplate={props.cliCommandTemplate}
      fetchCustomModels={props.fetchCustomModels}
      onSelectCliTemplate={onSelectCliTemplate}
      onSelectByokModel={onSelectByokModel}
    />
    <FastModelField
      classificationModel={props.classificationModel}
      setClassificationModel={props.setClassificationModel}
      byokModels={props.byokModels}
      copilotModels={props.copilotModels}
      customModels={props.customModels}
    />
    {/* Companion shared secret — prevents arbitrary web pages from calling localhost shell-exec */}
    <CompanionTokenField visible={availableClis.length > 0} />
    <VisionModelField
      visionModel={props.visionModel}
      setVisionModel={props.setVisionModel}
      saveSettings={props.saveSettings}
      byokModels={props.byokModels}
      copilotModels={props.copilotModels}
      customModels={props.customModels}
    />
  </>
);

export const ProviderSection: React.FC<ProviderSectionProps> = (props) => {
  const availableClis = useAvailableClis(props.localMcpCompanionUrl);

  const selectCliTemplate = (template: string) => {
    props.setRouteChatThroughCli('enabled');
    props.setCliCommandTemplate(template);
    setTimeout(props.saveSettings, 0);
  };

  const selectByokModel = (model: string) => {
    props.setRouteChatThroughCli('disabled');
    props.activateProviderModel('byok', model);
  };

  return (
    <Section
      id="provider"
      title="AI Provider Configuration"
      subtitle="Configure your AI backend (or use Copilot below)."
    >
      <ActiveBackendBanner
        customUrl={props.customUrl}
        customKey={props.customKey}
        customModel={props.customModel}
        routeChatThroughCli={props.routeChatThroughCli}
        cliCommandTemplate={props.cliCommandTemplate}
      />
      <DetectedCliOptions
        availableClis={availableClis}
        routeChatThroughCli={props.routeChatThroughCli}
        cliCommandTemplate={props.cliCommandTemplate}
        onSelectCliTemplate={selectCliTemplate}
      />
      <ProviderCredentialsFields
        customUrl={props.customUrl}
        setCustomUrl={props.setCustomUrl}
        customKey={props.customKey}
        setCustomKey={props.setCustomKey}
        saveSettings={props.saveSettings}
      />
      <ProviderModelsBlock
        props={props}
        availableClis={availableClis}
        onSelectCliTemplate={selectCliTemplate}
        onSelectByokModel={selectByokModel}
      />
    </Section>
  );
};
