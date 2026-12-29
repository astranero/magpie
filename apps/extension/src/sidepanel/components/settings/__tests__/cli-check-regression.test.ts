// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildProbeHeaders,
  checkClis,
  isLoopbackCompanionUrl,
  parseDetectedClis,
  useAvailableClis,
} from '../cli-check';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

  it('preserves gh separately when only gh (not standalone copilot) is detected (C3-V1)', () => {
    expect(parseDetectedClis({ claude: false, agy: false, copilot: false, gh: true })).toEqual(['gh']);
    expect(parseDetectedClis({ claude: true, agy: false, copilot: true, gh: true })).toEqual(['claude', 'copilot']);
    expect(parseDetectedClis({ claude: true, agy: true, copilot: false, gh: true })).toEqual(['claude', 'agy', 'gh']);
  });
});

describe('checkClis timeout/abort and useAvailableClis companionToken reactivity (FILE39-05, FILE39-06)', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origChrome = (globalThis as { chrome?: unknown }).chrome;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    (globalThis as { chrome?: unknown }).chrome = origChrome;
  });

  it('aborts a hanging checkClis fetch after the 3s timeout', async () => {
    vi.useFakeTimers();
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn().mockResolvedValue({}),
        },
      },
    };

    let capturedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn().mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal ?? undefined;
          capturedSignal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const pending = checkClis('http://localhost:3920/mcp');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(3000);
    expect(capturedSignal!.aborted).toBe(true);
    expect(await pending).toEqual([]);
  });

  it('aborts in-flight fetch on unmount and re-probes when companionToken changes in chrome.storage.local', async () => {
    let token = '';
    const listeners = new Set<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
    >();

    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn().mockImplementation(async () => (token ? { companionToken: token } : {})),
        },
        onChanged: {
          addListener: vi.fn((fn) => listeners.add(fn)),
          removeListener: vi.fn((fn) => listeners.delete(fn)),
        },
      },
    };

    const signals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      const auth = (init?.headers as Record<string, string> | undefined)?.['Authorization'];
      if (auth === 'Bearer fresh-token') {
        return {
          ok: true,
          json: async () => ({
            result: { content: [{ text: JSON.stringify({ claude: true, agy: true }) }] },
          }),
        };
      }
      return { ok: false, status: 401 };
    });
    vi.stubGlobal('fetch', fetchMock);

    let latestClis: string[] = [];
    const Harness: React.FC<{ url: string }> = ({ url }) => {
      latestClis = useAvailableClis(url);
      return React.createElement('div', null, latestClis.join(','));
    };

    await act(async () => {
      root.render(React.createElement(Harness, { url: 'http://localhost:3920/mcp' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(latestClis).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Unrelated storage key or non-local area should NOT re-probe.
    await act(async () => {
      for (const fn of listeners) {
        fn({ otherKey: { newValue: 'x' } }, 'local');
        fn({ companionToken: { newValue: 'sync-ignored' } }, 'sync');
      }
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Updating companionToken in local storage triggers a re-probe with the new token.
    token = 'fresh-token';
    await act(async () => {
      for (const fn of listeners) {
        fn({ companionToken: { oldValue: '', newValue: 'fresh-token' } }, 'local');
      }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(latestClis).toEqual(['claude', 'agy']);

    // Now start a hanging probe by changing URL, then unmount and confirm its AbortSignal aborts.
    let hangingSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise(() => {
          hangingSignal = init?.signal ?? undefined;
        }),
    );
    await act(async () => {
      root.render(React.createElement(Harness, { url: 'http://127.0.0.1:3920/mcp' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hangingSignal).toBeDefined();
    expect(hangingSignal!.aborted).toBe(false);

    act(() => {
      root.unmount();
    });
    expect(hangingSignal!.aborted).toBe(true);
    expect(listeners.size).toBe(0);
  });
});
