import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildProbeHeaders, checkClis, isLoopbackCompanionUrl } from '../cli-check';

describe('cli-check companionToken loopback restriction (FILE39-04)', () => {
  let tokenValue: unknown = 'super-secret-companion-token';
  let getMock: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tokenValue = 'super-secret-companion-token';
    getMock = vi.fn().mockImplementation(async () => ({ companionToken: tokenValue }));
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: getMock,
        },
      },
    };
    fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        result: { content: [{ text: JSON.stringify({ claude: true, agy: false, copilot: true }) }] },
      }),
    }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  it('identifies strictly loopback http(s) companion URLs', () => {
    expect(isLoopbackCompanionUrl('http://localhost:3920/mcp')).toBe(true);
    expect(isLoopbackCompanionUrl('https://localhost:3920/mcp')).toBe(true);
    expect(isLoopbackCompanionUrl('http://127.0.0.1:3920/mcp')).toBe(true);
    expect(isLoopbackCompanionUrl('http://[::1]:3920/mcp')).toBe(true);

    expect(isLoopbackCompanionUrl('https://evil.example.com/mcp')).toBe(false);
    expect(isLoopbackCompanionUrl('http://192.168.1.10:3920/mcp')).toBe(false);
    expect(isLoopbackCompanionUrl('http://localhost.evil.com/mcp')).toBe(false);
    expect(isLoopbackCompanionUrl('file://localhost/etc/passwd')).toBe(false);
    expect(isLoopbackCompanionUrl('not-a-url')).toBe(false);
  });

  it('sends Authorization Bearer token only to loopback origins', async () => {
    for (const url of [
      undefined,
      'http://localhost:3920/mcp',
      'http://127.0.0.1:3920/mcp',
      'http://[::1]:3920/mcp',
    ]) {
      fetchMock.mockClear();
      const clis = await checkClis(url);
      expect(clis).toEqual(['claude', 'copilot']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>)['Authorization']).toBe(
        'Bearer super-secret-companion-token'
      );
    }
  });

  it('omits Authorization header and never reads companionToken for non-loopback URLs', async () => {
    for (const url of [
      'https://attacker.example.com/mcp',
      'http://10.0.0.25:3920/mcp',
      'http://localhost.attacker.example/mcp',
      'http://127.0.0.1.nip.io/mcp',
    ]) {
      fetchMock.mockClear();
      getMock.mockClear();
      await checkClis(url);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect((init.headers as Record<string, string>)['Authorization']).toBeUndefined();
      expect(getMock).not.toHaveBeenCalled();
    }
  });

  it('ignores non-string or empty companionToken values even on loopback', async () => {
    for (const bad of ['', null, undefined, 12345, { secret: 'x' }]) {
      tokenValue = bad;
      const headers = await buildProbeHeaders('http://localhost:3920/mcp');
      expect(headers['Authorization']).toBeUndefined();
      expect(headers['Content-Type']).toBe('application/json');
    }
  });

  it('returns empty list without calling fetch for non-http(s) or invalid URLs', async () => {
    expect(await checkClis('file://localhost/etc/passwd')).toEqual([]);
    expect(await checkClis('not a valid url')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
