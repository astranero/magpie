// ─────────────────────────────────────────────
// Media, vision OCR, Jina reader, and settings helpers
// ─────────────────────────────────────────────

import { get as idbGet } from 'idb-keyval';
import { getProviderSettings, buildProviderHeaders } from '../llm-client';

/**
 * Where should a fresh capture be linked?
 * - explicit projectId wins;
 * - otherwise the "auto-add to active workspace" setting (default ON) links
 *   to the active project;
 * - otherwise the doc stays global-library-only.
 */
export async function resolveLinkTarget(explicit?: string | null): Promise<string | null> {
  if (explicit) return explicit;
  const s = await chrome.storage.local.get(['autoLinkCaptures']);
  if (s.autoLinkCaptures === false) return null;
  return ((await idbGet('ara-active-project-id')) as string | undefined) || null;
}

/** Does this URL serve a PDF? Checked via HEAD when the URL has no .pdf extension. */
export async function urlIsPdf(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(8000) });
    return (res.headers.get('content-type') || '').includes('application/pdf');
  } catch {
    return false;
  }
}

/** Whether chat may escalate to a live web search when the workspace has no
 *  match. Default ON — absent/undefined counts as enabled; only an explicit
 *  false (user toggled it off in Config) disables it. */
export async function isChatWebFallbackEnabled(): Promise<boolean> {
  try {
    const s = await chrome.storage.local.get(['chatWebFallback']);
    return s.chatWebFallback !== false;
  } catch {
    return true;
  }
}

/** Web-data agent (/data) — OFF by default (powerful + network-heavy, opt-in). */
export async function isWebDataAgentEnabled(): Promise<boolean> {
  try {
    const s = await chrome.storage.local.get(['webDataAgentEnabled']);
    return s.webDataAgentEnabled === true;
  } catch {
    return false;
  }
}

async function getClassificationModel(): Promise<string | undefined> {
  try {
    const s = await chrome.storage.local.get(['classificationModel']);
    return (s.classificationModel as string)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

let cachedClassModel: string | undefined | null = null;
let classModelListenerRegistered = false;

/**
 * Optional fast model for classification/intent calls (routing, question
 * rewriting, page-relevance). Falls back to the main chat model when unset.
 */
export async function classificationModel(): Promise<string | undefined> {
  if (cachedClassModel !== null) return cachedClassModel;
  cachedClassModel = await getClassificationModel();
  if (!classModelListenerRegistered) {
    classModelListenerRegistered = true;
    chrome.storage.onChanged.addListener((changes) => {
      if ('classificationModel' in changes) cachedClassModel = null;
    });
  }
  return cachedClassModel;
}

// ── Image blob helpers (docImages store) ──
export async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const m = dataUrl.match(/^data:([^,]*),([\s\S]*)$/);
  if (!m) throw new Error('bad data URL');
  const parts = m[1].split(';').map((s) => s.trim());
  const first = parts[0] || '';
  const params = parts.slice(1);
  const isBase64 = params.some((p) => p.toLowerCase() === 'base64');
  const mime = first && !first.includes('=') && first.toLowerCase() !== 'base64' ? first : 'image/png';
  if (isBase64) {
    const bin = atob(m[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  let decoded = m[2];
  try {
    decoded = decodeURIComponent(m[2]);
  } catch {
    // Allow unencoded '%' in raw inline payloads (e.g. SVG width="100%" with ;utf8,)
  }
  return new Blob([decoded], { type: mime });
}

export async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:${blob.type || 'image/png'};base64,${btoa(binary)}`;
}

const PRIVATE_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
  '.lan',
  '.corp',
  '.intranet',
  '.private',
];

const PRIVATE_IPV4_RANGES: ReadonlyArray<readonly [number, number, number]> = [
  [0, 0, 255],
  [10, 0, 255],
  [100, 64, 127], // RFC 6598 CGNAT / Tailscale
  [127, 0, 255],
  [169, 254, 254], // Link-local / cloud metadata
  [172, 16, 31], // RFC 1918
  [192, 168, 168], // RFC 1918
];

const PRIVATE_IPV6_PREFIXES: ReadonlyArray<readonly [number, number]> = [
  [0xfe00, 0xfc00], // fc00::/7 ULA
  [0xffc0, 0xfe80], // fe80::/10 link-local
  [0xffc0, 0xfec0], // fec0::/10 deprecated site-local
  [0xff00, 0xff00], // ff00::/8 multicast
];

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a >= 224) return true;
  return PRIVATE_IPV4_RANGES.some(([oa, minB, maxB]) => a === oa && b >= minB && b <= maxB);
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => n > 255)) return null;
  return [parts[0], parts[1], parts[2], parts[3]];
}

function expandIpv6Side(side: string): number[] | null {
  if (!side) return [];
  const groups: number[] = [];
  for (const part of side.split(':')) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

function parseIpv6Groups(raw: string): number[] | null {
  const stripped = raw.replace(/^\[|\]$/g, '').split('%')[0];
  const halves = stripped.split('::');
  if (halves.length > 2) return null;
  const left = expandIpv6Side(halves[0]);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = expandIpv6Side(halves[1]);
  if (!right || left.length + right.length >= 8) return null;
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

function isEmbeddedPrivateIpv4(g: number[]): boolean {
  const zeroHead = g.slice(0, 5).every((v) => v === 0);
  if (zeroHead && g[5] === 0) {
    return (g[6] === 0 && g[7] <= 1) || isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff);
  }
  if (zeroHead && g[5] === 0xffff) {
    return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff);
  }
  const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((v) => v === 0);
  return isNat64 && isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff);
}

function isPrivateIpv6(raw: string): boolean {
  const g = parseIpv6Groups(raw);
  if (!g) return true; // Fail closed on malformed IPv6 literal
  if (isEmbeddedPrivateIpv4(g)) return true;
  return PRIVATE_IPV6_PREFIXES.some(([mask, target]) => (g[0] & mask) === target);
}

export function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (host.startsWith('[') || host.includes(':')) return isPrivateIpv6(host);
  const ipv4 = parseIpv4(host);
  if (ipv4) return isPrivateIpv4Octets(ipv4[0], ipv4[1]);
  if (host === 'localhost' || !host.includes('.')) return true;
  return PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

export function validateJinaUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL for Jina Reader');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Jina Reader only supports http/https URLs');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Refusing to send URL with embedded credentials to Jina Reader');
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error('Refusing to send private or local URL to Jina Reader');
  }
  parsed.hash = '';
  return parsed.href;
}

// ── Jina Reader: free web/PDF → markdown (no API key) ──
// Central guard: the jinaReaderEnabled privacy toggle must hold on EVERY path.
export async function fetchViaJina(url: string): Promise<string> {
  const s = await chrome.storage.local.get(['jinaReaderEnabled']);
  if (s.jinaReaderEnabled === false) throw new Error('Jina Reader disabled in Settings');
  const safeUrl = validateJinaUrl(url);
  const res = await fetch(`https://r.jina.ai/${safeUrl}`, {
    headers: { 'Accept': 'text/plain' },
    signal: AbortSignal.timeout(25000)
  });
  if (!res.ok) throw new Error(`Reader error ${res.status}`);
  const md = (await res.text()).trim();
  const bodyIdx = md.indexOf('Markdown Content:');
  return bodyIdx !== -1 ? md.slice(bodyIdx + 'Markdown Content:'.length).trim() : md;
}

const DEFAULT_VISION_OCR_PROMPT =
  'First, output a single line starting with "TITLE: " followed by a short descriptive title (max 60 chars) for this image. ' +
  'Then on the next line, transcribe ALL text in the image exactly. ' +
  'If there is no text, describe the image factually. Output plain text/markdown only.';

// ── Vision: image → text (OCR / description) ──
// Uses the same OpenAI-compatible endpoint with the configured vision model.
export async function imageToText(dataUrl: string, instruction?: string): Promise<string> {
  const { apiKey, endpoint, visionModel, model, isCopilot } = await getProviderSettings();
  if (!endpoint) throw new Error('Set an API Base URL in Settings first.');
  // trim(): a whitespace-only visionModel ("Use Text Model" sentinel bug) is
  // truthy and would be sent as a literal " " model name — treat it as unset.
  const useModel = (visionModel?.trim()) || model;
  if (!useModel) throw new Error('Set a Vision Model in Settings first.');

  const headers = buildProviderHeaders(apiKey, !!isCopilot);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(120_000),
    body: JSON.stringify({
      model: useModel,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: instruction || DEFAULT_VISION_OCR_PROMPT },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }],
      temperature: 0
    })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Vision model error ${res.status}: ${errText}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}
