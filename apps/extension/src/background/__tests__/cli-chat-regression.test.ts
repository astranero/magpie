import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { callCompanion, runCliChat } from '../sw/cli-chat';

function installChromeStorage(token = 'super-secret-companion-token') {
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: vi.fn(async () => ({ companionToken: token })),
      },
    },
  };
}

describe('cli-chat URL policy regressions (XC10-02)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installChromeStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects cleartext non-loopback http:// URL in callCompanion before calling fetch or leaking companionToken', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      callCompanion('http://attacker.example:3920/mcp', { command: 'echo hi' })
    ).rejects.toThrow(/Blocked companion URL/i);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects non-http(s) schemes in callCompanion', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      callCompanion('file:///etc/passwd', { command: 'echo hi' })
    ).rejects.toThrow(/Blocked companion URL/i);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('blocks runCliChat from probing /health or calling /mcp on cleartext remote hosts', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      runCliChat({
        companionUrl: 'http://evil.example/mcp',
        cmdTemplate: 'claude "{prompt}"',
        systemPrompt: 'sys',
        history: [],
        prompt: 'secret user prompt',
      })
    ).rejects.toThrow(/Blocked companion URL/i);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allows loopback http://127.0.0.1 and https:// companion URLs with Bearer token', async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => ({ result: { content: [{ text: 'ok' }] } }),
    }));
    vi.stubGlobal('fetch', fetchSpy);

    await callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo ok' });
    await callCompanion('https://companion.example.com/mcp', { command: 'echo ok' });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>)?.Authorization).toBe('Bearer super-secret-companion-token');
    expect((fetchSpy.mock.calls[1]?.[1]?.headers as Record<string, string>)?.Authorization).toBe('Bearer super-secret-companion-token');
  });
});
