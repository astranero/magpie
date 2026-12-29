import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { COPILOT_EDITOR_HEADERS } from '../../lib/copilot-auth';
import { BUILTIN_GEMINI_SENTINEL } from '../../lib/provider-detect';

const getValidCopilotToken = vi.fn();

vi.mock('../../lib/copilot-auth', async () => {
  const actual = await vi.importActual<typeof import('../../lib/copilot-auth')>('../../lib/copilot-auth');
  return {
    ...actual,
    getValidCopilotToken: (...args: unknown[]) => getValidCopilotToken(...args),
  };
});

const { handleFetchCustomModels } = await import('../llm-client');

describe('handleFetchCustomModels security & URL/Copilot regressions', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: 'gpt-4o', context_length: 128000 }] }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blocks cleartext remote http:// URLs before making any fetch request', async () => {
    await expect(
      handleFetchCustomModels({ url: 'http://remote.example.com/v1', apiKey: 'sk-secret' })
    ).rejects.toThrow(/https:\/\//i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks non-http schemes and non-string URLs before making any fetch request', async () => {
    await expect(
      handleFetchCustomModels({ url: 'file:///etc/passwd', apiKey: 'sk-secret' })
    ).rejects.toThrow(/https:\/\//i);
    await expect(
      handleFetchCustomModels({ url: 12345, apiKey: 'sk-secret' })
    ).rejects.toThrow(/https:\/\//i);
    await expect(
      handleFetchCustomModels({ url: '', apiKey: 'sk-secret' })
    ).rejects.toThrow(/Missing Custom Base URL/);
    await expect(
      handleFetchCustomModels({ url: BUILTIN_GEMINI_SENTINEL, apiKey: 'sk-secret' })
    ).rejects.toThrow(/Built-in Gemini removed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows loopback http:// URLs for local providers', async () => {
    const res = await handleFetchCustomModels({ url: 'http://localhost:11434/v1', apiKey: 'local-key' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/v1/models');
    expect(res.models).toEqual(['gpt-4o']);
  });

  it('normalizes /chat/completions and trailing slashes instead of producing /chat/completions/models', async () => {
    await handleFetchCustomModels({ url: 'https://api.openai.com/v1/chat/completions/', apiKey: 'sk-1' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/models');

    await handleFetchCustomModels({ url: 'https://api.openai.com/v1/models/', apiKey: 'sk-1' });
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.openai.com/v1/models');
  });

  it('resolves __copilot_sso__ via getValidCopilotToken and attaches COPILOT_EDITOR_HEADERS', async () => {
    getValidCopilotToken.mockResolvedValue('live-copilot-session-token');

    await handleFetchCustomModels({
      url: 'https://api.githubcopilot.com/v1/chat/completions',
      apiKey: '__copilot_sso__',
    });

    expect(getValidCopilotToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [endpoint, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(endpoint).toBe('https://api.githubcopilot.com/v1/models');
    expect(init.headers['Authorization']).toBe('Bearer live-copilot-session-token');
    expect(init.headers['Authorization']).not.toContain('__copilot_sso__');
    for (const [k, v] of Object.entries(COPILOT_EDITOR_HEADERS)) {
      expect(init.headers[k]).toBe(v);
    }
  });
});
