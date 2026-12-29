import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const companionPath = path.resolve(__dirname, '../../../../../companion-mcp.js');

function requestRaw(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: string
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
      }
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('companion-mcp.js security hardening', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  it('binds loopback, enforces auth token, blocks bad Origin/Host, caps body size, and validates params', async () => {
    const mod = require(companionPath);
    expect(typeof mod.createCompanionServer).toBe('function');

    const built = mod.createCompanionServer({ authToken: 'test-secret-token-1234' });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server!.address();
    expect(addr && typeof addr === 'object').toBe(true);
    const port = (addr as { port: number; address: string }).port;
    expect((addr as { address: string }).address).toBe('127.0.0.1');

    // 1. Rejects missing auth token with 401
    const unauth = await requestRaw(
      port,
      'POST',
      '/mcp',
      { 'Content-Type': 'application/json', Host: `127.0.0.1:${port}` },
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    );
    expect(unauth.status).toBe(401);

    // 2. Rejects web Origin (CSRF) with 403
    const badOrigin = await requestRaw(
      port,
      'POST',
      '/mcp',
      {
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.example.com',
        Authorization: 'Bearer test-secret-token-1234',
      },
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    );
    expect(badOrigin.status).toBe(403);

    // 3. Rejects DNS-rebinding Host header with 403
    const badHost = await requestRaw(
      port,
      'POST',
      '/mcp',
      {
        'Content-Type': 'application/json',
        Host: `evil.rebind.test:${port}`,
        Authorization: 'Bearer test-secret-token-1234',
      },
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    );
    expect(badHost.status).toBe(403);

    // 4. Rejects oversized body (>2MB) with 413
    const huge = await requestRaw(
      port,
      'POST',
      '/mcp',
      {
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`,
        Authorization: 'Bearer test-secret-token-1234',
      },
      'x'.repeat(2 * 1024 * 1024 + 64)
    );
    expect(huge.status).toBe(413);

    // 5. Returns JSON-RPC -32602 when execute_command omits arguments.command
    const badParams = await requestRaw(
      port,
      'POST',
      '/mcp',
      {
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`,
        Authorization: 'Bearer test-secret-token-1234',
      },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'execute_command' },
      })
    );
    expect(badParams.status).toBe(400);
    expect(JSON.parse(badParams.body).error.code).toBe(-32602);

    // 6. Executes valid request with extension Origin + valid token
    const ok = await requestRaw(
      port,
      'POST',
      '/mcp',
      {
        'Content-Type': 'application/json',
        Host: `127.0.0.1:${port}`,
        Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        Authorization: 'Bearer test-secret-token-1234',
      },
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'execute_command', arguments: { command: 'echo magpie-ok' } },
      })
    );
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).result.content[0].text).toBe('magpie-ok');
  });

  it('auto-generates an ephemeral token when none is provided unless allowUnauthenticated is true', () => {
    const mod = require(companionPath);
    const secure = mod.createCompanionServer({});
    expect(typeof secure.authToken).toBe('string');
    expect(secure.authToken.length).toBeGreaterThanOrEqual(32);

    const open = mod.createCompanionServer({ allowUnauthenticated: true });
    expect(open.authToken).toBe('');
  });

  it('lists execute_command & detect_clis, runs without shell, blocks operators/disallowed bins, and detects CLIs', async () => {
    const mod = require(companionPath);
    const built = mod.createCompanionServer({ authToken: 'tok-noshell-99' });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server!.address() as { port: number };
    const headers = {
      'Content-Type': 'application/json',
      Host: `127.0.0.1:${port}`,
      Authorization: 'Bearer tok-noshell-99',
    };
    const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
      requestRaw(port, 'POST', '/mcp', headers, JSON.stringify({ jsonrpc: '2.0', id, method, params }));

    // tools/list returns both execute_command and detect_clis
    const listRes = await rpc(10, 'tools/list');
    expect(listRes.status).toBe(200);
    const toolNames = JSON.parse(listRes.body).result.tools.map((t: { name: string }) => t.name);
    expect(toolNames).toContain('execute_command');
    expect(toolNames).toContain('detect_clis');

    // Quoted metacharacters pass through literally without shell interpretation
    const literalRes = await rpc(11, 'tools/call', {
      name: 'execute_command',
      arguments: { command: `echo "a; b" '$(whoami)'` },
    });
    expect(literalRes.status).toBe(200);
    const literalJson = JSON.parse(literalRes.body);
    expect(literalJson.result.isError).toBe(false);
    expect(literalJson.result.content[0].text).toBe('a; b $(whoami)');

    // Unquoted shell operators return 400 with JSON-RPC -32602
    for (const cmd of ['echo hi; echo pwned', 'echo hi | cat', 'echo $(id)', 'echo hi && echo x']) {
      const bad = await rpc(12, 'tools/call', {
        name: 'execute_command',
        arguments: { command: cmd },
      });
      expect(bad.status).toBe(400);
      const parsed = JSON.parse(bad.body);
      expect(parsed.error.code).toBe(-32602);
    }

    // Disallowed executables return 400 with -32602 naming the allowlist
    for (const cmd of ['node -e "1"', 'rm -rf /tmp/x', '/bin/sh -c "echo x"']) {
      const denied = await rpc(13, 'tools/call', {
        name: 'execute_command',
        arguments: { command: cmd },
      });
      expect(denied.status).toBe(400);
      const parsed = JSON.parse(denied.body);
      expect(parsed.error.code).toBe(-32602);
      expect(parsed.error.message).toMatch(/claude.*agy.*copilot.*gh.*echo/);
    }

    // detect_clis returns JSON with boolean keys claude, agy, copilot, gh
    const detectRes = await rpc(14, 'tools/call', { name: 'detect_clis', arguments: {} });
    expect(detectRes.status).toBe(200);
    const detectPayload = JSON.parse(detectRes.body);
    expect(detectPayload.result.isError).toBe(false);
    const cliMap = JSON.parse(detectPayload.result.content[0].text);
    for (const key of ['claude', 'agy', 'copilot', 'gh']) {
      expect(typeof cliMap[key]).toBe('boolean');
    }
  });

  it('parseCommandArgv handles quotes, escapes, empty strings, and rejects shell operators', () => {
    const mod = require(companionPath);
    expect(typeof mod.parseCommandArgv).toBe('function');

    // Double quotes with \", \\, \`, \$ escapes (matches runCliChat escaping)
    const dq = mod.parseCommandArgv('claude -p "say \\"hi\\" \\\\ \\`x\\` \\$HOME \\n"');
    expect(dq.error).toBeUndefined();
    expect(dq.argv).toEqual(['claude', '-p', 'say "hi" \\ `x` $HOME \\n']);

    // Single quotes are fully literal
    const sq = mod.parseCommandArgv(`echo 'a\\b "$HOME" ; | &'`);
    expect(sq.error).toBeUndefined();
    expect(sq.argv).toEqual(['echo', 'a\\b "$HOME" ; | &']);

    // Unquoted backslash escape
    const esc = mod.parseCommandArgv('echo hello\\ world');
    expect(esc.error).toBeUndefined();
    expect(esc.argv).toEqual(['echo', 'hello world']);

    // Empty / whitespace-only command
    expect(mod.parseCommandArgv('').error).toBeTruthy();
    expect(mod.parseCommandArgv('   ').error).toBeTruthy();

    // Unterminated quote
    expect(mod.parseCommandArgv('echo "unterminated').error).toBeTruthy();

    // Unquoted newline / operators
    expect(mod.parseCommandArgv('echo a\necho b').error).toMatch(/shell operators/);
  });

  it('handles missing allowlisted binary (ENOENT) with a single JSON error response and zero crash', async () => {
    const mod = require(companionPath);
    const built = mod.createCompanionServer({ authToken: 'tok-enoent-42' });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server!.address() as { port: number };

    const emptyPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-empty-path-'));
    const prevPath = process.env.PATH;
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);

    try {
      process.env.PATH = emptyPathDir;
      const res = await requestRaw(
        port,
        'POST',
        '/mcp',
        {
          'Content-Type': 'application/json',
          Host: `127.0.0.1:${port}`,
          Authorization: 'Bearer tok-enoent-42',
        },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: 'execute_command', arguments: { command: 'echo missing-binary-test' } },
        })
      );

      // Give Node a moment so any trailing 'close' event after 'error' would surface
      await new Promise((r) => setTimeout(r, 50));

      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body);
      expect(parsed.id).toBe(99);
      expect(parsed.result.isError).toBe(true);
      expect(parsed.result.content[0].text).toMatch(/ENOENT/i);
      expect(uncaught).toEqual([]);

      // Confirm server is still healthy and responsive after spawn failure
      const health = await requestRaw(port, 'GET', '/health', { Host: `127.0.0.1:${port}` });
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body).status).toBe('ok');
    } finally {
      process.env.PATH = prevPath;
      process.off('uncaughtException', onUncaught);
      fs.rmSync(emptyPathDir, { recursive: true, force: true });
    }
  });
});
