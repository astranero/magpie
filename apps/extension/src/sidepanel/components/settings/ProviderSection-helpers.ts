import { useCallback, useEffect, useRef, useState } from 'react';
import { msg } from '../../hooks/sidepanelUtils';
import { resolveCliDisplayValue } from './LocalCliSection';

export const COPILOT_SSO_SENTINEL = '__copilot_sso__';

export function isCopilotSsoKey(customKey: string): boolean {
  return customKey === COPILOT_SSO_SENTINEL;
}

export function sanitizeByokKey(raw: unknown): string {
  return typeof raw === 'string' && raw !== COPILOT_SSO_SENTINEL ? raw : '';
}

export function sanitizeByokUrl(raw: unknown): string {
  return typeof raw === 'string' ? raw : '';
}

export interface MainModelStateInput {
  byokModels: string[];
  customModels: string[];
  customModel: string;
  customKey: string;
  routeChatThroughCli: string;
  cliCommandTemplate: string;
}

export function resolveMainModelState(input: MainModelStateInput): {
  providerList: string[];
  value: string;
} {
  const copilotActive = isCopilotSsoKey(input.customKey);
  const providerList = input.byokModels.length
    ? input.byokModels
    : copilotActive
      ? []
      : input.customModels;
  const value =
    input.routeChatThroughCli !== 'disabled'
      ? resolveCliDisplayValue(input.cliCommandTemplate)
      : copilotActive
        ? ''
        : input.customModel;
  return { providerList, value };
}

export async function fetchIsolatedByokModels(
  byokUrl: string,
  byokKey: string,
): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  const url = byokUrl.trim();
  const apiKey = sanitizeByokKey(byokKey).trim();
  if (!url) {
    return { ok: false, error: 'Enter a Base URL above to fetch provider models.' };
  }
  const res = await msg('FETCH_CUSTOM_MODELS', { url, apiKey });
  if (!res.success || !Array.isArray(res.models)) {
    const error =
      typeof res.error === 'string' && res.error ? res.error : 'Failed to fetch custom models';
    return { ok: false, error };
  }
  const models = res.models as string[];
  if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
    await Promise.resolve(
      chrome.storage.local.set({ byokModels: models, byokUrl: url, byokKey: apiKey }),
    ).catch(() => {});
  }
  return { ok: true, models };
}

function readStoredByokCredentials(onLoaded: (url: string, key: string) => void): void {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) return;
  Promise.resolve(chrome.storage.local.get(['byokUrl', 'byokKey']))
    .then((raw) => {
      const r = (raw || {}) as Record<string, unknown>;
      onLoaded(sanitizeByokUrl(r.byokUrl), sanitizeByokKey(r.byokKey));
    })
    .catch(() => {});
}

function subscribeByokStorageChanges(
  onUrl: (url: string) => void,
  onKey: (key: string) => void,
): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged?.addListener) {
    return () => {};
  }
  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local') return;
    if ('byokUrl' in changes) onUrl(sanitizeByokUrl(changes.byokUrl?.newValue));
    if ('byokKey' in changes) onKey(sanitizeByokKey(changes.byokKey?.newValue));
  };
  chrome.storage.onChanged.addListener(onChanged);
  return () => {
    chrome.storage.onChanged.removeListener(onChanged);
  };
}

function persistByokCredentials(url: string, key: string): void {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.set) return;
  Promise.resolve(
    chrome.storage.local.set({ byokUrl: url, byokKey: sanitizeByokKey(key) }),
  ).catch((err) => {
    console.error('[Magpie] Failed to save BYOK credentials:', err);
  });
}

export function useIsolatedByokCredentials(copilotActive: boolean) {
  const [byokUrl, setByokUrlState] = useState('');
  const [byokKey, setByokKeyState] = useState('');
  const [byokFetchError, setByokFetchError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const dirtyRef = useRef(false);
  const credsRef = useRef({ byokUrl, byokKey });
  credsRef.current = { byokUrl, byokKey };

  const saveByokCredentials = useCallback(() => {
    dirtyRef.current = false;
    persistByokCredentials(credsRef.current.byokUrl, credsRef.current.byokKey);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (dirtyRef.current) saveByokCredentials();
    };
  }, [saveByokCredentials]);

  useEffect(() => {
    let active = true;
    const applyUrl = (url: string) => { if (active) { dirtyRef.current = false; setByokUrlState(url); } };
    const applyKey = (key: string) => { if (active) { dirtyRef.current = false; setByokKeyState(key); } };
    readStoredByokCredentials((url, key) => { applyUrl(url); applyKey(key); });
    const unsubscribe = subscribeByokStorageChanges(applyUrl, applyKey);
    return () => { active = false; unsubscribe(); };
  }, [copilotActive]);

  const setByokUrl = useCallback((url: string) => {
    dirtyRef.current = true;
    credsRef.current.byokUrl = url;
    setByokUrlState(url);
  }, []);

  const setByokKey = useCallback((key: string) => {
    dirtyRef.current = true;
    credsRef.current.byokKey = key;
    setByokKeyState(key);
  }, []);

  const fetchByokModels = useCallback(async () => {
    const { byokUrl: url, byokKey: key } = credsRef.current;
    const result = await fetchIsolatedByokModels(url, key);
    if (mountedRef.current) setByokFetchError(result.ok ? null : result.error);
  }, []);

  return {
    byokUrl, setByokUrl, byokKey, setByokKey,
    byokFetchError, setByokFetchError, saveByokCredentials, fetchByokModels,
  };
}
