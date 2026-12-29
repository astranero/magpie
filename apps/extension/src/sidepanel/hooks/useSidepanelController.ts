import { useCallback, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type { ChatMessage, View } from '../types';
import type { SidepanelProtocolConfig } from './sidepanelUtils';
import { useChatStream } from './useChatStream';
import { useDriveSync } from './useDriveSync';
import { useLinkPreview, usePanelLifecycle } from './usePanelLifecycle';
import { useResearchPlans } from './useResearchPlans';
import { useRuntimeBridge } from './useRuntimeBridge';
import { useSendFlow } from './useSendFlow';
import { useSessionSync } from './useSessionSync';
import { useSettingsState } from './useSettingsState';
import { useSidepanelHotkeys } from './useSidepanelHotkeys';
import { useWorkspaceData } from './useWorkspaceData';
import { useWorkspaceIO } from './useWorkspaceIO';

function useMessageMapState() {
  const [messages, setMessages] = useState<Record<string, ChatMessage[]>>({});
  const updateMessage = useCallback((chatId: string, msgId: string, updater: (m: ChatMessage) => ChatMessage) => {
    setMessages((prev) => {
      const list = prev[chatId] || [];
      const idx = list.findIndex((x) => x.id === msgId);
      if (idx === -1) return prev;
      const copy = [...list];
      copy[idx] = updater(copy[idx]);
      return { ...prev, [chatId]: copy };
    });
  }, []);
  return { messages, setMessages, updateMessage };
}

function useCoreSidepanelDomains(t: TFunction, streamPortName: string) {
  const panel = usePanelLifecycle();
  const settings = useSettingsState(panel.showToast);
  const { messages, setMessages, updateMessage } = useMessageMapState();
  const [importing, setImporting] = useState(false);

  const workspace = useWorkspaceData({
    tabInfo: panel.tabInfo, showToast: panel.showToast,
    docReturnViewRef: panel.docReturnViewRef, setView: panel.setView, setMessages, t,
  });
  const preview = useLinkPreview(workspace.activeProjectId, panel.showToast, workspace.loadDocuments);
  const drive = useDriveSync({
    activeProjectId: workspace.activeProjectId, showToast: panel.showToast,
    loadDocuments: workspace.loadDocuments, setImporting,
  });
  const io = useWorkspaceIO({
    activeProjectId: workspace.activeProjectId, projects: workspace.projects,
    documents: workspace.documents, showToast: panel.showToast,
    loadDocuments: workspace.loadDocuments, setImporting,
  });
  const research = useResearchPlans({
    activeProjectId: workspace.activeProjectId, activeChatId: workspace.activeChatId,
    messages, setMessages, updateMessage, maybeAutoNameProject: workspace.maybeAutoNameProject,
  });
  const chat = useChatStream({
    activeChatId: workspace.activeChatId, activeProjectId: workspace.activeProjectId,
    includePageContext: settings.includePageContext, sourceMode: settings.sourceMode,
    messages, setMessages, researching: research.researching, setResearching: research.setResearching,
    showToast: panel.showToast, streamPortName,
  });

  return { panel, settings, workspace, preview, drive, io, research, chat, messages, setMessages, updateMessage, importing };
}

type CoreDomains = ReturnType<typeof useCoreSidepanelDomains>;

function useSidepanelBridgeSync(
  core: CoreDomains,
  onPrefillChat: (text: string) => void,
  runtimeAction: SidepanelProtocolConfig['runtimeAction'],
) {
  const { panel, workspace, drive, research, chat, setMessages } = core;
  useRuntimeBridge({
    researching: research.researching, setResearching: research.setResearching,
    setResearchLogs: research.setResearchLogs, researchStartedAtRef: research.researchStartedAtRef,
    setMessages, setGenerating: chat.setGenerating, setFollowUps: chat.setFollowUps,
    setReasoning: chat.setReasoning, setSyncStatus: drive.setSyncStatus,
    loadChatHistory: chat.loadChatHistory, loadDocuments: workspace.loadDocuments,
    streamingChatsRef: chat.streamingChatsRef, mirrorStreamRef: chat.mirrorStreamRef,
    appendMirrorDelta: chat.appendMirrorDelta, finalizeStreamingMessage: chat.finalizeStreamingMessage,
    resetStreamingMessage: chat.resetStreamingMessage, replaceStreamingMessage: chat.replaceStreamingMessage,
    drainQueueRef: chat.drainQueueRef, showToast: panel.showToast, onPrefillChat, runtimeAction,
  });

  useSessionSync({
    activeProjectId: workspace.activeProjectId, activeChatId: workspace.activeChatId,
    setActiveProjectId: workspace.setActiveProjectId, setActiveChatId: workspace.setActiveChatId,
    loadProjects: workspace.loadProjects, loadDocuments: workspace.loadDocuments,
    loadChats: workspace.loadChats, loadChatHistory: chat.loadChatHistory,
    resumeMirror: chat.resumeMirror, streamingChatsRef: chat.streamingChatsRef,
    mirrorStreamRef: chat.mirrorStreamRef, setResearchLogs: research.setResearchLogs,
    setResearching: research.setResearching,
  });
}

function useChatFocusControls(
  setView: (v: View) => void,
  setInput: React.Dispatch<React.SetStateAction<string>>,
) {
  const nextFocusNonceRef = useRef(0);
  const [chatFocusNonce, setChatFocusNonce] = useState(0);

  const requestChatFocus = useCallback(() => {
    nextFocusNonceRef.current += 1;
    setChatFocusNonce(nextFocusNonceRef.current);
  }, []);

  const prefillChat = useCallback((text: string) => {
    setView('chat');
    setInput(text);
    nextFocusNonceRef.current += 1;
    setChatFocusNonce(nextFocusNonceRef.current);
  }, [setView, setInput]);

  const ackChatFocus = useCallback((handledNonce: number) => {
    setChatFocusNonce((cur) => (cur === handledNonce ? 0 : cur));
  }, []);

  return { chatFocusNonce, requestChatFocus, prefillChat, ackChatFocus };
}

export function useSidepanelController(t: TFunction, protocol: SidepanelProtocolConfig) {
  const core = useCoreSidepanelDomains(t, protocol.streamPortName);
  const { panel, settings, workspace, preview, drive, io, research, chat, messages, setMessages, updateMessage, importing } = core;

  const { setView, docReturnViewRef } = panel;
  const { setActiveDocumentId, setHighlightAnchorId } = workspace;
  const { chatFocusNonce, requestChatFocus, prefillChat, ackChatFocus } = useChatFocusControls(setView, chat.setInput);

  const closeActiveSubview = useCallback(() => {
    if (panel.view === 'document') {
      setActiveDocumentId(null);
      setHighlightAnchorId(null);
      setView(docReturnViewRef.current);
      return;
    }
    if (panel.view === 'flashcards') setView('chat');
  }, [panel.view, setActiveDocumentId, setHighlightAnchorId, setView, docReturnViewRef]);

  useSidepanelHotkeys({
    view: panel.view,
    setView,
    onCloseSubview: closeActiveSubview,
    onFocusChat: requestChatFocus,
  });

  useSidepanelBridgeSync(core, prefillChat, protocol.runtimeAction);

  const sendFlow = useSendFlow({
    activeChatId: workspace.activeChatId, activeProjectId: workspace.activeProjectId,
    messages, setMessages, updateMessage, inputRef: chat.inputRef, setInput: chat.setInput,
    pendingImageRef: chat.pendingImageRef, setPendingImage: chat.setPendingImage,
    imageOutputRef: settings.imageOutputRef, includePageContext: settings.includePageContext,
    generating: chat.generating, setGenerating: chat.setGenerating,
    customCommands: settings.customCommands, researching: research.researching,
    queuedRef: chat.queuedRef, setActiveDeck: panel.setActiveDeck, setView: panel.setView,
    showToast: panel.showToast, loadDocuments: workspace.loadDocuments, clearChat: chat.clearChat,
    openLinkPreview: preview.openLinkPreview, maybeAutoNameProject: workspace.maybeAutoNameProject,
    sendCommandOverStream: chat.sendCommandOverStream, runChatStream: chat.runChatStream,
    startDeepResearchCommand: research.startDeepResearchCommand, findDraftPlan: research.findDraftPlan,
    refineResearchPlan: research.refineResearchPlan, executeDeepResearch: research.executeDeepResearch, t,
  });

  return {
    panel, settings, workspace, preview, drive, io, research, chat, sendFlow, messages, importing,
    chatFocusNonce, prefillChat, ackChatFocus,
  };
}

export type SidepanelController = ReturnType<typeof useSidepanelController>;
