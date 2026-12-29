// ─────────────────────────────────────────────
// Chat, Learning, Citation, Image & Utility Message Handlers
// ─────────────────────────────────────────────

import {
  getChatHistory, clearChatHistory, truncateChatFrom, saveChatMessage,
  getChunkByAnchor, deleteOrphanDocuments, getDocImage, listDocImages
} from '../../lib/db';
import { parseResponseCitations } from '../../lib/citations';
import { ensureOffscreen as ensureOffscreenDoc } from '../../lib/pdf-parser';
import { getJob as getResearchJob, HEARTBEAT_STALE_MS } from '../../lib/research-store';
import { handleTeach, gradeAnswer, handleFlashcards } from '../teach';
import { researchControllers, researchStartsPending, liveChatStreams } from './state';
import { blobToDataUrl } from './media-utils';
import { getPageContext, type PageContext } from './page-context';

export type MessageHandler = (
  request: Record<string, unknown>,
  sender: chrome.runtime.MessageSender
) => Promise<Record<string, unknown>>;

function withOptionalPageContext(
  fn: (request: Record<string, unknown>, ctx: PageContext | null) => Promise<Record<string, unknown>>
): MessageHandler {
  return async (request) => {
    const ctx = (request as any).includePageContext ? await getPageContext().catch(() => null) : null;
    return fn(request, ctx);
  };
}

async function handleGetDocImage(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const docId = request.docId as string;
  const imgId = request.imgId as string;
  if (!docId || !imgId) throw new Error('docId and imgId are required');
  const img = await getDocImage(docId, imgId);
  if (!img) return { found: false };
  return { found: true, dataUrl: await blobToDataUrl(img.blob), width: img.width, height: img.height };
}

async function handleListDocImages(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const docId = request.docId as string;
  if (!docId) throw new Error('docId is required');
  const imgs = await listDocImages(docId);
  const out: Array<{ imgId: string; dataUrl: string }> = [];
  for (const im of imgs) out.push({ imgId: im.imgId, dataUrl: await blobToDataUrl(im.blob) });
  return { images: out };
}

async function handleGetResearchStatus(): Promise<Record<string, unknown>> {
  const job = await getResearchJob().catch(() => null) as any;
  const fresh = !!job?.lastHeartbeatAt && Date.now() - job.lastHeartbeatAt < HEARTBEAT_STALE_MS;
  const running = !!job && (
    researchControllers.has(job.projectId) || researchStartsPending.has(job.projectId) || (job.active && fresh)
  );
  return { job, running };
}

async function handleGetMainWorldYtResponse(
  _r: Record<string, unknown>,
  sender: chrome.runtime.MessageSender
): Promise<Record<string, unknown>> {
  if (!sender.tab?.id) return { data: null };
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: sender.tab.id }, world: 'MAIN', files: ['inject.js']
    });
    return { data: results[0]?.result };
  } catch (e) {
    console.error('Failed to execute script in main world:', e);
    return { data: null };
  }
}

async function handleTruncateChatFrom(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const chatId = request.chatId as string;
  const messageId = request.messageId as string;
  if (!chatId || !messageId) throw new Error('chatId and messageId are required');
  const removed = await truncateChatFrom(chatId, messageId);
  return { removed, found: removed !== -1 };
}

export const chatAndUtilityHandlers: Record<string, MessageHandler> = {
  ENSURE_OFFSCREEN: async () => { await ensureOffscreenDoc(); return {}; },
  GET_INFERENCE_DEVICE: async () => ({ device: 'wasm' }),

  TEACH: withOptionalPageContext(handleTeach),
  FLASHCARDS: withOptionalPageContext(handleFlashcards),
  GRADE_ANSWER: async (request) => {
    const r = request as any;
    const grade = await gradeAnswer(String(r.prompt || ''), String(r.modelAnswer || ''), String(r.userAnswer || ''));
    return { success: true, ...grade };
  },
  SAVE_CHAT_MESSAGE: async (request) => {
    const m = (request as any).message || {};
    if (!m.chatId || !m.role) return { success: false, error: 'message needs chatId + role' };
    const id = await saveChatMessage(m);
    return { success: true, id };
  },
  CLEANUP_ORPHANS: async () => ({ deleted: await deleteOrphanDocuments() }),

  CHAT_WITH_KNOWLEDGE: async () => { throw new Error('CHAT_WITH_KNOWLEDGE is removed — use the chat-stream port.'); },
  GET_CHAT_HISTORY: async (req) => ({ messages: await getChatHistory(req.chatId as string) }),
  GET_CHAT_STREAM: async (req) => {
    const chatId = req.chatId as string;
    return { generating: liveChatStreams.has(chatId), full: liveChatStreams.get(chatId) || '' };
  },
  CLEAR_CHAT_HISTORY: async (req) => { await clearChatHistory(req.chatId as string); return {}; },
  GET_BUILD_INFO: async () => ({ build: __BUILD_STAMP__, version: chrome.runtime.getManifest().version }),
  TRUNCATE_CHAT_FROM: handleTruncateChatFrom,
  GET_RESEARCH_STATUS: handleGetResearchStatus,

  GET_DOC_IMAGE: handleGetDocImage,
  LIST_DOC_IMAGES: handleListDocImages,

  RESOLVE_CITATIONS: async (req) => ({ citations: (await parseResponseCitations(req.text as string)).citations }),
  GET_CHUNK_BY_ANCHOR: async (req) => {
    const chunk = await getChunkByAnchor(req.anchorId as string);
    if (!chunk) return { success: false };
    return {
      success: true,
      chunk: { charStart: chunk.charStart, charEnd: chunk.charEnd, text: chunk.text, heading: chunk.heading, sectionPath: chunk.sectionPath }
    };
  },

  GET_MAIN_WORLD_YT_RESPONSE: handleGetMainWorldYtResponse,
};
