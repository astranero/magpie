import React, { useEffect, useRef, useState } from 'react';
import { SlashCommand } from '../../lib/commands';
import { ChatMessage, LocalDocument, QuizQuestion, ResearchPlan, ResolvedCitation } from '../types';
import { ChatComposer, type ChatComposerProps } from './chat/ChatComposer';
import { ChatContextBar } from './chat/ChatContextBar';
import { ChatTimeline, type ChatTimelineProps } from './chat/ChatTimeline';
import { ImageLightbox } from './chat/ChatTimelineExtras';
import { useChatScroll } from './chat/useChatScroll';

export interface ChatViewProps {
  messages: ChatMessage[];
  input: string;
  setInput: (val: string) => void;
  send: () => void;
  clearChat: () => void;
  cancelTask: () => void;
  activeChatId: string;
  activeProjectId: string;
  generating: Record<string, boolean>;
  /** Live phase line for the thinking indicator ("Reading the page…"). */
  thinkingStatus?: Record<string, string>;
  /** Live chain of thought from a reasoning model, per chat. Never persisted. */
  reasoning?: Record<string, string>;
  /** Suggested next questions for the last answer, per chat. Never persisted. */
  followUps?: Record<string, string[]>;
  /** Where answers may come from; 'auto' lets the router decide. */
  sourceMode?: 'auto' | 'sources' | 'web' | 'general';
  onSourceModeChange?: (m: 'auto' | 'sources' | 'web' | 'general') => void;
  /** Ask the same question again, replacing this answer. */
  onRegenerate?: (assistantMsgId: string) => void;
  /** Replace an earlier question and re-run from it; later turns are discarded. */
  onEditAndRerun?: (userMsgId: string, newText: string) => void;
  /** Undo a send that's mid-generation: cancel, remove it from chat, and put
   *  its text + image back in the input. */
  onCancelAndEdit?: (userMsgId: string) => void;
  /** Grade a learner's open quiz answer (LLM). Resolves to a verdict + feedback. */
  onGradeAnswer?: (q: QuizQuestion, answer: string) => Promise<{ verdict: 'correct' | 'partial' | 'incorrect'; feedback: string }>;
  /** Open a flashcard deck in the full-panel player. */
  onOpenDeck?: (title: string, cards: import('../types').Flashcard[]) => void;
  /** Run a slash command from an in-message action button (e.g. "Continue"). */
  onRunCommand?: (command: string) => void;
  /** Open the settings/config view — the recovery action for auth/config errors. */
  onOpenSettings?: () => void;
  /** Re-run the last question — the recovery action for a transient failure. */
  onRetryLast?: () => void;
  /** Pull a queued message back out of the queue and into the input. */
  onUnqueue?: (msgId: string) => void;
  /** The image attached to the next send (downscaled data URL), or null. */
  pendingImage?: string | null;
  /** User picked an image file to attach. */
  onAttachImage?: (file: File) => void;
  /** Remove the pending attachment. */
  onClearImage?: () => void;
  /** Whether the model may return images this turn. */
  imageOutput?: boolean;
  onImageOutputChange?: (v: boolean) => void;
  researching: Record<string, boolean>;
  researchLogs: Record<string, string[]>;
  documents: LocalDocument[];
  resolveCitations: (text: string) => Promise<ResolvedCitation[]>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  pageContextEnabled?: boolean;
  pageContextTitle?: string | null;
  onTogglePageContext?: () => void;
  /** Saved scroll position — restored when returning from a cited document. */
  scrollPosRef?: React.MutableRefObject<number | null>;
  /** Callback ref — caller stores a scrollToBottom() fn here for imperative use. */
  scrollToBottomRef?: React.MutableRefObject<(() => void) | null>;
  /** User-defined commands merged into the palette. */
  customCommands?: SlashCommand[];

  /** Whether this tab is currently visible — used to scroll to bottom on tab switch. */
  isActive?: boolean;

  /** True when the configured LLM endpoint is localhost (on-device) vs cloud. */
  llmEndpointLocal?: boolean;

  /** Research plan card actions. */
  onStartPlan?: (msgId: string, plan: ResearchPlan) => void;
  onCancelPlan?: (msgId: string) => void;

  /** Open an external http(s) link as an in-panel preview. */
  onOpenExternalLink?: (url: string) => void;

  customModel?: string;
  modelEntries?: Array<{ provider: 'byok' | 'copilot'; group: string; model: string }>;
  onSelectModel?: (entry: { provider: 'byok' | 'copilot'; model: string }) => void;
  onRefreshModels?: () => Promise<void>;
  customUrl?: string;
  toggleDoc?: (docId: string, enabled: boolean) => void;
  onUploadMarkdown?: () => void;
  onUploadPdf?: () => void;
}

function buildTimelineProps(
  props: ChatViewProps,
  scroll: ReturnType<typeof useChatScroll>,
  onZoomImage: (src: string) => void,
  onPickFollowUp: (question: string) => void,
): ChatTimelineProps {
  return {
    messages: props.messages,
    activeChatId: props.activeChatId,
    isGenerating: !!props.generating[props.activeChatId],
    isResearching: !!props.researching[props.activeProjectId],
    researchLog: props.researchLogs[props.activeProjectId] || [],
    thinkingPhase: props.thinkingStatus?.[props.activeChatId],
    reasoningText: props.reasoning?.[props.activeChatId] || '',
    followUpQuestions: props.followUps?.[props.activeChatId] || [],
    customModel: props.customModel ?? '',
    scrollBoxRef: scroll.scrollBox,
    msgEndRef: scroll.msgEnd,
    showJumpToBottom: scroll.showJumpToBottom,
    onScroll: scroll.handleScroll,
    onJumpToLatest: scroll.jumpToLatest,
    onPickStarter: props.setInput,
    onPickFollowUp,
    onCancelTask: props.cancelTask,
    resolveCitations: props.resolveCitations,
    onStartPlan: props.onStartPlan,
    onCancelPlan: props.onCancelPlan,
    onUnqueue: props.onUnqueue,
    onOpenSettings: props.onOpenSettings,
    onRetryLast: props.onRetryLast,
    onOpenDocument: props.onOpenDocument,
    onOpenExternalLink: props.onOpenExternalLink,
    onEditAndRerun: props.onEditAndRerun,
    onCancelAndEdit: props.onCancelAndEdit,
    onRegenerate: props.onRegenerate,
    onGradeAnswer: props.onGradeAnswer,
    onOpenDeck: props.onOpenDeck,
    onRunCommand: props.onRunCommand,
    onZoomImage,
  };
}

function buildComposerProps(props: ChatViewProps, activeSourceCount: number): ChatComposerProps {
  return {
    input: props.input,
    setInput: props.setInput,
    send: props.send,
    cancelTask: props.cancelTask,
    isGenerating: !!props.generating[props.activeChatId],
    hasDraftPlan: props.messages.some(m => m.plan && (m.plan.status === 'draft' || m.plan.status === 'refining')),
    activeSourceCount,
    sourceMode: props.sourceMode ?? 'auto',
    onSourceModeChange: props.onSourceModeChange,
    imageOutput: props.imageOutput,
    onImageOutputChange: props.onImageOutputChange,
    pendingImage: props.pendingImage,
    onAttachImage: props.onAttachImage,
    onClearImage: props.onClearImage,
    customCommands: props.customCommands ?? [],
    customModel: props.customModel ?? '',
    modelEntries: props.modelEntries ?? [],
    onSelectModel: props.onSelectModel,
    onRefreshModels: props.onRefreshModels,
    onUploadMarkdown: props.onUploadMarkdown,
    onUploadPdf: props.onUploadPdf,
  };
}

export const ChatView: React.FC<ChatViewProps> = (props) => {
  const [zoomImage, setZoomImage] = useState<string | null>(null);
  const { isActive = false, onRefreshModels } = props;
  const lastRefreshedFnRef = useRef<(() => Promise<void>) | null>(null);
  const sendRef = useRef(props.send);
  sendRef.current = props.send;

  // Only auto-refresh models while ChatView is visible (never while hidden in
  // Settings as the user types URL/key characters) and only once per callback
  // identity (settings hydration / committed provider change).
  useEffect(() => {
    if (!isActive || !onRefreshModels) return;
    if (lastRefreshedFnRef.current === onRefreshModels) return;
    lastRefreshedFnRef.current = onRefreshModels;
    onRefreshModels().catch(() => {});
  }, [isActive, onRefreshModels]);

  const handlePickFollowUp = (question: string) => {
    if (!question.trim()) return;
    if (props.onRunCommand) {
      props.onRunCommand(question);
      return;
    }
    props.setInput(question);
    requestAnimationFrame(() => sendRef.current());
  };

  const scroll = useChatScroll({
    messages: props.messages,
    activeChatId: props.activeChatId,
    activeProjectId: props.activeProjectId,
    generating: props.generating,
    researching: props.researching,
    isActive,
    scrollPosRef: props.scrollPosRef,
    scrollToBottomRef: props.scrollToBottomRef,
  });

  const activeSourceCount = props.documents.filter(d => d.enabled !== false).length;

  return (
    <div className="flex-1 flex flex-col h-full bg-transparent overflow-hidden relative">
      <ImageLightbox src={zoomImage} onClose={() => setZoomImage(null)} />
      <ChatContextBar
        activeSourceCount={activeSourceCount}
        llmEndpointLocal={props.llmEndpointLocal ?? false}
        pageContextTitle={props.pageContextTitle ?? null}
        pageContextEnabled={props.pageContextEnabled ?? false}
        onTogglePageContext={props.onTogglePageContext}
        onClearChat={props.clearChat}
      />
      <ChatTimeline {...buildTimelineProps(props, scroll, setZoomImage, handlePickFollowUp)} />
      <ChatComposer {...buildComposerProps(props, activeSourceCount)} />
    </div>
  );
};
