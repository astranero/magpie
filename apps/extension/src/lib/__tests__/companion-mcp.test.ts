import { describe, it, expect, afterEach } from 'vitest';
import http from 'http';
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
});
