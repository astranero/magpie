// ─────────────────────────────────────────────
// Cross-Browser Google Drive OAuth2 Fallback (`identity.launchWebAuthFlow`)
// ─────────────────────────────────────────────
// Chrome supports `chrome.identity.getAuthToken`, whereas Edge, Brave, Arc,
// Vivaldi, Opera, Firefox, and Safari use `identity.launchWebAuthFlow`.

export const DRIVE_OAUTH_STORAGE_KEY = 'vesper-drive-oauth-token';

const DEFAULT_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
];

const DEFAULT_OAUTH_CLIENT_ID =
  '619945117601-0pnr6kbdgsipvkg1btkk3vndmdkc1601.apps.googleusercontent.com';

interface CachedDriveToken {
  accessToken: string;
  expiresAt: number;
}

function generateOAuthState(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function shouldFallbackFromGetAuthToken(errorMessage: string): boolean {
  return /not supported|not implemented|getAuthToken|unsupported|browser does not support|cannot use.*getAuthToken/i.test(
    errorMessage
  );
}

export function buildGoogleAuthUrl(
  clientId: string,
  redirectUri: string,
  scopes: string[],
  state: string
): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'token',
    scope: scopes.join(' '),
    state,
    include_granted_scopes: 'true',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function parseOAuthRedirectFragment(
  redirectUrl: string,
  expectedState: string
): { accessToken: string; expiresInSec: number } {
  const parsed = new URL(redirectUrl);
  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
  const error = hashParams.get('error') || parsed.searchParams.get('error');
  if (error) {
    throw new Error(`Google sign-in failed: ${error}`);
  }
  const returnedState = hashParams.get('state');
  if (!returnedState || returnedState !== expectedState) {
    throw new Error('Google sign-in state mismatch — possible CSRF response rejected.');
  }
  const accessToken = hashParams.get('access_token') || '';
  if (!accessToken) {
    throw new Error('Google sign-in did not return an access token.');
  }
  const expiresInSec = Number(hashParams.get('expires_in') || '3600');
  return {
    accessToken,
    expiresInSec: Number.isFinite(expiresInSec) && expiresInSec > 60 ? expiresInSec : 3600,
  };
}

async function readCachedFallbackToken(): Promise<string | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.get) return null;
  const data = (await chrome.storage.local.get([DRIVE_OAUTH_STORAGE_KEY])) as Record<string, unknown>;
  const cached = data[DRIVE_OAUTH_STORAGE_KEY] as CachedDriveToken | undefined;
  if (!cached?.accessToken || typeof cached.expiresAt !== 'number') return null;
  if (cached.expiresAt <= Date.now() + 60_000) return null;
  return cached.accessToken;
}

export async function clearFallbackDriveToken(): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local?.remove) return;
  await chrome.storage.local.remove(DRIVE_OAUTH_STORAGE_KEY);
}

async function resolveOAuthClientConfig(): Promise<{ clientId: string; scopes: string[] }> {
  const manifest = chrome.runtime?.getManifest?.() as
    | { oauth2?: { client_id?: string; scopes?: string[] } }
    | undefined;
  const stored = chrome.storage?.local?.get
    ? ((await chrome.storage.local.get(['driveOAuthClientId'])) as Record<string, unknown>)
    : {};
  const customId = typeof stored.driveOAuthClientId === 'string' ? stored.driveOAuthClientId.trim() : '';
  const clientId = customId || manifest?.oauth2?.client_id || DEFAULT_OAUTH_CLIENT_ID;
  const scopes = manifest?.oauth2?.scopes?.length ? manifest.oauth2.scopes : DEFAULT_DRIVE_SCOPES;
  return { clientId, scopes };
}

function launchWebAuthFlowUrl(url: string, interactive: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const identity = chrome.identity as unknown as {
      launchWebAuthFlow?: (
        details: { url: string; interactive: boolean },
        cb?: (redirectUrl?: string) => void
      ) => Promise<string> | void;
    };
    if (!identity?.launchWebAuthFlow) {
      reject(new Error('Google sign-in is not available in this browser context.'));
      return;
    }
    const maybePromise = identity.launchWebAuthFlow({ url, interactive }, (redirectUrl) => {
      if (chrome.runtime?.lastError || !redirectUrl) {
        reject(new Error(chrome.runtime?.lastError?.message || 'Google sign-in was cancelled.'));
      } else {
        resolve(redirectUrl);
      }
    });
    if (maybePromise && typeof (maybePromise as Promise<string>).then === 'function') {
      (maybePromise as Promise<string>).then(resolve, reject);
    }
  });
}

export async function getFallbackDriveToken(interactive: boolean): Promise<string> {
  const cached = await readCachedFallbackToken();
  if (cached) return cached;
  if (!interactive) {
    throw new Error('Not authenticated');
  }
  if (!chrome.identity?.getRedirectURL || !chrome.identity?.launchWebAuthFlow) {
    throw new Error('Google sign-in is not available. Grant the optional identity permission.');
  }

  const { clientId, scopes } = await resolveOAuthClientConfig();
  const redirectUri = chrome.identity.getRedirectURL('oauth2');
  const state = generateOAuthState();
  const authUrl = buildGoogleAuthUrl(clientId, redirectUri, scopes, state);
  const redirectUrl = await launchWebAuthFlowUrl(authUrl, true);
  const { accessToken, expiresInSec } = parseOAuthRedirectFragment(redirectUrl, state);

  await chrome.storage?.local?.set?.({
    [DRIVE_OAUTH_STORAGE_KEY]: {
      accessToken,
      expiresAt: Date.now() + expiresInSec * 1000,
    },
  });
  return accessToken;
}
