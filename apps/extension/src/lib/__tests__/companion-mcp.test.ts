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

  it('rejects NUL bytes with -32602 (never misreported as -32700) and separates JSON parse errors', async () => {
    const mod = require(companionPath);
    expect(mod.parseCommandArgv('echo hi\0there').error).toMatch(/NUL/i);

    const built = mod.createCompanionServer({ authToken: 'tok-nul-1' });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server!.address() as { port: number };
    const headers = {
      'Content-Type': 'application/json',
      Host: `127.0.0.1:${port}`,
      Authorization: 'Bearer tok-nul-1',
    };

    const nulRes = await requestRaw(
      port,
      'POST',
      '/mcp',
      headers,
      JSON.stringify({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'execute_command', arguments: { command: 'echo hi\u0000there' } },
      })
    );
    expect(nulRes.status).toBe(400);
    const nulJson = JSON.parse(nulRes.body);
    expect(nulJson.id).toBe(21);
    expect(nulJson.error.code).toBe(-32602);

    const badJsonRes = await requestRaw(port, 'POST', '/mcp', headers, '{not valid json');
    expect(badJsonRes.status).toBe(400);
    expect(JSON.parse(badJsonRes.body).error.code).toBe(-32700);
  });

  it('returns 202 for MCP notifications and JSON-RPC -32601 for unknown methods with id', async () => {
    const mod = require(companionPath);
    const built = mod.createCompanionServer({ authToken: 'tok-proto-2' });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server!.address() as { port: number };
    const headers = {
      'Content-Type': 'application/json',
      Host: `127.0.0.1:${port}`,
      Authorization: 'Bearer tok-proto-2',
    };

    const notifRes = await requestRaw(
      port,
      'POST',
      '/mcp',
      headers,
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    );
    expect(notifRes.status).toBe(202);
    expect(notifRes.body).toBe('');

    const unknownRes = await requestRaw(
      port,
      'POST',
      '/mcp',
      headers,
      JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'resources/list', params: {} })
    );
    expect(unknownRes.status).toBe(200);
    const unknownJson = JSON.parse(unknownRes.body);
    expect(unknownJson.id).toBe(77);
    expect(unknownJson.error.code).toBe(-32601);
  });

  it('decodes split multi-byte UTF-8 chunks losslessly and caps output strictly by byte length', () => {
    const mod = require(companionPath);
    const collector = mod.createBoundedBufferCollector(1024);
    const sample = 'Hello 🚀 日本語 café!';
    const raw = Buffer.from(sample, 'utf8');
    // Feed 1 byte at a time to split every multi-byte UTF-8 sequence across chunks
    for (let i = 0; i < raw.length; i++) {
      collector.push(raw.subarray(i, i + 1));
    }
    expect(collector.toString()).toBe(sample);
    expect(collector.toString()).not.toContain('\uFFFD');

    const capped = mod.createBoundedBufferCollector(5);
    capped.push(Buffer.from('abc', 'utf8'));
    capped.push(Buffer.from('defghij', 'utf8'));
    capped.push(Buffer.from('klm', 'utf8'));
    expect(capped.byteLength).toBe(5);
    expect(capped.toString()).toBe('abcde');
  });

  it('startup help directs users to Config -> AI Provider Configuration rather than MCP Servers', () => {
    const mod = require(companionPath);
    const lines: string[] = mod.buildStartupHelpLines(
      { port: 3920 },
      {
        authToken: 'secret-tok',
        generatedToken: true,
        capabilities: { version: '1.4.0' },
        bindHost: '127.0.0.1',
      }
    );
    const joined = lines.join('\n');
    expect(joined).toContain('Config -> AI Provider Configuration');
    expect(joined).toContain('http://localhost:3920/mcp');
    expect(joined).not.toContain('Config -> MCP Servers');
  });

  it('times out slowloris request bodies with HTTP 408', async () => {
    const mod = require(companionPath);
    const built = mod.createCompanionServer({ authToken: 'tok-timeout-3', bodyTimeoutMs: 120 });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server!.address() as { port: number };

    const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/mcp',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': '100',
            Host: `127.0.0.1:${port}`,
            Authorization: 'Bearer tok-timeout-3',
          },
        },
        (res) => {
          let data = '';
          res.on('data', (c) => { data += c; });
          res.on('end', () => resolve({ status: res.statusCode || 0, body: data }));
        }
      );
      req.on('error', () => { /* expected if socket closes after 408 */ });
      req.write('{"json'); // trickle partial body and stall
      setTimeout(() => reject(new Error('408 timeout did not fire')), 3000);
    });

    expect(result.status).toBe(408);
    expect(JSON.parse(result.body).error.code).toBe(-32000);
  });

  it('kills spawned child process when HTTP client disconnects mid-command', async () => {
    const mod = require(companionPath);
    const built = mod.createCompanionServer({ authToken: 'tok-abort-4' });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server!.address() as { port: number };

    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-abort-bin-'));
    const pidFile = path.join(binDir, 'child.pid');
    const stubBin = path.join(binDir, 'claude');
    fs.writeFileSync(
      stubBin,
      `#!${process.execPath}\nconst fs = require('fs');\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 }
    );

    const prevPath = process.env.PATH;
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);

    let childPid = 0;
    try {
      process.env.PATH = `${binDir}${path.delimiter}${prevPath || ''}`;
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 88,
        method: 'tools/call',
        params: { name: 'execute_command', arguments: { command: 'claude --wait', timeoutMs: 30000 } },
      });
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/mcp',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Host: `127.0.0.1:${port}`,
          Authorization: 'Bearer tok-abort-4',
        },
      });
      req.on('error', () => { /* expected ECONNRESET on destroy */ });
      req.write(body);
      req.end();

      // Wait until the stub child writes its PID
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !fs.existsSync(pidFile)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(childPid).toBeGreaterThan(0);

      // Disconnect the HTTP client prematurely
      req.destroy();

      // Poll until the server terminates the child process
      let alive = true;
      const exitDeadline = Date.now() + 4000;
      while (Date.now() < exitDeadline) {
        try {
          process.kill(childPid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
      expect(uncaught).toEqual([]);
    } finally {
      if (childPid > 0) {
        try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ }
      }
      process.env.PATH = prevPath;
      process.off('uncaughtException', onUncaught);
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it('allows Chrome, Firefox (moz-extension://), and Safari (safari-web-extension://) origins while rejecting spoofed origins', async () => {
    const mod = require(companionPath);
    const built = mod.createCompanionServer({ authToken: 'cross-browser-token' });
    server = built.server;
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server!.address() as { port: number }).port;

    for (const origin of [
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      'moz-extension://12345678-1234-4123-8123-123456789abc',
      'safari-web-extension://ABCDEF12-3456-7890-ABCD-EF1234567890',
    ]) {
      const ok = await requestRaw(
        port,
        'POST',
        '/mcp',
        {
          'Content-Type': 'application/json',
          Host: `127.0.0.1:${port}`,
          Origin: origin,
          Authorization: 'Bearer cross-browser-token',
        },
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      );
      expect(ok.status, `Expected 200 for ${origin}`).toBe(200);
    }

    for (const badOrigin of [
      'safari-web-extension://bad.example/path',
      'https://safari-web-extension.evil.test',
    ]) {
      const rejected = await requestRaw(
        port,
        'POST',
        '/mcp',
        {
          'Content-Type': 'application/json',
          Host: `127.0.0.1:${port}`,
          Origin: badOrigin,
          Authorization: 'Bearer cross-browser-token',
        },
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
      );
      expect(rejected.status, `Expected 403 for ${badOrigin}`).toBe(403);
    }
  });
});
