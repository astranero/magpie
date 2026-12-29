import { timeAgo } from '../../lib/format';
import type { ChatViewProps } from '../components/ChatView';
import type { ChatMessage, Flashcard, QuizQuestion } from '../types';
import { downscaleImage, isLocalLlmEndpoint, msg, resolveCitations } from './sidepanelUtils';
import type { SidepanelController } from './useSidepanelController';

const EMPTY_MESSAGES: ChatMessage[] = [];

function createUnaryMemo<A extends object, R>() {
  const cache = new WeakMap<A, R>();
  return (dep: A, build: () => R): R => {
    const existing = cache.get(dep);
    if (existing !== undefined) return existing;
    const created = build();
    cache.set(dep, created);
    return created;
  };
}

function createBinaryMemo<A extends object, B extends object, R>() {
  const cache = new WeakMap<A, WeakMap<B, R>>();
  return (depA: A, depB: B, build: () => R): R => {
    let inner = cache.get(depA);
    if (!inner) {
      inner = new WeakMap<B, R>();
      cache.set(depA, inner);
    }
    const existing = inner.get(depB);
    if (existing !== undefined) return existing;
    const created = build();
    inner.set(depB, created);
    return created;
  };
}

type OpenDocHandler = (docId: string, anchorId?: string) => void;
type OpenDeckHandler = (title: string, cards: Flashcard[]) => void;
type AttachImageHandler = (file: File) => Promise<void>;
type DropFilesHandler = (files: File[]) => void;

const memoLoreOpenDoc = createUnaryMemo<SidepanelController['workspace']['openDocById'], OpenDocHandler>();
const memoChatOpenDoc = createUnaryMemo<SidepanelController['workspace']['openDocById'], OpenDocHandler>();
const memoOpenSettings = createUnaryMemo<SidepanelController['panel']['setView'], () => void>();
const memoClearImage = createUnaryMemo<SidepanelController['chat']['setPendingImage'], () => void>();
const memoOpenDeck = createBinaryMemo<
  SidepanelController['panel']['setActiveDeck'],
  SidepanelController['panel']['setView'],
  OpenDeckHandler
>();
const memoAttachImage = createBinaryMemo<
  SidepanelController['chat']['setPendingImage'],
  SidepanelController['panel']['showToast'],
  AttachImageHandler
>();
const memoDropFiles = createBinaryMemo<
  SidepanelController['io']['importDroppedFiles'],
  AttachImageHandler,
  DropFilesHandler
>();

export async function gradeQuizAnswer(
  q: QuizQuestion,
  answer: string
): Promise<{ verdict: 'correct' | 'partial' | 'incorrect'; feedback: string }> {
  const r = await msg('GRADE_ANSWER', { prompt: q.prompt, modelAnswer: q.modelAnswer || '', userAnswer: answer });
  if (!r?.success) throw new Error(String(r?.error || 'Grading failed'));
  const verdict = (r?.verdict as 'correct' | 'partial' | 'incorrect' | undefined) || 'partial';
  return { verdict, feedback: String(r?.feedback || '') };
}

export function buildHeaderProps(ctrl: SidepanelController) {
  return {
    view: ctrl.panel.view,
    setView: ctrl.panel.setView,
    editingProjectId: ctrl.workspace.editingProjectId,
    activeProjectId: ctrl.workspace.activeProjectId,
    projects: ctrl.workspace.projects,
    confirmDeleteProjectId: ctrl.workspace.confirmDeleteProjectId,
    activeSourceCount: ctrl.workspace.documents.filter((d) => d.enabled !== false).length,
    researching: ctrl.research.researching,
    chatScrollTopRef: ctrl.panel.chatScrollTopRef,
    chatScrollToBottomRef: ctrl.panel.chatScrollToBottomRef,
    setEditingProjectId: ctrl.workspace.setEditingProjectId,
    setActiveProjectId: ctrl.workspace.setActiveProjectId,
    handleProjectRenameSubmit: ctrl.workspace.handleProjectRenameSubmit,
    createNewProject: ctrl.workspace.createNewProject,
    deleteProject: ctrl.workspace.deleteProject,
  };
}

export function buildLoreViewProps(ctrl: SidepanelController) {
  return {
    documents: ctrl.workspace.documents,
    globalDocuments: ctrl.workspace.globalDocuments,
    authed: ctrl.drive.authed,
    syncing: ctrl.drive.syncing,
    syncStatus: ctrl.drive.syncStatus,
    toggleDoc: ctrl.workspace.toggleDoc,
    toggleAllDocs: ctrl.workspace.toggleAllDocs,
    downloadDoc: ctrl.workspace.downloadDoc,
    deleteDoc: ctrl.workspace.deleteDoc,
    linkDocument: ctrl.workspace.linkDocument,
    unlinkDocument: ctrl.workspace.unlinkDocument,
    syncToDrive: ctrl.drive.syncToDrive,
    importFromDrive: ctrl.drive.importFromDrive,
    importing: ctrl.importing,
    importMarkdownFiles: ctrl.io.importMarkdownFiles,
    importMarkdownFolder: ctrl.io.importMarkdownFolder,
    importPdfFiles: ctrl.io.importPdfFiles,
    timeAgo,
    onDocumentClick: memoLoreOpenDoc(
      ctrl.workspace.openDocById,
      () => (id: string, anchorId?: string) => ctrl.workspace.openDocById(id, anchorId, 'lore'),
    ),
    searchQuery: ctrl.workspace.loreSearchQuery,
    setSearchQuery: ctrl.workspace.setLoreSearchQuery,
  };
}

function buildChatViewCallbacks(ctrl: SidepanelController) {
  const { setActiveDeck, setView, showToast } = ctrl.panel;
  const { setPendingImage } = ctrl.chat;
  const { openDocById } = ctrl.workspace;
  const onAttachImage = memoAttachImage(setPendingImage, showToast, () => async (file) => {
    try { setPendingImage(await downscaleImage(file)); }
    catch { showToast('error', 'Could not read that image.'); }
  });
  return {
    onOpenDeck: memoOpenDeck(setActiveDeck, setView, () => (title, cards) => {
      setActiveDeck({ title, cards });
      setView('flashcards');
    }),
    onOpenSettings: memoOpenSettings(setView, () => () => setView('settings')),
    onAttachImage,
    onClearImage: memoClearImage(setPendingImage, () => () => setPendingImage(null)),
    onDropFiles: ctrl.io?.importDroppedFiles
      ? memoDropFiles(ctrl.io.importDroppedFiles, onAttachImage, () => (files) => {
          void ctrl.io.importDroppedFiles(files, onAttachImage);
        })
      : undefined,
    onStartPlan: ctrl.research.executeDeepResearch,
    onOpenDocument: memoChatOpenDoc(openDocById, () => (docId, anchorId) => openDocById(docId, anchorId, 'chat')),
  };
}

export function buildChatViewProps(ctrl: SidepanelController): Omit<ChatViewProps, 'modelEntries' | 'onRefreshModels'> {
  const stableCallbacks = buildChatViewCallbacks(ctrl);
  const currentMessages = ctrl.messages[ctrl.workspace.activeChatId] || EMPTY_MESSAGES;
  return {
    messages: currentMessages,
    input: ctrl.chat.input,
    setInput: ctrl.chat.setInput,
    send: ctrl.sendFlow.send,
    clearChat: ctrl.chat.clearChat,
    cancelTask: ctrl.chat.cancelTask,
    activeChatId: ctrl.workspace.activeChatId,
    activeProjectId: ctrl.workspace.activeProjectId,
    generating: ctrl.chat.generating,
    thinkingStatus: ctrl.chat.thinkingStatus,
    reasoning: ctrl.chat.reasoning,
    followUps: ctrl.chat.followUps,
    sourceMode: ctrl.settings.sourceMode,
    onSourceModeChange: ctrl.settings.setSourceModePersisted,
    onRegenerate: ctrl.chat.regenerateAnswer,
    onSaveNote: ctrl.io.saveNoteToWorkspace,
    onExportChat: ctrl.io.exportChatTranscript,
    onCapturePage: ctrl.workspace.capture,
    onDropFiles: stableCallbacks.onDropFiles,
    onEditAndRerun: ctrl.chat.editAndRerun,
    onCancelAndEdit: ctrl.chat.cancelAndEdit,
    onGradeAnswer: gradeQuizAnswer,
    onOpenDeck: stableCallbacks.onOpenDeck,
    onRunCommand: ctrl.sendFlow.runCommand,
    onOpenSettings: stableCallbacks.onOpenSettings,
    onRetryLast: ctrl.chat.retryLast,
    onUnqueue: ctrl.chat.unqueueMessage,
    pendingImage: ctrl.chat.pendingImage,
    onAttachImage: stableCallbacks.onAttachImage,
    onClearImage: stableCallbacks.onClearImage,
    imageOutput: ctrl.settings.imageOutput,
    onImageOutputChange: ctrl.settings.setImageOutputPersisted,
    researching: ctrl.research.researching,
    isActive: ctrl.panel.view === 'chat',
    llmEndpointLocal: isLocalLlmEndpoint(ctrl.settings.customUrl),
    researchLogs: ctrl.research.researchLogs,
    documents: ctrl.workspace.documents,
    resolveCitations,
    pageContextEnabled: ctrl.settings.includePageContext,
    pageContextTitle: ctrl.panel.tabInfo?.title ?? null,
    onTogglePageContext: ctrl.settings.togglePageContext,
    scrollPosRef: ctrl.panel.chatScrollTopRef,
    scrollToBottomRef: ctrl.panel.chatScrollToBottomRef,
    customCommands: ctrl.settings.customCommands,
    onStartPlan: stableCallbacks.onStartPlan,
    onCancelPlan: ctrl.research.cancelResearchPlan,
    onOpenExternalLink: ctrl.preview.openLinkInTab,
    onOpenDocument: stableCallbacks.onOpenDocument,
    customModel: ctrl.settings.customModel,
    onSelectModel: ctrl.settings.selectChatModel,
    customUrl: ctrl.settings.customUrl,
    toggleDoc: ctrl.workspace.toggleDoc,
    onUploadMarkdown: ctrl.io.importMarkdownFiles,
    onUploadPdf: ctrl.io.importPdfFiles,
  };
}

export function buildSettingsViewProps(ctrl: SidepanelController) {
  const activeProject = ctrl.workspace.projects.find((p) => p.id === ctrl.workspace.activeProjectId);
  return {
    customUrl: ctrl.settings.customUrl,
    setCustomUrl: ctrl.settings.setCustomUrl,
    customKey: ctrl.settings.customKey,
    setCustomKey: ctrl.settings.setCustomKey,
    customModel: ctrl.settings.customModel,
    setCustomModel: ctrl.settings.setCustomModel,
    visionModel: ctrl.settings.visionModel,
    setVisionModel: ctrl.settings.setVisionModel,
    classificationModel: ctrl.settings.classificationModel,
    setClassificationModel: ctrl.settings.setClassificationModel,
    customModels: ctrl.settings.customModels,
    copilotModels: ctrl.settings.copilotModels,
    byokModels: ctrl.settings.byokModels,
    activateProviderModel: ctrl.settings.activateProviderModel,
    fetchCustomModels: ctrl.settings.fetchCustomModels,
    docCount: ctrl.workspace.docCount,
    globalDocCount: ctrl.workspace.globalDocuments.length,
    onCleanupOrphans: ctrl.workspace.cleanupOrphans,
    authed: ctrl.drive.authed,
    profile: ctrl.drive.profile,
    login: ctrl.drive.login,
    logout: ctrl.drive.logout,
    folderName: ctrl.settings.folderName,
    setFolderName: ctrl.settings.setFolderName,
    exportWorkspace: ctrl.io.exportWorkspaceToFolder,
    autoLinkCaptures: ctrl.settings.autoLinkCaptures,
    setAutoLinkCaptures: ctrl.settings.setAutoLinkCapturesPersisted,
    saveSettings: ctrl.settings.saveSettings,
    syncResearchSources: ctrl.settings.syncResearchSources,
    setSyncResearchSources: ctrl.settings.setSyncResearchSourcesPersisted,
    forceResync: ctrl.drive.forceResync,
    reconcileFromDrive: ctrl.drive.reconcileFromDrive,
    driveBusy: ctrl.drive.syncing || ctrl.importing,
    routeChatThroughCli: ctrl.settings.routeChatThroughCli,
    setRouteChatThroughCli: ctrl.settings.setRouteChatThroughCliPersisted,
    cliCommandTemplate: ctrl.settings.cliCommandTemplate,
    setCliCommandTemplate: ctrl.settings.setCliCommandTemplatePersisted,
    localMcpCompanionUrl: ctrl.settings.localMcpCompanionUrl,
    setLocalMcpCompanionUrl: ctrl.settings.setLocalMcpCompanionUrlPersisted,
    enterpriseGitHubUrl: ctrl.settings.enterpriseGitHubUrl,
    setEnterpriseGitHubUrl: ctrl.settings.setEnterpriseGitHubUrlPersisted,
    workspaceName: activeProject?.title || 'this workspace',
    workspaceRules: activeProject?.rules || '',
    saveWorkspaceRules: ctrl.workspace.saveWorkspaceRules,
  };
}
