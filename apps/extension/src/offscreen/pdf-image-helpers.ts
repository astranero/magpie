// ─────────────────────────────────────────────
// PDF page & embedded image helpers for offscreen.ts
// ─────────────────────────────────────────────

import { buildPageMarkdown, TextBlock } from '../lib/pdf-layout';

// Figures are extracted AS IMAGES (not OCR'd, not dropped): the vision model
// stays an opt-in fallback for genuinely scanned pages. Images travel back as
// PNG data URLs (bounded: ≤20/doc, ≤700 KB data URL each, ≥64×64 px, hash-deduped)
// and are stored as IDB blobs by the caller; the markdown references them via
// `magpie-img://p{page}.{n}` refs the viewer resolves.
export interface EmbeddedImage {
  imgId: string;     // doc-relative id, e.g. "p3.1"
  page: number;
  dataUrl: string;
  width: number;
  height: number;
}

export const MAX_DOC_IMAGES = 20;
const MAX_IMAGE_DATAURL = 700_000;   // ~500 KB binary
const MIN_IMAGE_DIM = 64;

function rgbToRgba(data: Uint8Array | Uint8ClampedArray, width: number, height: number): Uint8ClampedArray<ArrayBuffer> {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let s = 0, d = 0; s < data.length; s += 3, d += 4) {
    rgba[d] = data[s];
    rgba[d + 1] = data[s + 1];
    rgba[d + 2] = data[s + 2];
    rgba[d + 3] = 255;
  }
  return rgba;
}

function drawRawPdfImage(ctx: CanvasRenderingContext2D, img: any): boolean {
  const { width, height, kind, data } = img;
  // pdf.js raw images: kind 1=GRAYSCALE_1BPP, 2=RGB_24BPP, 3=RGBA_32BPP
  if (kind === 3 || !kind) {
    const clamped = new Uint8ClampedArray(data.buffer ? data : data.slice(0));
    ctx.putImageData(new ImageData(clamped, width, height), 0, 0);
    return true;
  }
  if (kind === 2) {
    ctx.putImageData(new ImageData(rgbToRgba(data, width, height), width, height), 0, 0);
    return true;
  }
  return false; // 1bpp grayscale — rare, skip
}

function hasRawImagePayload(img: any): boolean {
  return Boolean(img && typeof img.width === 'number' && typeof img.height === 'number' && img.data);
}

function unwrapImageBitmap(img: unknown): ImageBitmap | null {
  if (typeof ImageBitmap === 'undefined' || !img || typeof img !== 'object') return null;
  if (img instanceof ImageBitmap) return img;
  const candidate = (img as { bitmap?: unknown }).bitmap;
  return candidate instanceof ImageBitmap ? candidate : null;
}

function renderImageToCanvas(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  img: any,
): { width: number; height: number } | null {
  const bmp = unwrapImageBitmap(img);
  if (bmp) {
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    ctx.drawImage(bmp, 0, 0);
    return { width: bmp.width, height: bmp.height };
  }
  if (!hasRawImagePayload(img)) return null;
  canvas.width = img.width;
  canvas.height = img.height;
  return drawRawPdfImage(ctx, img) ? { width: img.width, height: img.height } : null;
}

export function imageToPngDataUrl(img: any): { dataUrl: string; width: number; height: number } | null {
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const dims = renderImageToCanvas(canvas, ctx, img);
    if (!dims || dims.width < MIN_IMAGE_DIM || dims.height < MIN_IMAGE_DIM) return null; // icons/rules/bullets
    const dataUrl = canvas.toDataURL('image/png');
    if (dataUrl.length > MAX_IMAGE_DATAURL) return null; // huge figure — skip rather than blow the message cap
    return { dataUrl, width: dims.width, height: dims.height };
  } catch {
    return null;
  }
}

function isImagePaintOp(fn: number, OPS: any): boolean {
  return (
    fn === OPS.paintImageXObject ||
    fn === OPS.paintInlineImageXObject ||
    fn === OPS.paintImageXObjectRepeat
  );
}

const IMAGE_OBJ_TIMEOUT_MS = 3000;

function resolvePageImageObject(page: any, fn: number, arg: any, OPS: any): Promise<any> {
  if (fn === OPS.paintInlineImageXObject) return Promise.resolve(arg);
  if (typeof arg !== 'string') return Promise.resolve(null);
  const store = arg.startsWith('g_') ? page?.commonObjs : page?.objs;
  if (!store || typeof store.get !== 'function') return Promise.resolve(null);
  return new Promise<any>(res => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (val: any) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      res(val);
    };
    try {
      store.get(arg, settle);
    } catch {
      settle(null);
    }
    if (!settled) {
      timer = setTimeout(() => settle(null), IMAGE_OBJ_TIMEOUT_MS);
    }
  });
}

function imageDedupeHash(dataUrl: string): string {
  return `${dataUrl.length}:${dataUrl.slice(100, 140)}${dataUrl.slice(-60)}`;
}

async function tryExtractOpImage(
  page: any,
  fn: number,
  arg: any,
  OPS: any,
  seenHashes: Set<string>,
): Promise<{ dataUrl: string; width: number; height: number } | null> {
  try {
    const img = await resolvePageImageObject(page, fn, arg, OPS);
    if (!img) return null;
    // paintImageXObjectRepeat paints the same image at several positions —
    // store it once (dedupe below also catches repeats across pages).
    const conv = imageToPngDataUrl(img);
    if (!conv) return null;
    const hash = imageDedupeHash(conv.dataUrl);
    if (seenHashes.has(hash)) return null;
    seenHashes.add(hash);
    return conv;
  } catch {
    // one bad image never fails the page
    return null;
  }
}

export async function extractEmbeddedImages(
  page: any,
  pageNum: number,
  budget: number,
  seenHashes: Set<string>,
  OPS: any,
): Promise<EmbeddedImage[]> {
  const out: EmbeddedImage[] = [];
  if (budget <= 0) return out;
  try {
    const ops = await page.getOperatorList();
    let n = 0;
    for (let i = 0; i < ops.fnArray.length && out.length < budget; i++) {
      const fn = ops.fnArray[i];
      if (!isImagePaintOp(fn, OPS)) continue;
      const conv = await tryExtractOpImage(page, fn, ops.argsArray[i]?.[0], OPS, seenHashes);
      if (conv) out.push({ imgId: `p${pageNum}.${++n}`, page: pageNum, ...conv });
    }
  } catch { /* operator list unavailable — text-only page */ }
  return out;
}

export function extractPageTextBlocks(content: any): TextBlock[] {
  return content.items
    .filter((it: any) => 'str' in it && 'transform' in it)
    .map((it: any) => {
      const transform = it.transform;
      return {
        text: it.str,
        x: transform[4],
        y: transform[5],
        width: typeof it.width === 'number' ? it.width : 0,
        fontSize: Math.abs(transform[3]),
      };
    });
}

export async function processPdfPage(
  page: any,
  pageNum: number,
  images: EmbeddedImage[],
  seenImageHashes: Set<string>,
  OPS: any,
): Promise<string> {
  const content = await page.getTextContent();
  const items = extractPageTextBlocks(content);
  const rawText = items.map(it => it.text).join(' ').replace(/\s+/g, ' ').trim();

  // Embedded figures: extract as-is on EVERY text page (scanned-page
  // rasterization is disabled — image-only pages get a placeholder marker).
  if (images.length < MAX_DOC_IMAGES) {
    const found = await extractEmbeddedImages(page, pageNum, MAX_DOC_IMAGES - images.length, seenImageHashes, OPS);
    images.push(...found);
  }

  if (rawText.length < 20) {
    return rawText || `*(page ${pageNum}: image / scanned)*`;
  }

  // Reconstruct readable markdown from positioned runs (headings, two-column
  // handling, citation fixup, cleanup). Pure + shared with tests/harness.
  const pageWidth = page.getViewport({ scale: 1 }).width;
  return buildPageMarkdown(items, pageWidth);
}

export function cleanupPdfPage(page: any): void {
  page.cleanup();
  if (typeof page.destroy === 'function') page.destroy();
}

export function broadcastPdfProgress(pg: number, totalPages: number): void {
  try {
    const ch = new BroadcastChannel('ai_research_assistant_import');
    ch.postMessage({ type: 'pdf-page', page: pg, totalPages });
    ch.close();
  } catch { /* ignore */ }
}
