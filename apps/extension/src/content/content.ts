import { Readability } from '@mozilla/readability';
import { salvageSpecs, readJsonLdBlocks } from '../lib/spec-salvage';
import { demoteRunawayHeadings, sanitizeCaptureDom } from '../lib/extraction-quality';
import {
  applyCoverageFallback,
  countWords,
  createTurndownService,
  normalizeExtractedMarkdown,
  resolveExtractedTitle,
} from '../lib/html-extract';
import { resolveAbsUrl, tryScrapeAdoBuildLogs, tryScrapeLogPage } from './ado-logs';
import { getSafeFavicon } from './content-favicon';
import { tryScrapeYouTubePage } from './youtube-transcript';
import { appendPageExtras } from './page-extras';

// ─────────────────────────────────────────────
// Enhanced Content Script — AI Research Assistant
// ─────────────────────────────────────────────

chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'SCRAPE_PAGE') {
    scrapePage().then(result => {
      // Flag a PDF-viewer page so the worker can capture the actual PDF (e.g.
      // ACM /doi/epdf/…) instead of the useless viewer HTML.
      sendResponse({ ...result, pdfUrl: looksLikePdfViewer() ? (findPdfUrl() || window.location.href) : undefined });
    }).catch(_err => {
      sendResponse({
        title: document.title || 'Untitled',
        url: window.location.href,
        favicon: getFavicon(),
        markdown: document.body?.innerText || '',
        wordCount: 0,
        pdfUrl: looksLikePdfViewer() ? (findPdfUrl() || window.location.href) : undefined
      });
    });
    return true; // Keep the message channel open for the async response
  }
  if (request.action === 'EXTRACT_PDF') {
    // Fetch the PDF FROM THE PAGE so it carries the user's session cookies —
    // paywalled PDFs the user can view are then fetchable. Bytes come back as
    // base64 (OPFS is origin-scoped, so we can't hand the extension a file).
    extractPdf(request.url as string | undefined)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  return false;
});

/** Best-effort absolute PDF URL for the current page (generic, no per-site map). */
function findPdfUrl(): string | null {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="citation_pdf_url"]');
  if (meta?.content) return resolveAbsUrl(meta.content);

  const embed = document.querySelector<HTMLEmbedElement>('embed[type="application/pdf"]');
  if (embed?.getAttribute('src')) return resolveAbsUrl(embed.getAttribute('src'));

  const obj = document.querySelector<HTMLObjectElement>('object[type="application/pdf"]');
  if (obj?.getAttribute('data')) return resolveAbsUrl(obj.getAttribute('data'));

  const iframeSrc = Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe[src]'))
    .map(f => f.getAttribute('src') || '')
    .find(s => /\.pdf(\?|$)|\/pdf\//i.test(s));
  if (iframeSrc) return resolveAbsUrl(iframeSrc);

  if (/\/epdf\//i.test(location.href)) return location.href.replace(/\/epdf\//i, '/pdf/');
  return null;
}

/** Does the page look like a PDF VIEWER (vs. an abstract page that merely links a PDF)? */
function looksLikePdfViewer(): boolean {
  return !!document.querySelector('embed[type="application/pdf"], object[type="application/pdf"]')
    || /\/epdf\//i.test(location.href)
    || document.contentType === 'application/pdf';
}

function bufToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}

const MAX_PDF_BYTES = 25 * 1024 * 1024;

function pdfTooLargeError(bytes: number): string {
  return `PDF too large to capture inline (${Math.round(bytes / 1024 / 1024)} MB) — use Import PDF`;
}

async function fetchPdfResponse(url: string): Promise<{ ok: true; res: Response } | { ok: false; error: string }> {
  try {
    const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/pdf,*/*' } });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_PDF_BYTES) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      return { ok: false, error: pdfTooLargeError(len) };
    }
    return { ok: true, res };
  } catch (e: any) {
    return { ok: false, error: `fetch failed: ${e?.message || e}` };
  }
}

function validatePdfBuffer(buf: ArrayBuffer, contentType: string): string | null {
  const head = String.fromCharCode(...new Uint8Array(buf.slice(0, 5)));
  if (!contentType.includes('application/pdf') && !head.startsWith('%PDF')) {
    return `not a PDF (got ${contentType || 'unknown type'} — likely a login/paywall page)`;
  }
  if (buf.byteLength > MAX_PDF_BYTES) {
    return pdfTooLargeError(buf.byteLength);
  }
  return null;
}

async function extractPdf(preferred?: string): Promise<Record<string, unknown>> {
  const url = preferred || findPdfUrl();
  if (!url) return { ok: false, error: 'no PDF found on this page' };

  const fetched = await fetchPdfResponse(url);
  if (!fetched.ok) return fetched;

  const contentType = fetched.res.headers.get('content-type') || '';
  const buf = await fetched.res.arrayBuffer();
  const validationError = validatePdfBuffer(buf, contentType);
  if (validationError) return { ok: false, error: validationError };

  return { ok: true, base64: bufToBase64(buf), url, title: document.title };
}

function getFavicon(): string {
  return getSafeFavicon(document, window.location.href);
}

interface ScrapedPage {
  title: string;
  url: string;
  favicon: string;
  markdown: string;
  wordCount: number;
  kind?: 'web' | 'youtube';
  author?: string;
}

function scrapeStandardPage(url: string, favicon: string, fallbackTitle: string): ScrapedPage {
  const documentClone = document.cloneNode(true) as Document;
  const jsonLdBlocks = readJsonLdBlocks(documentClone);

  const elementsToRemove = documentClone.querySelectorAll('script, noscript, style, link[rel="stylesheet"]');
  elementsToRemove.forEach(el => el.parentNode?.removeChild(el));
  sanitizeCaptureDom(documentClone);

  // Snapshot sanitized DOM and HTML before Readability.parse() mutates/detaches nodes.
  const salvageClone = documentClone.cloneNode(true) as Document;
  const fallbackBodyHtml = documentClone.body?.innerHTML ?? '';

  const article = new Readability(documentClone, { keepClasses: true }).parse();
  const htmlContent = (article && article.content) ? article.content : fallbackBodyHtml;
  let title = (article && article.title) ? article.title : fallbackTitle;

  const turndownService = createTurndownService();
  let markdown = normalizeExtractedMarkdown(turndownService.turndown(htmlContent));

  const pageText = (document.body?.innerText || '').trim();
  if (pageText.length > markdown.length) {
    markdown = applyCoverageFallback(markdown, pageText, () => turndownService.turndown(fallbackBodyHtml));
  }

  markdown += salvageSpecs(salvageClone, jsonLdBlocks, { existingMarkdown: markdown });
  markdown = appendPageExtras(markdown, url);
  markdown = demoteRunawayHeadings(markdown);
  title = resolveExtractedTitle(title, markdown, url);

  return {
    title,
    url,
    favicon,
    markdown,
    wordCount: countWords(markdown),
    kind: 'web' as const,
    author: (article as any)?.byline || undefined,
  };
}

async function scrapePage(): Promise<ScrapedPage> {
  const url = window.location.href;
  const favicon = getFavicon();
  const title = document.title || 'Untitled';

  const adoLogs = await tryScrapeAdoBuildLogs(title);
  if (adoLogs) return { title, url, favicon, ...adoLogs };

  const ytPage = await tryScrapeYouTubePage(title);
  if (ytPage) return { url, favicon, ...ytPage };

  const logPage = await tryScrapeLogPage();
  if (logPage) return { title, url, favicon, ...logPage };

  return scrapeStandardPage(url, favicon, title);
}

// ─────────────────────────────────────────────
// Keyboard Shortcuts Listener for Sidepanel & Capture
// ─────────────────────────────────────────────
window.addEventListener('keydown', (e) => {
  const code = e.code;
  if (code !== 'KeyM' && code !== 'KeyC') return;

  const activeEl = document.activeElement;
  const isTyping = activeEl && (
    activeEl.tagName === 'INPUT' ||
    activeEl.tagName === 'TEXTAREA' ||
    activeEl.tagName === 'SELECT' ||
    activeEl.hasAttribute('contenteditable') ||
    (activeEl as HTMLElement).isContentEditable
  );
  if (isTyping) return;

  // Toggle Sidepanel: Alt + M (Option + M on Mac)
  if (code === 'KeyM' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({ action: 'toggle_sidepanel' }).catch(() => {});
  }

  // Instant Capture: Alt + C (Option + C on Mac)
  if (code === 'KeyC' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({ action: 'capture_current_page_via_hotkey' }).catch(() => {});
  }
}, true);

// ─────────────────────────────────────────────
// On-Page Toast Notification System
// ─────────────────────────────────────────────
chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'SHOW_ONPAGE_TOAST') {
    showOnPageToast(request.message, request.isError);
    sendResponse({ success: true });
    return false;
  }
  return false;
});

function getOrCreateToastContainer(): HTMLElement | null {
  let container = document.getElementById('magpie-toast-container');
  if (container) return container;

  const mountTarget = document.body || document.documentElement;
  if (!mountTarget) return null;

  container = document.createElement('div');
  container.id = 'magpie-toast-container';
  container.style.position = 'fixed';
  container.style.bottom = '24px';
  container.style.right = '24px';
  container.style.zIndex = '2147483647';
  container.style.display = 'flex';
  container.style.flexDirection = 'column';
  container.style.gap = '8px';
  container.style.pointerEvents = 'none';
  mountTarget.appendChild(container);
  return container;
}

function createToastElement(message: string, isError: boolean): HTMLDivElement {
  const toast = document.createElement('div');
  toast.style.display = 'flex';
  toast.style.alignItems = 'center';
  toast.style.gap = '10px';
  toast.style.padding = '10px 14px';
  toast.style.borderRadius = '10px';
  toast.style.backgroundColor = isError ? 'rgba(220, 38, 38, 0.95)' : 'rgba(15, 23, 42, 0.95)';
  toast.style.color = '#ffffff';
  toast.style.fontSize = '12px';
  toast.style.fontWeight = '600';
  toast.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  toast.style.boxShadow = '0 10px 15px -3px rgba(0, 0, 0, 0.15), 0 4px 6px -4px rgba(0, 0, 0, 0.15)';
  toast.style.border = '1px solid rgba(255, 255, 255, 0.1)';
  toast.style.transition = 'all 0.3s cubic-bezier(0.16, 1, 0.3, 1)';
  toast.style.transform = 'translateY(20px)';
  toast.style.opacity = '0';

  const symbol = document.createElement('span');
  symbol.textContent = isError ? '✕' : '✓';
  symbol.style.display = 'inline-flex';
  symbol.style.alignItems = 'center';
  symbol.style.justifyContent = 'center';
  symbol.style.width = '16px';
  symbol.style.height = '16px';
  symbol.style.borderRadius = '50%';
  symbol.style.backgroundColor = isError ? 'rgba(255, 255, 255, 0.2)' : 'rgba(16, 185, 129, 0.2)';
  symbol.style.color = isError ? '#ffffff' : '#10b981';
  symbol.style.fontSize = '9px';
  toast.appendChild(symbol);

  const textNode = document.createElement('span');
  textNode.textContent = message;
  toast.appendChild(textNode);
  return toast;
}

function showOnPageToast(message: string, isError = false) {
  const container = getOrCreateToastContainer();
  if (!container) return;
  const toast = createToastElement(message, isError);
  container.appendChild(toast);

  requestAnimationFrame(() => {
    toast.style.transform = 'translateY(0)';
    toast.style.opacity = '1';
  });

  setTimeout(() => {
    toast.style.transform = 'translateY(-20px)';
    toast.style.opacity = '0';
    setTimeout(() => {
      toast.remove();
      if (container && container.childNodes.length === 0) {
        container.remove();
      }
    }, 300);
  }, 3000);
}
