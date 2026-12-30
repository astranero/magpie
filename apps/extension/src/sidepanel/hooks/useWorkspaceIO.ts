import { useCallback, useEffect, useRef } from 'react';
import type { TFunction } from 'i18next';
import i18n from '../../i18n';
import {
  buildSavedNoteMarkdown,
  formatChatTranscriptMarkdown,
  hasExportableChatContent,
  type ExportableChatTurn,
} from '../../lib/chat-export';
import { contentHasTag } from '../../lib/frontmatter';
import {
  buildMarkdownBundle,
  classifyDroppedFiles,
  collectMarkdownFromFileList,
  pickFilesViaInput,
  stagePdfFilesAsBase64,
  triggerTextFileDownload,
} from '../../lib/file-picker-fallback';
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

type PdfFileSource = FileSystemFileHandle | File;

async function resolvePdfFile(source: PdfFileSource): Promise<File> {
  return 'getFile' in source && typeof source.getFile === 'function' ? source.getFile() : (source as File);
}

export async function streamPdfsToOpfs(
  handles: PdfFileSource[]
): Promise<Array<{ name: string; opfsName: string; size: number }>> {
  const root = await navigator.storage.getDirectory();
  const files: Array<{ name: string; opfsName: string; size: number }> = [];
  const createdNames: string[] = [];
  try {
    for (const h of handles) {
      const file = await resolvePdfFile(h);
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

async function exportWorkspaceAsSingleMarkdownBundle(
  ctx: UseWorkspaceIOArgs,
  wsTitle: string,
  docs: LocalDocument[]
): Promise<void> {
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      const content = doc.content || '';
      if (!content.includes('vesper-img://') && !content.includes('magpie-img://')) {
        return { title: doc.title, url: doc.url, capturedAt: doc.capturedAt, content };
      }
      const res = await msg('LIST_DOC_IMAGES', { docId: doc.id }).catch(() => null);
      const imgs = ((res as { images?: Array<{ imgId: string; dataUrl: string }> } | null)?.images || []);
      const dataById = new Map(imgs.map((im) => [im.imgId, im.dataUrl]));
      const inlined = content.replace(INTERNAL_IMG_REF_RE, (m, id: string) => dataById.get(id) ?? m);
      return { title: doc.title, url: doc.url, capturedAt: doc.capturedAt, content: inlined };
    })
  );
  const wsName = sanitizeSegment(wsTitle) || 'workspace';
  const fileName = `${wsName}-export.md`;
  triggerTextFileDownload(fileName, buildMarkdownBundle(wsTitle || 'Vesper Workspace', resolved));
  ctx.showToast('success', `Exported ${resolved.length} source(s) as ${fileName}`);
}

export async function runExportWorkspaceToFolder(ctx: UseWorkspaceIOArgs): Promise<void> {
  const project = ctx.projects.find((p) => p.id === ctx.activeProjectId);
  const exportableDocs = ctx.documents.filter(
    (doc) => doc.content && !contentHasTag(doc.content, 'research-source')
  );
  if (exportableDocs.length === 0) {
    ctx.showToast('error', 'Nothing to export in this workspace yet.');
    return;
  }
  if (typeof window.showDirectoryPicker !== 'function') {
    await exportWorkspaceAsSingleMarkdownBundle(ctx, project?.title || '', exportableDocs);
    return;
  }
  const files = exportableDocs.map((doc) => ({ id: doc.id, name: doc.title, content: doc.content }));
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

async function pickMarkdownSources(): Promise<File[]> {
  if (typeof window.showOpenFilePicker === 'function') {
    const handles = await window.showOpenFilePicker({
      multiple: true,
      types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }],
    });
    return Promise.all(handles.map((h) => h.getFile()));
  }
  return pickFilesViaInput({ accept: '.md,.markdown,text/markdown', multiple: true });
}

export async function runImportMarkdownFiles(ctx: UseWorkspaceIOArgs): Promise<void> {
  try {
    const picked = await pickMarkdownSources();
    if (picked.length === 0) return;
    ctx.setImporting(true);
    const files = await Promise.all(
      picked.map(async (file) => ({ name: file.name, content: await file.text() }))
    );
    await runSendImportedFiles(ctx, files);
  } catch (err: unknown) {
    if ((err as { name?: string })?.name !== 'AbortError') ctx.showToast('error', 'Import failed');
  } finally {
    ctx.setImporting(false);
  }
}

export async function runImportMarkdownFolder(ctx: UseWorkspaceIOArgs): Promise<void> {
  try {
    let files: Array<{ name: string; content: string }>;
    if (typeof window.showDirectoryPicker === 'function') {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      ctx.setImporting(true);
      files = await collectFolderMarkdownFiles(dirHandle);
    } else {
      const picked = await pickFilesViaInput({ directory: true, multiple: true });
      if (picked.length === 0) return;
      ctx.setImporting(true);
      files = await collectMarkdownFromFileList(picked);
    }
    if (files.length === 0) { ctx.showToast('error', 'No .md files found in that folder'); return; }
    await runSendImportedFiles(ctx, files);
  } catch (err: unknown) {
    if ((err as { name?: string })?.name !== 'AbortError') ctx.showToast('error', 'Import failed');
  } finally {
    ctx.setImporting(false);
  }
}

async function cleanupStagedOpfsBestEffort(names: readonly string[]): Promise<void> {
  if (names.length === 0) return;
  const root = await navigator.storage?.getDirectory?.().catch(() => null);
  if (root) await cleanupOpfsEntries(root, names);
}

type StagedPdfPayload =
  | { name: string; opfsName: string; size: number }
  | { name: string; base64: string; size: number };

async function stagePdfSourcesWithFallback(sources: PdfFileSource[]): Promise<StagedPdfPayload[]> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
    return stagePdfFilesAsBase64(sources);
  }
  try {
    return await streamPdfsToOpfs(sources);
  } catch (err) {
    if (err instanceof TypeError) {
      return stagePdfFilesAsBase64(sources);
    }
    throw err;
  }
}

function reportPdfImportError(err: unknown, showToast: ShowToastFn): void {
  if ((err as { name?: string })?.name === 'AbortError') return;
  showToast('error', err instanceof Error && err.message ? err.message : 'PDF import failed');
}

async function dispatchPdfSources(ctx: UseWorkspaceIOArgs, sources: PdfFileSource[]): Promise<void> {
  if (sources.length === 0) return;
  if (!ctx.activeProjectId) { ctx.showToast('error', 'No active session'); return; }
  let stagedNames: string[] = [];
  let accepted = false;
  try {
    ctx.setImporting(true);
    const files = await stagePdfSourcesWithFallback(sources);
    if (files.length === 0) return;
    stagedNames = files.flatMap((f) => ('opfsName' in f ? [f.opfsName] : []));
    const res = await msg('IMPORT_LOCAL_PDF', { projectId: ctx.activeProjectId, files });
    if (!res.success) {
      await cleanupStagedOpfsBestEffort(stagedNames);
      stagedNames = [];
      ctx.showToast('error', (res.error as string) || 'PDF import failed');
      return;
    }
    accepted = true;
    ctx.showToast('success', `📄 Sending ${files.length} PDF(s) for background parsing...`);
  } catch (err: unknown) {
    if (!accepted) await cleanupStagedOpfsBestEffort(stagedNames);
    reportPdfImportError(err, ctx.showToast);
  } finally {
    ctx.setImporting(false);
  }
}

export async function runImportPdfFiles(ctx: UseWorkspaceIOArgs): Promise<void> {
  try {
    const sources: PdfFileSource[] =
      typeof window.showOpenFilePicker === 'function'
        ? await window.showOpenFilePicker({
            multiple: true,
            types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }],
          })
        : await pickFilesViaInput({ accept: '.pdf,application/pdf', multiple: true });
    await dispatchPdfSources(ctx, sources);
  } catch (err: unknown) {
    if ((err as { name?: string })?.name !== 'AbortError') ctx.showToast('error', 'PDF import failed');
  }
}

async function importDroppedMarkdownFiles(ctx: UseWorkspaceIOArgs, markdown: File[]): Promise<void> {
  ctx.setImporting(true);
  try {
    const files = await Promise.all(markdown.map(async (f) => ({ name: f.name, content: await f.text() })));
    await runSendImportedFiles(ctx, files);
  } catch {
    ctx.showToast('error', 'Failed to read dropped markdown file(s)');
  } finally {
    ctx.setImporting(false);
  }
}

export async function runImportDroppedFiles(
  ctx: UseWorkspaceIOArgs,
  dropped: File[],
  onAttachImage?: (file: File) => void | Promise<void>
): Promise<void> {
  const { markdown, pdfs, images, unsupported } = classifyDroppedFiles(dropped);
  const willImportDocs = markdown.length > 0 || pdfs.length > 0;
  const attachedImage = images.length > 0 && Boolean(onAttachImage);
  if (attachedImage) {
    await onAttachImage!(images[0]);
    if (images.length > 1 && !willImportDocs) {
      ctx.showToast('info', `Attached ${images[0].name} (1 image per message — ${images.length - 1} extra skipped)`);
    }
  }
  if (markdown.length > 0) await importDroppedMarkdownFiles(ctx, markdown);
  if (pdfs.length > 0) await dispatchPdfSources(ctx, pdfs);
  if (!willImportDocs && !attachedImage && (unsupported.length > 0 || images.length > 0)) {
    ctx.showToast('error', 'Drop .pdf, .md, or image files to add them to Vesper.');
  }
}

export async function runSaveNoteToWorkspace(
  ctx: UseWorkspaceIOArgs,
  answerText: string,
  promptText?: string,
  model?: string
): Promise<boolean> {
  if (!ctx.activeProjectId) {
    ctx.showToast('error', 'No active session');
    return false;
  }
  const note = buildSavedNoteMarkdown(answerText, promptText, { model });
  const res = await msg('IMPORT_LOCAL_MD', {
    projectId: ctx.activeProjectId,
    files: [{ name: note.fileName, content: note.content }],
  });
  if (res.success && Number(res.imported) > 0) {
    ctx.showToast('success', `✓ Saved note to workspace: "${note.title.slice(0, 42)}"`);
    void ctx.loadDocuments(ctx.activeProjectId);
    return true;
  }
  ctx.showToast('error', String(res.error || 'Could not save note'));
  return false;
}

export function runExportChatTranscript(
  ctx: UseWorkspaceIOArgs,
  messages: ExportableChatTurn[]
): void {
  if (!hasExportableChatContent(messages)) {
    ctx.showToast('error', 'Nothing to export in this chat yet.');
    return;
  }
  const project = ctx.projects.find((p) => p.id === ctx.activeProjectId);
  const wsTitle = project?.title || 'Vesper';
  const dateStamp = new Date().toISOString().slice(0, 10);
  const fileName = `${sanitizeSegment(wsTitle) || 'vesper'}-chat-${dateStamp}.md`;
  triggerTextFileDownload(fileName, formatChatTranscriptMarkdown(wsTitle, messages));
  ctx.showToast('success', `Exported chat as ${fileName}`);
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
  const importDroppedFiles = useCallback(
    (files: File[], onAttachImage?: (file: File) => void | Promise<void>) =>
      runImportDroppedFiles(ctxRef.current, files, onAttachImage),
    []
  );
  const saveNoteToWorkspace = useCallback(
    (answerText: string, promptText?: string, model?: string) =>
      runSaveNoteToWorkspace(ctxRef.current, answerText, promptText, model),
    []
  );
  const exportChatTranscript = useCallback(
    (messages: ExportableChatTurn[]) => runExportChatTranscript(ctxRef.current, messages),
    []
  );

  return {
    exportWorkspaceToFolder,
    importMarkdownFiles,
    importMarkdownFolder,
    importPdfFiles,
    importDroppedFiles,
    saveNoteToWorkspace,
    exportChatTranscript,
  };
}
