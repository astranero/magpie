// ─────────────────────────────────────────────
// Offscreen Document — HTML → Markdown parser
// ─────────────────────────────────────────────
// Deep research fetches raw HTML in the service worker (no DOM there),
// then delegates Readability + Turndown parsing to this invisible
// offscreen document. No browser tabs are ever opened.

import * as pdfjsLib from 'pdfjs-dist';
// Vite resolves this to a bundled worker file URL.
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { crumb, installCrashHandlers } from '../lib/crash-log';
import { isExtensionOriginSender } from '../lib/sender-guard';
import {
  EmbeddedImage,
  processPdfPage,
  cleanupPdfPage,
  broadcastPdfProgress,
} from './pdf-image-helpers';
import {
  MAX_PDF_URL_MB,
  MAX_PDF_URL_BYTES,
  prestripHtml,
  readResponseBytesWithLimit,
} from './offscreen-helpers';

export type { EmbeddedImage };

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
installCrashHandlers('offscreen');

// ── Shared worker lifecycle helpers ──
interface PendingEntry { resolve: (v: any) => void; reject: (e: any) => void }
interface RespawnLimiter { count: number; windowStart: number }

function settleWorkerResponse(
  pending: Map<number, PendingEntry>,
  data: any,
  defaultError: string,
): void {
  const { id, ok, error, ...rest } = data || {};
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  if (ok) p.resolve(rest);
  else p.reject(new Error(error || defaultError));
}

function rejectAllPending(pending: Map<number, PendingEntry>, message: string): void {
  for (const [, p] of pending) p.reject(new Error(message));
  pending.clear();
}

function canRespawn(limiter: RespawnLimiter): boolean {
  if (Date.now() - limiter.windowStart > 60_000) {
    limiter.count = 0;
    limiter.windowStart = Date.now();
  }
  return ++limiter.count <= 5;
}

// ── Inference worker proxy ──
// Embeddings + re-ranking run in a dedicated Worker so their ONNX inference
// never blocks this document's main thread. The offscreen doc shares a renderer
// process with the sidepanel, so inline inference here froze the chat UI for the
// whole embed/rerank; the worker keeps that main thread free. `chrome.*` isn't
// available inside a Worker, so we hand it the WASM base URL on init.
// Embedder device is user-selectable (Settings → Inference acceleration); default
// WASM for stability (WebGPU can silently OOM the renderer on heavy runs). The
// Worker can't read chrome.storage, so we read it here and hand it over on init,
// and push changes live via set_device.
let workerDevice: 'wasm' | 'webgpu' = 'wasm';
let workerReqSeq = 0;
const workerPending = new Map<number, PendingEntry>();

// The Worker is RESPAWNABLE. If it ever dies (a WASM OOM can crash just the
// worker thread), a `const` worker would be dead forever: every later embed/
// rerank posts into the void and hangs 45s → the whole offscreen queue stalls
// for minutes, which looks exactly like a frozen/crashed extension. Instead we
// reject in-flight calls and spawn a fresh worker so the next call self-heals.
let inferenceWorker: Worker;
const inferenceRespawns: RespawnLimiter = { count: 0, windowStart: Date.now() };

function handleInferenceWorkerError(e: ErrorEvent): void {
  console.warn('[offscreen] inference worker crashed:', e.message);
  crumb('offscreen', 'inference worker crashed', e.message || 'unknown');
  rejectAllPending(workerPending, e.message || 'inference worker crashed');
  try { inferenceWorker.terminate(); } catch { /* already gone */ }
  // Cap respawns so a worker that crashes on init can't storm-loop.
  if (canRespawn(inferenceRespawns)) spawnInferenceWorker();
  else console.error('[offscreen] inference worker crashed too many times — giving up until reload');
}

function spawnInferenceWorker(): void {
  inferenceWorker = new Worker(new URL('./inference.worker.ts', import.meta.url), { type: 'module' });
  inferenceWorker.postMessage({ type: 'init', wasmPaths: chrome.runtime.getURL('transformers/'), device: workerDevice });
  inferenceWorker.onmessage = (e: MessageEvent<any>) => {
    settleWorkerResponse(workerPending, e.data, 'inference worker error');
  };
  inferenceWorker.onerror = handleInferenceWorkerError;
}
spawnInferenceWorker();

// ── HTML parse worker proxy ──
// HTML→Markdown extraction (DOMParser + Readability + Turndown) runs in ITS OWN
// worker isolate so the ~40-90 MB DOM it builds per page never touches this main
// thread's heap — which is the isolate that climbed to the V8 cap and OOM-crashed
// the renderer. Recycled every N parses to reset its isolate (cheap — no model to
// reload, unlike the inference worker). See parse.worker.ts.
let parseWorker: Worker | null = null;
let parseReqSeq = 0;
const parsePending = new Map<number, PendingEntry>();
let parseCount = 0;
const PARSE_RECYCLE_EVERY = 5;
let parseRecyclePending = false;
let parseRecycleFromTimeout = false;
const parseRespawns: RespawnLimiter = { count: 0, windowStart: Date.now() };

function flushDeferredParseRecycle(): void {
  if (!parseRecyclePending || parsePending.size > 0) return;
  const fromTimeout = parseRecycleFromTimeout;
  parseRecyclePending = false;
  parseRecycleFromTimeout = false;
  try { parseWorker?.terminate(); } catch { /* ignore */ }
  parseWorker = null;
  if (fromTimeout && !canRespawn(parseRespawns)) {
    crumb('offscreen', 'parse worker timeout respawn cap hit', { after: parseCount });
    return;
  }
  spawnParseWorker();
  crumb('offscreen', 'parse worker recycled', { after: parseCount, fromTimeout });
}

function handleParseWorkerError(e: ErrorEvent): void {
  crumb('offscreen', 'parse worker crashed', e.message || 'unknown');
  rejectAllPending(parsePending, e.message || 'parse worker crashed');
  parseRecyclePending = false;
  parseRecycleFromTimeout = false;
  try { parseWorker?.terminate(); } catch { /* already gone */ }
  parseWorker = null;
  if (canRespawn(parseRespawns)) spawnParseWorker();
}

function spawnParseWorker(): void {
  parseWorker = new Worker(new URL('./parse.worker.ts', import.meta.url), { type: 'module' });
  parseWorker.onmessage = (e: MessageEvent<any>) => {
    settleWorkerResponse(parsePending, e.data, 'parse worker error');
    flushDeferredParseRecycle();
  };
  parseWorker.onerror = handleParseWorkerError;
}
spawnParseWorker();

const PARSE_CALL_TIMEOUT_MS = 30_000;
function callParseWorker<T>(html: string, url: string): Promise<T> {
  if (!parseWorker) {
    if (canRespawn(parseRespawns)) spawnParseWorker();
    else return Promise.reject(new Error('parse worker unavailable'));
  }
  const activeWorker = parseWorker!;
  const id = ++parseReqSeq;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (parsePending.delete(id)) {
        parseRecyclePending = true;
        parseRecycleFromTimeout = true;
        reject(new Error('parse worker timed out'));
        flushDeferredParseRecycle();
      }
    }, PARSE_CALL_TIMEOUT_MS);
    parsePending.set(id, {
      resolve: (v: any) => { clearTimeout(timer); resolve(v); },
      reject: (e: any) => { clearTimeout(timer); reject(e); },
    });
    try {
      activeWorker.postMessage({ type: 'parse', id, html, url });
    } catch (err) {
      parsePending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

/**
 * Reset the parse worker's isolate heap every N parses, deferring until all
 * in-flight parses settle so concurrent batch calls are never orphaned.
 */
function maybeRecycleParseWorker(): void {
  if (++parseCount % PARSE_RECYCLE_EVERY !== 0) return;
  parseRecyclePending = true;
  flushDeferredParseRecycle();
}

/**
 * DOM-free HTML→text fallback — used ONLY when the parse worker fails. We
 * DELIBERATELY do NOT re-parse a full DOM (DOMParser + Readability) on this main
 * thread here: that is the exact ~500-850 MB/page heap spike the worker exists to
 * avoid, and with the between-stage recreate unable to free it (Chrome pools the
 * renderer) it ratchets to an OOM. Crude string extraction instead — strip
 * non-content elements + tags, decode common entities, collapse whitespace. Lower
 * quality (no article detection), but it's string-only: zero DOM, zero heap spike.
 * These are the minority of pages the jina reader couldn't turn into markdown.
 */
function cheapHtmlToText(html: string, url: string): { title: string; markdown: string; wordCount: number } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || url).replace(/\s+/g, ' ').trim();
  const markdown = html
    .replace(/<(script|style|nav|footer|header|aside|svg|head|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim()
    .slice(0, 30000); // cap — low-value pages, don't feed the index a huge blob
  return { title, markdown, wordCount: markdown.split(/\s+/).filter(Boolean).length };
}

// IMPORTANT: an offscreen document exposes ONLY chrome.runtime — chrome.storage
// is undefined here, and reading it at top level throws and kills the whole doc
// (embeds/rerank/PDF parse all die). So we ask the service worker (which DOES
// have storage) for the device pref, and it pushes live changes to us via a
// SET_INFERENCE_DEVICE message (handled below).
chrome.runtime.sendMessage({ action: 'GET_INFERENCE_DEVICE' }).then((r: any) => {
  if (r?.device === 'webgpu') { workerDevice = 'webgpu'; inferenceWorker.postMessage({ type: 'set_device', device: 'webgpu' }); }
}).catch(() => { /* SW not ready or no handler — stay on the wasm default */ });

const WORKER_CALL_TIMEOUT_MS = 45_000;
function callWorker<T>(msg: Record<string, unknown>): Promise<T> {
  const id = ++workerReqSeq;
  return new Promise<T>((resolve, reject) => {
    // A stuck model load / inference must not hang the caller forever — bound it.
    const timer = setTimeout(() => {
      if (workerPending.delete(id)) reject(new Error('inference worker timed out'));
    }, WORKER_CALL_TIMEOUT_MS);
    workerPending.set(id, {
      resolve: (v: any) => { clearTimeout(timer); resolve(v); },
      reject: (e: any) => { clearTimeout(timer); reject(e); },
    });
    inferenceWorker.postMessage({ id, ...msg });
  });
}

// JS heap of THIS renderer (offscreen doc — Chrome-only API). It does NOT include
// the inference worker's WASM linear memory, but a climbing value still points at
// JS-side accumulation in the renderer (panel + offscreen share a process).
const heapMB = (): number | undefined => {
  try { const m = (performance as any).memory; return m ? Math.round(m.usedJSHeapSize / 1048576) : undefined; }
  catch { return undefined; }
};

const generateEmbeddings = async (texts: string[], kind?: 'query' | 'passage'): Promise<number[][]> => {
  if (!Array.isArray(texts)) throw new Error('Invalid texts payload');
  crumb('offscreen', 'embed start', {
    n: texts.length,
    chars: texts.reduce((a, t) => a + String(t ?? '').length, 0),
    heapMB: heapMB(),
  });
  const r = await callWorker<{ embeddings: number[][] }>({ type: 'embed', texts, kind });
  return r.embeddings;
};

const rerank = async (query: string, passages: string[]): Promise<number[]> => {
  if (typeof query !== 'string' || !Array.isArray(passages)) throw new Error('Invalid rerank payload');
  crumb('offscreen', 'rerank start', { n: passages.length });
  const r = await callWorker<{ scores: number[] }>({ type: 'rerank', query, passages });
  return r.scores;
};

interface NliResult {
  entailment: number;
  neutral: number;
  contradiction: number;
}

const classifyNli = async (pairs: { premise: string; claim: string }[]): Promise<NliResult[]> => {
  if (!Array.isArray(pairs)) throw new Error('Invalid NLI pairs payload');
  crumb('offscreen', 'nli start', { n: pairs.length });
  const r = await callWorker<{ results: NliResult[] }>({ type: 'nli', pairs });
  return r.results;
};

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Extract text from a PDF using code (pdf.js). For pages that yield little or
 * no text (scanned pages), render the page to a PNG data URL so the caller can
 * OCR it with a vision model — vision is only a fallback.
 */
async function parsePdf(base64: string, silent?: boolean): Promise<{ pages: string[]; imagePages: { index: number; dataUrl: string }[]; images: EmbeddedImage[] }> {
  return parsePdfData(base64ToUint8Array(base64), silent);
}

/**
 * Parse a PDF the sidepanel streamed into OPFS (shared same-origin storage).
 * No base64, no giant sendMessage payload — the bytes never cross a message
 * boundary, which is what let large books crash the renderer. Deletes the
 * OPFS temp file when done (success or failure).
 */
async function parsePdfOpfs(opfsName: string, silent?: boolean): Promise<{ pages: string[]; imagePages: { index: number; dataUrl: string }[]; images: EmbeddedImage[] }> {
  const root = await navigator.storage.getDirectory();
  let buf: ArrayBuffer;
  try {
    const fh = await root.getFileHandle(opfsName);
    const file = await fh.getFile();
    buf = await file.arrayBuffer();
  } finally {
    // Delete the OPFS temp entry immediately once bytes are buffered (or on read error)
    // so closing/recreating the offscreen doc mid-parse never orphans large PDFs.
    await root.removeEntry(opfsName).catch(() => {});
  }
  return await parsePdfData(new Uint8Array(buf), silent);
}

/**
 * Fetch a PDF URL and parse it — entirely inside the offscreen document so
 * multi-MB PDFs never travel through chrome.runtime.sendMessage (which has a
 * ~64 MB cap and OOMs the worker when base64-encoding large buffers). The
 * timeout scales with an initial HEAD size probe.
 */
// A research run auto-ingests PDFs from the open web — a huge one (whole
// proceedings, a scanned book) buffers entirely in memory here and, with pdf.js
// structures on top, can OOM the offscreen renderer. Cap it: skip oversize PDFs
// (the run continues with its other sources) rather than risk the whole process.
const PDF_HEAD_TIMEOUT_MS = 10_000;

async function parsePdfUrl(url: string, silent?: boolean): Promise<{ pages: string[]; imagePages: { index: number; dataUrl: string }[]; images: EmbeddedImage[]; bytes: number }> {
  if (typeof url !== 'string' || !url) throw new Error('Missing PDF URL');
  let sizeMb = 0;
  try {
    const head = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: AbortSignal.timeout(PDF_HEAD_TIMEOUT_MS),
    });
    const len = Number(head.headers.get('content-length') || 0);
    if (len > 0) sizeMb = len / (1024 * 1024);
  } catch { /* size probe optional */ }
  if (sizeMb > MAX_PDF_URL_MB) throw new Error(`PDF too large to parse safely (${Math.round(sizeMb)} MB)`);
  crumb('offscreen', 'pdf parse start', { url: url.slice(0, 120), sizeMb: Math.round(sizeMb) });
  // 30s floor + 3s per MB, capped at 5 min
  const timeoutMs = Math.min(300000, 30000 + Math.ceil(sizeMb) * 3000);
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`PDF fetch failed: HTTP ${res.status}`);
  // HEAD may lie / be absent — enforce the cap while streaming the GET body.
  const bytes = await readResponseBytesWithLimit(res, MAX_PDF_URL_BYTES);
  const parsed = await parsePdfData(bytes, silent);
  return { ...parsed, bytes: bytes.byteLength };
}

const MAX_PDF_PAGES = 800;

async function parsePdfData(data: Uint8Array, silent?: boolean): Promise<{ pages: string[]; imagePages: { index: number; dataUrl: string }[]; images: EmbeddedImage[] }> {
  // Per-page progress so a long parse is observably alive (not a dead
  // "parsing…"), and so a stall pinpoints where it hangs.
  const postProgress = (pg: number, totalPages: number) => {
    lastActivity = Date.now(); // a long parse is ACTIVITY — keep the idle watchdog off
    if (!silent) broadcastPdfProgress(pg, totalPages);
  };
  const pdf = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
  const pages: string[] = [];
  const imagePages: { index: number; dataUrl: string }[] = [];
  const images: EmbeddedImage[] = [];
  const seenImageHashes = new Set<string>();
  const pageLimit = Math.min(pdf.numPages, MAX_PDF_PAGES);
  const OPS = (pdfjsLib as any).OPS;

  postProgress(0, pageLimit);   // document opened — parse begins
  try {
    for (let p = 1; p <= pageLimit; p++) {
      const page = await pdf.getPage(p);
      try {
        pages.push(await processPdfPage(page, p, images, seenImageHashes, OPS));
      } finally {
        // CRITICAL for large PDFs: free each page's operator list / fonts as we
        // go. Also yield periodically so the offscreen event loop stays responsive.
        cleanupPdfPage(page);
        if (p % 10 === 0 || p === pageLimit) {
          postProgress(p, pageLimit);
          await new Promise(r => setTimeout(r, 0));
        }
      }
    }
    return { pages, imagePages, images };
  } finally {
    // Document-level cleanup (frees @font-face / shared resources pdf.js caches
    // across pages) BEFORE destroy — page.cleanup() alone leaves these behind.
    try { await (pdf as any).cleanup?.(); } catch { /* ignore */ }
    await pdf.destroy().catch(() => {});
  }
}

// Idle watchdog. Chrome NEVER reclaims the offscreen renderer on its own (a
// non-audio reason means unbounded lifetime), so once a run finishes the doc sits
// open holding its whole ~1-2 GB parse heap indefinitely — and the NEXT run
// inherits that hot renderer (the "stage 1 starts at 2.5 GB" crash). Closing the
// doc after a stretch of no messages frees the renderer; the next embed/parse
// rebuilds it fresh (ensureOffscreen re-checks hasDocument; model reloads from
// cache in a few seconds). 90 s so a genuine mid-run lull — e.g. a long LLM
// synthesis with no offscreen traffic — doesn't trip it.
//
// BUSY GUARD: a long PDF parse (8–25 min) holds the SW-side offscreen mutex,
// so no message arrives during it and `lastActivity` goes stale — closing the
// doc mid-parse kills the import the caller budgeted 25 min for. Never close
// while a handler is in flight; parse progress also refreshes `lastActivity`.
let lastActivity = Date.now();
let inFlight = 0;
let idleClosePending = false;
let hostedInBackgroundPage = false;
const IDLE_CLOSE_MS = 60_000;

/**
 * Called by `background-page.ts` on Firefox/Safari where offscreen workers run
 * inside `background.html` instead of a Chrome `chrome.offscreen` document.
 */
export function markHostedInBackgroundPage(): void {
  hostedInBackgroundPage = true;
}

setInterval(() => {
  if (hostedInBackgroundPage) return;
  if (inFlight > 0 || idleClosePending) return; // busy — closing now would kill in-flight work
  if (Date.now() - lastActivity >= IDLE_CLOSE_MS) {
    idleClosePending = true;
    try { crumb('offscreen', 'idle close — freeing renderer', {}); } catch { /* ignore */ }
    try {
      Promise.resolve(chrome.runtime.sendMessage({ action: 'CLOSE_OFFSCREEN_DOCUMENT' }))
        .then((res: any) => {
          if (res?.closed === false) lastActivity = Date.now();
        })
        .catch(() => {})
        .finally(() => { idleClosePending = false; });
    } catch {
      idleClosePending = false;
    }
  }
}, 30_000);

type WorkHandler = (request: Record<string, unknown>, sendResponse: (v?: any) => void) => void;

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function handleParseHtmlRequest(request: Record<string, unknown>, sendResponse: (v?: any) => void): void {
  const rawHtml = request.html;
  const url = request.url;
  if (typeof rawHtml !== 'string' || typeof url !== 'string') {
    throw new Error('Invalid HTML parse payload');
  }
  crumb('offscreen', 'parse html', { url: url.slice(0, 70) });
  // Cheap string-only pre-processing stays on the main thread; the heap-heavy DOM
  // build (DOMParser + Readability + Turndown) runs in the parse WORKER isolate so
  // it can't grow this main isolate toward its V8-cap OOM. Fall back to an inline
  // parse only if the worker errors/times out, so a hiccup never drops a source.
  const html = prestripHtml(rawHtml);
  callParseWorker<{ title: string; markdown: string; wordCount: number }>(html, url)
    .then(res => { maybeRecycleParseWorker(); sendResponse({ ok: true, ...res }); })
    .catch((err) => {
      crumb('offscreen', 'parse worker failed → cheap extract', {
        url: url.slice(0, 70),
        err: String(err?.message || err).slice(0, 140),
      });
      sendResponse({ ok: true, ...cheapHtmlToText(html, url) });
    });
}

function handleRecycleInferenceWorker(sendResponse: (v?: any) => void): void {
  const beforeMB = heapMB();
  rejectAllPending(workerPending, 'worker recycled for memory');
  try { inferenceWorker.terminate(); } catch { /* already gone */ }
  spawnInferenceWorker();
  crumb('offscreen', 'worker recycled', { beforeMB });
  sendResponse({ ok: true });
}

const OFFSCREEN_WORK_HANDLERS: Record<string, WorkHandler> = {
  OFFSCREEN_PARSE_PDF: (request, sendResponse) => {
    const base64 = typeof request.base64 === 'string' ? request.base64 : '';
    crumb('offscreen', 'pdf parse (base64) start', { base64Mb: Math.round(base64.length / 1.33 / 1024 / 1024) });
    parsePdf(request.base64 as string, !!request.silent)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(err => sendResponse({ ok: false, error: errMessage(err) }));
  },
  OFFSCREEN_PARSE_PDF_URL: (request, sendResponse) => {
    parsePdfUrl(request.url as string, !!request.silent)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(err => sendResponse({ ok: false, error: errMessage(err) }));
  },
  OFFSCREEN_PARSE_PDF_OPFS: (request, sendResponse) => {
    if (typeof request.opfsName !== 'string' || !request.opfsName) {
      throw new Error('Invalid OPFS PDF payload');
    }
    parsePdfOpfs(request.opfsName, !!request.silent)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(err => sendResponse({ ok: false, error: errMessage(err) }));
  },
  OFFSCREEN_PARSE_HTML: handleParseHtmlRequest,
  OFFSCREEN_GET_EMBEDDINGS: (request, sendResponse) => {
    generateEmbeddings(request.texts as string[], request.kind as 'query' | 'passage' | undefined)
      .then(embeddings => sendResponse({ ok: true, embeddings }))
      .catch(err => sendResponse({ ok: false, error: errMessage(err) }));
  },
  OFFSCREEN_RERANK: (request, sendResponse) => {
    rerank(request.query as string, request.passages as string[])
      .then(scores => sendResponse({ ok: true, scores }))
      .catch(err => sendResponse({ ok: false, error: errMessage(err) }));
  },
  OFFSCREEN_NLI: (request, sendResponse) => {
    classifyNli(request.pairs as { premise: string; claim: string }[])
      .then(results => sendResponse({ ok: true, results }))
      .catch(err => sendResponse({ ok: false, error: errMessage(err) }));
  },
  SET_INFERENCE_DEVICE: (request, sendResponse) => {
    workerDevice = request.device === 'webgpu' ? 'webgpu' : 'wasm';
    inferenceWorker.postMessage({ type: 'set_device', device: workerDevice });
    sendResponse({ ok: true });
  },
  OFFSCREEN_RECYCLE_WORKER: (_request, sendResponse) => handleRecycleInferenceWorker(sendResponse),
};

function handleOffscreenAction(
  request: Record<string, unknown>,
  rawSendResponse: (v?: any) => void
): boolean {
  const action = typeof request?.action === 'string' ? request.action : '';
  // Health/heap probes must NOT reset lastActivity, otherwise periodic pings
  // defeat the 60s idle-close watchdog.
  if (action === 'OFFSCREEN_HEALTH_CHECK') {
    rawSendResponse({ ok: true, status: 'healthy' });
    return true;
  }
  if (action === 'OFFSCREEN_GET_HEAP') {
    rawSendResponse({ ok: true, heapMB: heapMB() });
    return true;
  }
  const handler = OFFSCREEN_WORK_HANDLERS[action];
  if (!handler) return false;

  lastActivity = Date.now();
  inFlight++;
  let responded = false;
  const sendResponse = (v?: any) => {
    if (!responded) { responded = true; inFlight--; }
    rawSendResponse(v);
  };
  try {
    handler(request, sendResponse);
    return true;
  } catch (err) {
    sendResponse({ ok: false, error: errMessage(err) });
    return true;
  }
}

/**
 * In-process dispatch entry point for Firefox/Safari `background.html` pages
 * where `background` and `offscreen` share one extension page context.
 */
export function dispatchOffscreenMessage(request: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const handled = handleOffscreenAction(request, (res) => resolve(res));
    if (!handled) {
      reject(new Error(`Unknown offscreen action: ${String(request?.action || 'none')}`));
    }
  });
}

chrome.runtime.onMessage.addListener((request, sender, rawSendResponse) => {
  if (!isExtensionOriginSender(sender, chrome.runtime?.id || '')) {
    return false;
  }
  return handleOffscreenAction((request || {}) as Record<string, unknown>, rawSendResponse);
});

// Model preload now happens inside the inference worker (see its `init`
// handler), fired by the postMessage above on document creation.
