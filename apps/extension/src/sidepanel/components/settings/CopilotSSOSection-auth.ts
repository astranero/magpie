import { useCallback, useEffect, useRef, useState } from 'react';
import { COPILOT_PENDING_KEY, LEGACY_COPILOT_PENDING_KEY, type CopilotPendingAuth } from '../../../lib/copilot-auth';
import { extractErrorMessage } from './storage-helpers';

export type CopilotAuthStatus = 'idle' | 'starting' | 'polling' | 'done' | 'error';

export const COPILOT_AUTH_STORAGE_KEY = 'vesper-copilot-auth';
export const LEGACY_COPILOT_AUTH_STORAGE_KEY = 'magpie-copilot-auth';

interface CopilotMessageResponse {
  configured?: boolean;
  user_code?: string;
  verification_uri?: string;
  success?: boolean;
  error?: string;
}

export interface CopilotAuthState {
  status: CopilotAuthStatus;
  configured: boolean;
  userCode: string;
  verifyUrl: string;
  error: string;
}

export const INITIAL_AUTH_STATE: CopilotAuthState = {
  status: 'idle',
  configured: false,
  userCode: '',
  verifyUrl: '',
  error: '',
};

const DEFAULT_VERIFY_URL = 'https://github.com/login/device';

export function sanitizeVerificationUrl(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return DEFAULT_VERIFY_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    /* invalid URL — fall back to default */
  }
  return DEFAULT_VERIFY_URL;
}

export function sendCopilotMessage(
  action: string,
  data?: Record<string, unknown>,
): Promise<CopilotMessageResponse | undefined> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action, ...data }, (response) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        resolve({ success: false, error: lastError.message || 'Extension message failed' });
        return;
      }
      resolve(response as CopilotMessageResponse | undefined);
    });
  });
}

function isPendingExpired(pending: CopilotPendingAuth, now: number): boolean {
  return (
    pending.status === 'polling' &&
    typeof pending.expiresAt === 'number' &&
    pending.expiresAt <= now
  );
}

export function reducePendingAuth(
  prev: CopilotAuthState,
  pending: CopilotPendingAuth | null,
  now: number = Date.now(),
): CopilotAuthState {
  if (!pending) {
    return prev.status === 'polling' || prev.status === 'starting'
      ? { ...INITIAL_AUTH_STATE, configured: prev.configured }
      : prev;
  }
  if (pending.status === 'done') {
    return { ...INITIAL_AUTH_STATE, status: 'done', configured: true };
  }
  if (pending.status === 'error') {
    return {
      ...INITIAL_AUTH_STATE,
      configured: prev.configured,
      status: 'error',
      error: pending.error || 'Sign-in failed',
    };
  }
  if (isPendingExpired(pending, now)) {
    return {
      ...INITIAL_AUTH_STATE,
      configured: prev.configured,
      status: 'error',
      error: 'Device code expired — please try again',
    };
  }
  return {
    ...prev,
    status: 'polling',
    userCode: pending.userCode,
    verifyUrl: pending.verificationUri,
    error: '',
  };
}

function subscribeCopilotStorage(handlers: {
  onPending: (p: CopilotPendingAuth | null, recheckStatus: boolean) => void;
  onAuthChanged: (configured: boolean) => void;
}): () => void {
  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local') return;
    const authChange = changes[COPILOT_AUTH_STORAGE_KEY] ?? changes[LEGACY_COPILOT_AUTH_STORAGE_KEY];
    if (authChange) {
      const nextAuth = authChange.newValue as { accessToken?: string } | undefined;
      handlers.onAuthChanged(Boolean(nextAuth?.accessToken));
    }
    const pendingChange = changes[COPILOT_PENDING_KEY] ?? changes[LEGACY_COPILOT_PENDING_KEY];
    if (pendingChange) {
      const nextPending = (pendingChange.newValue as CopilotPendingAuth | undefined) || null;
      handlers.onPending(nextPending, !authChange);
    }
  };
  chrome.storage.onChanged.addListener(onChanged);
  return () => chrome.storage.onChanged.removeListener(onChanged);
}

export async function requestDeviceFlowCode(): Promise<{ userCode: string; verifyUrl: string }> {
  const codes = await sendCopilotMessage('COPILOT_START_DEVICE_FLOW');
  if (codes?.success === false || !codes?.user_code) {
    throw new Error(codes?.error || 'No device code returned');
  }
  return { userCode: codes.user_code, verifyUrl: codes.verification_uri || '' };
}

function useCopyWithReset() {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const copy = useCallback(async (text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopied(true);
      clearTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      /* clipboard unavailable — user can still select the code */
    }
  }, [clearTimer]);

  const reset = useCallback(() => {
    clearTimer();
    setCopied(false);
  }, [clearTimer]);

  return { copied, copy, reset };
}

function useCopilotAuthSync(
  setAuth: React.Dispatch<React.SetStateAction<CopilotAuthState>>,
) {
  useEffect(() => {
    let alive = true;
    const applyPending = (p: CopilotPendingAuth | null) =>
      setAuth((prev) => reducePendingAuth(prev, p));
    const syncStatus = () => {
      sendCopilotMessage('COPILOT_STATUS').then((r) => {
        if (!alive || typeof r?.configured !== 'boolean') return;
        setAuth((prev) => {
          if (r.configured) return { ...prev, configured: true };
          return prev.configured ? INITIAL_AUTH_STATE : prev;
        });
      });
    };

    syncStatus();
    chrome.storage.local.get(COPILOT_PENDING_KEY).then((s) => {
      if (!alive) return;
      const pending = (s[COPILOT_PENDING_KEY] as CopilotPendingAuth | undefined) || null;
      if (!pending) return;
      applyPending(pending);
      if (isPendingExpired(pending, Date.now())) {
        void Promise.resolve(chrome.storage.local.remove(COPILOT_PENDING_KEY)).catch(() => {});
      }
    });

    const unsubscribe = subscribeCopilotStorage({
      onAuthChanged: (configured) => {
        if (!alive) return;
        setAuth((prev) => (configured ? { ...prev, configured: true } : INITIAL_AUTH_STATE));
      },
      onPending: (p, recheckStatus) => {
        if (!alive) return;
        applyPending(p);
        if (!p && recheckStatus) syncStatus();
      },
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [setAuth]);
}

export function useCopilotAuth() {
  const [auth, setAuth] = useState<CopilotAuthState>(INITIAL_AUTH_STATE);
  const { copied, copy, reset: resetCopied } = useCopyWithReset();
  useCopilotAuthSync(setAuth);

  const startSignIn = async () => {
    setAuth((prev) => ({ ...INITIAL_AUTH_STATE, configured: prev.configured, status: 'starting' }));
    resetCopied();
    try {
      const next = await requestDeviceFlowCode();
      setAuth((prev) =>
        prev.status === 'starting' || prev.status === 'polling'
          ? { ...prev, ...next, status: 'polling', error: '' }
          : prev,
      );
    } catch (e: unknown) {
      setAuth((prev) => ({
        ...INITIAL_AUTH_STATE,
        configured: prev.configured,
        error: extractErrorMessage(e, 'Sign-in failed'),
        status: 'error',
      }));
    }
  };

  const copyCode = () => { void copy(auth.userCode); };
  // Open the verification page WITHOUT stealing focus, so the side panel stays
  // put and the user can copy the code first, then switch when ready.
  const openVerification = () => {
    chrome.tabs.create({ url: sanitizeVerificationUrl(auth.verifyUrl), active: false });
  };
  const signOut = async () => {
    resetCopied();
    await sendCopilotMessage('COPILOT_SIGN_OUT');
    setAuth(INITIAL_AUTH_STATE);
  };
  const cancelSignIn = () => {
    resetCopied();
    void sendCopilotMessage('COPILOT_CANCEL_DEVICE_FLOW').catch(() => {});
    void Promise.resolve(chrome.storage.local.remove(COPILOT_PENDING_KEY)).catch(() => {});
    setAuth((prev) => ({ ...INITIAL_AUTH_STATE, configured: prev.configured }));
  };

  return { auth, copied, startSignIn, copyCode, openVerification, signOut, cancelSignIn };
}

export function useCopilotModelsRefresh() {
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const [modelsError, setModelsError] = useState('');

  const refreshModels = async () => {
    setModelsRefreshing(true);
    setModelsError('');
    try {
      const res = await sendCopilotMessage('COPILOT_FETCH_MODELS');
      // The background handler persists the new list to chrome.storage.local
      // (customModels/copilotModels); App.tsx's storage.onChanged listener
      // picks that up and flows it back down as the `customModels` prop —
      // no local state duplication needed here.
      if (!res?.success) setModelsError(res?.error || 'Failed to fetch models');
    } catch (e: unknown) {
      setModelsError(extractErrorMessage(e, 'Failed to fetch models'));
    } finally {
      setModelsRefreshing(false);
    }
  };

  return { modelsRefreshing, modelsError, refreshModels };
}
