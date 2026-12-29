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
  const m = dataUrl.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
  if (!m) throw new Error('bad data URL');
  const mime = m[1] || 'image/png';
  if (m[2]) {
    const bin = atob(m[3]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(m[3])], { type: mime });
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

// ── Jina Reader: free web/PDF → markdown (no API key) ──
// Central guard: the jinaReaderEnabled privacy toggle must hold on EVERY path.
export async function fetchViaJina(url: string): Promise<string> {
  const s = await chrome.storage.local.get(['jinaReaderEnabled']);
  if (s.jinaReaderEnabled === false) throw new Error('Jina Reader disabled in Settings');
  const res = await fetch(`https://r.jina.ai/${url}`, {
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
