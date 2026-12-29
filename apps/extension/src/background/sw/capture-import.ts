// ─────────────────────────────────────────────
// Page Capture, Link Follow, PDF & Local File Imports
// ─────────────────────────────────────────────

import {
  saveDocument, getDocument, linkDocumentToProject, embedChunksForDoc
} from '../../lib/db';
import { chunkDocument, makeDocShortId } from '../../lib/chunker';
import { buildFrontmatter, hasFrontmatter } from '../../lib/frontmatter';
import {
  addChunksToVectorStore, invalidateDocInVectorStore, resetSessionIndex, resetLibraryIndex
} from '../../lib/vector-store';
import {
  pdfUrlToBody, pdfOpfsToBody, pdfBase64ToBody,
  ensureOffscreen as ensureOffscreenDoc,
  type EmbeddedImage
} from '../../lib/pdf-parser';
import { scrapeUrl } from '../deep-researcher';
import { notifyImportProgress, notifySidepanelSync, flashBadge } from './state';
import { fetchViaJina, imageToText, resolveLinkTarget, urlIsPdf } from './media-utils';
import { scrapeTabViaContentScript, type ScrapedPage } from './page-context';
import { handleSyncToDrive } from './drive-sync';
import { synthesizeYouTubeCapture } from './youtube-synthesis';
import {
  pdfTitleFromUrl, stripPdfPageHeaders, derivePdfTabTitle,
  persistDocImages, removeOpfsEntry, parseImageOcrOutput
} from './capture-import-helpers';

interface FetchedLinkPage {
  title: string;
  url: string;
  markdown: string;
  wordCount: number;
  isPdf: boolean;
}

const linkPreviewCache = new Map<string, { page: FetchedLinkPage; ts: number }>();
const LINK_PREVIEW_TTL_MS = 5 * 60 * 1000;

function getCachedLinkPreview(url: string): FetchedLinkPage | null {
  const cached = linkPreviewCache.get(url);
  if (cached && Date.now() - cached.ts < LINK_PREVIEW_TTL_MS) return cached.page;
  return null;
}

function storeLinkPreview(url: string, page: FetchedLinkPage): void {
  if (linkPreviewCache.size >= 20) {
    const oldest = linkPreviewCache.keys().next().value;
    if (oldest) linkPreviewCache.delete(oldest);
  }
  linkPreviewCache.set(url, { page, ts: Date.now() });
}

async function fetchPdfLinkPage(url: string): Promise<FetchedLinkPage> {
  const markdown = await pdfUrlToBody(url);
  const title = pdfTitleFromUrl(url, url);
  const wordCount = markdown.split(/\s+/).filter(Boolean).length;
  return { title, url, markdown, wordCount, isPdf: true };
}

async function fetchWebLinkPage(url: string): Promise<FetchedLinkPage> {
  const scraped = await scrapeUrl(url);
  if (!scraped?.markdown) {
    throw new Error('Could not extract readable content from that link (blocked or empty page).');
  }
  return { title: scraped.title || url, url, markdown: scraped.markdown, wordCount: scraped.wordCount, isPdf: false };
}

export async function fetchLinkPage(rawUrl: string): Promise<FetchedLinkPage> {
  const url = (rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('Only http/https links can be previewed.');

  const cached = getCachedLinkPreview(url);
  if (cached) return cached;

  const isPdf = /\.pdf($|\?)/i.test(url) || await urlIsPdf(url).catch(() => false);
  const page = isPdf ? await fetchPdfLinkPage(url) : await fetchWebLinkPage(url);
  storeLinkPreview(url, page);
  return page;
}

export async function handleFetchUrlPreview(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const page = await fetchLinkPage(request.url as string);
  return { title: page.title, url: page.url, markdown: page.markdown, wordCount: page.wordCount };
}

export async function handleCaptureUrl(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const page = await fetchLinkPage(request.url as string);
  const linkTarget = await resolveLinkTarget((request.projectId as string) || null);
  const now = new Date().toISOString();
  const fullMarkdown = buildFrontmatter({
    title: page.title,
    type: page.isPdf ? 'pdf' : 'web-capture',
    source: page.url,
    captured: now,
    wordCount: page.wordCount,
    tags: ['link-follow']
  }) + page.markdown;

  const docShortId = makeDocShortId(crypto.randomUUID?.() ?? `${Date.now()}`);
  const chunks = chunkDocument({ docShortId, content: fullMarkdown });
  const { id: docId, chunks: savedChunks, isDuplicate } = await saveDocument({
    title: page.title,
    url: page.url,
    content: fullMarkdown,
    capturedAt: now,
    favicon: '',
    wordCount: page.wordCount,
    syncedToDrive: false
  }, chunks, { deferEmbed: true });

  if (linkTarget) {
    await linkDocumentToProject(linkTarget, docId);
    if (!isDuplicate) await addChunksToVectorStore(linkTarget, savedChunks);
  }
  if (!isDuplicate) {
    void embedChunksForDoc(docId).then(() => {
      if (linkTarget) invalidateDocInVectorStore(linkTarget, docId);
    }).catch(() => {});
  }

  return { docId, title: page.title, chunkCount: chunks.length, linkedTo: linkTarget, isDuplicate: !!isDuplicate };
}

export async function handleCapture(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const explicitProjectId = (request.projectId as string) || null;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  if (!tab?.id || !tab.url) throw new Error('No active tab found.');
  return captureTab(tab, explicitProjectId);
}

async function runBackgroundEmbed(
  docId: string,
  linkTarget: string | null,
  resetBeforeAdd = false
): Promise<void> {
  try {
    const embedded = await embedChunksForDoc(docId);
    if (embedded.length) {
      invalidateDocInVectorStore('__library__', docId);
      if (linkTarget) {
        if (resetBeforeAdd) resetSessionIndex(linkTarget);
        else invalidateDocInVectorStore(linkTarget, docId);
        await addChunksToVectorStore(linkTarget, embedded);
      }
    }
  } catch (e) {
    console.warn('[capture] background embed failed (doc still lexically searchable):', e);
  }
}

async function runYouTubePostCapture(
  docId: string,
  linkTarget: string | null,
  scraped: ScrapedPage
): Promise<void> {
  try {
    await synthesizeYouTubeCapture({
      docId,
      linkTarget,
      title: scraped.title,
      author: scraped.author || '',
      url: scraped.url,
      rawMarkdown: scraped.markdown
    });
  } catch (e) {
    console.warn('[capture] YouTube synthesis failed, falling back to raw embed:', e);
  }
  const updated = await getDocument(docId).catch(() => undefined);
  if (updated?.content?.includes('## Overview & Synthesized Notes')) {
    if (linkTarget) resetSessionIndex(linkTarget);
    resetLibraryIndex();
    return;
  }
  await runBackgroundEmbed(docId, linkTarget, true);
}

async function saveCapturedWebPage(
  tab: chrome.tabs.Tab,
  scraped: ScrapedPage,
  linkTarget: string | null
): Promise<Record<string, unknown>> {
  const now = new Date().toISOString();
  const wordCount = scraped.wordCount || scraped.markdown.split(/\s+/).length;
  const fullMarkdown = buildFrontmatter({
    title: scraped.title,
    type: scraped.kind === 'youtube' ? 'youtube' : 'web-capture',
    source: scraped.url,
    author: scraped.author,
    captured: now,
    wordCount
  }) + scraped.markdown;

  const docShortId = makeDocShortId(crypto.randomUUID?.() ?? `${Date.now()}`);
  const chunks = chunkDocument({ docShortId, content: fullMarkdown });
  const { id: docId, isDuplicate } = await saveDocument({
    title: scraped.title,
    url: scraped.url,
    content: fullMarkdown,
    capturedAt: now,
    favicon: scraped.favicon || tab.favIconUrl || '',
    wordCount,
    syncedToDrive: false
  }, chunks, { deferEmbed: true });

  if (linkTarget) await linkDocumentToProject(linkTarget, docId);

  if (!isDuplicate) {
    if (scraped.kind === 'youtube') {
      void runYouTubePostCapture(docId, linkTarget, scraped);
    } else {
      void runBackgroundEmbed(docId, linkTarget);
    }
    handleSyncToDrive().catch(() => {});
  }

  return { docId, title: scraped.title, chunkCount: chunks.length, linkedTo: linkTarget, isDuplicate: !!isDuplicate };
}

export async function captureTab(tab: chrome.tabs.Tab, explicitProjectId: string | null): Promise<Record<string, unknown>> {
  if (!tab.id || !tab.url) throw new Error('No tab to capture.');
  if (!tab.url.startsWith('http://') && !tab.url.startsWith('https://')) {
    throw new Error('Can only capture http/https pages.');
  }

  const linkTarget = await resolveLinkTarget(explicitProjectId);
  if (/\.pdf($|\?)/i.test(tab.url)) return capturePdfUrl(linkTarget, tab);

  const scraped = await scrapeTabViaContentScript(tab);
  if (scraped?.pdfUrl) {
    const captured = await captureEmbeddedPdf(linkTarget, tab, scraped.pdfUrl, scraped.title).catch((e) => {
      console.warn('[capture] embedded PDF capture failed, falling back to page scrape:', e);
      return null;
    });
    if (captured) return captured;
  }

  if (!scraped?.markdown) {
    if (await urlIsPdf(tab.url)) return capturePdfUrl(linkTarget, tab);
    throw new Error('Could not extract content from this page.');
  }

  return saveCapturedWebPage(tab, scraped, linkTarget);
}

function sendExtractPdfMessage(tabId: number, url: string): Promise<any> {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, { action: 'EXTRACT_PDF', url }, (r) => {
      resolve(chrome.runtime.lastError ? { ok: false, error: chrome.runtime.lastError.message } : r);
    });
  });
}

async function tryInTabPdfParse(tabId: number, url: string, pdfImages: EmbeddedImage[]): Promise<string | null> {
  try {
    const ex = await sendExtractPdfMessage(tabId, url);
    if (!ex?.ok || !ex.base64) return null;
    pdfImages.length = 0;
    return await pdfBase64ToBody(ex.base64 as string, imageToText, false, pdfImages);
  } catch (e) {
    console.warn('[capture] in-tab PDF fetch failed', e);
    return null;
  }
}

async function fetchPdfBodyViaJina(url: string, pdfImages: EmbeddedImage[]): Promise<string> {
  const md = await fetchViaJina(url);
  if (!md || md.trim().length < 50) {
    throw new Error(
      'Could not read this PDF. Either the site asked for verification before serving it — ' +
      'open the PDF in a tab, let the check pass, then capture — or it is a scanned image, ' +
      'in which case use Import PDF.'
    );
  }
  pdfImages.length = 0;
  return md;
}

async function capturePdfUrl(projectId: string | null, tab: chrome.tabs.Tab): Promise<Record<string, unknown>> {
  const url = tab.url!;
  const pdfImages: EmbeddedImage[] = [];
  let body = '';

  try {
    body = await pdfUrlToBody(url, imageToText, false, pdfImages);
  } catch (e) {
    console.warn('Local PDF parse failed, trying the tab, then Jina Reader', e);
  }

  if (stripPdfPageHeaders(body).length < 50 && tab.id) {
    const inTabBody = await tryInTabPdfParse(tab.id, url, pdfImages);
    if (inTabBody !== null) body = inTabBody;
  }

  if (stripPdfPageHeaders(body).length < 50) {
    body = await fetchPdfBodyViaJina(url, pdfImages);
  }

  const title = derivePdfTabTitle(tab, url);
  return savePdfDocument(projectId, url, title, tab.favIconUrl || '', body, pdfImages);
}

async function savePdfDocument(
  projectId: string | null,
  url: string,
  title: string,
  favicon: string,
  body: string,
  images?: EmbeddedImage[],
): Promise<Record<string, unknown>> {
  const now = new Date().toISOString();
  const wordCount = body.split(/\s+/).filter(Boolean).length;
  const fullMarkdown = buildFrontmatter({ title, type: 'pdf', source: url, captured: now, wordCount }) + body;
  const tempId = crypto.randomUUID?.() ?? `${Date.now()}`;
  const chunks = chunkDocument({ docShortId: makeDocShortId(tempId), content: fullMarkdown });
  const { id: docId, chunks: savedChunks } = await saveDocument({
    title, url, content: fullMarkdown, capturedAt: now, favicon, wordCount, syncedToDrive: false,
  }, chunks);
  await persistDocImages(docId, images);
  if (projectId) {
    await linkDocumentToProject(projectId, docId);
    await addChunksToVectorStore(projectId, savedChunks);
  }
  return { docId, title, chunkCount: chunks.length, linkedTo: projectId };
}

async function captureEmbeddedPdf(
  projectId: string | null,
  tab: chrome.tabs.Tab,
  pdfUrl: string,
  fallbackTitle: string,
): Promise<Record<string, unknown> | null> {
  if (!tab.id) return null;
  const ex = await sendExtractPdfMessage(tab.id, pdfUrl);
  if (!ex?.ok || !ex.base64) {
    console.warn('[capture] EXTRACT_PDF:', ex?.error || 'no bytes');
    return null;
  }
  const pdfImages: EmbeddedImage[] = [];
  const body = await pdfBase64ToBody(ex.base64 as string, imageToText, false, pdfImages);
  if (stripPdfPageHeaders(body).length < 50) {
    throw new Error('captured PDF had no extractable text (scanned — try Import PDF)');
  }
  const title = ((ex.title as string) || fallbackTitle || (ex.url as string) || pdfUrl).replace(/\.pdf$/i, '').trim();
  return savePdfDocument(projectId, (ex.url as string) || pdfUrl, title, tab.favIconUrl || '', body, pdfImages);
}

async function saveProcessedDoc(
  projectId: string,
  title: string,
  content: string,
  images?: EmbeddedImage[]
): Promise<string> {
  const tempId = crypto.randomUUID?.() ?? `${Date.now()}`;
  const chunks = chunkDocument({ docShortId: makeDocShortId(tempId), content });
  const { id: docId, chunks: savedChunks } = await saveDocument({
    title,
    url: '',
    content,
    capturedAt: new Date().toISOString(),
    favicon: '',
    wordCount: content.split(/\s+/).filter(Boolean).length,
    syncedToDrive: false
  }, chunks);
  await persistDocImages(docId, images);
  await linkDocumentToProject(projectId, docId);
  await addChunksToVectorStore(projectId, savedChunks);
  return docId;
}

async function importSingleLocalMd(projectId: string, file: { name: string; content: string }): Promise<void> {
  const title = file.name.replace(/\.(md|markdown)$/i, '');
  const docShortId = makeDocShortId(crypto.randomUUID?.() ?? `${Date.now()}`);
  const hasFm = hasFrontmatter(file.content);
  const extracted: Array<{ imgId: string; dataUrl: string }> = [];
  const stripped = file.content.replace(/!\[([^\]]*)\]\((data:image\/[^)\s]+)\)/g, (_m, alt, du) => {
    const imgId = `md.${extracted.length + 1}`;
    extracted.push({ imgId, dataUrl: du });
    return `![${alt}](magpie-img://${imgId})`;
  });
  const wordCount = stripped.split(/\s+/).filter(Boolean).length;
  const content = hasFm
    ? stripped
    : (buildFrontmatter({ title, type: 'local-import', source: 'local-file', wordCount }) + stripped);
  const chunks = chunkDocument({ docShortId, content });

  const { id: docId, chunks: savedChunks } = await saveDocument({
    title, url: '', content, capturedAt: new Date().toISOString(), favicon: '', wordCount, syncedToDrive: false
  }, chunks);

  await persistDocImages(docId, extracted);
  await linkDocumentToProject(projectId, docId);
  await addChunksToVectorStore(projectId, savedChunks);
}

export async function handleImportLocalMd(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectId = request.projectId as string;
  const files = request.files as Array<{ name: string; content: string }>;
  if (!projectId) throw new Error('projectId is required to import markdown');
  if (!Array.isArray(files) || files.length === 0) throw new Error('No files provided');

  let imported = 0;
  const errors: string[] = [];
  for (const file of files) {
    try {
      await importSingleLocalMd(projectId, file);
      imported++;
    } catch (err) {
      errors.push(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  handleSyncToDrive().catch(() => {});
  return { imported, total: files.length, errors };
}

interface LocalPdfImportFile {
  name: string;
  opfsName?: string;
  base64?: string;
  size: number;
}

async function importOneLocalPdf(
  projectId: string,
  file: LocalPdfImportFile
): Promise<void> {
  const title = file.name.replace(/\.pdf$/i, '');
  try {
    if (file.size > 0 && file.size < 16_384) {
      throw new Error(`only ${file.size} bytes — this looks like a shortcut/alias to the real file; open its location and pick the original`);
    }
    const pdfImages: EmbeddedImage[] = [];
    let body: string;
    if (file.opfsName) {
      body = await pdfOpfsToBody(file.opfsName, file.size, imageToText, false, pdfImages);
    } else if (file.base64) {
      body = await pdfBase64ToBody(file.base64, imageToText, false, pdfImages);
    } else {
      throw new Error('Missing PDF data payload');
    }
    const content = buildFrontmatter({
      title, type: 'pdf', source: 'local-pdf',
      wordCount: body.split(/\s+/).filter(Boolean).length
    }) + body;
    await saveProcessedDoc(projectId, title, content, pdfImages);
  } finally {
    if (file.opfsName) await removeOpfsEntry(file.opfsName);
  }
}

async function processLocalImportBatch<T extends { name: string }>(params: {
  files: T[];
  progressType: string;
  completeType: string;
  activeStatus: string;
  beforeAll?: () => Promise<void>;
  onBeforeAllError?: (files: T[]) => Promise<void>;
  processOne: (file: T) => Promise<void>;
}): Promise<void> {
  const { files, progressType, completeType, activeStatus, beforeAll, onBeforeAllError, processOne } = params;
  if (beforeAll) {
    try {
      await beforeAll();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (onBeforeAllError) await onBeforeAllError(files).catch(() => {});
      notifyImportProgress({ type: completeType, imported: 0, total: files.length, errors: [msg] });
      notifySidepanelSync();
      return;
    }
  }
  let imported = 0;
  const errors: string[] = [];

  for (const file of files) {
    try {
      notifyImportProgress({ type: progressType, file: file.name, status: activeStatus, imported, total: files.length });
      await processOne(file);
      imported++;
      notifyImportProgress({ type: progressType, file: file.name, status: 'done', imported, total: files.length });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${file.name}: ${msg}`);
      notifyImportProgress({ type: progressType, file: file.name, status: 'error', error: msg, imported, total: files.length });
    }
  }
  notifyImportProgress({ type: completeType, imported, total: files.length, errors });
  notifySidepanelSync();
  handleSyncToDrive().catch(() => {});
}

export async function handleImportLocalPdf(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectId = request.projectId as string;
  const files = request.files as LocalPdfImportFile[];
  if (!projectId) throw new Error('projectId is required');
  if (!Array.isArray(files) || files.length === 0) throw new Error('No PDF files provided');

  processLocalImportBatch({
    files,
    progressType: 'pdf-progress',
    completeType: 'pdf-complete',
    activeStatus: 'parsing',
    beforeAll: () => ensureOffscreenDoc(),
    onBeforeAllError: async (batch) => {
      await Promise.all(batch.filter((f) => Boolean(f.opfsName)).map((f) => removeOpfsEntry(f.opfsName!)));
    },
    processOne: (file) => importOneLocalPdf(projectId, file),
  }).catch(err => console.error('Async PDF import failed:', err));
  return { accepted: true, total: files.length };
}

async function importOneLocalImage(projectId: string, file: { name: string; dataUrl: string }): Promise<void> {
  const raw = await imageToText(file.dataUrl);
  const { title, body } = parseImageOcrOutput(raw, file.name);
  const content = buildFrontmatter({
    title, type: 'image', source: 'local-image',
    wordCount: body.split(/\s+/).filter(Boolean).length
  }) + `![${title}](${file.dataUrl})\n\n---\n\n${body}`;
  await saveProcessedDoc(projectId, title, content);
}

export async function handleImportLocalImages(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const projectId = request.projectId as string;
  const files = request.files as Array<{ name: string; dataUrl: string }>;
  if (!projectId) throw new Error('projectId is required');
  if (!Array.isArray(files) || files.length === 0) throw new Error('No images provided');

  processLocalImportBatch({
    files,
    progressType: 'image-progress',
    completeType: 'image-complete',
    activeStatus: 'processing',
    processOne: (file) => importOneLocalImage(projectId, file),
  }).catch(err => console.error('Async image import failed:', err));
  return { accepted: true, total: files.length };
}

export async function captureSelectionFromContextMenu(
  selectionText: string,
  tab?: chrome.tabs.Tab
): Promise<void> {
  const pageTitle = tab?.title || 'Unknown Page';
  const title = `Selection from ${pageTitle}`;
  const url = tab?.url || 'unknown';
  const capturedAt = new Date().toISOString();
  const wordCount = selectionText.split(/\s+/).filter(Boolean).length;
  const content =
    buildFrontmatter({ title, type: 'selection', source: url, captured: capturedAt, wordCount }) +
    `# ${title}\n\n> ${selectionText.replace(/\n/g, '\n> ')}\n\n---\n*Captured from: [${url}](${url})*`;

  try {
    const docShortId = makeDocShortId(crypto.randomUUID?.() ?? `${Date.now()}`);
    const chunks = chunkDocument({ docShortId, content });
    const { id: docId, chunks: savedChunks } = await saveDocument({
      title, url: '', favicon: tab?.favIconUrl, content, wordCount, syncedToDrive: false, capturedAt
    }, chunks);

    const linkTarget = await resolveLinkTarget();
    if (linkTarget) {
      await linkDocumentToProject(linkTarget, docId);
      await addChunksToVectorStore(linkTarget, savedChunks);
    }

    flashBadge('✓', true);
    notifySidepanelSync();
  } catch (e) {
    console.error('Failed to save selection', e);
    flashBadge('!', false);
  }
}
