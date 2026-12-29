import { useEffect, useState } from 'react';

export function saveChromeSetting(patch: Record<string, unknown>): void {
  if (typeof chrome !== 'undefined' && chrome.storage) {
    chrome.storage.local.set(patch);
  }
}

export function readChromeSettings(
  keys: string[],
  onResult: (data: Record<string, unknown>) => void,
): void {
  if (typeof chrome === 'undefined' || !chrome.storage) return;
  chrome.storage.local.get(keys).then(onResult);
}

export function useChromeStorageState<T extends object>(
  initialState: T,
  storageKeys: string[],
  parseStorage: (prev: T, raw: Record<string, unknown>) => T,
) {
  const [state, setState] = useState<T>(initialState);

  useEffect(() => {
    readChromeSettings(storageKeys, (raw) => setState((prev) => parseStorage(prev, raw)));
  }, [storageKeys, parseStorage]);

  const updateField = <K extends keyof T>(key: K, value: T[K], persistKey?: string) => {
    setState((prev) => ({ ...prev, [key]: value }));
    if (persistKey) saveChromeSetting({ [persistKey]: value });
  };

  return { state, updateField };
}

export function guessTimezoneCity(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    return tz.split('/').pop()?.replace(/_/g, ' ') || '';
  } catch {
    return '';
  }
}

export function extractErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  return fallback;
}
