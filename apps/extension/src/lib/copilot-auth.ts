// ─────────────────────────────────────────────
// GitHub Copilot SSO — Device Code OAuth flow
// ─────────────────────────────────────────────
// Zero-config LLM: enterprise users authenticate via GitHub SSO (device code
// flow) and use the Copilot Chat completions API as their endpoint. The API
// is OpenAI-compatible — once we have a session token, it rides the existing
// chatWithCustom/chatWithCustomStream pipeline unchanged.
//
// Flow:
//   1. POST /login/device/code → user_code + verification_uri + device_code
//   2. User visits verification_uri, enters user_code (opens in browser tab)
//   3. Poll POST /login/oauth/access_token until user approves → access_token
//   4. Exchange access_token for Copilot session token at /copilot_internal/v2/token
//   5. Use session token as Bearer against api.githubcopilot.com/chat/completions
//   6. Session token expires (~30 min) — auto-refresh using stored access_token

import { isAllowedProviderUrl } from './settings';
import { fetchPollResponse, interpretPollOutcome, sleepForPoll } from './copilot-auth-poll';

// Copilot's registered OAuth app client_id (public — same one `gh` CLI uses).
// GitHub Enterprise deployments can register their own OAuth app; override it
// via the `githubClientId` setting.
const COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
/** Default Copilot completions endpoint. `/v1` is the path that has actually
 *  worked for chat completions (api.githubcopilot.com without /v1 has been
 *  observed to 401 with "No user or org id found in auth cookie" even with a
 *  fresh session token + the vscode-style headers). Model listing tries both
 *  the /v1 and bare paths regardless (see fetchCopilotModels), so this only
 *  affects the default chat-completions endpoint. */
export const COPILOT_API_URL = 'https://api.githubcopilot.com/v1';
export const COPILOT_DEFAULT_MODEL = 'gpt-4o';

/** Host of the PUBLIC Copilot API. Enterprise proxies use their own host and
 *  are never rewritten by `normalizeCopilotApiBase`. */
const PUBLIC_COPILOT_HOST = 'api.githubcopilot.com';

/**
 * Editor-identity headers the Copilot API requires on EVERY call. Without them
 * it 401s with "No user or org id found in auth cookie" even with a perfectly
 * valid session token. Defined once: this set was duplicated in the model-list
 * fetch and the chat client, and a version bump applied to only one of them is
 * precisely how the 401 gets reintroduced.
 */
export const COPILOT_EDITOR_HEADERS: Record<string, string> = {
  'Editor-Version': 'vscode/1.95.0',
  'Editor-Plugin-Version': 'copilot-chat/0.22.0',
  'Copilot-Integration-Id': 'vscode-chat',
  'X-GitHub-Api-Version': '2025-04-01',
  'OpenAI-Intent': 'conversation-panel',
  'User-Agent': 'GitHubCopilotChat/0.26.7',
};

/**
 * Force the working `/v1` path on the PUBLIC Copilot API.
 *
 * The token exchange (`/copilot_internal/v2/token`) answers with
 * `endpoints.api = "https://api.githubcopilot.com"` — no `/v1`. Trusting that
 * verbatim is what made every chat message 401 with "No user or org id found
 * in auth cookie": `saveCopilotAuth` preferred it over COPILOT_API_URL and
 * wrote it to `customUrl`, so the fix that set the default to `/v1` was undone
 * the moment the user signed in.
 *
 * Enterprise/proxy bases are returned untouched — their path layout is theirs
 * to define. Pure + unit-tested.
 */
export function normalizeCopilotApiBase(raw: string): string {
  const base = (raw || '').trim().replace(/\/+$/, '');
  if (!base) return COPILOT_API_URL;
  let host: string;
  try { host = new URL(base).hostname; } catch { return base; }
  if (host !== PUBLIC_COPILOT_HOST) return base;      // enterprise proxy — leave alone
  return /\/v1$/i.test(base) ? base : `${base}/v1`;
}
/** Default GitHub host for the OAuth device flow. */
export const DEFAULT_GITHUB_BASE_URL = 'https://github.com';

export interface GithubEndpoints {
  clientId: string;
  deviceCodeUrl: string;
  tokenUrl: string;
  copilotTokenUrl: string;
  copilotApiUrl: string;
}

function ensureAllowedEndpointUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  if (!isAllowedProviderUrl(candidate)) {
    throw new Error(`${label} must use https:// (plain http:// is only allowed for loopback hosts)`);
  }
  return candidate.replace(/\/+$/, '');
}

/**
 * Derive every GitHub/Copilot endpoint from a base host so the same flow works
 * against github.com AND a GitHub Enterprise Server instance. Exported for tests.
 *
 * - github.com          → REST API at `https://api.github.com`
 * - GHES `github.acme`  → REST API at `https://github.acme/api/v3` (GHES convention)
 *
 * The Copilot completions URL is kept separately overridable (some enterprises
 * front it with a proxy); it defaults to the public `api.githubcopilot.com`.
 */
export function resolveGithubEndpoints(
  baseUrl?: string,
  copilotApiUrl?: string,
  clientId?: string,
): GithubEndpoints {
  const rawBase = baseUrl?.trim() || DEFAULT_GITHUB_BASE_URL;
  const base = ensureAllowedEndpointUrl(rawBase, 'GitHub base URL');
  const isDotCom = /^https:\/\/github\.com$/i.test(base);
  const apiBase = isDotCom ? 'https://api.github.com' : `${base}/api/v3`;
  // Public Copilot needs the /v1 path (see normalizeCopilotApiBase); an
  // enterprise proxy's own base is used exactly as the user provides it.
  const resolvedApiUrl = copilotApiUrl?.trim()
    ? normalizeCopilotApiBase(ensureAllowedEndpointUrl(copilotApiUrl, 'Copilot API URL'))
    : COPILOT_API_URL;
  return {
    clientId: clientId?.trim() || COPILOT_CLIENT_ID,
    deviceCodeUrl: `${base}/login/device/code`,
    tokenUrl: `${base}/login/oauth/access_token`,
    copilotTokenUrl: `${apiBase}/copilot_internal/v2/token`,
    copilotApiUrl: resolvedApiUrl,
  };
}

async function fetchCopilotModelsDetailed(
  copilotApiUrl: string,
  token: string,
): Promise<{ models: string[]; anySucceeded: boolean; lastError?: string }> {
  const base = (copilotApiUrl || COPILOT_API_URL).replace(/\/+$/, '');
  const noV1 = base.replace(/\/v1$/i, '');
  // `${base}/v1/models` would be /v1/v1/models when base already ends in /v1 —
  // derive the v1 form from the stripped base instead.
  const candidates = Array.from(new Set([
    `${base}/models`,
    `${noV1}/models`,
    `${noV1}/v1/models`,
  ]));
  let anySucceeded = false;
  let lastError: string | undefined;
  for (const endpoint of candidates) {
    try {
      const res = await fetch(endpoint, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          ...COPILOT_EDITOR_HEADERS,
        },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status} from ${endpoint}`;
        continue;
      }
      const data = await res.json();
      if (!Array.isArray(data?.data)) {
        lastError = `Invalid model list response from ${endpoint}`;
        continue;
      }
      anySucceeded = true;
      const models = data.data.map((m: any) => m.id).filter(Boolean);
      if (models.length) return { models, anySucceeded: true };
    } catch (e: any) {
      lastError = e?.message || `Request failed for ${endpoint}`;
    }
  }
  return { models: [], anySucceeded, lastError };
}

/**
 * Copilot model listing is not consistently OpenAI-compatible. The public API
 * commonly exposes `/models` (not `/v1/models`); some enterprise/proxy setups
 * expose no list endpoint and only accept a known model id in chat completions.
 * In that case return [] instead of inventing models the user's entitlement may
 * not actually allow.
 */
export async function fetchCopilotModels(copilotApiUrl: string, token: string): Promise<string[]> {
  const { models } = await fetchCopilotModelsDetailed(copilotApiUrl, token);
  return models;
}

interface ResolvedGithubEndpoints extends GithubEndpoints {
  hasExplicitCopilotApiUrl: boolean;
}

/** Read the user's enterprise GitHub URL and resolve endpoints.
 *  Uses the single 'enterpriseGitHubUrl' key — set in Settings → Enterprise GitHub. */
async function getGithubEndpoints(): Promise<ResolvedGithubEndpoints> {
  const s = await chrome.storage.local.get(['enterpriseGitHubUrl', 'copilotApiUrl', 'githubClientId']);
  const rawOverride = typeof s.copilotApiUrl === 'string' ? s.copilotApiUrl.trim() : '';
  const endpoints = resolveGithubEndpoints(
    s.enterpriseGitHubUrl as string | undefined,
    rawOverride || undefined,
    s.githubClientId as string | undefined,
  );
  return { ...endpoints, hasExplicitCopilotApiUrl: rawOverride.length > 0 };
}

function resolveCopilotApiBase(
  endpoints: Pick<ResolvedGithubEndpoints, 'copilotApiUrl' | 'hasExplicitCopilotApiUrl'>,
  apiEndpoint?: string,
): string {
  if (endpoints.hasExplicitCopilotApiUrl) return endpoints.copilotApiUrl;
  return normalizeCopilotApiBase(apiEndpoint || endpoints.copilotApiUrl);
}

export interface CopilotDeviceCode {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export interface CopilotAuth {
  accessToken: string;
  /** Short-lived Copilot session token (Bearer for API calls). */
  sessionToken: string;
  sessionExpiresAt: number;
  /** API base returned by the Copilot token exchange, when present. */
  apiEndpoint?: string;
}

const STORAGE_KEY = 'vesper-copilot-auth';
const LEGACY_STORAGE_KEY = 'magpie-copilot-auth';

// Pending device-flow state, shared across every side panel so any of them can
// display the same user code and observe completion. Written by the background
// service worker (which owns the poll loop), read by each panel via
// chrome.storage.onChanged. Never contains a long-lived secret — only the
// short-lived device_code and the user-facing user_code.
export const COPILOT_PENDING_KEY = 'vesper-copilot-pending';
export const LEGACY_COPILOT_PENDING_KEY = 'magpie-copilot-pending';

export interface CopilotPendingAuth {
  userCode: string;
  verificationUri: string;
  /** Device code — used by the background poll loop only. */
  deviceCode: string;
  /** Unix ms when the device code expires. */
  expiresAt: number;
  status: 'polling' | 'done' | 'error';
  error?: string;
}

/** Persist the current device-flow status so all panels can mirror it. */
export async function setCopilotPending(pending: CopilotPendingAuth | null): Promise<void> {
  if (pending) {
    await chrome.storage.local.set({ [COPILOT_PENDING_KEY]: pending });
  } else {
    await chrome.storage.local.remove([COPILOT_PENDING_KEY, LEGACY_COPILOT_PENDING_KEY]);
  }
}

/** Read the current pending device-flow status (if a sign-in is in progress). */
export async function getCopilotPending(): Promise<CopilotPendingAuth | null> {
  const s = await chrome.storage.local.get([COPILOT_PENDING_KEY, LEGACY_COPILOT_PENDING_KEY]);
  return (
    (s[COPILOT_PENDING_KEY] as CopilotPendingAuth | undefined) ??
    (s[LEGACY_COPILOT_PENDING_KEY] as CopilotPendingAuth | undefined) ??
    null
  );
}

/** Start the device-code flow: returns codes for the user to enter in their browser. */
export async function startCopilotDeviceFlow(): Promise<CopilotDeviceCode> {
  const { deviceCodeUrl, clientId } = await getGithubEndpoints();
  const res = await fetch(deviceCodeUrl, {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, scope: 'read:user' }),
  });
  const text = await res.text().catch(() => '');
  let data: any = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  if (!res.ok) {
    const detail = data.error_description || data.error || text || `HTTP ${res.status}`;
    throw new Error(`GitHub device code request failed at ${deviceCodeUrl}: ${res.status} ${detail}`);
  }
  if (!data.user_code || !data.device_code) {
    throw new Error(`GitHub device code response from ${deviceCodeUrl} was missing user_code/device_code. Check the GitHub host URL and OAuth app device-flow support.`);
  }
  return data;
}

async function assertDeviceFlowActive(deviceCode: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('Sign-in cancelled');
  const pending = await getCopilotPending();
  if (!pending || pending.deviceCode !== deviceCode || pending.status !== 'polling') {
    throw new Error('Sign-in cancelled');
  }
}

/** Poll until the user approves the device code. Resolves with the GitHub access token. */
export async function pollForAccessToken(
  deviceCode: string,
  interval: number,
  expiresIn: number,
  signal?: AbortSignal,
): Promise<string> {
  const { tokenUrl, clientId } = await getGithubEndpoints();
  const deadline = Date.now() + expiresIn * 1000;
  let pollInterval = Math.max(Number.isFinite(interval) ? interval : 5, 5) * 1000;

  while (Date.now() < deadline) {
    await assertDeviceFlowActive(deviceCode, signal);
    await sleepForPoll(pollInterval, signal);
    await assertDeviceFlowActive(deviceCode, signal);
    const res = await fetchPollResponse(tokenUrl, clientId, deviceCode, signal);
    await assertDeviceFlowActive(deviceCode, signal);
    if (!res) continue;
    const text = await res.text().catch(() => '');
    const outcome = interpretPollOutcome(res, text, pollInterval);
    if (outcome.kind === 'token') return outcome.token;
    pollInterval = outcome.nextIntervalMs;
  }
  throw new Error('Device code expired — please try again');
}

function parseCopilotExpiresAt(raw: unknown): number {
  const fallback = Date.now() + 25 * 60 * 1000;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 1e12 ? numeric * 1000 : numeric;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/** Exchange a GitHub access token for a short-lived Copilot session token. */
export async function getCopilotSessionToken(accessToken: string): Promise<{ token: string; expiresAt: number; apiEndpoint?: string }> {
  const { copilotTokenUrl } = await getGithubEndpoints();
  const res = await fetch(copilotTokenUrl, {
    headers: {
      'Authorization': `token ${accessToken}`,
      'Accept': 'application/json',
      'Editor-Version': 'Vesper/2.0',
      'Editor-Plugin-Version': 'vesper-research-assistant/2.0',
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Copilot token exchange failed (${res.status}): ${body}`);
  }
  const data = await res.json();
  if (!data.token) throw new Error('No token in Copilot response');
  return {
    token: data.token,
    expiresAt: parseCopilotExpiresAt(data.expires_at),
    apiEndpoint: typeof data.endpoints?.api === 'string' ? data.endpoints.api.replace(/\/+$/, '') : undefined,
  };
}

// Deduplicate concurrent session-token refreshes per GitHub access token.
const inflightTokenRefresh = new Map<string, Promise<string>>();

async function readStoredCopilotAuth(): Promise<CopilotAuth | undefined> {
  const s = await chrome.storage.local.get([STORAGE_KEY, LEGACY_STORAGE_KEY]);
  return (s[STORAGE_KEY] as CopilotAuth | undefined) ?? (s[LEGACY_STORAGE_KEY] as CopilotAuth | undefined);
}

async function refreshCopilotSession(auth: CopilotAuth): Promise<string> {
  const { token, expiresAt, apiEndpoint } = await getCopilotSessionToken(auth.accessToken);
  // Re-read storage before persisting so a concurrent signOutCopilot() or
  // account switch is never overwritten/resurrected.
  const current = await readStoredCopilotAuth();
  if (!current || current.accessToken !== auth.accessToken) {
    throw new Error('Not signed in to GitHub Copilot');
  }
  await chrome.storage.local.set({
    [STORAGE_KEY]: {
      ...current,
      sessionToken: token,
      sessionExpiresAt: expiresAt,
      apiEndpoint: apiEndpoint || current.apiEndpoint,
    },
  });
  return token;
}

/** Get a valid Copilot session token (auto-refreshes if expired). */
export async function getValidCopilotToken(): Promise<string> {
  const auth = await readStoredCopilotAuth();
  if (!auth?.accessToken) throw new Error('Not signed in to GitHub Copilot');

  // Token still fresh? (5-min buffer)
  if (auth.sessionToken && auth.sessionExpiresAt > Date.now() + 5 * 60 * 1000) {
    return auth.sessionToken;
  }

  const existing = inflightTokenRefresh.get(auth.accessToken);
  if (existing) return existing;

  const promise = refreshCopilotSession(auth).finally(() => {
    if (inflightTokenRefresh.get(auth.accessToken) === promise) {
      inflightTokenRefresh.delete(auth.accessToken);
    }
  });
  inflightTokenRefresh.set(auth.accessToken, promise);
  return promise;
}

function buildByokBackup(existing: Record<string, unknown>): Record<string, unknown> {
  if (existing.customKey === '__copilot_sso__') return {};
  const url = typeof existing.customUrl === 'string' ? existing.customUrl : '';
  const key = typeof existing.customKey === 'string' ? existing.customKey : '';
  const models = Array.isArray(existing.customModels) ? existing.customModels : [];
  if (!url && !key && models.length === 0) return {};
  const backup: Record<string, unknown> = { byokUrl: url, byokKey: key };
  if (typeof existing.customModel === 'string' && existing.customModel) {
    backup.byokModel = existing.customModel;
  }
  if (models.length > 0) backup.byokModels = models;
  return backup;
}

/** Save the access token after successful device-code flow. */
export async function saveCopilotAuth(accessToken: string): Promise<void> {
  const { token, expiresAt, apiEndpoint } = await getCopilotSessionToken(accessToken);
  const endpoints = await getGithubEndpoints();
  // Explicit user copilotApiUrl proxy override takes precedence; otherwise
  // normalize the exchange endpoint so the public host always has `/v1`.
  const apiBase = resolveCopilotApiBase(endpoints, apiEndpoint);
  const models = await fetchCopilotModels(apiBase, token);
  const preferred = models.find(m => /gpt-4o|gpt-4\.1/i.test(m)) || models[0] || COPILOT_DEFAULT_MODEL;
  const existing = await chrome.storage.local.get(['customUrl', 'customKey', 'customModel', 'customModels']);
  const byokBackup = buildByokBackup(existing);

  await chrome.storage.local.set({
    ...byokBackup,
    [STORAGE_KEY]: { accessToken, sessionToken: token, sessionExpiresAt: expiresAt, apiEndpoint } satisfies CopilotAuth,
    // Copilot provider bucket (separate from BYOK so the picker can list both).
    copilotApiBase: apiBase,
    copilotModels: models,
    // Make Copilot the active provider right after sign-in.
    activeProvider: 'copilot',
    customUrl: apiBase,
    customKey: '__copilot_sso__', // sentinel: getProviderSettings will call getValidCopilotToken
    customModel: preferred,
    customModels: models,
  });
}

/** Re-fetch the Copilot model list using a valid session token (not the
 *  initial-sign-in-only snapshot) and persist it. Preserves cached model lists
 *  on transient failure and never overwrites BYOK `customModels` while BYOK is active. */
export async function refreshCopilotModels(): Promise<{ models: string[]; apiBase: string }> {
  const token = await getValidCopilotToken();
  const s = await chrome.storage.local.get([STORAGE_KEY, LEGACY_STORAGE_KEY, 'activeProvider', 'customKey']);
  const auth = (s[STORAGE_KEY] as CopilotAuth | undefined) ?? (s[LEGACY_STORAGE_KEY] as CopilotAuth | undefined);
  const endpoints = await getGithubEndpoints();
  const apiBase = resolveCopilotApiBase(endpoints, auth?.apiEndpoint);
  const { models, anySucceeded, lastError } = await fetchCopilotModelsDetailed(apiBase, token);
  if (!anySucceeded) {
    throw new Error(lastError || 'Failed to fetch Copilot models');
  }
  if (models.length > 0) {
    const isCopilotActive = s.activeProvider === 'copilot' || s.customKey === '__copilot_sso__';
    const patch: Record<string, unknown> = { copilotModels: models };
    if (isCopilotActive) patch.customModels = models;
    await chrome.storage.local.set(patch);
  }
  return { models, apiBase };
}

/** Check if Copilot SSO is configured. */
export async function isCopilotConfigured(): Promise<boolean> {
  const auth = await readStoredCopilotAuth();
  return !!auth?.accessToken;
}

async function restoreByokAfterSignOut(s: Record<string, unknown>): Promise<boolean> {
  const byokUrl = typeof s.byokUrl === 'string' ? s.byokUrl : '';
  const byokKey = typeof s.byokKey === 'string' ? s.byokKey : '';
  const byokModels = Array.isArray(s.byokModels) ? (s.byokModels as string[]) : [];
  if (!byokUrl && !byokKey && byokModels.length === 0) return false;

  const byokModel = (typeof s.byokModel === 'string' && s.byokModel) || byokModels[0] || '';
  const restored: Record<string, unknown> = {
    activeProvider: 'byok',
    customUrl: byokUrl,
    customKey: byokKey,
    customModels: byokModels,
  };
  if (byokModel) restored.customModel = byokModel;
  else await chrome.storage.local.remove(['customModel']);
  await chrome.storage.local.set(restored);
  return true;
}

/** Sign out of Copilot and restore saved BYOK credentials when present. */
export async function signOutCopilot(): Promise<void> {
  inflightTokenRefresh.clear();
  await chrome.storage.local.remove([
    STORAGE_KEY,
    LEGACY_STORAGE_KEY,
    COPILOT_PENDING_KEY,
    LEGACY_COPILOT_PENDING_KEY,
    'copilotApiBase',
    'copilotModels',
  ]);
  const s = await chrome.storage.local.get([
    'customKey', 'activeProvider', 'byokUrl', 'byokKey', 'byokModel', 'byokModels',
  ]);
  if (s.customKey !== '__copilot_sso__' && s.activeProvider !== 'copilot') return;
  if (await restoreByokAfterSignOut(s)) return;
  await chrome.storage.local.remove(['customUrl', 'customKey', 'customModel', 'customModels']);
  await chrome.storage.local.set({ activeProvider: 'byok' });
}
