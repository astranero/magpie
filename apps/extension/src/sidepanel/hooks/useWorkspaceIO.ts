import { useCallback, useEffect, useRef } from 'react';
import { contentHasTag } from '../../lib/frontmatter';
import { collectDirectoryFiles, inlineRelativeImages } from '../../lib/import-helpers';
import type { LocalDocument, Project } from '../types';
import { msg, sanitizeSegment, type ShowToastFn } from './sidepanelUtils';

interface UseWorkspaceIOArgs {
  activeProjectId: string;
  projects: Project[];
  documents: LocalDocument[];
  showToast: ShowToastFn;
  loadDocuments: (projectId: string) => Promise<void>;
  setImporting: React.Dispatch<React.SetStateAction<boolean>>;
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

const MAGPIE_IMG_REF_RE = /magpie-img:\/\/([^\s)"'>]+)/g;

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
  const out = content.replace(MAGPIE_IMG_REF_RE, (match, id: string) => pathById.get(id) ?? match);
  return { content: out, images };
}

/** Resolve magpie-img:// refs to real image files for export. */
export async function materializeDocImages(
  docId: string,
  content: string
): Promise<{ content: string; images: ExportImage[] }> {
  if (!content.includes('magpie-img://')) return { content, images: [] };
  const res = await msg('LIST_DOC_IMAGES', { docId }).catch(() => null);
  const imgs = ((res as { images?: Array<{ imgId: string; dataUrl: string }> } | null)?.images || []);
  return rewriteDocImageRefs(docId, content, imgs);
}

async function writeExportedImages(wsDir: FileSystemDirectoryHandle, images: ExportImage[]): Promise<number> {
  if (images.length === 0) return 0;
  const imgDir = await wsDir.getDirectoryHandle('images', { create: true });
  let count = 0;
  for (const im of images) {
    try {
      const ifh = await imgDir.getFileHandle(im.name, { create: true });
      const iw = await ifh.createWritable();
      await iw.write(await (await fetch(im.dataUrl)).blob());
      await iw.close();
      count++;
    } catch (e) {
      console.warn('[export] image failed:', im.name, e);
    }
  }
  return count;
}

async function writeExportedDoc(
  wsDir: FileSystemDirectoryHandle,
  file: { id: string; name: string; content?: string }
): Promise<{ written: number; imagesWritten: number }> {
  const fileName = `${sanitizeSegment(file.name) || 'untitled'}.md`;
  try {
    const { content, images } = await materializeDocImages(file.id, file.content || '');
    const fh = await wsDir.getFileHandle(fileName, { create: true });
    const w = await fh.createWritable();
    await w.write(content);
    await w.close();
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

async function streamPdfsToOpfs(
  handles: FileSystemFileHandle[]
): Promise<Array<{ name: string; opfsName: string; size: number }>> {
  const root = await navigator.storage.getDirectory();
  const files: Array<{ name: string; opfsName: string; size: number }> = [];
  for (const h of handles) {
    const file: File = await h.getFile();
    const opfsName = `import-${crypto.randomUUID?.() ?? Date.now()}.pdf`;
    const fh = await root.getFileHandle(opfsName, { create: true });
    const w = await fh.createWritable();
    await w.write(file);
    await w.close();
    files.push({ name: file.name, opfsName, size: file.size });
  }
  return files;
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

async function runSendImportedFiles(
  ctx: UseWorkspaceIOArgs,
  files: Array<{ name: string; content: string }>
): Promise<void> {
  if (!ctx.activeProjectId) { ctx.showToast('error', 'No active session'); return; }
  let imported = 0;
  const total = files.length;
  for (let i = 0; i < total; i++) {
    const file = files[i];
    ctx.showToast('success', `Importing Markdown ${i + 1}/${total}: ${file.name}...`);
    const res = await msg('IMPORT_LOCAL_MD', { projectId: ctx.activeProjectId, files: [file] });
    if (res.success && Number(res.imported) > 0) imported++;
  }
  ctx.showToast('success', `✓ Imported ${imported}/${total} markdown file(s)`);
  void ctx.loadDocuments(ctx.activeProjectId);
}

async function runExportWorkspaceToFolder(ctx: UseWorkspaceIOArgs): Promise<void> {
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
    const wsName = sanitizeSegment(project?.title || 'workspace');
    const wsDir = await dir.getDirectoryHandle(wsName, { create: true });
    let written = 0;
    let imagesWritten = 0;
    for (const f of files) {
      const counts = await writeExportedDoc(wsDir, f);
      written += counts.written;
      imagesWritten += counts.imagesWritten;
    }
    const imgSuffix = imagesWritten ? ` + ${imagesWritten} image(s)` : '';
    ctx.showToast('success', `Exported ${written} file(s)${imgSuffix} to ${dir.name}/${wsName}/`);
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

async function runImportPdfFiles(ctx: UseWorkspaceIOArgs): Promise<void> {
  if (typeof window.showOpenFilePicker !== 'function') {
    ctx.showToast('error', "This browser can't open a file picker — use a Chromium browser.");
    return;
  }
  try {
    const handles = await window.showOpenFilePicker({
      multiple: true,
      types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
    });
    if (!ctx.activeProjectId) { ctx.showToast('error', 'No active session'); return; }
    const files = await streamPdfsToOpfs(handles);
    if (files.length === 0) return;
    ctx.showToast('success', `📄 Sending ${files.length} PDF(s) for background parsing...`);
    void msg('IMPORT_LOCAL_PDF', { projectId: ctx.activeProjectId, files });
  } catch (err: unknown) {
    if ((err as { name?: string })?.name !== 'AbortError') ctx.showToast('error', 'PDF import failed');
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
