import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  resolveGithubEndpoints,
  normalizeCopilotApiBase,
  getValidCopilotToken,
  getCopilotSessionToken,
  pollForAccessToken,
  saveCopilotAuth,
  refreshCopilotModels,
  signOutCopilot,
  setCopilotPending,
  COPILOT_API_URL,
  COPILOT_EDITOR_HEADERS,
  COPILOT_PENDING_KEY,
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

function installMockStorage(initial: Record<string, unknown> = {}) {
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

describe('getValidCopilotToken — single-flight locking and sign-out safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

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
    expect((backing['vesper-copilot-auth'] as { sessionToken: string }).sessionToken).toBe('fresh-session-tok');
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

describe('copilot-auth — polling, BYOK preservation, proxy override, refresh, and expires_at', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mockTextResponse(status: number, body: string) {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  }

  it('permanently increases polling interval on slow_down across subsequent polls (FILE-24-F24-03)', async () => {
    vi.useFakeTimers();
    installMockStorage({
      [COPILOT_PENDING_KEY]: {
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        deviceCode: 'dev-slow',
        expiresAt: Date.now() + 120_000,
        status: 'polling',
      },
    });

    const callTimes: number[] = [];
    const responses = [
      mockTextResponse(200, JSON.stringify({ error: 'slow_down' })),
      mockTextResponse(200, JSON.stringify({ error: 'authorization_pending' })),
      mockTextResponse(200, JSON.stringify({ access_token: 'gho_after_slow_down' })),
    ];
    let idx = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      callTimes.push(Date.now());
      return responses[idx++];
    }));

    const start = Date.now();
    const promise = pollForAccessToken('dev-slow', 5, 120);
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(10000);
    await vi.advanceTimersByTimeAsync(10000);
    const token = await promise;

    expect(token).toBe('gho_after_slow_down');
    expect(callTimes.map(t => t - start)).toEqual([5000, 15000, 25000]);
  });

  it('cancels polling on sign-out/restart, survives non-JSON 200, and fails fast on permanent 4xx (FILE-24-F24-04)', async () => {
    vi.useFakeTimers();
    installMockStorage({
      [COPILOT_PENDING_KEY]: {
        userCode: 'ABCD-1234',
        verificationUri: 'https://github.com/login/device',
        deviceCode: 'dev-1',
        expiresAt: Date.now() + 120_000,
        status: 'polling',
      },
    });

    // 1) Cancellation when pending state is cleared during sleep
    const fetchMock = vi.fn(async () => mockTextResponse(200, JSON.stringify({ error: 'authorization_pending' })));
    vi.stubGlobal('fetch', fetchMock);
    const cancelledPoll = pollForAccessToken('dev-1', 5, 120);
    const cancelledExpect = expect(cancelledPoll).rejects.toThrow(/cancelled/i);
    await vi.advanceTimersByTimeAsync(2000);
    await setCopilotPending(null);
    await vi.advanceTimersByTimeAsync(3500);
    await cancelledExpect;
    expect(fetchMock).not.toHaveBeenCalled();

    // 2) Non-JSON 200 does not throw SyntaxError; recovers on next valid JSON poll
    await setCopilotPending({
      userCode: 'EFGH-5678',
      verificationUri: 'https://github.com/login/device',
      deviceCode: 'dev-2',
      expiresAt: Date.now() + 120_000,
      status: 'polling',
    });
    const nonJsonSeq = [
      mockTextResponse(200, '<html>transient proxy page</html>'),
      mockTextResponse(400, JSON.stringify({ error: 'authorization_pending' })),
      mockTextResponse(200, JSON.stringify({ access_token: 'gho_recovered' })),
    ];
    let nIdx = 0;
    vi.stubGlobal('fetch', vi.fn(async () => nonJsonSeq[nIdx++]));
    const recoveredPromise = pollForAccessToken('dev-2', 5, 120);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await recoveredPromise).toBe('gho_recovered');

    // 3) Permanent 404 fails immediately instead of looping until expiry
    const permFetch = vi.fn(async () => mockTextResponse(404, 'Not Found'));
    vi.stubGlobal('fetch', permFetch);
    const permPromise = pollForAccessToken('dev-2', 5, 900);
    const permExpect = expect(permPromise).rejects.toThrow(/404/);
    await vi.advanceTimersByTimeAsync(5000);
    await permExpect;
    expect(permFetch).toHaveBeenCalledTimes(1);
  });

  it('backs up BYOK settings on saveCopilotAuth and restores them on signOutCopilot (FILE-24-F24-02)', async () => {
    const { backing } = installMockStorage({
      activeProvider: 'byok',
      customUrl: 'https://openrouter.ai/api/v1',
      customKey: 'sk-byok-secret',
      customModel: 'anthropic/claude-3.5-sonnet',
      customModels: ['anthropic/claude-3.5-sonnet', 'openai/gpt-4o'],
    });

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/copilot_internal/v2/token')) {
        return mockTextResponse(200, JSON.stringify({
          token: 'sess-tok',
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: 'https://api.githubcopilot.com' },
        }));
      }
      return mockTextResponse(200, JSON.stringify({ data: [{ id: 'gpt-4o' }] }));
    }));

    await saveCopilotAuth('ghu_access');
    expect(backing.activeProvider).toBe('copilot');
    expect(backing.customKey).toBe('__copilot_sso__');
    expect(backing.byokUrl).toBe('https://openrouter.ai/api/v1');
    expect(backing.byokKey).toBe('sk-byok-secret');
    expect(backing.byokModels).toEqual(['anthropic/claude-3.5-sonnet', 'openai/gpt-4o']);

    await signOutCopilot();
    expect(backing.activeProvider).toBe('byok');
    expect(backing.customUrl).toBe('https://openrouter.ai/api/v1');
    expect(backing.customKey).toBe('sk-byok-secret');
    expect(backing.customModel).toBe('anthropic/claude-3.5-sonnet');
    expect(backing.customModels).toEqual(['anthropic/claude-3.5-sonnet', 'openai/gpt-4o']);
  });

  it('honors explicit copilotApiUrl override over apiEndpoint and preserves BYOK customModels on refresh (FILE-24-F24-05)', async () => {
    const { backing } = installMockStorage({
      copilotApiUrl: 'https://proxy.acme.com/copilot',
      activeProvider: 'byok',
      customKey: 'sk-byok',
      customModels: ['byok-model-1'],
    });

    const requestedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      requestedUrls.push(url);
      if (url.includes('/copilot_internal/v2/token')) {
        return mockTextResponse(200, JSON.stringify({
          token: 'sess-tok',
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: 'https://api.githubcopilot.com' },
        }));
      }
      return mockTextResponse(200, JSON.stringify({ data: [{ id: 'gpt-4.1' }] }));
    }));

    await saveCopilotAuth('ghu_access');
    expect(backing.copilotApiBase).toBe('https://proxy.acme.com/copilot');
    expect(backing.customUrl).toBe('https://proxy.acme.com/copilot');
    expect(requestedUrls.some(u => u.startsWith('https://proxy.acme.com/copilot/'))).toBe(true);

    // Switch back to BYOK, then refresh Copilot models — BYOK customModels must remain intact.
    backing.activeProvider = 'byok';
    backing.customKey = 'sk-byok';
    backing.customModels = ['byok-model-1'];
    const refreshed = await refreshCopilotModels();
    expect(refreshed.apiBase).toBe('https://proxy.acme.com/copilot');
    expect(backing.copilotModels).toEqual(['gpt-4.1']);
    expect(backing.customModels).toEqual(['byok-model-1']);
  });

  it('preserves cached model lists and throws in refreshCopilotModels when all endpoints fail (XC-06-XC-06-008)', async () => {
    const { backing } = installMockStorage({
      'magpie-copilot-auth': {
        accessToken: 'ghu_tok',
        sessionToken: 'valid-sess',
        sessionExpiresAt: Date.now() + 20 * 60 * 1000,
      },
      activeProvider: 'copilot',
      customKey: '__copilot_sso__',
      copilotModels: ['gpt-4o', 'claude-3.5-sonnet'],
      customModels: ['gpt-4o', 'claude-3.5-sonnet'],
    });

    vi.stubGlobal('fetch', vi.fn(async () => mockTextResponse(503, 'Service Unavailable')));

    await expect(refreshCopilotModels()).rejects.toThrow(/503|Failed to fetch/i);
    expect(backing.copilotModels).toEqual(['gpt-4o', 'claude-3.5-sonnet']);
    expect(backing.customModels).toEqual(['gpt-4o', 'claude-3.5-sonnet']);
  });

  it('parses ISO and invalid expires_at defensively without producing NaN (FILE-24-F24-07)', async () => {
    installMockStorage();
    const futureIso = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    vi.stubGlobal('fetch', vi.fn(async () => mockTextResponse(200, JSON.stringify({
      token: 'iso-tok',
      expires_at: futureIso,
    }))));

    const isoRes = await getCopilotSessionToken('ghu_iso');
    expect(Number.isFinite(isoRes.expiresAt)).toBe(true);
    expect(isoRes.expiresAt).toBe(Date.parse(futureIso));

    vi.stubGlobal('fetch', vi.fn(async () => mockTextResponse(200, JSON.stringify({
      token: 'bad-exp-tok',
      expires_at: 'not-a-timestamp',
    }))));
    const before = Date.now();
    const fallbackRes = await getCopilotSessionToken('ghu_bad');
    expect(Number.isFinite(fallbackRes.expiresAt)).toBe(true);
    expect(fallbackRes.expiresAt).toBeGreaterThanOrEqual(before + 24 * 60 * 1000);
  });
});
