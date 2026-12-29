// ─────────────────────────────────────────────
// GitHub Copilot SSO — Device-Flow Polling Helpers
// ─────────────────────────────────────────────
// Extracted from copilot-auth.ts to keep auth modules compact and low-complexity.

const POLL_FETCH_TIMEOUT_MS = 10_000;

export function sleepForPoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Sign-in cancelled'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Sign-in cancelled'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function fetchPollResponse(
  tokenUrl: string,
  clientId: string,
  deviceCode: string,
  signal?: AbortSignal,
): Promise<Response | null> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), POLL_FETCH_TIMEOUT_MS);
  try {
    return await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      }),
      signal: controller.signal,
    });
  } catch {
    if (signal?.aborted) throw new Error('Sign-in cancelled');
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

function parseJsonObjectSafe(text: string): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* non-JSON body */ }
  return null;
}

function computeSlowDownInterval(data: Record<string, unknown> | null, currentIntervalMs: number): number {
  const raw = data?.interval;
  const serverSec = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
  return serverSec > 0 ? Math.max(serverSec * 1000, currentIntervalMs + 5000) : currentIntervalMs + 5000;
}

function throwIfTerminalPollError(res: Response, text: string, oauthError: string): void {
  if (oauthError === 'expired_token') throw new Error('Device code expired — please try again');
  if (oauthError === 'access_denied') throw new Error('Access denied by user');
  if (oauthError) throw new Error(`OAuth error: ${oauthError}`);
  const isPermanent4xx = !res.ok && res.status >= 400 && res.status < 500
    && res.status !== 408 && res.status !== 429;
  if (isPermanent4xx) {
    const detail = text.trim().slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`GitHub OAuth polling failed (${res.status}): ${detail}`);
  }
}

export function interpretPollOutcome(
  res: Response,
  text: string,
  currentIntervalMs: number,
): { kind: 'token'; token: string } | { kind: 'retry'; nextIntervalMs: number } {
  const data = parseJsonObjectSafe(text);
  if (res.ok && typeof data?.access_token === 'string' && data.access_token) {
    return { kind: 'token', token: data.access_token };
  }
  const oauthError = typeof data?.error === 'string' ? data.error : '';
  if (oauthError === 'authorization_pending') {
    return { kind: 'retry', nextIntervalMs: currentIntervalMs };
  }
  if (oauthError === 'slow_down') {
    return { kind: 'retry', nextIntervalMs: computeSlowDownInterval(data, currentIntervalMs) };
  }
  throwIfTerminalPollError(res, text, oauthError);
  return { kind: 'retry', nextIntervalMs: currentIntervalMs };
}
