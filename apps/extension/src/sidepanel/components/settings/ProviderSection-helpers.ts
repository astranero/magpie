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

export function useIsolatedByokCredentials(copilotActive: boolean) {
  const [byokUrl, setByokUrl] = useState('');
  const [byokKey, setByokKey] = useState('');
  const [byokFetchError, setByokFetchError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const credsRef = useRef({ byokUrl, byokKey });
  credsRef.current = { byokUrl, byokKey };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    readStoredByokCredentials((url, key) => {
      if (!active) return;
      setByokUrl(url);
      setByokKey(key);
    });
    const unsubscribe = subscribeByokStorageChanges(
      (url) => { if (active) setByokUrl(url); },
      (key) => { if (active) setByokKey(key); },
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [copilotActive]);

  const saveByokCredentials = useCallback(() => {
    if (typeof chrome === 'undefined' || !chrome.storage?.local?.set) return;
    const { byokUrl: url, byokKey: key } = credsRef.current;
    Promise.resolve(
      chrome.storage.local.set({ byokUrl: url, byokKey: sanitizeByokKey(key) }),
    ).catch((err) => {
      console.error('[Magpie] Failed to save BYOK credentials:', err);
    });
  }, []);

  const fetchByokModels = useCallback(async () => {
    const { byokUrl: url, byokKey: key } = credsRef.current;
    const result = await fetchIsolatedByokModels(url, key);
    if (!mountedRef.current) return;
    setByokFetchError(result.ok ? null : result.error);
  }, []);

  return {
    byokUrl,
    setByokUrl,
    byokKey,
    setByokKey,
    byokFetchError,
    setByokFetchError,
    saveByokCredentials,
    fetchByokModels,
  };
}
