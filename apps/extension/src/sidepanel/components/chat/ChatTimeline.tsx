import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChatMessage, Flashcard, QuizQuestion, ResearchPlan, ResolvedCitation } from '../../types';
import { FollowUpChips, JumpToLatestPill, PostReasoningDrawer } from './ChatTimelineExtras';
import { EmptyChatState } from './EmptyChatState';
import { FieldLog } from './FieldLog';
import { MessageRow } from './MessageRow';
import { type QuizGradeResult } from './QuizCard';
import { ThinkingIndicator } from './ThinkingIndicator';

export interface ChatTimelineProps {
  messages: ChatMessage[];
  activeChatId: string;
  isGenerating: boolean;
  isResearching: boolean;
  researchLog: string[];
  thinkingPhase?: string;
  reasoningText: string;
  followUpQuestions: string[];
  customModel: string;
  scrollBoxRef: React.RefObject<HTMLDivElement>;
  msgEndRef: React.RefObject<HTMLDivElement>;
  showJumpToBottom: boolean;
  onScroll: (e: React.UIEvent<HTMLDivElement>) => void;
  onJumpToLatest: () => void;
  onPickStarter: (value: string) => void;
  onPickFollowUp: (question: string) => void;
  onCancelTask: () => void;
  resolveCitations: (text: string) => Promise<ResolvedCitation[]>;
  onStartPlan?: (msgId: string, plan: ResearchPlan) => void;
  onCancelPlan?: (msgId: string) => void;
  onUnqueue?: (msgId: string) => void;
  onOpenSettings?: () => void;
  onRetryLast?: () => void;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  onOpenExternalLink?: (url: string) => void;
  onEditAndRerun?: (userMsgId: string, newText: string) => void;
  onCancelAndEdit?: (userMsgId: string) => void;
  onRegenerate?: (assistantMsgId: string) => void;
  onSaveNote?: (answerText: string, precedingPrompt?: string, model?: string) => Promise<boolean> | void;
  onGradeAnswer?: (q: QuizQuestion, answer: string) => Promise<QuizGradeResult>;
  onOpenDeck?: (title: string, cards: Flashcard[]) => void;
  onRunCommand?: (command: string) => void;
  onZoomImage: (src: string) => void;
}

function findLastNonQueuedUserIdx(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !messages[i].queued) return i;
  }
  return -1;
}

function findPrecedingUserPrompt(messages: ChatMessage[], idx: number): string | undefined {
  for (let i = idx - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].text;
  }
  return undefined;
}

const TimelineMessages: React.FC<{
  props: ChatTimelineProps;
  editingId: string | null;
  setEditingId: (id: string | null) => void;
  onCancelEdit: () => void;
  firstQueuedIdx: number;
  fieldLog: React.ReactNode;
}> = ({ props, editingId, setEditingId, onCancelEdit, firstQueuedIdx, fieldLog }) => {
  const { t } = useTranslation();
  const lastUserIdx = findLastNonQueuedUserIdx(props.messages);
  const youLabel = t('chat.you');
  const systemLabel = t('chat.system');
  const assistantLabel = t('chat.assistant');

  return (
    <>
      {props.messages.map((m, mi) => {
        const isEditing = editingId === m.id;
        return (
          <React.Fragment key={m.id}>
            {mi === firstQueuedIdx && fieldLog}
            <MessageRow
              message={m}
              discardsIfEdited={isEditing ? props.messages.length - mi - 1 : 0}
              isEditing={isEditing}
              isLastUser={mi === lastUserIdx}
              busy={props.isGenerating}
              customModel={props.customModel}
              youLabel={youLabel}
              systemLabel={systemLabel}
              assistantLabel={assistantLabel}
              resolveCitations={props.resolveCitations}
              onStartPlan={props.onStartPlan}
              onCancelPlan={props.onCancelPlan}
              onUnqueue={props.onUnqueue}
              onOpenSettings={props.onOpenSettings}
              onRetryLast={props.onRetryLast}
              onOpenDocument={props.onOpenDocument}
              onOpenExternalLink={props.onOpenExternalLink}
              onStartEdit={setEditingId}
              onCancelEdit={onCancelEdit}
              onEditAndRerun={props.onEditAndRerun}
              onCancelAndEdit={props.onCancelAndEdit}
              onRegenerate={props.onRegenerate}
              onSaveNote={props.onSaveNote}
              precedingPrompt={m.role === 'assistant' ? findPrecedingUserPrompt(props.messages, mi) : undefined}
              onGradeAnswer={props.onGradeAnswer}
              onOpenDeck={props.onOpenDeck}
              onRunCommand={props.onRunCommand}
              onZoomImage={props.onZoomImage}
            />
          </React.Fragment>
        );
      })}
    </>
  );
};

/** Scrollable chat transcript with smart auto-scroll, FieldLog, ThinkingIndicator, and follow-ups. */
export const ChatTimeline: React.FC<ChatTimelineProps> = (props) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const handleCancelEdit = useCallback(() => setEditingId(null), []);
  useEffect(() => { setEditingId(null); }, [props.activeChatId]);

  const isEmpty = props.messages.length === 0;
  const firstQueuedIdx = props.isResearching ? props.messages.findIndex(m => m.queued) : -1;
  const lastMsg = props.messages[props.messages.length - 1];
  const lastAssistantHasText = lastMsg?.role === 'assistant' && !!lastMsg.text;
  const showThinking = props.isGenerating && !props.isResearching && !lastAssistantHasText;
  const showPostReasoning = !!props.reasoningText.trim() && lastAssistantHasText;

  const fieldLog = props.isResearching ? (
    <div className="flex justify-start" key="field-log">
      <FieldLog log={props.researchLog} onStop={props.onCancelTask} />
    </div>
  ) : null;

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={props.scrollBoxRef}
        onScroll={props.onScroll}
        className="flex-1 overflow-y-auto no-scrollbar p-4 space-y-6"
      >
        {isEmpty && <EmptyChatState onPickCommand={props.onPickStarter} />}

        <TimelineMessages
          props={props}
          editingId={editingId}
          setEditingId={setEditingId}
          onCancelEdit={handleCancelEdit}
          firstQueuedIdx={firstQueuedIdx}
          fieldLog={fieldLog}
        />

        {firstQueuedIdx === -1 && fieldLog}
        {showThinking && <ThinkingIndicator phase={props.thinkingPhase} reasoning={props.reasoningText} />}
        <PostReasoningDrawer
          activeChatId={props.activeChatId}
          isGenerating={props.isGenerating}
          reasoningText={props.reasoningText}
          visible={showPostReasoning}
        />
        {!props.isGenerating && (
          <FollowUpChips questions={props.followUpQuestions} onPick={props.onPickFollowUp} />
        )}
        <div ref={props.msgEndRef} />
      </div>

      <JumpToLatestPill
        visible={props.showJumpToBottom && !isEmpty}
        streaming={props.isGenerating}
        onJump={props.onJumpToLatest}
      />
    </div>
  );
};
