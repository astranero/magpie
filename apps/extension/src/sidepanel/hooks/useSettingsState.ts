import { useCallback, useEffect, useRef, useState } from 'react';
import { loadCustomSkills, type SlashCommand } from '../../lib/commands';
import type { ChatViewProps } from '../components/ChatView';
import {
  byokHostLabel,
  msg,
  sameStrings,
  writeLocalStorageField,
  type ModelEntryItem,
  type ShowToastFn,
} from './sidepanelUtils';

type SourceMode = NonNullable<ChatViewProps['sourceMode']>;
type ActiveProvider = 'byok' | 'copilot';
export type ProviderCatalog = ReturnType<typeof useProviderCatalogState>;

export const DEFAULT_CUSTOM_URL = 'https://openrouter.ai/api/v1';

export const SETTINGS_STORAGE_KEYS = [
  'driveFolderName', 'customUrl', 'customKey', 'customModel', 'customModels',
  'visionModel', 'classificationModel', 'autoLinkCaptures', 'includePageContext',
  'chatSourceMode', 'chatImageOutput',
  'syncResearchSources', 'routeChatThroughCli', 'cliCommandTemplate',
  'localMcpCompanionUrl', 'enterpriseGitHubUrl', 'activeProvider',
  'copilotModels', 'copilotApiBase', 'byokModels', 'byokUrl', 'byokKey',
];

interface SettingsHydrateTarget {
  setFolderName: (v: string) => void;
  setCustomUrl: (v: string) => void;
  setCustomKey: (v: string) => void;
  setCustomModel: (v: string) => void;
  setCustomModels: (v: string[]) => void;
  setCopilotModels: (v: string[]) => void;
  setByokModels: (v: string[]) => void;
  setCopilotApiBase: (v: string) => void;
  setByokUrl: (v: string) => void;
  setByokKey: (v: string) => void;
  setActiveProvider: (v: ActiveProvider) => void;
  setVisionModel: (v: string) => void;
  setClassificationModel: (v: string) => void;
  setAutoLinkCaptures: (v: boolean) => void;
  setIncludePageContext: (v: boolean) => void;
  setSourceMode: (v: SourceMode) => void;
  setImageOutput: (v: boolean) => void;
  setSyncResearchSources: (v: boolean) => void;
  setRouteChatThroughCli: (v: string) => void;
  setCliCommandTemplate: (v: string) => void;
  setLocalMcpCompanionUrl: (v: string) => void;
  setEnterpriseGitHubUrl: (v: string) => void;
}

function applyTruthyStrings(r: Record<string, unknown>, pairs: Array<[string, (v: string) => void]>): void {
  for (const [key, setter] of pairs) {
    const val = r[key];
    if (typeof val === 'string' && val) setter(val);
  }
}

function applyModelArrays(r: Record<string, unknown>, target: SettingsHydrateTarget): void {
  const pairs: Array<[string, (v: string[]) => void]> = [
    ['customModels', target.setCustomModels],
    ['copilotModels', target.setCopilotModels],
    ['byokModels', target.setByokModels],
  ];
  for (const [key, setter] of pairs) {
    if (Array.isArray(r[key])) setter(r[key] as string[]);
  }
  if (!Array.isArray(r.byokModels) && r.customKey !== '__copilot_sso__' && Array.isArray(r.customModels)) {
    target.setByokModels(r.customModels as string[]);
  }
}

function resolveByokField(primary: unknown, fallback: unknown, allowFallback: boolean): string | null {
  if (typeof primary === 'string' && primary) return primary;
  if (allowFallback && typeof fallback === 'string') return fallback;
  return null;
}

function applyByokFallbacks(r: Record<string, unknown>, target: SettingsHydrateTarget): void {
  const isNotCopilot = r.customKey !== '__copilot_sso__';
  if (typeof r.copilotApiBase === 'string') target.setCopilotApiBase(r.copilotApiBase);
  const byokUrl = resolveByokField(r.byokUrl, r.customUrl, isNotCopilot);
  if (byokUrl !== null) target.setByokUrl(byokUrl);
  const byokKey = resolveByokField(r.byokKey, r.customKey, isNotCopilot);
  if (byokKey !== null) target.setByokKey(byokKey);
  if (r.activeProvider === 'copilot' || r.activeProvider === 'byok') {
    target.setActiveProvider(r.activeProvider);
  }
}

function applyBooleanAndCliSettings(r: Record<string, unknown>, target: SettingsHydrateTarget): void {
  target.setAutoLinkCaptures(r.autoLinkCaptures !== false);
  target.setIncludePageContext(r.includePageContext !== false);
  target.setSyncResearchSources(r.syncResearchSources === true);
  if (r.chatSourceMode) target.setSourceMode(r.chatSourceMode as SourceMode);
  if (typeof r.chatImageOutput === 'boolean') target.setImageOutput(r.chatImageOutput);
  if (typeof r.routeChatThroughCli === 'boolean') {
    target.setRouteChatThroughCli(r.routeChatThroughCli ? 'enabled' : 'disabled');
  } else if (typeof r.routeChatThroughCli === 'string' && r.routeChatThroughCli) {
    target.setRouteChatThroughCli(r.routeChatThroughCli);
  }
}

function hydrateSettingsFromStorage(r: Record<string, unknown>, target: SettingsHydrateTarget): void {
  applyTruthyStrings(r, [
    ['driveFolderName', target.setFolderName],
    ['customUrl', target.setCustomUrl],
    ['customKey', target.setCustomKey],
    ['customModel', target.setCustomModel],
    ['visionModel', target.setVisionModel],
    ['classificationModel', target.setClassificationModel],
    ['cliCommandTemplate', target.setCliCommandTemplate],
    ['localMcpCompanionUrl', target.setLocalMcpCompanionUrl],
    ['enterpriseGitHubUrl', target.setEnterpriseGitHubUrl],
  ]);
  applyModelArrays(r, target);
  applyByokFallbacks(r, target);
  applyBooleanAndCliSettings(r, target);
}

export interface StorageMirrorTarget {
  setCustomCommands: (v: SlashCommand[]) => void;
  setCopilotModels: (v: string[]) => void;
  setCopilotApiBase: (v: string) => void;
  setCustomModels: (v: string[]) => void;
  setActiveProvider: (v: ActiveProvider) => void;
  setCustomModel: (v: string) => void;
  setCustomUrl: (v: string) => void;
  setCustomKey: (v: string) => void;
  setByokModels?: (v: string[]) => void;
  setByokUrl?: (v: string) => void;
  setByokKey?: (v: string) => void;
}

function applyArrayStorageChanges(
  changes: Record<string, chrome.storage.StorageChange>,
  pairs: Array<[string, ((v: string[]) => void) | undefined]>
): void {
  for (const [key, setter] of pairs) {
    if (!setter || !(key in changes)) continue;
    const next = changes[key]?.newValue;
    if (Array.isArray(next)) setter(next as string[]);
    else if (next === undefined) setter([]);
  }
}

function applyStringStorageChanges(
  changes: Record<string, chrome.storage.StorageChange>,
  triples: Array<[string, ((v: string) => void) | undefined, string]>
): void {
  for (const [key, setter, fallback] of triples) {
    if (!setter || !(key in changes)) continue;
    const next = changes[key]?.newValue;
    if (typeof next === 'string') setter(next);
    else if (next === undefined) setter(fallback);
  }
}

export function applyProviderStorageChanges(
  changes: Record<string, chrome.storage.StorageChange>,
  target: StorageMirrorTarget
): void {
  if ('customSkills' in changes) loadCustomSkills().then(target.setCustomCommands);
  applyArrayStorageChanges(changes, [
    ['copilotModels', target.setCopilotModels],
    ['customModels', target.setCustomModels],
    ['byokModels', target.setByokModels],
  ]);
  applyStringStorageChanges(changes, [
    ['copilotApiBase', target.setCopilotApiBase, ''],
    ['customModel', target.setCustomModel, ''],
    ['customUrl', target.setCustomUrl, DEFAULT_CUSTOM_URL],
    ['customKey', target.setCustomKey, ''],
    ['byokUrl', target.setByokUrl, ''],
    ['byokKey', target.setByokKey, ''],
  ]);
  if ('activeProvider' in changes) {
    const v = changes.activeProvider?.newValue;
    if (v === 'copilot' || v === 'byok') target.setActiveProvider(v);
    else if (v === undefined) target.setActiveProvider('byok');
  }
}

export interface ModelCatalogSlice {
  activeProvider: ActiveProvider;
  copilotModels: string[];
  byokModels: string[];
  byokUrl: string;
  customModels: string[];
  customUrl: string;
}

export function buildModelEntries(slice: ModelCatalogSlice): ModelEntryItem[] {
  const copilotEntries = slice.copilotModels.map((model) => ({
    provider: 'copilot' as const,
    group: 'GitHub Copilot',
    model,
  }));
  const byokEntries = slice.byokModels.map((model) => ({
    provider: 'byok' as const,
    group: `${byokHostLabel(slice.byokUrl)} · your API key`,
    model,
  }));
  const entries = slice.activeProvider === 'copilot'
    ? [...copilotEntries, ...byokEntries]
    : [...byokEntries, ...copilotEntries];
  if (entries.length > 0) return entries;
  return slice.customModels.map((model) => ({
    provider: slice.activeProvider,
    group: slice.activeProvider === 'copilot' ? 'GitHub Copilot' : byokHostLabel(slice.customUrl),
    model,
  }));
}

export function activateProviderModelAction(
  cat: ProviderCatalog,
  provider: ActiveProvider,
  model: string,
  useCustomKeyFallback: boolean
): void {
  cat.setCustomModel(model);
  if (provider === 'copilot') {
    const base = cat.copilotApiBase || cat.customUrl;
    cat.setActiveProvider('copilot');
    cat.setCustomUrl(base);
    cat.setCustomKey('__copilot_sso__');
    chrome.storage.local.set({ activeProvider: 'copilot', customUrl: base, customKey: '__copilot_sso__', customModel: model, customModels: cat.copilotModels });
    return;
  }
  const isCopilotCustom = cat.customKey === '__copilot_sso__';
  const safeCustomKey = isCopilotCustom ? '' : cat.customKey;
  const safeCustomUrl = isCopilotCustom ? DEFAULT_CUSTOM_URL : (cat.customUrl || DEFAULT_CUSTOM_URL);
  const url = cat.byokUrl || safeCustomUrl;
  const key = useCustomKeyFallback ? (cat.byokKey || safeCustomKey) : cat.byokKey;
  const fallbackModels = isCopilotCustom ? [] : cat.customModels;
  const models = useCustomKeyFallback ? (cat.byokModels.length ? cat.byokModels : fallbackModels) : cat.byokModels;
  cat.setActiveProvider('byok');
  cat.setCustomUrl(url);
  cat.setCustomKey(key);
  chrome.storage.local.set({ activeProvider: 'byok', customUrl: url, customKey: key, customModel: model, customModels: models });
}

function selectChatModelAction(cat: ProviderCatalog, entry: { provider: ActiveProvider; model: string }): void {
  if (entry.provider === 'byok' && cat.activeProvider !== 'byok') {
    const host = byokHostLabel(cat.byokUrl || cat.customUrl);
    const ok = window.confirm(
      `Switch to ${host}?\n\nMessages will use ${entry.model}, billed to your own API key rather than your Copilot seat.`
    );
    if (!ok) return;
  }
  activateProviderModelAction(cat, entry.provider, entry.model, false);
}

export async function refreshCopilotCatalog(getCat: () => ProviderCatalog): Promise<boolean> {
  const res = await msg('COPILOT_FETCH_MODELS');
  if (!res.success) return false;
  const cat = getCat();
  if (cat.activeProvider !== 'copilot') return false;
  const models = res.models as string[];
  cat.setCopilotModels((c) => (sameStrings(c, models) ? c : models));
  cat.setCustomModels((c) => (sameStrings(c, models) ? c : models));
  const apiBase = (res.apiBase as string) || '';
  if (apiBase) cat.setCopilotApiBase((c) => (c === apiBase ? c : apiBase));
  await chrome.storage.local.set({ copilotModels: models, copilotApiBase: apiBase });
  return true;
}

export async function refreshByokCatalog(
  getCat: () => ProviderCatalog,
  customUrl: string,
  customKey: string
): Promise<boolean> {
  if (!customUrl || customKey === '__copilot_sso__') return false;
  const res = await msg('FETCH_CUSTOM_MODELS', { url: customUrl, apiKey: customKey });
  if (!res.success) return false;
  const cat = getCat();
  if (
    cat.activeProvider !== 'byok' ||
    cat.customUrl !== customUrl ||
    cat.customKey !== customKey ||
    cat.customKey === '__copilot_sso__'
  ) {
    return false;
  }
  const models = res.models as string[];
  cat.setCustomModels((c) => (sameStrings(c, models) ? c : models));
  cat.setByokModels((c) => (sameStrings(c, models) ? c : models));
  cat.setByokUrl((c) => (c === customUrl ? c : customUrl));
  cat.setByokKey((c) => (c === customKey ? c : customKey));
  await chrome.storage.local.set({ byokModels: models, byokUrl: customUrl, byokKey: customKey });
  return true;
}

export function applyFetchedCustomModels(models: string[], cat: ProviderCatalog): void {
  cat.setCustomModels(models);
  if (cat.customKey !== '__copilot_sso__') {
    cat.setByokModels(models);
    cat.setByokUrl(cat.customUrl);
    cat.setByokKey(cat.customKey);
    if (typeof chrome !== 'undefined' && chrome.storage) {
      chrome.storage.local.set({ byokModels: models, byokUrl: cat.customUrl, byokKey: cat.customKey });
    }
  }
  if (typeof chrome !== 'undefined' && chrome.storage) {
    chrome.storage.local.set({ customModels: models });
    chrome.storage.local.get(['customModel'], (r) => {
      const saved = (r.customModel as string) || cat.customModel;
      if (saved) {
        cat.setCustomModel(saved);
      } else if (models.length > 0) {
        cat.setCustomModel(models[0]);
        chrome.storage.local.set({ customModel: models[0] });
      }
    });
  } else if (models.length > 0 && !cat.customModel) {
    cat.setCustomModel(models[0]);
  }
}

async function fetchCustomModelsAction(cat: ProviderCatalog, showToast: ShowToastFn): Promise<void> {
  const res = await msg('FETCH_CUSTOM_MODELS', { url: cat.customUrl, apiKey: cat.customKey });
  if (!res.success) {
    showToast('error', (res.error as string) || 'Failed to fetch custom models');
    return;
  }
  applyFetchedCustomModels(res.models as string[], cat);
}

function useProviderCatalogState() {
  const [customUrl, setCustomUrl] = useState(DEFAULT_CUSTOM_URL);
  const [customKey, setCustomKey] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [visionModel, setVisionModel] = useState('');
  const [classificationModel, setClassificationModel] = useState('');
  const [customModels, setCustomModels] = useState<string[]>([]);
  const [activeProvider, setActiveProvider] = useState<ActiveProvider>('byok');
  const [copilotModels, setCopilotModels] = useState<string[]>([]);
  const [byokModels, setByokModels] = useState<string[]>([]);
  const [byokUrl, setByokUrl] = useState('');
  const [byokKey, setByokKey] = useState('');
  const [copilotApiBase, setCopilotApiBase] = useState('');

  return {
    customUrl, setCustomUrl, customKey, setCustomKey, customModel, setCustomModel,
    visionModel, setVisionModel, classificationModel, setClassificationModel,
    customModels, setCustomModels, activeProvider, setActiveProvider,
    copilotModels, setCopilotModels, byokModels, setByokModels,
    byokUrl, setByokUrl, byokKey, setByokKey, copilotApiBase, setCopilotApiBase,
  };
}

function usePreferenceState() {
  const [folderName, setFolderName] = useState('Vesper');
  const [syncResearchSources, setSyncResearchSources] = useState(false);
  const [routeChatThroughCli, setRouteChatThroughCli] = useState<string>('disabled');
  const [cliCommandTemplate, setCliCommandTemplate] = useState('auto');
  const [localMcpCompanionUrl, setLocalMcpCompanionUrl] = useState('http://localhost:3920/mcp');
  const [enterpriseGitHubUrl, setEnterpriseGitHubUrl] = useState('');
  const [autoLinkCaptures, setAutoLinkCaptures] = useState(true);
  const [includePageContext, setIncludePageContext] = useState(true);
  const [sourceMode, setSourceMode] = useState<SourceMode>('auto');
  const [imageOutput, setImageOutput] = useState(false);
  const imageOutputRef = useRef(false);
  const [customCommands, setCustomCommands] = useState<SlashCommand[]>([]);

  useEffect(() => {
    imageOutputRef.current = imageOutput;
  }, [imageOutput]);

  return {
    folderName, setFolderName, syncResearchSources, setSyncResearchSources,
    routeChatThroughCli, setRouteChatThroughCli, cliCommandTemplate, setCliCommandTemplate,
    localMcpCompanionUrl, setLocalMcpCompanionUrl, enterpriseGitHubUrl, setEnterpriseGitHubUrl,
    autoLinkCaptures, setAutoLinkCaptures, includePageContext, setIncludePageContext,
    sourceMode, setSourceMode, imageOutput, setImageOutput, imageOutputRef,
    customCommands, setCustomCommands,
  };
}

function useProviderActions(cat: ProviderCatalog, hydrated: boolean, showToast: ShowToastFn) {
  const catRef = useRef(cat);
  catRef.current = cat;

  const activateProviderModel = useCallback(
    (provider: ActiveProvider, model: string) => activateProviderModelAction(catRef.current, provider, model, true),
    []
  );
  const selectChatModel = useCallback(
    (entry: { provider: ActiveProvider; model: string }) => selectChatModelAction(catRef.current, entry),
    []
  );
  const refreshProviderModels = useCallback(async () => {
    if (!hydrated) return;
    if (cat.activeProvider === 'copilot') await refreshCopilotCatalog(() => catRef.current);
    else await refreshByokCatalog(() => catRef.current, cat.customUrl, cat.customKey);
  }, [hydrated, cat.activeProvider, cat.customKey, cat.customUrl]);

  const fetchCustomModels = useCallback(
    () => fetchCustomModelsAction(catRef.current, showToast),
    [showToast]
  );

  return { activateProviderModel, selectChatModel, refreshProviderModels, fetchCustomModels };
}

export function saveAllSettingsToStorage(
  cat: ProviderCatalog,
  pref: ReturnType<typeof usePreferenceState>,
  hydrated = true,
  previousFolderName?: string
): boolean {
  if (!hydrated || typeof chrome === 'undefined' || !chrome.storage) return false;
  const payload: Record<string, unknown> = {
    driveFolderName: pref.folderName,
    customUrl: cat.customUrl,
    customKey: cat.customKey,
    customModel: cat.customModel,
    customModels: cat.customModels,
    visionModel: cat.visionModel.trim(),
    classificationModel: cat.classificationModel.trim(),
    autoLinkCaptures: pref.autoLinkCaptures,
    includePageContext: pref.includePageContext,
    syncResearchSources: pref.syncResearchSources,
    routeChatThroughCli: pref.routeChatThroughCli,
    cliCommandTemplate: pref.cliCommandTemplate,
    localMcpCompanionUrl: pref.localMcpCompanionUrl,
  };
  if (cat.customKey !== '__copilot_sso__') {
    cat.setByokUrl(cat.customUrl);
    cat.setByokKey(cat.customKey);
    payload.byokUrl = cat.customUrl;
    payload.byokKey = cat.customKey;
  }
  chrome.storage.local.set(payload, () => {});
  if (previousFolderName !== undefined && previousFolderName.trim() !== pref.folderName.trim()) {
    chrome.storage.local.remove('driveFolderId', () => {});
  }
  return true;
}

function makePersistedSetter<T>(setter: (v: T) => void, key: string): (v: T) => void {
  return (v: T) => {
    setter(v);
    try { writeLocalStorageField(key, v); } catch { /* private mode */ }
  };
}

export function useSettingsState(showToast: ShowToastFn) {
  const cat = useProviderCatalogState();
  const pref = usePreferenceState();
  const [hydrated, setHydrated] = useState(false);
  const hydratedRef = useRef(false);
  const savedFolderNameRef = useRef<string | undefined>(undefined);
  const providerActions = useProviderActions(cat, hydrated, showToast);
  const stateRef = useRef({ cat, pref });
  stateRef.current = { cat, pref };

  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage) {
      hydratedRef.current = true;
      setHydrated(true);
      return undefined;
    }
    let cancelled = false;
    loadCustomSkills().then((cmds) => {
      if (!cancelled) stateRef.current.pref.setCustomCommands(cmds);
    });
    chrome.storage.local.get(SETTINGS_STORAGE_KEYS, (r) => {
      if (cancelled) return;
      hydrateSettingsFromStorage(r, { ...stateRef.current.cat, ...stateRef.current.pref });
      savedFolderNameRef.current = typeof r.driveFolderName === 'string' && r.driveFolderName
        ? r.driveFolderName
        : stateRef.current.pref.folderName;
      hydratedRef.current = true;
      setHydrated(true);
    });
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local') {
        applyProviderStorageChanges(changes, { ...stateRef.current.cat, setCustomCommands: stateRef.current.pref.setCustomCommands });
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      cancelled = true;
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);

  const saveSettings = useCallback(() => {
    const saved = saveAllSettingsToStorage(
      stateRef.current.cat,
      stateRef.current.pref,
      hydratedRef.current,
      savedFolderNameRef.current
    );
    if (saved) savedFolderNameRef.current = stateRef.current.pref.folderName;
  }, []);
  const togglePageContext = useCallback(() => {
    const next = !stateRef.current.pref.includePageContext;
    stateRef.current.pref.setIncludePageContext(next);
    writeLocalStorageField('includePageContext', next);
  }, []);

  return {
    ...cat, ...pref, ...providerActions, saveSettings, togglePageContext,
    setAutoLinkCapturesPersisted: makePersistedSetter(pref.setAutoLinkCaptures, 'autoLinkCaptures'),
    setSyncResearchSourcesPersisted: makePersistedSetter(pref.setSyncResearchSources, 'syncResearchSources'),
    setRouteChatThroughCliPersisted: makePersistedSetter(pref.setRouteChatThroughCli, 'routeChatThroughCli'),
    setCliCommandTemplatePersisted: makePersistedSetter(pref.setCliCommandTemplate, 'cliCommandTemplate'),
    setLocalMcpCompanionUrlPersisted: makePersistedSetter(pref.setLocalMcpCompanionUrl, 'localMcpCompanionUrl'),
    setEnterpriseGitHubUrlPersisted: makePersistedSetter(pref.setEnterpriseGitHubUrl, 'enterpriseGitHubUrl'),
    setSourceModePersisted: makePersistedSetter(pref.setSourceMode, 'chatSourceMode'),
    setImageOutputPersisted: makePersistedSetter(pref.setImageOutput, 'chatImageOutput'),
  };
}
