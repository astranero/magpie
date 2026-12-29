const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_PORT = 3920;
const BIND_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB request cap
const BODY_READ_TIMEOUT_MS = 15_000;
const CHILD_KILL_GRACE_MS = 2_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const SERVER_VERSION = '1.4.0';
const ALLOWED_BINARIES_LABEL = 'claude, agy, copilot, gh, echo';
const SHELL_OPERATOR_CHARS = new Set(['|', '&', ';', '<', '>', '(', ')', '$', '`', '\n', '\r']);
const DOUBLE_QUOTE_ESCAPES = new Set(['\\', '"', '$', '`']);

// v1.4 — defense-in-depth local hardening:
//  * Binds strictly to 127.0.0.1 (loopback only — never LAN-exposed).
//  * Auth token is REQUIRED by default: uses VESPER_COMPANION_TOKEN (or legacy
//    MAGPIE_COMPANION_TOKEN) / --token, or auto-generates a 24-byte hex
//    ephemeral token unless --allow-unauthenticated is explicitly passed.
//  * Validates Host header against loopback hosts (blocks DNS rebinding) and
//    rejects non-extension browser Origin headers on RPC calls (blocks CSRF).
//  * Enforces a 2 MB request body cap (HTTP 413) and strict JSON-RPC parameter
//    validation (-32602 Invalid params).
//  * Executes commands WITHOUT a shell (shell: false) using a strict fixed
//    executable allowlist (claude, agy, copilot, gh, echo) and rejects
//    unquoted shell operators. Provides pure-Node `detect_clis` PATH probing.

function readCliConfig(argv = process.argv, env = process.env) {
  let token = env.VESPER_COMPANION_TOKEN
    ? env.VESPER_COMPANION_TOKEN.trim()
    : (env.MAGPIE_COMPANION_TOKEN ? env.MAGPIE_COMPANION_TOKEN.trim() : '');
  const idx = argv.indexOf('--token');
  if (!token && idx !== -1 && argv[idx + 1]) {
    token = argv[idx + 1].trim();
  }
  const allowUnauthenticated = argv.includes('--allow-unauthenticated');
  const portIdx = argv.indexOf('--port');
  const parsedPort = portIdx !== -1 ? Number(argv[portIdx + 1]) : DEFAULT_PORT;
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : DEFAULT_PORT;
  return { token, allowUnauthenticated, port };
}

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const bare = hostHeader.trim().toLowerCase();
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(bare);
}

function isExtensionOrigin(origin) {
  return typeof origin === 'string' && (/^chrome-extension:\/\/[a-z0-9_-]+$/i.test(origin) || /^moz-extension:\/\/[a-z0-9_-]+$/i.test(origin));
}

function isAllowedOriginHeader(origin) {
  if (!origin) return true; // non-browser local clients omit Origin
  return isExtensionOrigin(origin);
}

function constantTimeMatch(expected, provided) {
  if (!expected) return true;
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function bearerOf(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : '';
}

function sendJson(res, statusCode, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function readSingleQuoted(str, start) {
  const end = str.indexOf("'", start + 1);
  if (end === -1) return { error: 'Invalid params: unterminated single quote in command' };
  return { text: str.slice(start + 1, end), next: end + 1 };
}

function readDoubleQuoted(str, start) {
  let out = '';
  let i = start + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '"') return { text: out, next: i + 1 };
    if (ch === '\\' && i + 1 < str.length) {
      const nextCh = str[i + 1];
      out += DOUBLE_QUOTE_ESCAPES.has(nextCh) ? nextCh : `\\${nextCh}`;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { error: 'Invalid params: unterminated double quote in command' };
}

function consumeUnquotedChar(str, i) {
  const ch = str[i];
  if (SHELL_OPERATOR_CHARS.has(ch)) {
    return { error: 'Invalid params: shell operators are not supported (commands run without a shell)' };
  }
  if (ch === '\\') {
    if (i + 1 >= str.length) return { error: 'Invalid params: trailing backslash in command' };
    return { text: str[i + 1], next: i + 2 };
  }
  return { text: ch, next: i + 1 };
}

function readNextToken(str, start) {
  let i = start;
  let token = '';
  while (i < str.length && str[i] !== ' ' && str[i] !== '\t') {
    const ch = str[i];
    const step = ch === "'"
      ? readSingleQuoted(str, i)
      : ch === '"'
        ? readDoubleQuoted(str, i)
        : consumeUnquotedChar(str, i);
    if (step.error) return { error: step.error };
    token += step.text;
    i = step.next;
  }
  return { token, next: i };
}

function parseCommandArgv(command) {
  if (typeof command !== 'string' || !command.trim()) {
    return { error: 'Invalid params: arguments.command must be a non-empty string' };
  }
  if (command.includes('\0')) {
    return { error: 'Invalid params: arguments.command must not contain NUL bytes' };
  }
  const argv = [];
  let i = 0;
  while (i < command.length) {
    while (i < command.length && (command[i] === ' ' || command[i] === '\t')) i += 1;
    if (i >= command.length) break;
    const part = readNextToken(command, i);
    if (part.error) return { error: part.error };
    argv.push(part.token);
    i = part.next;
  }
  if (argv.length === 0) {
    return { error: 'Invalid params: arguments.command must be a non-empty string' };
  }
  return { argv };
}

function isAllowedExecutable(name) {
  return name === 'claude' || name === 'agy' || name === 'copilot' || name === 'gh' || name === 'echo';
}

function hasExecutableOnPath(name, pathDirs) {
  for (const dir of pathDirs) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      // Not present or not executable in this PATH directory
    }
  }
  return false;
}

function detectInstalledClis() {
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  return {
    claude: hasExecutableOnPath('claude', pathDirs),
    agy: hasExecutableOnPath('agy', pathDirs),
    copilot: hasExecutableOnPath('copilot', pathDirs),
    gh: hasExecutableOnPath('gh', pathDirs),
  };
}

function createBoundedBufferCollector(maxBytes) {
  const chunks = [];
  let totalBytes = 0;
  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (totalBytes >= maxBytes || buf.length === 0) return;
      const remaining = maxBytes - totalBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      totalBytes += slice.length;
    },
    toString() {
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    },
    get byteLength() {
      return totalBytes;
    },
  };
}

function terminateChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return () => {};
  try {
    child.kill('SIGTERM');
  } catch {
    return () => {};
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
  }, CHILD_KILL_GRACE_MS);
  if (typeof killTimer.unref === 'function') killTimer.unref();
  return () => clearTimeout(killTimer);
}

function wireChildProcess(child, stdoutBuf, stderrBuf, stdinData, done) {
  child.stdout.on('data', (d) => stdoutBuf.push(d));
  child.stderr.on('data', (d) => stderrBuf.push(d));
  child.on('error', (err) => done(err, -1));
  child.on('close', (code) => done(null, code ?? -1));
  child.stdin.on('error', () => {});
  if (typeof stdinData === 'string' && stdinData.length > 0) {
    child.stdin.write(stdinData);
  }
  child.stdin.end();
}

function runAllowedCommand(argv, stdinData, timeoutMs, cb) {
  let bin = '';
  switch (argv[0]) {
    case 'claude': bin = 'claude'; break;
    case 'agy': bin = 'agy'; break;
    case 'copilot': bin = 'copilot'; break;
    case 'gh': bin = 'gh'; break;
    case 'echo': bin = 'echo'; break;
    default:
      cb(new Error(`executable '${argv[0]}' is not allowed (allowed: ${ALLOWED_BINARIES_LABEL})`), '', '', -1);
      return () => {};
  }

  const stdoutBuf = createBoundedBufferCollector(MAX_OUTPUT_BYTES);
  const stderrBuf = createBoundedBufferCollector(MAX_OUTPUT_BYTES);
  let settled = false;
  let cancelled = false;
  let clearKillTimer = () => {};
  const done = (err, code) => {
    if (settled) return;
    settled = true;
    clearKillTimer();
    cb(err, stdoutBuf.toString(), stderrBuf.toString(), code);
  };

  let child;
  try {
    child = spawn(bin, argv.slice(1), {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: Math.min(Math.max(Number(timeoutMs) || 300_000, 1000), 600_000),
    });
  } catch (err) {
    done(err, -1);
    return () => {};
  }

  wireChildProcess(child, stdoutBuf, stderrBuf, stdinData, done);

  return () => {
    if (settled || cancelled) return;
    cancelled = true;
    clearKillTimer = terminateChildProcess(child);
  };
}

function rejectPayloadTooLarge(req, res) {
  if (!res.writableEnded && !res.destroyed) {
    res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32600, message: 'Payload too large (max 2 MB)' } }));
  }
  req.resume();
}

function dispatchParsedBody(chunks, res, onParsed) {
  let payload;
  try {
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } });
    return;
  }
  try {
    onParsed(payload);
  } catch (err) {
    const id = payload && typeof payload === 'object' ? payload.id : undefined;
    const message = err instanceof Error ? err.message : 'Internal error';
    sendJson(res, 500, { jsonrpc: '2.0', id, error: { code: -32603, message } });
  }
}

function readJsonBody(req, res, onParsed, bodyTimeoutMs = BODY_READ_TIMEOUT_MS) {
  const declaredLen = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    rejectPayloadTooLarge(req, res);
    return;
  }

  let bytes = 0;
  const chunks = [];
  let finished = false;
  const timeout = Number.isFinite(bodyTimeoutMs) && bodyTimeoutMs > 0 ? bodyTimeoutMs : BODY_READ_TIMEOUT_MS;

  const timer = setTimeout(() => {
    if (finished) return;
    finished = true;
    chunks.length = 0;
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(408, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(
        JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Request body timeout' } }),
        () => req.destroy()
      );
    } else {
      req.destroy();
    }
  }, timeout);
  const cleanup = () => { clearTimeout(timer); };

  req.on('error', () => { finished = true; chunks.length = 0; cleanup(); });
  req.on('close', cleanup);

  req.on('data', (chunk) => {
    if (finished) return;
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      finished = true;
      chunks.length = 0;
      cleanup();
      rejectPayloadTooLarge(req, res);
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (finished) return;
    finished = true;
    cleanup();
    dispatchParsedBody(chunks, res, onParsed);
  });
}

const EXECUTE_COMMAND_TOOL = {
  name: 'execute_command',
  description: `Run an allowlisted local CLI without a shell (allowed: ${ALLOWED_BINARIES_LABEL}). Optional stdin is piped and closed.`,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Command string (tokenized into argv without shell operators).' },
      stdin: { type: 'string', description: 'Optional data piped to the process over stdin.' },
      timeoutMs: { type: 'number', description: 'Kill the process after this many ms (default 300000, max 600000).' },
    },
    required: ['command'],
  },
};

const DETECT_CLIS_TOOL = {
  name: 'detect_clis',
  description: 'Check PATH for supported local CLIs (claude, agy, copilot, gh) without spawning a shell.',
  inputSchema: {
    type: 'object',
    properties: {},
  },
};

function extractCommandArgs(params) {
  const args = params.arguments;
  const command = args && typeof args === 'object' && typeof args.command === 'string' ? args.command : '';
  const parsed = parseCommandArgv(command);
  if (parsed.error) return { errorCode: -32602, errorMessage: parsed.error };
  if (!isAllowedExecutable(parsed.argv[0])) {
    return {
      errorCode: -32602,
      errorMessage: `Invalid params: executable '${parsed.argv[0]}' is not allowed (allowed: ${ALLOWED_BINARIES_LABEL})`,
    };
  }
  return {
    argv: parsed.argv,
    stdinData: typeof args.stdin === 'string' ? args.stdin : '',
    timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : 300_000,
  };
}

function handleToolCall(params, id, res) {
  if (!params || typeof params !== 'object') {
    sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown tool' } });
    return;
  }
  if (params.name === 'detect_clis') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(detectInstalledClis()) }], isError: false },
    });
    return;
  }
  if (params.name !== 'execute_command') {
    sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown tool' } });
    return;
  }
  const parsed = extractCommandArgs(params);
  if (parsed.errorCode) {
    sendJson(res, 400, { jsonrpc: '2.0', id, error: { code: parsed.errorCode, message: parsed.errorMessage } });
    return;
  }
  let cancelChild = () => {};
  const onResClose = () => {
    if (!res.writableEnded) cancelChild();
  };
  res.once('close', onResClose);
  cancelChild = runAllowedCommand(parsed.argv, parsed.stdinData, parsed.timeoutMs, (error, stdout, stderr, code) => {
    res.off('close', onResClose);
    if (res.writableEnded || res.destroyed) return;
    const failed = !!error || code !== 0;
    const errFallback = error ? error.message : '';
    const text = stdout.trim() || (failed ? (stderr.trim() || errFallback) : '');
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text }],
        isError: failed,
        _meta: { exitCode: code, stderr: stderr.slice(0, 2000) },
      },
    });
  });
  if (res.destroyed || res.writableEnded) onResClose();
}

function handleRpcPayload(payload, res, capabilities) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || typeof payload.method !== 'string') {
    sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid request' } });
    return;
  }
  const { method, params, id } = payload;

  if (id === undefined || method.startsWith('notifications/')) {
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(202);
      res.end();
    }
    return;
  }

  if (method === 'initialize') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        serverInfo: { name: 'local-shell-mcp', version: capabilities.version },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: [EXECUTE_COMMAND_TOOL, DETECT_CLIS_TOOL] } });
    return;
  }
  if (method === 'tools/call') {
    handleToolCall(params, id, res);
    return;
  }
  sendJson(res, 200, {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

function applyCorsHeaders(req, res) {
  const origin = req.headers['origin'] || '';
  if (isExtensionOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  return origin;
}

function handleMcpPost(req, res, origin, authToken, capabilities, bodyTimeoutMs) {
  if (!isAllowedOriginHeader(origin)) {
    sendJson(res, 403, { jsonrpc: '2.0', error: { code: -32002, message: 'Forbidden: untrusted Origin' } });
    return;
  }
  if (!constantTimeMatch(authToken, bearerOf(req))) {
    sendJson(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized: missing or invalid companion token' } });
    return;
  }
  readJsonBody(req, res, (payload) => handleRpcPayload(payload, res, capabilities), bodyTimeoutMs);
}

function routeRequest(req, res, authToken, capabilities, bodyTimeoutMs) {
  const origin = applyCorsHeaders(req, res);
  if (!isAllowedHostHeader(req.headers['host'])) {
    sendJson(res, 403, { jsonrpc: '2.0', error: { code: -32002, message: 'Forbidden: invalid Host header' } });
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(isAllowedOriginHeader(origin) ? 204 : 403);
    res.end();
    return;
  }
  if (req.method === 'GET' && req.url === '/health') {
    sendJson(res, 200, { status: 'ok', capabilities });
    return;
  }
  if (req.method === 'POST' && (req.url === '/mcp' || req.url === '/')) {
    handleMcpPost(req, res, origin, authToken, capabilities, bodyTimeoutMs);
    return;
  }
  res.writeHead(404);
  res.end();
}

function createCompanionServer(options = {}) {
  const allowUnauthenticated = !!options.allowUnauthenticated;
  const rawToken = typeof options.authToken === 'string' ? options.authToken.trim() : '';
  const generatedToken = !rawToken && !allowUnauthenticated;
  const authToken = generatedToken ? crypto.randomBytes(24).toString('hex') : rawToken;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_READ_TIMEOUT_MS;
  const capabilities = { stdin: true, detectClis: true, shell: false, auth: !!authToken, version: SERVER_VERSION };

  const server = http.createServer((req, res) => routeRequest(req, res, authToken, capabilities, bodyTimeoutMs));
  return { server, authToken, generatedToken, capabilities, bindHost: BIND_HOST };
}

function buildStartupHelpLines(cfg, { authToken, generatedToken, capabilities, bindHost }) {
  const lines = [
    `Magpie Companion MCP Server v${capabilities.version} running on http://${bindHost}:${cfg.port}/mcp`,
    `Commands run without a shell; allowed executables: ${ALLOWED_BINARIES_LABEL}.`,
    `Magpie auto-probes http://localhost:${cfg.port}/mcp under Config -> AI Provider Configuration (paste your companion token there).`,
  ];
  if (generatedToken) {
    lines.push(`Generated ephemeral session token (paste into Config -> AI Provider Configuration): ${authToken}`);
  } else if (authToken) {
    lines.push('Auth enabled — paste the same token into the Companion token field under Config -> AI Provider Configuration.');
  }
  return lines;
}

if (require.main === module) {
  const cfg = readCliConfig();
  const info = createCompanionServer({
    authToken: cfg.token,
    allowUnauthenticated: cfg.allowUnauthenticated,
  });
  info.server.listen(cfg.port, info.bindHost, () => {
    for (const line of buildStartupHelpLines(cfg, info)) console.log(line);
    if (!info.authToken) {
      console.warn('WARNING: --allow-unauthenticated enabled. Only use on a trusted single-user machine.');
    }
  });
}

module.exports = {
  createCompanionServer,
  parseCommandArgv,
  detectInstalledClis,
  isAllowedHostHeader,
  isAllowedOriginHeader,
  constantTimeMatch,
  createBoundedBufferCollector,
  buildStartupHelpLines,
};
