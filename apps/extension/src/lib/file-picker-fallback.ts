// ─────────────────────────────────────────────
// Cross-Browser File Picker, Drag-Drop & Export Fallbacks
// ─────────────────────────────────────────────
// Provides standard <input type="file"> / Blob-download fallbacks when
// File System Access API (showOpenFilePicker / showDirectoryPicker) is absent
// (Firefox, Safari, Arc/restricted profiles) plus drag-and-drop file routing.

import { splitFrontmatter } from './frontmatter';
import { inlineRelativeImages } from './import-helpers';

export interface FilePickerOptions {
  accept?: string;
  multiple?: boolean;
  directory?: boolean;
}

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

/** Open a standard browser file/folder chooser when File System Access API is unavailable. */
export function pickFilesViaInput(opts: FilePickerOptions = {}): Promise<File[]> {
  if (typeof document === 'undefined') return Promise.resolve([]);
  return new Promise((resolve) => {
    const input = createHiddenFileInput(opts);
    let settled = false;

    const finish = (files: File[]) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', onWindowFocus);
      input.remove();
      resolve(files);
    };

    const onWindowFocus = () => {
      setTimeout(() => {
        if (!settled && !input.files?.length) finish([]);
      }, 400);
    };

    input.addEventListener('change', () => finish(Array.from(input.files || [])), { once: true });
    input.addEventListener('cancel', () => finish([]), { once: true });
    window.addEventListener('focus', onWindowFocus);
    document.body?.appendChild(input);
    input.click();
  });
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
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
