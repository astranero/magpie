import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  resolveGithubEndpoints,
  normalizeCopilotApiBase,
  getValidCopilotToken,
  signOutCopilot,
  COPILOT_API_URL,
  COPILOT_EDITOR_HEADERS,
  DEFAULT_GITHUB_BASE_URL,
} from '../copilot-auth';
import { buildProviderHeaders } from '../../background/llm-client';

describe('resolveGithubEndpoints', () => {
  it('defaults to github.com + api.github.com when no base is given', () => {
    const e = resolveGithubEndpoints();
    expect(e.deviceCodeUrl).toBe('https://github.com/login/device/code');
    expect(e.tokenUrl).toBe('https://github.com/login/oauth/access_token');
    expect(e.copilotTokenUrl).toBe('https://api.github.com/copilot_internal/v2/token');
    expect(e.copilotApiUrl).toBe(COPILOT_API_URL);
    expect(DEFAULT_GITHUB_BASE_URL).toBe('https://github.com');
  });

  it('derives GHES endpoints under /api/v3 for an enterprise host', () => {
    const e = resolveGithubEndpoints('https://github.acme.com');
    expect(e.deviceCodeUrl).toBe('https://github.acme.com/login/device/code');
    expect(e.tokenUrl).toBe('https://github.acme.com/login/oauth/access_token');
    expect(e.copilotTokenUrl).toBe('https://github.acme.com/api/v3/copilot_internal/v2/token');
  });

  it('accepts a bare GHES hostname from the UI and adds https://', () => {
    const e = resolveGithubEndpoints('shs.ghe.com');
    expect(e.deviceCodeUrl).toBe('https://shs.ghe.com/login/device/code');
    expect(e.copilotTokenUrl).toBe('https://shs.ghe.com/api/v3/copilot_internal/v2/token');
  });

  it('trims trailing slashes on the base host', () => {
    const e = resolveGithubEndpoints('https://github.acme.com/');
    expect(e.copilotTokenUrl).toBe('https://github.acme.com/api/v3/copilot_internal/v2/token');
  });

  it('treats github.com as dot-com regardless of trailing slash / case', () => {
    expect(resolveGithubEndpoints('https://GITHUB.com/').copilotTokenUrl)
      .toBe('https://api.github.com/copilot_internal/v2/token');
  });

  it('honors a Copilot API URL override (enterprise proxy) and trims it', () => {
    const e = resolveGithubEndpoints('https://github.acme.com', 'https://copilot.acme.com/v1/');
    expect(e.copilotApiUrl).toBe('https://copilot.acme.com/v1');
  });

  it('adds https:// to a bare Copilot API proxy host without forcing /v1', () => {
    const e = resolveGithubEndpoints('github.acme.com', 'copilot.acme.com');
    expect(e.copilotApiUrl).toBe('https://copilot.acme.com');
  });

  it('honors a custom OAuth client id', () => {
    expect(resolveGithubEndpoints(undefined, undefined, 'Iv1.custom').clientId).toBe('Iv1.custom');
  });

  it('falls back to github.com when baseUrl is whitespace-only', () => {
    const e = resolveGithubEndpoints('   ', '   ', '   ');
    expect(e.deviceCodeUrl).toBe('https://github.com/login/device/code');
    expect(e.tokenUrl).toBe('https://github.com/login/oauth/access_token');
    expect(e.copilotTokenUrl).toBe('https://api.github.com/copilot_internal/v2/token');
    expect(e.copilotApiUrl).toBe(COPILOT_API_URL);
    expect(e.clientId.length).toBeGreaterThan(0);
  });

  it('rejects plaintext remote http:// GitHub or Copilot API URLs', () => {
    expect(() => resolveGithubEndpoints('http://github.com')).toThrow(/https/i);
    expect(() => resolveGithubEndpoints('http://github.acme.com')).toThrow(/https/i);
    expect(() => resolveGithubEndpoints('https://github.acme.com', 'http://copilot.acme.com')).toThrow(/https/i);
    expect(() => resolveGithubEndpoints('ftp://github.acme.com')).toThrow(/https/i);
  });

  it('allows loopback http:// URLs for local mocks consistently with isAllowedProviderUrl', () => {
    const e = resolveGithubEndpoints('http://127.0.0.1:4000/', 'http://localhost:4001/v1/');
    expect(e.deviceCodeUrl).toBe('http://127.0.0.1:4000/login/device/code');
    expect(e.copilotTokenUrl).toBe('http://127.0.0.1:4000/api/v3/copilot_internal/v2/token');
    expect(e.copilotApiUrl).toBe('http://localhost:4001/v1');
  });
});

describe('normalizeCopilotApiBase', () => {
  // Regression: the /copilot_internal/v2/token exchange answers with
  // endpoints.api = "https://api.githubcopilot.com" (no /v1). saveCopilotAuth
  // preferred that over COPILOT_API_URL and wrote it to customUrl, so every
  // chat message 401'd with "No user or org id found in auth cookie".
  it('forces /v1 on the public Copilot host', () => {
    expect(normalizeCopilotApiBase('https://api.githubcopilot.com')).toBe(COPILOT_API_URL);
    expect(normalizeCopilotApiBase('https://api.githubcopilot.com/')).toBe(COPILOT_API_URL);
  });

  it('is idempotent — never doubles /v1', () => {
    expect(normalizeCopilotApiBase(COPILOT_API_URL)).toBe(COPILOT_API_URL);
    expect(normalizeCopilotApiBase(normalizeCopilotApiBase('https://api.githubcopilot.com'))).toBe(COPILOT_API_URL);
  });

  it('leaves an enterprise proxy base exactly as provided', () => {
    expect(normalizeCopilotApiBase('https://copilot.acme.com')).toBe('https://copilot.acme.com');
    expect(normalizeCopilotApiBase('https://copilot.acme.com/api/v2/')).toBe('https://copilot.acme.com/api/v2');
  });

  it('falls back to the default for empty/garbage input', () => {
    expect(normalizeCopilotApiBase('')).toBe(COPILOT_API_URL);
    expect(normalizeCopilotApiBase('not a url')).toBe('not a url');
  });
});

describe('buildProviderHeaders', () => {
  it('sends the editor-identity headers for Copilot, from the shared constant', () => {
    const h = buildProviderHeaders('tok', true);
    expect(h['Authorization']).toBe('Bearer tok');
    // Every canonical header must be present — a one-sided drift here is what
    // reintroduces the 401.
    for (const [k, v] of Object.entries(COPILOT_EDITOR_HEADERS)) expect(h[k]).toBe(v);
  });

  it('does NOT leak GitHub-specific headers to a BYOK provider', () => {
    const h = buildProviderHeaders('sk-user-key', false);
    expect(h['Authorization']).toBe('Bearer sk-user-key');
    for (const k of Object.keys(COPILOT_EDITOR_HEADERS)) expect(h[k]).toBeUndefined();
  });

  it('omits Authorization when there is no key (keyless local endpoint)', () => {
    expect(buildProviderHeaders('', false)['Authorization']).toBeUndefined();
  });
});

describe('getValidCopilotToken — single-flight locking and sign-out safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function installMockStorage(initial: Record<string, unknown>) {
    const backing: Record<string, unknown> = { ...initial };
    const storageLocal = {
      get: vi.fn(async (keys?: string | string[]) => {
        if (!keys) return { ...backing };
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (k in backing) out[k] = backing[k];
        }
        return out;
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        Object.assign(backing, items);
      }),
      remove: vi.fn(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete backing[k];
      }),
    };
    vi.stubGlobal('chrome', { storage: { local: storageLocal } });
    return { backing, storageLocal };
  }

  it('deduplicates concurrent token refreshes into a single exchange request', async () => {
    const { backing } = installMockStorage({
      'magpie-copilot-auth': {
        accessToken: 'ghu_concurrent_token',
        sessionToken: 'expired-tok',
        sessionExpiresAt: Date.now() - 1000,
      },
    });

    let resolveFetch!: (res: unknown) => void;
    const fetchMock = vi.fn(() => new Promise(r => { resolveFetch = r; }));
    vi.stubGlobal('fetch', fetchMock);

    const p1 = getValidCopilotToken();
    const p2 = getValidCopilotToken();
    const p3 = getValidCopilotToken();

    // Flush microtasks so all callers enter getValidCopilotToken before fetch resolves.
    await new Promise(r => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch({
      ok: true,
      json: async () => ({ token: 'fresh-session-tok', expires_at: Math.floor(Date.now() / 1000) + 1800 }),
    });

    const [t1, t2, t3] = await Promise.all([p1, p2, p3]);
    expect(t1).toBe('fresh-session-tok');
    expect(t2).toBe('fresh-session-tok');
    expect(t3).toBe('fresh-session-tok');
    expect((backing['magpie-copilot-auth'] as { sessionToken: string }).sessionToken).toBe('fresh-session-tok');
  });

  it('does not resurrect a signed-out session when signOutCopilot runs while refresh is in flight', async () => {
    const { backing } = installMockStorage({
      'magpie-copilot-auth': {
        accessToken: 'ghu_signout_race',
        sessionToken: 'expired-tok',
        sessionExpiresAt: Date.now() - 1000,
      },
      customKey: '__copilot_sso__',
    });

    let resolveFetch!: (res: unknown) => void;
    const fetchMock = vi.fn(() => new Promise(r => { resolveFetch = r; }));
    vi.stubGlobal('fetch', fetchMock);

    const pendingRefresh = getValidCopilotToken();
    await new Promise(r => setTimeout(r, 0));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await signOutCopilot();
    expect(backing['magpie-copilot-auth']).toBeUndefined();

    resolveFetch({
      ok: true,
      json: async () => ({ token: 'stale-refreshed-tok', expires_at: Math.floor(Date.now() / 1000) + 1800 }),
    });

    await expect(pendingRefresh).rejects.toThrow(/Not signed in/i);
    expect(backing['magpie-copilot-auth']).toBeUndefined();
  });
});
