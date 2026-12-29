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

interface WorkspaceCtx extends UseWorkspaceDataArgs {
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
}

async function resolveFullDocContent(doc: LocalDocument): Promise<string> {
  let content = doc.content || '';
  const res = await msg('GET_DOCUMENT', { docId: doc.id });
  const fullContent = res.success ? (res.document as LocalDocument | undefined)?.content : undefined;
  if (fullContent) content = fullContent;
  if (!content || !content.includes('magpie-img://')) return content;
  const imgRes = await msg('LIST_DOC_IMAGES', { docId: doc.id }).catch(() => null);
  const imgs = ((imgRes as { images?: Array<{ imgId: string; dataUrl: string }> } | null)?.images || []);
  for (const im of imgs) {
    content = content.split(`magpie-img://${im.imgId}`).join(im.dataUrl);
  }
  return content;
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

function upsertHydratedDocLru(prev: LocalDocument[], full: LocalDocument): LocalDocument[] {
  const filtered = prev.filter((d) => d.id !== full.id);
  const next = [...filtered, full];
  return next.length > 5 ? next.slice(next.length - 5) : next;
}

async function runLoadProjects(ctx: WorkspaceCtx): Promise<void> {
  const res = await msg('LIST_PROJECTS');
  if (!res.success || !Array.isArray(res.projects)) return;
  const proj = res.projects as Project[];
  ctx.setProjects(proj);
  if (proj.length > 0) {
    ctx.setActiveProjectId((prev) => (prev ? prev : proj[0].id));
    return;
  }
  const createRes = await msg('CREATE_PROJECT', { title: 'Default Session' });
  if (createRes.success) {
    const newId = createRes.id as string;
    ctx.setProjects([{ id: newId, title: 'Default Session', createdAt: '', updatedAt: '' }]);
    ctx.setActiveProjectId(newId);
  }
}

async function runLoadChats(ctx: WorkspaceCtx, projectId: string): Promise<void> {
  const res = await msg('LIST_CHATS', { projectId });
  if (!res.success || !Array.isArray(res.chats)) return;
  const ch = res.chats as Chat[];
  if (ch.length === 0) { ctx.setActiveChatId(''); return; }
  ctx.setActiveChatId((prev) => (prev && ch.some((c) => c.id === prev) ? prev : ch[0].id));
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

async function runDeleteProject(ctx: WorkspaceCtx): Promise<void> {
  if (!ctx.activeProjectId) return;
  if (ctx.confirmDeleteProjectId !== ctx.activeProjectId) {
    ctx.setConfirmDeleteProjectId(ctx.activeProjectId);
    setTimeout(() => ctx.setConfirmDeleteProjectId(''), 3000);
    return;
  }
  ctx.setConfirmDeleteProjectId('');
  await msg('DELETE_PROJECT', { id: ctx.activeProjectId });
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

async function runLoadDocuments(ctx: WorkspaceCtx, projectId: string): Promise<void> {
  const res = await msg('LIST_DOCUMENTS', { projectId });
  if (res.success && Array.isArray(res.documents)) {
    const docs = res.documents as LocalDocument[];
    ctx.setDocuments(docs);
    ctx.setDocCount(docs.length);
  }
  const globalRes = await msg('LIST_DOCUMENTS');
  if (globalRes.success && Array.isArray(globalRes.documents)) {
    ctx.setGlobalDocuments(globalRes.documents as LocalDocument[]);
  }
}

async function runMutateDocumentLink(ctx: WorkspaceCtx, action: 'LINK_DOCUMENT' | 'UNLINK_DOCUMENT', docId: string): Promise<void> {
  if (!ctx.activeProjectId) return;
  await msg(action, { projectId: ctx.activeProjectId, docId });
  void runLoadDocuments(ctx, ctx.activeProjectId);
}

async function runOpenDocById(ctx: WorkspaceCtx, docId: string, anchorId?: string | null, returnView?: 'lore' | 'chat'): Promise<void> {
  const inProject = ctx.documents.find((d) => d.id === docId);
  if (!inProject?.content) {
    const res = await msg('GET_DOCUMENT', { docId });
    if (res.success && res.document) {
      ctx.setGlobalDocuments((prev) => upsertHydratedDocLru(prev, res.document as LocalDocument));
    }
  }
  if (returnView) ctx.docReturnViewRef.current = returnView;
  ctx.setActiveDocumentId(docId);
  ctx.setHighlightAnchorId(anchorId || null);
  ctx.setView('document');
}

async function runCapturePage(ctx: WorkspaceCtx): Promise<void> {
  if (!ctx.tabInfo) { ctx.showToast('error', 'Navigate to a web page first'); return; }
  ctx.setCapturing(true);
  const res = await msg('CAPTURE_PAGE', {});
  ctx.setCapturing(false);
  if (res.success) {
    const where = res.linkedTo ? 'workspace' : 'library';
    ctx.showToast('success', `✓ Captured to ${where}: "${((res.title as string) || '').slice(0, 40)}…" (${res.chunkCount} chunks)`);
    if (ctx.activeProjectId) void runLoadDocuments(ctx, ctx.activeProjectId);
  } else {
    ctx.showToast('error', (res.error as string) || 'Capture failed');
  }
}

async function runDeleteDoc(ctx: WorkspaceCtx, id: string): Promise<void> {
  const removed = ctx.documents.find((d) => d.id === id);
  ctx.setDocuments((prev) => prev.filter((d) => d.id !== id));
  ctx.setDocCount((prev) => Math.max(0, prev - 1));
  await msg('DELETE_DOCUMENT', { docId: id });
  if (removed) ctx.showToast('success', ctx.t('toast.deletedPermanently', { title: removed.title.slice(0, 30) }));
  void runLoadDocuments(ctx, ctx.activeProjectId);
}

async function runToggleDoc(ctx: WorkspaceCtx, id: string, enabled: boolean): Promise<void> {
  ctx.setDocuments((prev) => prev.map((d) => (d.id === id ? { ...d, enabled } : d)));
  await msg('UPDATE_DOCUMENT_SELECTION', { docId: id, enabled });
  void runLoadDocuments(ctx, ctx.activeProjectId);
}

async function runDownloadDoc(ctx: WorkspaceCtx, doc: LocalDocument): Promise<void> {
  const content = await resolveFullDocContent(doc);
  if (!content) { ctx.showToast('error', 'Content not available for download.'); return; }
  triggerMarkdownDownload(doc.title, content);
}

async function runCleanupOrphans(ctx: WorkspaceCtx): Promise<void> {
  const res = await msg('CLEANUP_ORPHANS');
  if (!res.success) { ctx.showToast('error', (res.error as string) || 'Cleanup failed'); return; }
  const n = res.deleted as number;
  ctx.showToast('success', n > 0 ? `Removed ${n} unlinked document${n === 1 ? '' : 's'} from library` : 'No unlinked documents found');
  if (ctx.activeProjectId) void runLoadDocuments(ctx, ctx.activeProjectId);
}

function useWorkspaceCallbacks(ctxRef: MutableRefObject<WorkspaceCtx>) {
  const loadProjects = useCallback(() => runLoadProjects(ctxRef.current), [ctxRef]);
  const loadChats = useCallback((projectId: string) => runLoadChats(ctxRef.current, projectId), [ctxRef]);
  const createNewProject = useCallback(() => runCreateNewProject(ctxRef.current), [ctxRef]);
  const handleProjectRenameSubmit = useCallback((title: string) => runRenameProject(ctxRef.current, title), [ctxRef]);
  const deleteProject = useCallback(() => runDeleteProject(ctxRef.current), [ctxRef]);
  const maybeAutoNameProject = useCallback((c: string) => runAutoNameProject(ctxRef.current, c), [ctxRef]);
  const saveWorkspaceRules = useCallback((r: string) => runSaveWorkspaceRules(ctxRef.current, r), [ctxRef]);
  const loadDocuments = useCallback((pid: string) => runLoadDocuments(ctxRef.current, pid), [ctxRef]);
  const openDocById = useCallback((id: string, anchor?: string | null, rv?: 'lore' | 'chat') => runOpenDocById(ctxRef.current, id, anchor, rv), [ctxRef]);
  const linkDocument = useCallback((id: string) => runMutateDocumentLink(ctxRef.current, 'LINK_DOCUMENT', id), [ctxRef]);
  const unlinkDocument = useCallback((id: string) => runMutateDocumentLink(ctxRef.current, 'UNLINK_DOCUMENT', id), [ctxRef]);
  const capture = useCallback(() => runCapturePage(ctxRef.current), [ctxRef]);
  const deleteDoc = useCallback((id: string) => runDeleteDoc(ctxRef.current, id), [ctxRef]);
  const toggleDoc = useCallback((id: string, enabled: boolean) => runToggleDoc(ctxRef.current, id, enabled), [ctxRef]);
  const downloadDoc = useCallback((doc: LocalDocument) => runDownloadDoc(ctxRef.current, doc), [ctxRef]);
  const cleanupOrphans = useCallback(() => runCleanupOrphans(ctxRef.current), [ctxRef]);

  return {
    loadProjects, loadChats, createNewProject, handleProjectRenameSubmit, deleteProject,
    maybeAutoNameProject, saveWorkspaceRules, loadDocuments, openDocById, linkDocument,
    unlinkDocument, capture, deleteDoc, toggleDoc, downloadDoc, cleanupOrphans,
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

  const ctxRef = useRef<WorkspaceCtx>({
    ...args, projects, activeProjectId, confirmDeleteProjectId, documents,
    setProjects, setActiveProjectId, setActiveChatId, setEditingProjectId,
    setConfirmDeleteProjectId, setDocuments, setGlobalDocuments, setDocCount,
    setActiveDocumentId, setHighlightAnchorId, setCapturing,
  });
  ctxRef.current = {
    ...args, projects, activeProjectId, confirmDeleteProjectId, documents,
    setProjects, setActiveProjectId, setActiveChatId, setEditingProjectId,
    setConfirmDeleteProjectId, setDocuments, setGlobalDocuments, setDocCount,
    setActiveDocumentId, setHighlightAnchorId, setCapturing,
  };

  const actions = useWorkspaceCallbacks(ctxRef);
  const { loadProjects, loadDocuments, loadChats } = actions;

  useEffect(() => { void loadProjects(); }, [loadProjects]);
  useEffect(() => {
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
