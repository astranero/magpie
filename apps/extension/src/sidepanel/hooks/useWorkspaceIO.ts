import { useCallback, useEffect, useRef } from 'react';
import type { TFunction } from 'i18next';
import i18n from '../../i18n';
import { contentHasTag } from '../../lib/frontmatter';
import { collectDirectoryFiles, inlineRelativeImages } from '../../lib/import-helpers';
import type { LocalDocument, Project } from '../types';
import { msg, sanitizeSegment, type ShowToastFn } from './sidepanelUtils';

export interface UseWorkspaceIOArgs {
  activeProjectId: string;
  projects: Project[];
  documents: LocalDocument[];
  showToast: ShowToastFn;
  loadDocuments: (projectId: string) => Promise<void>;
  setImporting: React.Dispatch<React.SetStateAction<boolean>>;
  t?: TFunction;
}

interface ExportImage {
  name: string;
  dataUrl: string;
}

interface ImportBroadcastPayload {
  type?: string;
  page?: number;
  totalPages?: number;
  status?: string;
  file?: string;
  imported?: number;
  total?: number;
  error?: string;
  done?: number;
  title?: string;
}

const INTERNAL_IMG_REF_RE = /(?:vesper|magpie)-img:\/\/([^\s)"'>]+)/g;

export function rewriteDocImageRefs(
  docId: string,
  content: string,
  imgs: Array<{ imgId: string; dataUrl: string }>
): { content: string; images: ExportImage[] } {
  const pathById = new Map<string, string>();
  const images: ExportImage[] = [];
  for (const im of imgs) {
    const ext = im.dataUrl.startsWith('data:image/jpeg') ? 'jpg' : 'png';
    const name = `${docId.slice(0, 8)}-${im.imgId.replace(/[^\w.-]/g, '_')}.${ext}`;
    pathById.set(im.imgId, `images/${name}`);
    images.push({ name, dataUrl: im.dataUrl });
  }
  const out = content.replace(INTERNAL_IMG_REF_RE, (match, id: string) => pathById.get(id) ?? match);
  return { content: out, images };
}

/** Resolve vesper-img:// and legacy magpie-img:// refs to real image files for export. */
export async function materializeDocImages(
  docId: string,
  content: string
): Promise<{ content: string; images: ExportImage[] }> {
  if (!content.includes('vesper-img://') && !content.includes('magpie-img://')) return { content, images: [] };
  const res = await msg('LIST_DOC_IMAGES', { docId }).catch(() => null);
  const imgs = ((res as { images?: Array<{ imgId: string; dataUrl: string }> } | null)?.images || []);
  return rewriteDocImageRefs(docId, content, imgs);
}

async function writeToFileHandle(
  fh: FileSystemFileHandle,
  data: FileSystemWriteChunkType
): Promise<void> {
  const w = await fh.createWritable();
  try {
    await w.write(data);
    await w.close();
  } catch (err) {
    await w.abort().catch(() => {});
    throw err;
  }
}

async function cleanupOpfsEntries(
  root: FileSystemDirectoryHandle,
  names: readonly string[]
): Promise<void> {
  await Promise.all(names.map((name) => root.removeEntry(name).catch(() => {})));
}

export function allocateUniqueFileName(
  rawName: string,
  docId: string,
  usedNames: Set<string>
): string {
  const base = sanitizeSegment(rawName) || 'untitled';
  let candidate = `${base}.md`;
  if (!usedNames.has(candidate.toLowerCase())) {
    usedNames.add(candidate.toLowerCase());
    return candidate;
  }
  const idSuffix = (sanitizeSegment(docId) || 'dup').slice(0, 6);
  const stem = base.slice(0, Math.max(1, 100 - idSuffix.length - 1));
  candidate = `${stem}-${idSuffix}.md`;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem}-${idSuffix}-${counter}.md`;
    counter++;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

export async function writeExportedImages(wsDir: FileSystemDirectoryHandle, images: ExportImage[]): Promise<number> {
  if (images.length === 0) return 0;
  const imgDir = await wsDir.getDirectoryHandle('images', { create: true });
  let count = 0;
  for (const im of images) {
    try {
      const resp = await fetch(im.dataUrl);
      if (resp.ok === false) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const ifh = await imgDir.getFileHandle(im.name, { create: true });
      await writeToFileHandle(ifh, blob);
      count++;
    } catch (e) {
      console.warn('[export] image failed:', im.name, e);
    }
  }
  return count;
}

export async function writeExportedDoc(
  wsDir: FileSystemDirectoryHandle,
  file: { id: string; name: string; content?: string },
  usedNames: Set<string> = new Set()
): Promise<{ written: number; imagesWritten: number }> {
  const fileName = allocateUniqueFileName(file.name, file.id, usedNames);
  try {
    const { content, images } = await materializeDocImages(file.id, file.content || '');
    const fh = await wsDir.getFileHandle(fileName, { create: true });
    await writeToFileHandle(fh, content);
    const imagesWritten = await writeExportedImages(wsDir, images);
    return { written: 1, imagesWritten };
  } catch (e) {
    console.warn('[export] failed:', fileName, e);
    return { written: 0, imagesWritten: 0 };
  }
}

async function collectFolderMarkdownFiles(
  dirHandle: FileSystemDirectoryHandle
): Promise<Array<{ name: string; content: string }>> {
  const filesByPath = await collectDirectoryFiles(dirHandle);
  const files: Array<{ name: string; content: string }> = [];
  for (const [path, handle] of filesByPath) {
    if (!/\.(md|markdown)$/i.test(path)) continue;
    const file: File = await handle.getFile();
    const raw = await file.text();
    const content = await inlineRelativeImages(raw, path, filesByPath);
    files.push({ name: file.name, content });
  }
  return files;
}

export async function streamPdfsToOpfs(
  handles: FileSystemFileHandle[]
): Promise<Array<{ name: string; opfsName: string; size: number }>> {
  const root = await navigator.storage.getDirectory();
  const files: Array<{ name: string; opfsName: string; size: number }> = [];
  const createdNames: string[] = [];
  try {
    for (const h of handles) {
      const file: File = await h.getFile();
      const opfsName = `import-${crypto.randomUUID?.() ?? Date.now()}.pdf`;
      const fh = await root.getFileHandle(opfsName, { create: true });
      createdNames.push(opfsName);
      await writeToFileHandle(fh, file);
      files.push({ name: file.name, opfsName, size: file.size });
    }
    return files;
  } catch (err) {
    await cleanupOpfsEntries(root, createdNames);
    throw err;
  }
}

function handleFileStageProgress(
  data: ImportBroadcastPayload,
  cfg: { activeStatus: string; activePrefix: string; doneVerb: string },
  activeProjectId: string,
  showToast: ShowToastFn,
  loadDocuments: (projectId: string) => Promise<void>
): void {
  if (data.status === cfg.activeStatus) {
    showToast('success', `${cfg.activePrefix}: ${data.file}...`);
  } else if (data.status === 'done') {
    showToast('success', `✓ ${data.file} ${cfg.doneVerb} (${data.imported}/${data.total})`);
    if (activeProjectId) void loadDocuments(activeProjectId);
  } else if (data.status === 'error') {
    showToast('error', `✗ ${data.file}: ${data.error}`);
  }
}

function handleReindexProgress(data: ImportBroadcastPayload, showToast: ShowToastFn): void {
  const done = data.done ?? 0;
  if (done % 5 !== 0 && !data.error) return;
  const text = data.error
    ? `✗ Re-index: ${data.title}: ${data.error}`
    : `♻️ Re-indexed ${data.done}/${data.total}`;
  showToast(data.error ? 'error' : 'success', text);
}

function handleImportBroadcast(
  data: ImportBroadcastPayload,
  activeProjectId: string,
  showToast: ShowToastFn,
  loadDocuments: (projectId: string) => Promise<void>
): void {
  if (data.type === 'pdf-page') { showToast('info', `📄 Parsing page ${data.page}/${data.totalPages}…`); return; }
  if (data.type === 'pdf-progress') {
    handleFileStageProgress(data, { activeStatus: 'parsing', activePrefix: '📄 Parsing', doneVerb: 'imported' }, activeProjectId, showToast, loadDocuments);
    return;
  }
  if (data.type === 'image-progress') {
    handleFileStageProgress(data, { activeStatus: 'processing', activePrefix: '🖼️ Analyzing', doneVerb: 'analyzed' }, activeProjectId, showToast, loadDocuments);
    return;
  }
  if (data.type === 'reindex-progress') { handleReindexProgress(data, showToast); return; }
  const completeText: Record<string, string> = {
    'pdf-complete': `📄 PDF import complete: ${data.imported}/${data.total} imported`,
    'reindex-complete': `♻️ Library re-indexed: ${data.done}/${data.total} documents`,
    'image-complete': `🖼️ Image import complete: ${data.imported}/${data.total} analyzed`,
  };
  if (data.type && data.type in completeText) {
    showToast('success', completeText[data.type]);
    if (activeProjectId) void loadDocuments(activeProjectId);
  }
}

function translateIO(t: TFunction | undefined, key: string, opts?: Record<string, unknown>): string {
  return t ? String(t(key, opts)) : String(i18n.t(key, opts));
}

function extractImportErrors(res: Record<string, unknown>, fileName: string): string[] {
  const resErrors = Array.isArray(res.errors) ? res.errors.map(String).filter(Boolean) : [];
  if (resErrors.length > 0) return resErrors;
  return [`${fileName}: ${String(res.error || 'Import failed')}`];
}

export async function runSendImportedFiles(
  ctx: UseWorkspaceIOArgs,
  files: Array<{ name: string; content: string }>
): Promise<void> {
  if (!ctx.activeProjectId) { ctx.showToast('error', 'No active session'); return; }
  let imported = 0;
  const total = files.length;
  const errors: string[] = [];
  for (let i = 0; i < total; i++) {
    const file = files[i];
    ctx.showToast('info', `Importing Markdown ${i + 1}/${total}: ${file.name}...`);
    const res = await msg('IMPORT_LOCAL_MD', { projectId: ctx.activeProjectId, files: [file] });
    if (res.success && Number(res.imported) > 0) {
      imported++;
    } else {
      errors.push(...extractImportErrors(res, file.name));
    }
  }
  if (imported === 0) {
    const detail = errors[0] ? `: ${errors[0]}` : '';
    ctx.showToast('error', `Failed to import ${total} markdown file(s)${detail}`);
    return;
  }
  if (imported < total) {
    const failed = total - imported;
    const detail = errors[0] ? `: ${errors[0]}` : '';
    ctx.showToast('error', `Imported ${imported}/${total} markdown file(s) — ${failed} failed${detail}`);
  } else {
    ctx.showToast('success', `✓ Imported ${imported}/${total} markdown file(s)`);
  }
  void ctx.loadDocuments(ctx.activeProjectId);
}

export async function runExportWorkspaceToFolder(ctx: UseWorkspaceIOArgs): Promise<void> {
  if (typeof window.showDirectoryPicker !== 'function') {
    ctx.showToast('error', "This browser can't open a folder picker — use a Chromium browser.");
    return;
  }
  const project = ctx.projects.find((p) => p.id === ctx.activeProjectId);
  const files = ctx.documents
    .filter((doc) => doc.content && !contentHasTag(doc.content, 'research-source'))
    .map((doc) => ({ id: doc.id, name: doc.title, content: doc.content }));
  if (files.length === 0) { ctx.showToast('error', 'Nothing to export in this workspace yet.'); return; }
  try {
    const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
    const wsName = sanitizeSegment(project?.title || '') || 'workspace';
    const wsDir = await dir.getDirectoryHandle(wsName, { create: true });
    const usedNames = new Set<string>();
    let written = 0;
    let imagesWritten = 0;
    for (const f of files) {
      const counts = await writeExportedDoc(wsDir, f, usedNames);
      written += counts.written;
      imagesWritten += counts.imagesWritten;
    }
    const baseToast = translateIO(ctx.t, 'toast.exportSuccess', {
      count: written,
      path: `${dir.name}/${wsName}/`,
    });
    const imgSuffix = imagesWritten ? ` (+ ${imagesWritten} image(s))` : '';
    ctx.showToast('success', `${baseToast}${imgSuffix}`);
  } catch (err: unknown) {
    if ((err as { name?: string })?.name !== 'AbortError') {
      console.error('[export] failed:', err);
      ctx.showToast('error', `Export failed — ${(err as Error)?.message || 'check the folder permissions'}`);
    }
  }
}

async function runImportMarkdownFiles(ctx: UseWorkspaceIOArgs): Promise<void> {
  if (typeof window.showOpenFilePicker !== 'function') {
    ctx.showToast('error', "This browser can't open a file picker — use a Chromium browser.");
    return;
  }
  try {
    const handles = await window.showOpenFilePicker({
      multiple: true,
      types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }],
    });
    ctx.setImporting(true);
    const files: Array<{ name: string; content: string }> = [];
    for (const handle of handles) {
      const file: File = await handle.getFile();
      files.push({ name: file.name, content: await file.text() });
    }
    await runSendImportedFiles(ctx, files);
  } catch (err: unknown) {
    if ((err as { name?: string })?.name !== 'AbortError') ctx.showToast('error', 'Import failed');
  } finally {
    ctx.setImporting(false);
  }
}

async function runImportMarkdownFolder(ctx: UseWorkspaceIOArgs): Promise<void> {
  if (typeof window.showDirectoryPicker !== 'function') {
    ctx.showToast('error', "This browser can't open a folder picker — use a Chromium browser.");
    return;
  }
  try {
    const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
    ctx.setImporting(true);
    const files = await collectFolderMarkdownFiles(dirHandle);
    if (files.length === 0) { ctx.showToast('error', 'No .md files found in that folder'); return; }
    await runSendImportedFiles(ctx, files);
  } catch (err: unknown) {
    if ((err as { name?: string })?.name !== 'AbortError') ctx.showToast('error', 'Import failed');
  } finally {
    ctx.setImporting(false);
  }
}

export async function runImportPdfFiles(ctx: UseWorkspaceIOArgs): Promise<void> {
  if (typeof window.showOpenFilePicker !== 'function') {
    ctx.showToast('error', "This browser can't open a file picker — use a Chromium browser.");
    return;
  }
  let stagedNames: string[] = [];
  let accepted = false;
  try {
    const handles = await window.showOpenFilePicker({
      multiple: true,
      types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
    });
    if (!ctx.activeProjectId) { ctx.showToast('error', 'No active session'); return; }
    ctx.setImporting(true);
    const files = await streamPdfsToOpfs(handles);
    if (files.length === 0) return;
    stagedNames = files.map((f) => f.opfsName);
    const res = await msg('IMPORT_LOCAL_PDF', { projectId: ctx.activeProjectId, files });
    if (!res.success) {
      const root = await navigator.storage.getDirectory().catch(() => null);
      if (root) await cleanupOpfsEntries(root, stagedNames);
      stagedNames = [];
      ctx.showToast('error', (res.error as string) || 'PDF import failed');
      return;
    }
    accepted = true;
    ctx.showToast('success', `📄 Sending ${files.length} PDF(s) for background parsing...`);
  } catch (err: unknown) {
    if (!accepted && stagedNames.length > 0) {
      const root = await navigator.storage?.getDirectory?.().catch(() => null);
      if (root) await cleanupOpfsEntries(root, stagedNames);
    }
    if ((err as { name?: string })?.name !== 'AbortError') ctx.showToast('error', 'PDF import failed');
  } finally {
    ctx.setImporting(false);
  }
}

export function useWorkspaceIO(args: UseWorkspaceIOArgs) {
  const ctxRef = useRef(args);
  ctxRef.current = args;
  const { activeProjectId, loadDocuments, showToast } = args;

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined;
    const importChannel = new BroadcastChannel('ai_research_assistant_import');
    importChannel.onmessage = (event) => {
      handleImportBroadcast(event.data as ImportBroadcastPayload, activeProjectId, showToast, loadDocuments);
    };
    return () => importChannel.close();
  }, [activeProjectId, loadDocuments, showToast]);

  const exportWorkspaceToFolder = useCallback(() => runExportWorkspaceToFolder(ctxRef.current), []);
  const importMarkdownFiles = useCallback(() => runImportMarkdownFiles(ctxRef.current), []);
  const importMarkdownFolder = useCallback(() => runImportMarkdownFolder(ctxRef.current), []);
  const importPdfFiles = useCallback(() => runImportPdfFiles(ctxRef.current), []);

  return { exportWorkspaceToFolder, importMarkdownFiles, importMarkdownFolder, importPdfFiles };
}
