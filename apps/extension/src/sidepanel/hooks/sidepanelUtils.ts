import type { ChatMessage, Flashcard, ResolvedCitation } from '../types';
import type { RUNTIME_ACTION } from '../../lib/messages';

// Collision-free message ids. `Date.now()` and `Date.now()+1` for a paired
// user+assistant bubble collide whenever the clock ticks between the two reads,
// so the assistant's streamed deltas land in the USER bubble (answer shows up
// inside the question). A monotonic per-mint counter guarantees distinctness
// while staying sortable/ordered.
let _uidSeq = 0;
export const uid = (): string => `m${Date.now().toString(36)}${(_uidSeq++).toString(36)}`;

function stripEdgeDotsAndSpaces(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && (s[start] === '.' || s[start] === ' ')) start++;
  while (end > start && (s[end - 1] === '.' || s[end - 1] === ' ')) end--;
  return s.slice(start, end);
}

// Keep one path segment (folder or filename stem) safe across OSes.
export const sanitizeSegment = (name: string): string => {
  const cleaned = (name || '')
    .normalize('NFC')
    .replace(/(?:[\u200E\u200F\u200B\u200C\uFEFF]|\u200D)/gu, '')
    .replace(/[^\w\s\-().,'!&+#@[\]{}]/g, '')
    .replace(/\s+/g, ' ');
  return stripEdgeDotsAndSpaces(stripEdgeDotsAndSpaces(cleaned).slice(0, 100));
};

export const DEFAULT_TITLE_RE = /^(default session|session \d|new workspace|untitled)/i;

export interface ToastState {
  type: 'success' | 'error' | 'info';
  text: string;
}

export type ShowToastFn = (type: ToastState['type'], text: string) => void;

export interface QueuedChatItem {
  id: string;
  text: string;
  forcePageContext: boolean;
  projectId: string;
  imageDataUrl?: string;
  allowImageOutput?: boolean;
}

export interface ModelEntryItem {
  provider: 'byok' | 'copilot';
  group: string;
  model: string;
}

export interface ActiveDeckState {
  title: string;
  cards: Flashcard[];
}

export interface SidepanelProtocolConfig {
  streamPortName: string;
  runtimeAction: typeof RUNTIME_ACTION;
}

export function msg(action: string, data?: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      resolve({ success: false, error: 'Chrome API not available' });
      return;
    }
    try {
      chrome.runtime.sendMessage({ action, ...data }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message || 'Service Worker connection error' });
        } else {
          resolve(res || { success: false, error: 'No response' });
        }
      });
    } catch (err) {
      resolve({ success: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/** Resolve citation markers in AI text against the chunk store (via the service worker). */
export async function resolveCitations(text: string): Promise<ResolvedCitation[]> {
  const res = await msg('RESOLVE_CITATIONS', { text });
  if (res.success && Array.isArray(res.citations)) {
    return res.citations as ResolvedCitation[];
  }
  return [];
}

/** Short, human label for a BYOK endpoint — "openrouter.ai" beats a full URL. */
export function byokHostLabel(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return 'Custom Provider';
  }
}

export function sameStrings(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

const MAX_IMAGE_EDGE = 1024;

function scaleDecodedImage(img: HTMLImageElement, fallbackDataUrl: string): string {
  if (img.width <= 0 || img.height <= 0) return fallbackDataUrl;
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(img.width, img.height));
  if (scale >= 1) return fallbackDataUrl;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(img.width * scale));
  canvas.height = Math.max(1, Math.round(img.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return fallbackDataUrl;
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const out = canvas.toDataURL('image/jpeg', 0.8);
  return out && out !== 'data:,' ? out : fallbackDataUrl;
}

/**
 * Downscale an image file to a JPEG data URL, longest edge capped.
 * Falls back to the original data URL if the canvas path fails.
 */
export function downscaleImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the image file.'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => resolve(dataUrl);
      img.onload = () => resolve(scaleDecodedImage(img, dataUrl));
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Persist a client-built message (/teach lesson, /flashcard deck) so it survives
 * a chat switch or reload — these bypass the streaming path that normally saves.
 */
export function persistChatMessage(
  chatId: string,
  m: Partial<ChatMessage> & { role: 'user' | 'assistant' | 'system'; text: string },
  ts?: string
): Promise<unknown> {
  return msg('SAVE_CHAT_MESSAGE', {
    message: {
      chatId,
      role: m.role,
      text: m.text,
      timestamp: ts || new Date().toISOString(),
      ...(m.quiz ? { quiz: m.quiz } : {}),
      ...(m.deck ? { deck: m.deck } : {}),
      ...(m.deckTitle ? { deckTitle: m.deckTitle } : {}),
      ...(m.actions ? { actions: m.actions } : {}),
    },
  }).catch(() => {});
}

export function isLocalLlmEndpoint(url: string): boolean {
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)(:|\/|$)/i.test(url.trim());
}

export function writeLocalStorageField(key: string, value: unknown): void {
  if (typeof chrome !== 'undefined' && chrome.storage) {
    chrome.storage.local.set({ [key]: value });
  }
}
