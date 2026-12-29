// ─────────────────────────────────────────────
// Cross-Browser File Picker, Drag-Drop & Export Fallbacks
// ─────────────────────────────────────────────
// Provides standard <input type="file"> / Blob-download fallbacks when
// File System Access API (showOpenFilePicker / showDirectoryPicker) is absent
// (Firefox, Safari, Arc/restricted profiles) plus drag-and-drop file routing.

import { splitFrontmatter } from './frontmatter';
import { inlineRelativeImages } from './import-helpers';
import { bufToBase64 } from './pdf-parser';

export interface FilePickerOptions {
  accept?: string;
  multiple?: boolean;
  directory?: boolean;
}

export interface StagedBase64Pdf {
  name: string;
  base64: string;
  size: number;
}

export const MAX_BASE64_PDF_BYTES = 32 * 1024 * 1024;

export interface ClassifiedDroppedFiles {
  markdown: File[];
  pdfs: File[];
  images: File[];
  unsupported: File[];
}

export interface BundleExportDoc {
  title: string;
  url?: string;
  capturedAt?: string;
  content: string;
}

const MARKDOWN_FILE_RE = /\.(md|markdown)$/i;
const PDF_FILE_RE = /\.pdf$/i;
const IMAGE_FILE_RE = /\.(png|jpe?g|gif|webp|avif)$/i;

/** Partition dropped or picked files into markdown, PDFs, images, and unsupported. */
export function classifyDroppedFiles(files: Iterable<File>): ClassifiedDroppedFiles {
  const result: ClassifiedDroppedFiles = { markdown: [], pdfs: [], images: [], unsupported: [] };
  for (const file of files) {
    const name = file.name || '';
    const mime = (file.type || '').toLowerCase();
    if (MARKDOWN_FILE_RE.test(name) || mime === 'text/markdown') {
      result.markdown.push(file);
    } else if (PDF_FILE_RE.test(name) || mime === 'application/pdf') {
      result.pdfs.push(file);
    } else if (mime.startsWith('image/') || IMAGE_FILE_RE.test(name)) {
      result.images.push(file);
    } else {
      result.unsupported.push(file);
    }
  }
  return result;
}

function createHiddenFileInput(opts: FilePickerOptions): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'file';
  input.style.display = 'none';
  if (opts.accept) input.accept = opts.accept;
  if (opts.multiple) input.multiple = true;
  if (opts.directory) {
    input.setAttribute('webkitdirectory', '');
    (input as HTMLInputElement & { webkitdirectory?: boolean }).webkitdirectory = true;
  }
  return input;
}

function attachFocusCancelFallback(
  input: HTMLInputElement,
  isSettled: () => boolean,
  onCancel: () => void
): () => void {
  let focusTimer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (focusTimer !== null) {
      clearTimeout(focusTimer);
      focusTimer = null;
    }
  };
  const onWindowFocus = () => {
    clearTimer();
    focusTimer = setTimeout(() => {
      focusTimer = null;
      if (!isSettled() && !input.files?.length) onCancel();
    }, 1000);
  };
  window.addEventListener('focus', onWindowFocus);
  return () => {
    clearTimer();
    window.removeEventListener('focus', onWindowFocus);
  };
}

/** Open a standard browser file/folder chooser when File System Access API is unavailable. */
export function pickFilesViaInput(opts: FilePickerOptions = {}): Promise<File[]> {
  if (typeof document === 'undefined') return Promise.resolve([]);
  return new Promise((resolve) => {
    const input = createHiddenFileInput(opts);
    let settled = false;
    let cleanupFallback = () => {};

    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      cleanupFallback();
      input.remove();
      resolve(files);
    };

    input.addEventListener('change', () => finish(Array.from(input.files || [])), { once: true });
    input.addEventListener('cancel', () => finish([]), { once: true });
    if (!('oncancel' in input)) {
      cleanupFallback = attachFocusCancelFallback(input, () => settled, () => finish([]));
    }
    document.body?.appendChild(input);
    input.click();
  });
}

/** Encode PDFs as base64 when OPFS createWritable() is unavailable (e.g. Safari 16.4–18.3 / iOS). */
export async function stagePdfFilesAsBase64(
  sources: Array<File | FileSystemFileHandle>
): Promise<StagedBase64Pdf[]> {
  const out: StagedBase64Pdf[] = [];
  for (const src of sources) {
    const file = 'getFile' in src && typeof src.getFile === 'function' ? await src.getFile() : (src as File);
    if (file.size > MAX_BASE64_PDF_BYTES) {
      const mb = Math.round(file.size / 1024 / 1024);
      throw new Error(`${file.name} (${mb} MB) exceeds the 32 MB fallback limit on this browser.`);
    }
    const buf = await file.arrayBuffer();
    out.push({ name: file.name, base64: bufToBase64(buf), size: file.size });
  }
  return out;
}

function normalizedRelativePath(file: File): string {
  const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  return (rel || file.name).replace(/\\/g, '/');
}

/** Read `.md` / `.markdown` files from a File list and inline any sibling relative images. */
export async function collectMarkdownFromFileList(
  files: File[]
): Promise<Array<{ name: string; content: string }>> {
  const byPath = new Map<string, { getFile: () => Promise<File> }>();
  for (const file of files) {
    byPath.set(normalizedRelativePath(file), { getFile: () => Promise.resolve(file) });
  }

  const collected: Array<{ name: string; content: string }> = [];
  for (const file of files) {
    const path = normalizedRelativePath(file);
    if (!MARKDOWN_FILE_RE.test(path)) continue;
    const raw = await file.text();
    const content = await inlineRelativeImages(raw, path, byPath);
    collected.push({ name: file.name, content });
  }
  return collected;
}

/** Build a single readable Markdown bundle when folder-level export isn't supported. */
export function buildMarkdownBundle(
  workspaceTitle: string,
  docs: BundleExportDoc[],
  exportedAtIso = new Date().toISOString()
): string {
  const heading = workspaceTitle.trim() || 'Vesper Workspace';
  const toc = docs.map((d, i) => `${i + 1}. ${d.title || 'Untitled'}`).join('\n');
  const sections = docs.map((doc) => {
    const body = splitFrontmatter(doc.content || '').body.trim();
    const meta = [
      doc.url ? `Source: ${doc.url}` : '',
      doc.capturedAt ? `Captured: ${doc.capturedAt.slice(0, 10)}` : '',
    ].filter(Boolean).join(' · ');
    const header = meta ? `## ${doc.title || 'Untitled'}\n\n_${meta}_\n\n` : `## ${doc.title || 'Untitled'}\n\n`;
    return `${header}${body}`;
  });

  return [
    `# ${heading}`,
    '',
    `_Exported from Vesper on ${exportedAtIso.slice(0, 10)} · ${docs.length} source${docs.length === 1 ? '' : 's'}_`,
    '',
    '## Contents',
    '',
    toc,
    '',
    '---',
    '',
    sections.join('\n\n---\n\n'),
    '',
  ].join('\n');
}

function findImageInItems(items: DataTransferItemList | undefined): File | null {
  if (!items) return null;
  for (let i = 0; i < items.length; i++) {
    const file = items[i].type.startsWith('image/') ? items[i].getAsFile() : null;
    if (file) return file;
  }
  return null;
}

function findImageInFiles(files: FileList | undefined): File | null {
  if (!files) return null;
  for (let i = 0; i < files.length; i++) {
    if (files[i].type.startsWith('image/')) return files[i];
  }
  return null;
}

function findClipboardImageFile(clipboardData: DataTransfer): File | null {
  return findImageInItems(clipboardData.items) ?? findImageInFiles(clipboardData.files);
}

/**
 * Extract an image File from a paste event across Chromium, Firefox, and Safari.
 * Preserves normal text paste when copying rich text/tables (e.g. Sheets/Notion)
 * that also place a thumbnail image on the clipboard.
 */
export function extractPastedImage(clipboardData: DataTransfer | null | undefined): File | null {
  if (!clipboardData) return null;
  const img = findClipboardImageFile(clipboardData);
  if (!img) return null;
  const plainText = typeof clipboardData.getData === 'function'
    ? clipboardData.getData('text/plain').trim()
    : '';
  if (plainText && plainText !== img.name) return null;
  return img;
}

/** Trigger a client-side file download via Blob URL (works across Chromium, Firefox, Safari). */
export function triggerTextFileDownload(
  fileName: string,
  content: string,
  mimeType = 'text/markdown;charset=utf-8'
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body?.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
