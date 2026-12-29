import { createRequire } from 'module';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildCompanionHealthUrl, callCompanion, runCliChat } from '../sw/cli-chat';

const require = createRequire(import.meta.url);
const companionMcp = require(path.resolve(__dirname, '../../../../../companion-mcp.js')) as {
  parseCommandArgv: (command: string) => { argv?: string[]; error?: string };
};

function installChromeStorage(token = 'super-secret-companion-token') {
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: vi.fn(async () => ({ companionToken: token })),
      },
    },
  };
}

function jsonFetchOk(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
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
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) =>
      jsonFetchOk({ result: { content: [{ text: 'ok' }] } })
    );
    vi.stubGlobal('fetch', fetchSpy);

    await callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo ok' });
    await callCompanion('https://companion.example.com/mcp', { command: 'echo ok' });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>)?.Authorization).toBe('Bearer super-secret-companion-token');
    expect((fetchSpy.mock.calls[1]?.[1]?.headers as Record<string, string>)?.Authorization).toBe('Bearer super-secret-companion-token');
  });
});

describe('cli-chat argv escaping, CLI selection, AbortSignal & health URL regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installChromeStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('FILE-45-1 / XC10-06: preserves literal $&, $\', $` and $$ in argv prompts without breaking companion-mcp quotes', async () => {
    let sentCommand = '';
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      sentCommand = payload.params?.arguments?.command || '';
      return jsonFetchOk({ result: { content: [{ text: 'done' }] } });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const trickyPrompt = "cost $'5, match $&, back $`, double $$, quote \"hi\", slash \\ and\nnewline";
    await runCliChat({
      companionUrl: 'http://127.0.0.1:3920/mcp',
      cmdTemplate: 'agy chat "{prompt}"',
      systemPrompt: '',
      history: [],
      prompt: trickyPrompt,
    });

    const parsed = companionMcp.parseCommandArgv(sentCommand);
    expect(parsed.error).toBeUndefined();
    expect(parsed.argv).toEqual([
      'agy',
      'chat',
      "cost $'5, match $&, back $`, double $$, quote \"hi\", slash \\ and newline",
    ]);
  });

  it('FILE-45-2: selects `gh copilot explain` when only `gh` is detected, and `copilot explain` when `copilot` is detected', async () => {
    const capturedCommands: string[] = [];
    let detectedResponse = { claude: false, agy: false, copilot: false, gh: true };

    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      if (payload.params?.name === 'detect_clis') {
        return jsonFetchOk({ result: { content: [{ text: JSON.stringify(detectedResponse) }] } });
      }
      capturedCommands.push(payload.params?.arguments?.command || '');
      return jsonFetchOk({ result: { content: [{ text: 'explained' }] } });
    });
    vi.stubGlobal('fetch', fetchSpy);

    await runCliChat({
      companionUrl: 'http://127.0.0.1:3920/mcp',
      cmdTemplate: 'auto',
      systemPrompt: '',
      history: [],
      prompt: 'git rebase',
    });

    detectedResponse = { claude: false, agy: false, copilot: true, gh: true };
    await runCliChat({
      companionUrl: 'http://127.0.0.1:3920/mcp',
      cmdTemplate: 'auto',
      systemPrompt: '',
      history: [],
      prompt: 'git rebase',
    });

    expect(capturedCommands[0]).toBe('gh copilot explain "git rebase"');
    expect(capturedCommands[1]).toBe('copilot explain "git rebase"');
  });

  it('FILE-45-3: callCompanion and runCliChat forward AbortSignal and cancel in-flight requests', async () => {
    const preAborted = new AbortController();
    preAborted.abort(Object.assign(new Error('Cancelled'), { name: 'AbortError' }));
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo hi' }, 'execute_command', preAborted.signal)
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();

    // In-flight abort during /health probe aborts runCliChat immediately without falling back to execute_command.
    const liveController = new AbortController();
    const fetchCalls: string[] = [];
    const inflightFetch = vi.fn((url: string, init?: RequestInit) => {
      fetchCalls.push(url);
      return new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        sig?.addEventListener('abort', () => {
          reject(sig.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        }, { once: true });
      });
    });
    vi.stubGlobal('fetch', inflightFetch);

    const runPromise = runCliChat({
      companionUrl: 'http://127.0.0.1:3920/mcp',
      cmdTemplate: 'claude "{prompt}"',
      systemPrompt: 'context',
      history: [],
      prompt: 'hello',
      signal: liveController.signal,
    });

    await new Promise((r) => setTimeout(r, 10));
    liveController.abort(Object.assign(new Error('User stopped'), { name: 'AbortError' }));

    await expect(runPromise).rejects.toThrow();
    expect(fetchCalls).toEqual(['http://127.0.0.1:3920/health']);
  });

  it('FILE-45-4: resolves /health cleanly for bare origin URLs without /mcp or trailing slash and keeps stdin capability', async () => {
    expect(buildCompanionHealthUrl('http://127.0.0.1:3920')).toBe('http://127.0.0.1:3920/health');
    expect(buildCompanionHealthUrl('http://127.0.0.1:3920/')).toBe('http://127.0.0.1:3920/health');
    expect(buildCompanionHealthUrl('http://127.0.0.1:3920/mcp')).toBe('http://127.0.0.1:3920/health');
    expect(buildCompanionHealthUrl('http://127.0.0.1:3920/mcp/')).toBe('http://127.0.0.1:3920/health');
    expect(buildCompanionHealthUrl('https://companion.example.com/proxy/mcp?v=1')).toBe(
      'https://companion.example.com/proxy/health'
    );

    const seenUrls: string[] = [];
    let sentArgs: Record<string, unknown> | undefined;
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      seenUrls.push(url);
      if (url === 'http://127.0.0.1:3920/health') {
        return jsonFetchOk({ status: 'ok', capabilities: { stdin: true } });
      }
      const payload = JSON.parse(String(init?.body || '{}'));
      sentArgs = payload.params?.arguments;
      return jsonFetchOk({ result: { content: [{ text: 'grounded reply' }] } });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const out = await runCliChat({
      companionUrl: 'http://127.0.0.1:3920',
      cmdTemplate: 'claude "{prompt}"',
      systemPrompt: 'SOURCE_CONTEXT',
      history: [{ role: 'user', content: 'prior turn' }],
      prompt: 'follow up',
    });

    expect(out).toBe('grounded reply');
    expect(seenUrls).toEqual(['http://127.0.0.1:3920/health', 'http://127.0.0.1:3920']);
    expect(sentArgs?.command).toBe('claude -p');
    expect(String(sentArgs?.stdin || '')).toContain('SOURCE_CONTEXT');
    expect(String(sentArgs?.stdin || '')).toContain('prior turn');
  });
});

describe('cli-chat JSON-RPC error payload preservation on HTTP 4xx/5xx (XC-10-XC10-04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installChromeStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves JSON-RPC error.code and error.message on HTTP 400 JSON responses in callCompanion', async () => {
    const payload = {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: "Invalid params: executable 'rm' is not allowed" },
    };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      headers: new Headers({ 'Content-Type': 'application/json; charset=utf-8' }),
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    }));

    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', { command: 'rm -rf /' })
    ).rejects.toMatchObject({
      code: -32602,
      message: "Invalid params: executable 'rm' is not allowed",
    });
  });

  it('preserves JSON-RPC error.code and error.message on HTTP 400 SSE responses in callCompanion', async () => {
    const sseBody = 'data: {"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Unknown tool"}}\n\n';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      headers: new Headers({ 'Content-Type': 'text/event-stream' }),
      text: async () => sseBody,
    }));

    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', {}, 'detect_clis')
    ).rejects.toMatchObject({
      code: -32601,
      message: 'Unknown tool',
    });
  });

  it('falls back to HTTP error status when non-2xx body is non-JSON, malformed JSON, or lacks error object', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      headers: new Headers({ 'Content-Type': 'text/plain' }),
      text: async () => 'Bad Gateway',
    }));
    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo hi' })
    ).rejects.toThrow('HTTP error 502');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => { throw new SyntaxError('Unexpected token'); },
    }));
    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo hi' })
    ).rejects.toThrow('HTTP error 400');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ jsonrpc: '2.0', id: 1 }),
    }));
    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo hi' })
    ).rejects.toThrow('HTTP error 400');
  });

  it('preserves 401 guidance and numeric error.code on HTTP 200 JSON-RPC errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' } }),
    }));
    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo hi' })
    ).rejects.toThrow(/Companion rejected the token \(401\)/);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }),
    }));
    await expect(
      callCompanion('http://127.0.0.1:3920/mcp', { command: 'echo hi' })
    ).rejects.toMatchObject({ code: -32601, message: 'Method not found' });
  });

  it('distinguishes -32601 Unknown tool (outdated companion) from generic HTTP 500 and -32602 errors in auto CLI detection', async () => {
    // Outdated pre-v1.4 companion returns HTTP 400 with -32601 Unknown tool
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Unknown tool' } }),
    }));
    await expect(
      runCliChat({
        companionUrl: 'http://127.0.0.1:3920/mcp',
        cmdTemplate: 'auto',
        systemPrompt: '',
        history: [],
        prompt: 'hello',
      })
    ).rejects.toThrow(/Companion server is outdated/i);

    // Generic HTTP 500 must NOT be misclassified as outdated companion
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      headers: new Headers({ 'Content-Type': 'text/plain' }),
      text: async () => 'Internal Server Error',
    }));
    await expect(
      runCliChat({
        companionUrl: 'http://127.0.0.1:3920/mcp',
        cmdTemplate: 'auto',
        systemPrompt: '',
        history: [],
        prompt: 'hello',
      })
    ).rejects.toThrow('Auto CLI detection failed: HTTP error 500');

    // HTTP 403 Forbidden JSON-RPC error must surface its real message, not "outdated"
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => ({ jsonrpc: '2.0', error: { code: -32002, message: 'Forbidden: untrusted Origin' } }),
    }));
    await expect(
      runCliChat({
        companionUrl: 'http://127.0.0.1:3920/mcp',
        cmdTemplate: 'auto',
        systemPrompt: '',
        history: [],
        prompt: 'hello',
      })
    ).rejects.toThrow('Auto CLI detection failed: Forbidden: untrusted Origin');
  });
});
