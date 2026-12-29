// ─────────────────────────────────────────────
// Ephemeral Page Context & Content-Script Scraping
// ─────────────────────────────────────────────
// Nothing here touches IndexedDB or the vector store: the page text only
// exists inside the single chat request. Cached briefly so multi-turn chat
// about one page (especially a PDF) doesn't re-scrape per message.

import { pdfUrlToBody } from '../../lib/pdf-parser';
import { fetchViaJina, imageToText, urlIsPdf } from './media-utils';

/** Shared full-page capture used by the sidepanel button and the context menu. */
export interface ScrapedPage {
  title: string;
  url: string;
  favicon: string;
  markdown: string;
  wordCount: number;
  kind?: string;
  author?: string;
  /** Set when the page is a PDF viewer (e.g. ACM /doi/epdf/…) — capture the PDF. */
  pdfUrl?: string;
}

export interface PageContext {
  title: string;
  url: string;
  markdown: string;
}

interface PageChunkEmb {
  text: string;
  position: number;
  embedding: number[] | null;
}

export interface PageContextCacheEntry {
  ctx: PageContext;
  ts: number;
  tabTitle?: string;
  chunks?: PageChunkEmb[];
}

export const pageContextCache = new Map<string, PageContextCacheEntry>();
export const PAGE_CONTEXT_TTL_MS = 2 * 60 * 1000;
export const PAGE_CONTEXT_CACHE_MAX = 50;

export function setPageContextCache(url: string, entry: PageContextCacheEntry): void {
  const now = Date.now();
  pageContextCache.delete(url);
  for (const [key, cached] of pageContextCache) {
    if (now - cached.ts >= PAGE_CONTEXT_TTL_MS) pageContextCache.delete(key);
  }
  while (pageContextCache.size >= PAGE_CONTEXT_CACHE_MAX) {
    const oldestKey = pageContextCache.keys().next().value;
    if (oldestKey === undefined) break;
    pageContextCache.delete(oldestKey);
  }
  pageContextCache.set(url, entry);
}

/** Scrape a tab via the content script (injecting it if missing). For
 *  YouTube watch pages this returns the transcript, not the page DOM. */
export async function scrapeTabViaContentScript(tab: chrome.tabs.Tab): Promise<ScrapedPage | null> {
  const send = () => new Promise<ScrapedPage>((resolve, reject) => {
    chrome.tabs.sendMessage(tab.id!, { action: 'SCRAPE_PAGE' }, (response) => {
      if (chrome.runtime.lastError) reject(chrome.runtime.lastError);
      else resolve(response);
    });
  });

  try {
    return await send();
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id! }, files: ['content.js'] });
      return await send();
    } catch {
      return null;
    }
  }
}

function getFreshCachedPageContext(url: string, tabTitle?: string): PageContext | null {
  const cached = pageContextCache.get(url);
  if (!cached) return null;
  if (Date.now() - cached.ts >= PAGE_CONTEXT_TTL_MS) {
    pageContextCache.delete(url);
    return null;
  }
  const expectedTitle = cached.tabTitle !== undefined ? cached.tabTitle : cached.ctx.title;
  if (tabTitle && expectedTitle && tabTitle !== expectedTitle) return null;
  return cached.ctx;
}

async function tryLocalPdfContext(url: string, title: string): Promise<PageContext | null> {
  try {
    const body = await pdfUrlToBody(url, imageToText);
    if (body.replace(/## Page \d+/g, '').trim().length >= 50) {
      return { title, url, markdown: body };
    }
  } catch (e) {
    console.warn('Page-context PDF parse failed', e);
  }
  return null;
}

async function tryJinaPdfContext(url: string, title: string): Promise<PageContext | null> {
  try {
    const md = await fetchViaJina(url);
    if (md.trim().length >= 50) {
      return { title, url, markdown: md };
    }
  } catch { /* no page context available */ }
  return null;
}

async function resolvePdfPageContext(url: string, title: string): Promise<PageContext | null> {
  const local = await tryLocalPdfContext(url, title);
  return local ?? tryJinaPdfContext(url, title);
}

async function resolveScrapedTabContext(
  tab: chrome.tabs.Tab
): Promise<{ ctx: PageContext | null; triedPdfUrl: string | null }> {
  const scraped = await scrapeTabViaContentScript(tab);
  let ctx: PageContext | null = null;
  let triedPdfUrl: string | null = null;

  if (scraped?.pdfUrl && /^https?:/.test(scraped.pdfUrl)) {
    triedPdfUrl = scraped.pdfUrl;
    ctx = await resolvePdfPageContext(scraped.pdfUrl, scraped.title || tab.title || tab.url!);
  }
  if (!ctx && scraped?.markdown) {
    ctx = { title: scraped.title, url: tab.url!, markdown: scraped.markdown };
  }
  return { ctx, triedPdfUrl };
}

export async function getPageContext(): Promise<PageContext | null> {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  if (!tab?.id || !tab.url || !/^https?:/.test(tab.url)) return null;

  const cached = getFreshCachedPageContext(tab.url, tab.title);
  if (cached) return cached;

  let ctx: PageContext | null = null;
  let triedPdfUrl: string | null = null;
  const looksPdf = /\.pdf($|[?#])/i.test(tab.url);

  if (!looksPdf) {
    ({ ctx, triedPdfUrl } = await resolveScrapedTabContext(tab));
  }

  if (!ctx && triedPdfUrl !== tab.url && (looksPdf || await urlIsPdf(tab.url))) {
    ctx = await resolvePdfPageContext(tab.url, tab.title || tab.url);
  }

  if (ctx) setPageContextCache(tab.url, { ctx, ts: Date.now(), tabTitle: tab.title });
  return ctx;
}
