import { useCallback, useEffect, useRef, useState } from 'react';

export function saveChromeSetting(patch: Record<string, unknown>): void {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  Promise.resolve(chrome.storage.local.set(patch)).catch((err) => {
    console.warn('[magpie] Failed to save setting:', err);
  });
}

export function readChromeSettings(
  keys: string[],
  onResult: (data: Record<string, unknown>) => void,
): void {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  Promise.resolve(chrome.storage.local.get(keys))
    .then((data) => {
      if (data) onResult(data);
    })
    .catch((err) => {
      console.warn('[magpie] Failed to read settings:', err);
    });
}

function mergeHydratedState<T extends object>(
  prev: T,
  parsed: T,
  dirtyKeys: ReadonlySet<keyof T>,
): T {
  if (dirtyKeys.size === 0) return parsed;
  const merged = { ...parsed };
  for (const key of dirtyKeys) {
    merged[key] = prev[key];
  }
  return merged;
}

export function useChromeStorageState<T extends object>(
  initialState: T,
  storageKeys: string[],
  parseStorage: (prev: T, raw: Record<string, unknown>) => T,
) {
  const [state, setState] = useState<T>(initialState);
  const parseStorageRef = useRef(parseStorage);
  parseStorageRef.current = parseStorage;
  const dirtyKeysRef = useRef<Set<keyof T>>(new Set());
  const keysSignature = JSON.stringify(storageKeys);

  useEffect(() => {
    let cancelled = false;
    const keys = JSON.parse(keysSignature) as string[];
    readChromeSettings(keys, (raw) => {
      if (cancelled) return;
      setState((prev) =>
        mergeHydratedState(prev, parseStorageRef.current(prev, raw), dirtyKeysRef.current),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [keysSignature]);

  const updateField = useCallback(<K extends keyof T>(key: K, value: T[K], persistKey?: string) => {
    dirtyKeysRef.current.add(key);
    setState((prev) => ({ ...prev, [key]: value }));
    if (persistKey) saveChromeSetting({ [persistKey]: value });
  }, []);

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
