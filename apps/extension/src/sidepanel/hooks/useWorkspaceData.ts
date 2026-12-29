import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { TFunction } from 'i18next';
import { set } from 'idb-keyval';
import type { Chat, ChatMessage, LocalDocument, Project, TabInfo, View } from '../types';
import { DEFAULT_TITLE_RE, msg, type ShowToastFn } from './sidepanelUtils';

interface UseWorkspaceDataArgs {
  tabInfo: TabInfo | null;
  showToast: ShowToastFn;
  docReturnViewRef: MutableRefObject<'lore' | 'chat'>;
  setView: (view: View) => void;
  setMessages: React.Dispatch<React.SetStateAction<Record<string, ChatMessage[]>>>;
  t: TFunction;
}

export interface WorkspaceCtx extends UseWorkspaceDataArgs {
  projects: Project[];
  activeProjectId: string;
  confirmDeleteProjectId: string;
  documents: LocalDocument[];
  setProjects: React.Dispatch<React.SetStateAction<Project[]>>;
  setActiveProjectId: React.Dispatch<React.SetStateAction<string>>;
  setActiveChatId: React.Dispatch<React.SetStateAction<string>>;
  setEditingProjectId: React.Dispatch<React.SetStateAction<string>>;
  setConfirmDeleteProjectId: React.Dispatch<React.SetStateAction<string>>;
  setDocuments: React.Dispatch<React.SetStateAction<LocalDocument[]>>;
  setGlobalDocuments: React.Dispatch<React.SetStateAction<LocalDocument[]>>;
  setDocCount: React.Dispatch<React.SetStateAction<number>>;
  setActiveDocumentId: React.Dispatch<React.SetStateAction<string | null>>;
  setHighlightAnchorId: React.Dispatch<React.SetStateAction<string | null>>;
  setCapturing: React.Dispatch<React.SetStateAction<boolean>>;
  hydratedGlobalDocIdsRef: MutableRefObject<string[]>;
  openDocReqIdRef: MutableRefObject<number>;
  confirmDeleteTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  loadDocsSeqRef: MutableRefObject<number>;
  loadChatsSeqRef: MutableRefObject<number>;
}

function clearConfirmDeleteTimer(timerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>): void {
  if (timerRef.current !== null) {
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }
}

const INTERNAL_IMG_REF_RE = /(?:vesper|magpie)-img:\/\/([^\s)"'>]+)/g;

async function resolveFullDocContent(doc: LocalDocument): Promise<string> {
  let content = doc.content || '';
  const res = await msg('GET_DOCUMENT', { docId: doc.id });
  const fullContent = res.success ? (res.document as LocalDocument | undefined)?.content : undefined;
  if (fullContent) content = fullContent;
  if (!content || (!content.includes('vesper-img://') && !content.includes('magpie-img://'))) return content;
  const imgRes = await msg('LIST_DOC_IMAGES', { docId: doc.id }).catch(() => null);
  const imgs = ((imgRes as { images?: Array<{ imgId: string; dataUrl: string }> } | null)?.images || []);
  const dataUrlById = new Map(imgs.map((im) => [im.imgId, im.dataUrl]));
  return content.replace(INTERNAL_IMG_REF_RE, (match, id: string) => dataUrlById.get(id) ?? match);
}

function triggerMarkdownDownload(title: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${title.replace(/[/\\?%*:|"<>]/g, '-')}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

export const MAX_HYDRATED_GLOBAL_DOCS = 5;

export function stripToFrontmatter(content: string | undefined): string {
  const c = content || '';
  if (!c.startsWith('---')) return '';
  const end = c.indexOf('\n---', 3);
  return end === -1 ? c.slice(0, 600) : c.slice(0, end + 4);
}

export function advanceHydratedLru(
  hydratedIds: string[],
  docId: string,
  maxHydrated = MAX_HYDRATED_GLOBAL_DOCS
): { nextLru: string[]; evicted: Set<string> } {
  const nextLru = [...hydratedIds.filter((id) => id !== docId), docId];
  const evicted = new Set<string>();
  while (nextLru.length > maxHydrated) {
    const oldest = nextLru.shift();
    if (oldest) evicted.add(oldest);
  }
  return { nextLru, evicted };
}

export function applyHydratedDocUpdate(
  prev: LocalDocument[],
  full: LocalDocument,
  evicted: ReadonlySet<string>
): LocalDocument[] {
  let found = false;
  const next = prev.map((d) => {
    if (d.id === full.id) {
      found = true;
      return full;
    }
    if (evicted.has(d.id)) {
      return { ...d, content: stripToFrontmatter(d.content) };
    }
    return d;
  });
  return found ? next : [...next, full];
}

export async function runLoadProjects(ctx: WorkspaceCtx): Promise<void> {
  const res = await msg('LIST_PROJECTS');
  if (!res.success || !Array.isArray(res.projects)) return;
  const proj = res.projects as Project[];
  ctx.setProjects(proj);
  if (proj.length > 0) {
    ctx.setActiveProjectId((prev) => (prev && proj.some((p) => p.id === prev) ? prev : proj[0].id));
    return;
  }
  const createRes = await msg('CREATE_PROJECT', { title: 'Default Session' });
  if (createRes.success) {
    const newId = createRes.id as string;
    ctx.setProjects([{ id: newId, title: 'Default Session', createdAt: '', updatedAt: '' }]);
    ctx.setActiveProjectId(newId);
  }
}

export async function runLoadChats(ctxRef: MutableRefObject<WorkspaceCtx>, projectId: string): Promise<void> {
  if (!projectId) return;
  const seq = ++ctxRef.current.loadChatsSeqRef.current;
  const res = await msg('LIST_CHATS', { projectId });
  if (!res.success || !Array.isArray(res.chats)) return;
  if (ctxRef.current.activeProjectId !== projectId || seq !== ctxRef.current.loadChatsSeqRef.current) return;
  const ch = res.chats as Chat[];
  if (ch.length === 0) { ctxRef.current.setActiveChatId(''); return; }
  ctxRef.current.setActiveChatId((prev) => (prev && ch.some((c) => c.id === prev) ? prev : ch[0].id));
}

async function runCreateNewProject(ctx: WorkspaceCtx): Promise<void> {
  const title = ctx.tabInfo?.title?.trim()
    ? ctx.tabInfo.title
    : 'Session ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const res = await msg('CREATE_PROJECT', { title });
  if (!res.success) return;
  const newId = res.id as string;
  await runLoadProjects(ctx);
  ctx.setActiveProjectId(newId);
  msg('ENSURE_PROJECT_SUBFOLDER', { projectId: newId }).catch(() => {});
}

async function runRenameProject(ctx: WorkspaceCtx, newTitle: string): Promise<void> {
  ctx.setEditingProjectId('');
  const trimmed = newTitle.trim();
  if (!ctx.activeProjectId || !trimmed) return;
  const currentProject = ctx.projects.find((p) => p.id === ctx.activeProjectId);
  if (!currentProject || trimmed === currentProject.title) return;
  await msg('UPDATE_PROJECT', { id: ctx.activeProjectId, title: trimmed });
  await runLoadProjects(ctx);
}

export async function runDeleteProject(ctx: WorkspaceCtx): Promise<void> {
  const targetProjectId = ctx.activeProjectId;
  if (!targetProjectId) return;
  if (ctx.confirmDeleteProjectId !== targetProjectId) {
    clearConfirmDeleteTimer(ctx.confirmDeleteTimerRef);
    ctx.setConfirmDeleteProjectId(targetProjectId);
    ctx.confirmDeleteTimerRef.current = setTimeout(() => {
      ctx.confirmDeleteTimerRef.current = null;
      ctx.setConfirmDeleteProjectId('');
    }, 3000);
    return;
  }
  clearConfirmDeleteTimer(ctx.confirmDeleteTimerRef);
  ctx.setConfirmDeleteProjectId('');
  const res = await msg('DELETE_PROJECT', { id: targetProjectId });
  if (!res.success) {
    ctx.showToast('error', (res.error as string) || 'Failed to delete workspace');
    await runLoadProjects(ctx);
    return;
  }
  ctx.setActiveProjectId('');
  ctx.setActiveChatId('');
  ctx.setDocuments([]);
  ctx.setMessages({});
  await runLoadProjects(ctx);
}

async function runAutoNameProject(ctx: WorkspaceCtx, candidate: string): Promise<void> {
  const project = ctx.projects.find((p) => p.id === ctx.activeProjectId);
  if (!project || !DEFAULT_TITLE_RE.test(project.title.trim())) return;
  const title = candidate.replace(/\s+/g, ' ').trim().replace(/[.?!]+$/, '').slice(0, 60);
  if (title.length < 4) return;
  await msg('UPDATE_PROJECT', { id: ctx.activeProjectId, title });
  await runLoadProjects(ctx);
}

async function runSaveWorkspaceRules(ctx: WorkspaceCtx, rules: string): Promise<void> {
  if (!ctx.activeProjectId) return;
  await msg('UPDATE_PROJECT', { id: ctx.activeProjectId, rules });
  await runLoadProjects(ctx);
  ctx.showToast('success', 'Workspace instructions saved');
}

export function mergeGlobalDocumentsPreservingHydrated(
  prev: LocalDocument[],
  incoming: LocalDocument[],
  hydratedIds: readonly string[]
): LocalDocument[] {
  if (hydratedIds.length === 0) return incoming;
  const hydratedSet = new Set(hydratedIds);
  const prevHydrated = new Map<string, string>();
  for (const d of prev) {
    if (hydratedSet.has(d.id) && d.content) prevHydrated.set(d.id, d.content);
  }
  if (prevHydrated.size === 0) return incoming;
  return incoming.map((d) => {
    const existingContent = prevHydrated.get(d.id);
    if (existingContent && (!d.content || d.content.length < existingContent.length)) {
      return { ...d, content: existingContent };
    }
    return d;
  });
}

export async function runLoadDocuments(
  ctxRef: MutableRefObject<WorkspaceCtx>,
  projectId: string
): Promise<void> {
  if (!projectId) return;
  const seq = ++ctxRef.current.loadDocsSeqRef.current;
  const res = await msg('LIST_DOCUMENTS', { projectId });
  if (ctxRef.current.activeProjectId !== projectId || seq !== ctxRef.current.loadDocsSeqRef.current) return;
  if (res.success && Array.isArray(res.documents)) {
    const docs = res.documents as LocalDocument[];
    ctxRef.current.setDocuments(docs);
    ctxRef.current.setDocCount(docs.length);
  }
  const globalRes = await msg('LIST_DOCUMENTS');
  if (ctxRef.current.activeProjectId !== projectId || seq !== ctxRef.current.loadDocsSeqRef.current) return;
  if (globalRes.success && Array.isArray(globalRes.documents)) {
    const incoming = globalRes.documents as LocalDocument[];
    const incomingIds = new Set(incoming.map((d) => d.id));
    const ctx = ctxRef.current;
    ctx.hydratedGlobalDocIdsRef.current = ctx.hydratedGlobalDocIdsRef.current.filter((id) => incomingIds.has(id));
    ctx.setGlobalDocuments((prev) =>
      mergeGlobalDocumentsPreservingHydrated(prev, incoming, ctx.hydratedGlobalDocIdsRef.current)
    );
  }
}

async function runMutateDocumentLink(
  ctxRef: MutableRefObject<WorkspaceCtx>,
  action: 'LINK_DOCUMENT' | 'UNLINK_DOCUMENT',
  docId: string
): Promise<void> {
  const projectId = ctxRef.current.activeProjectId;
  if (!projectId) return;
  await msg(action, { projectId, docId });
  void runLoadDocuments(ctxRef, projectId);
}

async function runOpenDocById(ctx: WorkspaceCtx, docId: string, anchorId?: string | null, returnView?: 'lore' | 'chat'): Promise<void> {
  const reqId = ++ctx.openDocReqIdRef.current;
  const inProject = ctx.documents.find((d) => d.id === docId);
  if (!inProject?.content) {
    const res = await msg('GET_DOCUMENT', { docId });
    if (reqId !== ctx.openDocReqIdRef.current) return;
    if (res.success && res.document) {
      const full = res.document as LocalDocument;
      const { nextLru, evicted } = advanceHydratedLru(ctx.hydratedGlobalDocIdsRef.current, full.id);
      ctx.hydratedGlobalDocIdsRef.current = nextLru;
      ctx.setGlobalDocuments((prev) => applyHydratedDocUpdate(prev, full, evicted));
    }
  }
  if (reqId !== ctx.openDocReqIdRef.current) return;
  if (returnView) ctx.docReturnViewRef.current = returnView;
  ctx.setActiveDocumentId(docId);
  ctx.setHighlightAnchorId(anchorId || null);
  ctx.setView('document');
}

async function runCapturePage(ctxRef: MutableRefObject<WorkspaceCtx>): Promise<void> {
  const ctx = ctxRef.current;
  if (!ctx.tabInfo) { ctx.showToast('error', 'Navigate to a web page first'); return; }
  ctx.setCapturing(true);
  const res = await msg('CAPTURE_PAGE', {});
  ctxRef.current.setCapturing(false);
  if (res.success) {
    const where = res.linkedTo ? 'workspace' : 'library';
    ctxRef.current.showToast('success', `✓ Captured to ${where}: "${((res.title as string) || '').slice(0, 40)}…" (${res.chunkCount} chunks)`);
    if (ctxRef.current.activeProjectId) void runLoadDocuments(ctxRef, ctxRef.current.activeProjectId);
  } else {
    ctxRef.current.showToast('error', (res.error as string) || 'Capture failed');
  }
}

export async function runDeleteDoc(ctxRef: MutableRefObject<WorkspaceCtx>, id: string): Promise<void> {
  const projectId = ctxRef.current.activeProjectId;
  const removed = ctxRef.current.documents.find((d) => d.id === id);
  const res = await msg('DELETE_DOCUMENT', { docId: id });
  if (!res.success) {
    ctxRef.current.showToast('error', (res.error as string) || 'Failed to delete document');
    if (projectId) void runLoadDocuments(ctxRef, projectId);
    return;
  }
  ctxRef.current.setDocuments((prev) => prev.filter((d) => d.id !== id));
  ctxRef.current.setDocCount((prev) => Math.max(0, prev - 1));
  if (removed) {
    ctxRef.current.showToast('success', ctxRef.current.t('toast.deletedPermanently', { title: removed.title.slice(0, 30) }));
  }
  if (projectId) void runLoadDocuments(ctxRef, projectId);
}

async function runToggleDoc(ctxRef: MutableRefObject<WorkspaceCtx>, id: string, enabled: boolean): Promise<void> {
  const projectId = ctxRef.current.activeProjectId;
  ctxRef.current.setDocuments((prev) => prev.map((d) => (d.id === id ? { ...d, enabled } : d)));
  await msg('UPDATE_DOCUMENT_SELECTION', { docId: id, enabled });
  if (projectId) void runLoadDocuments(ctxRef, projectId);
}

async function runToggleAllDocs(
  ctxRef: MutableRefObject<WorkspaceCtx>,
  docIds: string[],
  enabled: boolean
): Promise<void> {
  if (docIds.length === 0) return;
  const projectId = ctxRef.current.activeProjectId;
  const targetSet = new Set(docIds);
  ctxRef.current.setDocuments((prev) => prev.map((d) => (targetSet.has(d.id) ? { ...d, enabled } : d)));
  await Promise.all(docIds.map((docId) => msg('UPDATE_DOCUMENT_SELECTION', { docId, enabled })));
  if (projectId) void runLoadDocuments(ctxRef, projectId);
}

async function runDownloadDoc(ctx: WorkspaceCtx, doc: LocalDocument): Promise<void> {
  const content = await resolveFullDocContent(doc);
  if (!content) { ctx.showToast('error', 'Content not available for download.'); return; }
  triggerMarkdownDownload(doc.title, content);
}

async function runCleanupOrphans(ctxRef: MutableRefObject<WorkspaceCtx>): Promise<void> {
  const res = await msg('CLEANUP_ORPHANS');
  const ctx = ctxRef.current;
  if (!res.success) { ctx.showToast('error', (res.error as string) || 'Cleanup failed'); return; }
  const n = res.deleted as number;
  ctx.showToast('success', n > 0 ? `Removed ${n} unlinked document${n === 1 ? '' : 's'} from library` : 'No unlinked documents found');
  if (ctx.activeProjectId) void runLoadDocuments(ctxRef, ctx.activeProjectId);
}

function useWorkspaceCallbacks(ctxRef: MutableRefObject<WorkspaceCtx>) {
  const loadProjects = useCallback(() => runLoadProjects(ctxRef.current), [ctxRef]);
  const loadChats = useCallback((projectId: string) => runLoadChats(ctxRef, projectId), [ctxRef]);
  const createNewProject = useCallback(() => runCreateNewProject(ctxRef.current), [ctxRef]);
  const handleProjectRenameSubmit = useCallback((title: string) => runRenameProject(ctxRef.current, title), [ctxRef]);
  const deleteProject = useCallback(() => runDeleteProject(ctxRef.current), [ctxRef]);
  const maybeAutoNameProject = useCallback((c: string) => runAutoNameProject(ctxRef.current, c), [ctxRef]);
  const saveWorkspaceRules = useCallback((r: string) => runSaveWorkspaceRules(ctxRef.current, r), [ctxRef]);
  const loadDocuments = useCallback((pid: string) => runLoadDocuments(ctxRef, pid), [ctxRef]);
  const openDocById = useCallback((id: string, anchor?: string | null, rv?: 'lore' | 'chat') => runOpenDocById(ctxRef.current, id, anchor, rv), [ctxRef]);
  const linkDocument = useCallback((id: string) => runMutateDocumentLink(ctxRef, 'LINK_DOCUMENT', id), [ctxRef]);
  const unlinkDocument = useCallback((id: string) => runMutateDocumentLink(ctxRef, 'UNLINK_DOCUMENT', id), [ctxRef]);
  const capture = useCallback(() => runCapturePage(ctxRef), [ctxRef]);
  const deleteDoc = useCallback((id: string) => runDeleteDoc(ctxRef, id), [ctxRef]);
  const toggleDoc = useCallback((id: string, enabled: boolean) => runToggleDoc(ctxRef, id, enabled), [ctxRef]);
  const toggleAllDocs = useCallback((ids: string[], enabled: boolean) => runToggleAllDocs(ctxRef, ids, enabled), [ctxRef]);
  const downloadDoc = useCallback((doc: LocalDocument) => runDownloadDoc(ctxRef.current, doc), [ctxRef]);
  const cleanupOrphans = useCallback(() => runCleanupOrphans(ctxRef), [ctxRef]);

  return {
    loadProjects, loadChats, createNewProject, handleProjectRenameSubmit, deleteProject,
    maybeAutoNameProject, saveWorkspaceRules, loadDocuments, openDocById, linkDocument,
    unlinkDocument, capture, deleteDoc, toggleDoc, toggleAllDocs, downloadDoc, cleanupOrphans,
  };
}

export function useWorkspaceData(args: UseWorkspaceDataArgs) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [activeChatId, setActiveChatId] = useState<string>('');
  const [editingProjectId, setEditingProjectId] = useState<string>('');
  const [confirmDeleteProjectId, setConfirmDeleteProjectId] = useState<string>('');
  const [documents, setDocuments] = useState<LocalDocument[]>([]);
  const [globalDocuments, setGlobalDocuments] = useState<LocalDocument[]>([]);
  const [docCount, setDocCount] = useState(0);
  const [activeDocumentId, setActiveDocumentId] = useState<string | null>(null);
  const [highlightAnchorId, setHighlightAnchorId] = useState<string | null>(null);
  const [loreSearchQuery, setLoreSearchQuery] = useState('');
  const [capturing, setCapturing] = useState(false);
  const hydratedGlobalDocIdsRef = useRef<string[]>([]);
  const openDocReqIdRef = useRef(0);
  const confirmDeleteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadDocsSeqRef = useRef(0);
  const loadChatsSeqRef = useRef(0);

  const ctxRef = useRef<WorkspaceCtx>({
    ...args, projects, activeProjectId, confirmDeleteProjectId, documents,
    setProjects, setActiveProjectId, setActiveChatId, setEditingProjectId,
    setConfirmDeleteProjectId, setDocuments, setGlobalDocuments, setDocCount,
    setActiveDocumentId, setHighlightAnchorId, setCapturing, hydratedGlobalDocIdsRef,
    openDocReqIdRef, confirmDeleteTimerRef, loadDocsSeqRef, loadChatsSeqRef,
  });
  ctxRef.current = {
    ...args, projects, activeProjectId, confirmDeleteProjectId, documents,
    setProjects, setActiveProjectId, setActiveChatId, setEditingProjectId,
    setConfirmDeleteProjectId, setDocuments, setGlobalDocuments, setDocCount,
    setActiveDocumentId, setHighlightAnchorId, setCapturing, hydratedGlobalDocIdsRef,
    openDocReqIdRef, confirmDeleteTimerRef, loadDocsSeqRef, loadChatsSeqRef,
  };

  const actions = useWorkspaceCallbacks(ctxRef);
  const { loadProjects, loadDocuments, loadChats } = actions;

  useEffect(() => () => clearConfirmDeleteTimer(confirmDeleteTimerRef), []);
  useEffect(() => { void loadProjects(); }, [loadProjects]);
  useEffect(() => {
    clearConfirmDeleteTimer(confirmDeleteTimerRef);
    setConfirmDeleteProjectId('');
    if (!activeProjectId) return;
    set('ara-active-project-id', activeProjectId).catch(console.error);
    void loadDocuments(activeProjectId);
    void loadChats(activeProjectId);
  }, [activeProjectId, loadDocuments, loadChats]);

  return {
    projects, activeProjectId, setActiveProjectId, activeChatId, setActiveChatId,
    editingProjectId, setEditingProjectId, confirmDeleteProjectId,
    documents, globalDocuments, docCount, activeDocumentId, setActiveDocumentId,
    highlightAnchorId, setHighlightAnchorId, loreSearchQuery, setLoreSearchQuery,
    capturing, ...actions,
  };
}
