// ─────────────────────────────────────────────
// Capture & Import Helpers — URL titles, image persistence, OPFS cleanup & OCR
// ─────────────────────────────────────────────

import { saveDocImages } from '../../lib/db';
import { dataUrlToBlob } from './media-utils';

export interface PersistableImage {
  imgId: string;
  dataUrl: string;
  width?: number;
  height?: number;
}

/**
 * Safely extract a human-readable PDF title from a URL without throwing URIError
 * on malformed percent escapes or query/hash fragments.
 */
export function pdfTitleFromUrl(url: string, fallback: string): string {
  let segment = '';
  try {
    segment = new URL(url).pathname.split('/').pop() || '';
  } catch {
    segment = url.replace(/[?#].*$/, '').split('/').pop() || '';
  }
  if (!segment) return fallback;
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch { /* keep undecoded segment on malformed % escapes */ }
  return decoded.replace(/\.pdf.*$/i, '').trim() || fallback;
}

export function stripPdfPageHeaders(body: string): string {
  return body.replace(/## Page \d+/g, '').replace(/\*\(no extractable text\)\*/g, '').trim();
}

export function derivePdfTabTitle(tab: chrome.tabs.Tab, url: string): string {
  if (tab.title && tab.title.trim() && tab.title !== url) {
    return tab.title.replace(/\.pdf$/i, '').trim();
  }
  return pdfTitleFromUrl(url, 'PDF');
}

/**
 * Persist embedded data-URI images individually so one malformed data URI
 * never aborts document linking or indexing.
 */
export async function persistDocImages(docId: string, images?: PersistableImage[]): Promise<void> {
  if (!images?.length) return;
  const settled = await Promise.all(images.map(async (im) => {
    try {
      const blob = await dataUrlToBlob(im.dataUrl);
      return {
        imgId: im.imgId,
        blob,
        ...(im.width !== undefined ? { width: im.width } : {}),
        ...(im.height !== undefined ? { height: im.height } : {}),
      };
    } catch (e) {
      console.warn('[capture] skipping malformed embedded image:', im.imgId, e);
      return null;
    }
  }));
  const blobs = settled.filter((b): b is NonNullable<typeof b> => b !== null);
  if (blobs.length) {
    await saveDocImages(docId, blobs).catch(e => console.warn('saveDocImages failed', e));
  }
}

/** Best-effort removal of a temporary OPFS file written during local PDF import. */
export async function removeOpfsEntry(opfsName: string): Promise<void> {
  if (!opfsName) return;
  try {
    const root = await navigator.storage?.getDirectory?.();
    await root?.removeEntry(opfsName);
  } catch { /* already removed or OPFS unavailable */ }
}

export function parseImageOcrOutput(raw: string, fileName: string): { title: string; body: string } {
  let title: string;
  let body: string;
  const titleMatch = raw.match(/^TITLE:\s*(.+)/i);
  if (titleMatch) {
    title = titleMatch[1].trim().replace(/^["']|["']$/g, '');
    body = raw.slice(titleMatch[0].length).replace(/^[\s-]+/, '').trim();
  } else {
    const headingMatch = raw.match(/^#+\s+(.+)/m);
    const sentenceMatch = raw.match(/^([A-Z][^.!?]{10,80}[.!?])/m);
    title = headingMatch?.[1]
      || sentenceMatch?.[1]
      || raw.slice(0, 60).replace(/\s+/g, ' ').trim()
      || fileName.replace(/\.(png|jpe?g|gif|webp|avif)$/i, '');
    body = raw;
  }
  if (title.length > 80) title = title.slice(0, 77) + '...';
  return { title, body };
}
