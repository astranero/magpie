// ─────────────────────────────────────────────
// Local CLI Chat Companion Bridge
// ─────────────────────────────────────────────

import { sanitizeCliOutput, isCliErrorOutput, composeCliPrompt } from '../../lib/cli-output';
import { isAllowedMcpUrl } from '../../lib/mcp-client';

export async function callCompanion(
  companionUrl: string,
  args: Record<string, unknown>,
  toolName = 'execute_command',
): Promise<any> {
  if (!isAllowedMcpUrl(companionUrl)) {
    throw new Error(`Blocked companion URL (${companionUrl}) — use https://, or http:// only for localhost/127.0.0.1.`);
  }
  const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 30_000, 5_000), 300_000) + 5_000;
  const { companionToken } = await chrome.storage.local.get(['companionToken']);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (typeof companionToken === 'string' && companionToken) {
    headers['Authorization'] = `Bearer ${companionToken}`;
  }
  const res = await fetch(companionUrl, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: { name: toolName, arguments: args }
    })
  });
  if (res.status === 401) {
    throw new Error('Companion rejected the token (401) — check the companion token in Settings matches the one the server was started with.');
  }
  if (!res.ok) throw new Error(`HTTP error ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'JSON-RPC error');
  return data;
}

/** Does the running companion accept a `stdin` argument (v1.1+)? */
async function companionSupportsStdin(companionUrl: string): Promise<boolean> {
  if (!isAllowedMcpUrl(companionUrl)) return false;
  try {
    const healthUrl = companionUrl.replace(/\/mcp\/?$/, '/health').replace(/\/$/, '/health');
    if (!isAllowedMcpUrl(healthUrl)) return false;
    const r = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
    if (!r.ok) return false;
    const j = await r.json();
    return j?.capabilities?.stdin === true;
  } catch {
    return false;
  }
}

async function resolveCliTemplate(cmdTemplate: string, companionUrl: string): Promise<string> {
  if (cmdTemplate !== 'auto') return cmdTemplate;
  let data: any;
  try {
    data = await callCompanion(companionUrl, {}, 'detect_clis');
  } catch (e: any) {
    const errMsg = String(e?.message || e || '');
    if (/unknown tool|-32601|http error/i.test(errMsg)) {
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
  if (detected.claude) return 'claude "{prompt}"';
  if (detected.agy) return 'agy chat "{prompt}"';
  if (detected.copilot || detected.gh) return 'copilot explain "{prompt}"';
  throw new Error('No supported CLI found on PATH (claude, agy, copilot).');
}

function buildArgvCommand(template: string, isClaude: boolean, prompt: string, onStatus?: (s: string) => void): string {
  let command = template;
  if (isClaude) {
    onStatus?.('Companion server is outdated — restart it so CLI chat can see your sources.');
    command = template.includes('{prompt}') ? template : `${template.trim()} "{prompt}"`;
    if (!/\s(-p|--print)\b/.test(command)) command = command.replace(/^\s*claude\b/, 'claude -p');
  }
  const escaped = prompt.replace(/[\\"`$]/g, '\\$&').replace(/\n/g, ' ');
  return command.replace('{prompt}', escaped);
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
}

/**
 * One chat turn through the user's local CLI. Untrusted context goes over
 * STDIN rather than shell argv.
 */
export async function runCliChat(params: RunCliChatParams): Promise<string> {
  const { companionUrl, cmdTemplate, systemPrompt, history, prompt, onStatus } = params;
  const template = await resolveCliTemplate(cmdTemplate, companionUrl);
  const isClaude = /^\s*claude\b/.test(template);

  let command: string;
  let stdin: string | undefined;
  if (isClaude && await companionSupportsStdin(companionUrl)) {
    command = buildClaudeStdinCommand(template);
    stdin = composeCliPrompt(systemPrompt, history, prompt);
  } else {
    command = buildArgvCommand(template, isClaude, prompt, onStatus);
  }

  const data = await callCompanion(companionUrl, { command, stdin, timeoutMs: 240_000 });
  const raw = data.result?.content?.[0]?.text;
  if (raw === undefined) throw new Error('No output from CLI');
  const text = sanitizeCliOutput(raw);
  if (data.result?.isError) throw new Error((text || 'CLI command failed').slice(0, 300));
  if (isCliErrorOutput(text)) {
    throw new Error('Local CLI is not ready (not logged in or errored) — using the standard provider instead.');
  }
  return text;
}
