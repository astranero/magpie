// ─────────────────────────────────────────────
// Local CLI Chat Companion Bridge
// ─────────────────────────────────────────────

import { sanitizeCliOutput, isCliErrorOutput, composeCliPrompt } from '../../lib/cli-output';
import { isAllowedMcpUrl, parseRpcResponse, readRpcErrorBody } from '../../lib/mcp-client';

function combineAbortSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return AbortSignal.any([signal, timeoutSignal]);
}

export function buildCompanionHealthUrl(companionUrl: string): string | null {
  try {
    const parsed = new URL(companionUrl);
    const basePath = parsed.pathname.replace(/\/mcp\/?$/, '').replace(/\/+$/, '');
    parsed.pathname = `${basePath}/health`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

function createCompanionRpcError(rpcErr: { code?: unknown; message?: unknown }): Error {
  const code = typeof rpcErr.code === 'number' ? rpcErr.code : undefined;
  const rawMessage = typeof rpcErr.message === 'string' && rpcErr.message.trim()
    ? rpcErr.message
    : (code !== undefined ? `JSON-RPC error (${code})` : 'JSON-RPC error');
  const err = new Error(rawMessage);
  if (code !== undefined) (err as Error & { code?: number }).code = code;
  return err;
}

async function parseCompanionResponse(res: Response): Promise<any> {
  if (res.status === 401) {
    throw new Error('Companion rejected the token (401) — check the companion token in Settings matches the one the server was started with.');
  }
  if (!res.ok) {
    const rpcErr = await readRpcErrorBody(res);
    if (rpcErr) throw createCompanionRpcError(rpcErr);
    throw new Error(`HTTP error ${res.status}`);
  }
  const data = await parseRpcResponse(res);
  if (!data) throw new Error('Empty response from companion');
  if (data.error) {
    const rpcErr = typeof data.error === 'object' ? data.error : { message: String(data.error) };
    throw createCompanionRpcError(rpcErr);
  }
  return data;
}

export async function callCompanion(
  companionUrl: string,
  args: Record<string, unknown>,
  toolName = 'execute_command',
  signal?: AbortSignal,
): Promise<any> {
  if (!isAllowedMcpUrl(companionUrl)) {
    throw new Error(`Blocked companion URL (${companionUrl}) — use https://, or http:// only for localhost/127.0.0.1.`);
  }
  signal?.throwIfAborted?.();
  const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 30_000, 5_000), 300_000) + 5_000;
  const { companionToken } = await chrome.storage.local.get(['companionToken']);
  signal?.throwIfAborted?.();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (typeof companionToken === 'string' && companionToken) {
    headers['Authorization'] = `Bearer ${companionToken}`;
  }
  const res = await fetch(companionUrl, {
    method: 'POST',
    headers,
    signal: combineAbortSignal(timeoutMs, signal),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args }
    })
  });
  return parseCompanionResponse(res);
}

/** Does the running companion accept a `stdin` argument (v1.1+)? */
async function companionSupportsStdin(companionUrl: string, signal?: AbortSignal): Promise<boolean> {
  if (!isAllowedMcpUrl(companionUrl)) return false;
  signal?.throwIfAborted?.();
  try {
    const healthUrl = buildCompanionHealthUrl(companionUrl);
    if (!healthUrl || !isAllowedMcpUrl(healthUrl)) return false;
    const r = await fetch(healthUrl, { signal: combineAbortSignal(1000, signal) });
    if (!r.ok) return false;
    const j = await r.json();
    return j?.capabilities?.stdin === true;
  } catch (err) {
    if (signal?.aborted) throw err;
    return false;
  }
}

function selectTemplateFromDetected(detected: Record<string, unknown>): string {
  if (detected.claude) return 'claude "{prompt}"';
  if (detected.agy) return 'agy chat "{prompt}"';
  if (detected.copilot) return 'copilot explain "{prompt}"';
  if (detected.gh) return 'gh copilot explain "{prompt}"';
  throw new Error('No supported CLI found on PATH (claude, agy, copilot, gh).');
}

async function resolveCliTemplate(cmdTemplate: string, companionUrl: string, signal?: AbortSignal): Promise<string> {
  if (cmdTemplate !== 'auto') return cmdTemplate;
  let data: any;
  try {
    data = await callCompanion(companionUrl, {}, 'detect_clis', signal);
  } catch (e: any) {
    if (signal?.aborted) throw e;
    const errMsg = String(e?.message || e || '');
    if (e?.code === -32601 || /unknown tool|-32601/i.test(errMsg)) {
      throw new Error('Companion server is outdated — restart it (v1.4+) for CLI auto-detection.');
    }
    throw new Error(`Auto CLI detection failed: ${errMsg}`);
  }
  let detected: Record<string, unknown> = {};
  try {
    detected = JSON.parse(data.result?.content?.[0]?.text || '{}');
  } catch {
    throw new Error('Companion server is outdated — restart it (v1.4+) for CLI auto-detection.');
  }
  return selectTemplateFromDetected(detected);
}

function buildArgvCommand(template: string, isClaude: boolean, prompt: string, onStatus?: (s: string) => void): string {
  let command = template;
  if (isClaude) {
    onStatus?.('Companion server is outdated — restart it so CLI chat can see your sources.');
    command = template.includes('{prompt}') ? template : `${template.trim()} "{prompt}"`;
    if (!/\s(-p|--print)\b/.test(command)) command = command.replace(/^\s*claude\b/, 'claude -p');
  }
  const escaped = prompt.replace(/[\\"`$]/g, '\\$&').replace(/\n/g, ' ');
  return command.replace('{prompt}', () => escaped);
}

function buildClaudeStdinCommand(template: string): string {
  let command = template.replace(/\s*"?\{prompt\}"?/, '').trim();
  if (!/(?:^|\s)(?:-p|--print)\b/.test(command)) command += ' -p';
  return command;
}

export interface RunCliChatParams {
  companionUrl: string;
  cmdTemplate: string;
  systemPrompt: string;
  history: Array<{ role: string; content: string }>;
  prompt: string;
  onStatus?: (s: string) => void;
  signal?: AbortSignal;
}

/**
 * One chat turn through the user's local CLI. Untrusted context goes over
 * STDIN rather than shell argv.
 */
export async function runCliChat(params: RunCliChatParams): Promise<string> {
  const { companionUrl, cmdTemplate, systemPrompt, history, prompt, onStatus, signal } = params;
  const template = await resolveCliTemplate(cmdTemplate, companionUrl, signal);
  const isClaude = /^\s*claude\b/.test(template);

  let command: string;
  let stdin: string | undefined;
  if (isClaude && await companionSupportsStdin(companionUrl, signal)) {
    command = buildClaudeStdinCommand(template);
    stdin = composeCliPrompt(systemPrompt, history, prompt);
  } else {
    command = buildArgvCommand(template, isClaude, prompt, onStatus);
  }

  const data = await callCompanion(companionUrl, { command, stdin, timeoutMs: 240_000 }, 'execute_command', signal);
  const raw = data.result?.content?.[0]?.text;
  if (raw === undefined) throw new Error('No output from CLI');
  const text = sanitizeCliOutput(raw);
  if (data.result?.isError) throw new Error((text || 'CLI command failed').slice(0, 300));
  if (isCliErrorOutput(text)) {
    throw new Error('Local CLI is not ready (not logged in or errored) — using the standard provider instead.');
  }
  return text;
}
