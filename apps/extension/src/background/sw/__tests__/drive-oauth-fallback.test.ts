import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DRIVE_OAUTH_STORAGE_KEY,
  buildGoogleAuthUrl,
  parseOAuthRedirectFragment,
  getFallbackDriveToken,
  clearFallbackDriveToken,
  shouldFallbackFromGetAuthToken,
} from '../drive-oauth-fallback';

const origChrome = (globalThis as { chrome?: unknown }).chrome;

describe('drive-oauth-fallback (Edge/Brave/Arc/Firefox/Safari Drive OAuth)', () => {
  let store: Record<string, unknown>;

  beforeEach(() => {
    store = {};
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: vi.fn(async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) if (k in store) out[k] = store[k];
            return out;
          }),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            Object.assign(store, patch);
          }),
          remove: vi.fn(async (key: string) => {
            delete store[key];
          }),
        },
      },
      runtime: {
        lastError: undefined,
        getManifest: () => ({
          oauth2: {
            client_id: 'test-client-id.apps.googleusercontent.com',
            scopes: ['https://www.googleapis.com/auth/drive.file'],
          },
        }),
      },
      identity: {
        getRedirectURL: vi.fn(() => 'https://ext123.extensions.allizom.org/oauth2'),
        launchWebAuthFlow: vi.fn(),
      },
    };
  });

  afterEach(() => {
    (globalThis as { chrome?: unknown }).chrome = origChrome;
    vi.restoreAllMocks();
  });

  it('builds a valid Google OAuth URL with state and parses redirect tokens with CSRF state check', () => {
    const url = buildGoogleAuthUrl('cid', 'https://redirect.test/cb', ['scopeA', 'scopeB'], 'state-xyz');
    const parsed = new URL(url);
    expect(parsed.origin).toBe('https://accounts.google.com');
    expect(parsed.searchParams.get('client_id')).toBe('cid');
    expect(parsed.searchParams.get('redirect_uri')).toBe('https://redirect.test/cb');
    expect(parsed.searchParams.get('scope')).toBe('scopeA scopeB');
    expect(parsed.searchParams.get('state')).toBe('state-xyz');
    expect(parsed.searchParams.get('response_type')).toBe('token');

    const ok = parseOAuthRedirectFragment(
      'https://redirect.test/cb#access_token=ya29.abc&expires_in=3600&state=state-xyz',
      'state-xyz'
    );
    expect(ok.accessToken).toBe('ya29.abc');
    expect(ok.expiresInSec).toBe(3600);

    expect(() =>
      parseOAuthRedirectFragment(
        'https://redirect.test/cb#access_token=ya29.evil&state=wrong-state',
        'state-xyz'
      )
    ).toThrow(/state mismatch/i);
  });

  it('returns cached unexpired token without launching web auth flow', async () => {
    store[DRIVE_OAUTH_STORAGE_KEY] = {
      accessToken: 'ya29.cached',
      expiresAt: Date.now() + 600_000,
    };
    const tok = await getFallbackDriveToken(false);
    expect(tok).toBe('ya29.cached');
    expect((globalThis as any).chrome.identity.launchWebAuthFlow).not.toHaveBeenCalled();
  });

  it('launches launchWebAuthFlow interactively, validates state, caches token, and clears cleanly', async () => {
    (globalThis as any).chrome.identity.launchWebAuthFlow.mockImplementation(
      (opts: { url: string; interactive: boolean }, cb: (redirect?: string) => void) => {
        const state = new URL(opts.url).searchParams.get('state');
        cb(`https://ext123.extensions.allizom.org/oauth2#access_token=ya29.fresh&expires_in=3600&state=${state}`);
      }
    );

    const tok = await getFallbackDriveToken(true);
    expect(tok).toBe('ya29.fresh');
    expect((store[DRIVE_OAUTH_STORAGE_KEY] as { accessToken: string }).accessToken).toBe('ya29.fresh');

    await clearFallbackDriveToken();
    expect(store[DRIVE_OAUTH_STORAGE_KEY]).toBeUndefined();
  });

  it('detects non-Chrome getAuthToken unsupported errors for automatic fallback', () => {
    expect(shouldFallbackFromGetAuthToken('This API is not supported on Microsoft Edge.')).toBe(true);
    expect(shouldFallbackFromGetAuthToken('getAuthToken is not implemented')).toBe(true);
    expect(shouldFallbackFromGetAuthToken('The user did not approve access.')).toBe(false);
  });
});
