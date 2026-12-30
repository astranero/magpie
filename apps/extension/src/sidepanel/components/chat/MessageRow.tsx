import React from 'react';
import { BookOpen, Loader2, Pencil, StopCircle, XCircle } from 'lucide-react';
import { ChatMessage, Flashcard, QuizQuestion, ResearchPlan, ResolvedCitation } from '../../types';
import { VesperMark } from '../BrandMark';
import { ErrorBoundary } from '../ErrorBoundary';
import { CollapsibleMessage } from './CollapsibleMessage';
import { ErrorRecovery } from './ErrorRecovery';
import { MarkdownMessage } from './MarkdownMessage';
import { CopyButton, RegenerateButton, SaveNoteButton } from './MessageActionButtons';
import { MessageEditor } from './MessageEditor';
import { PlanCard } from './PlanCard';
import { QuizCard, type QuizGradeResult } from './QuizCard';

export interface MessageRowProps {
  message: ChatMessage;
  discardsIfEdited: number;
  isEditing: boolean;
  isLastUser: boolean;
  busy: boolean;
  customModel: string;
  youLabel: string;
  systemLabel: string;
  assistantLabel: string;
  resolveCitations: (text: string) => Promise<ResolvedCitation[]>;
  onStartPlan?: (msgId: string, plan: ResearchPlan) => void;
  onCancelPlan?: (msgId: string) => void;
  onDismissPlan?: (msgId: string) => void;
  onUnqueue?: (msgId: string) => void;
  onOpenSettings?: () => void;
  onRetryLast?: () => void;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  onOpenExternalLink?: (url: string) => void;
  onStartEdit: (msgId: string) => void;
  onCancelEdit: () => void;
  onEditAndRerun?: (userMsgId: string, newText: string) => void;
  onCancelAndEdit?: (userMsgId: string) => void;
  onRegenerate?: (assistantMsgId: string) => void;
  onSaveNote?: (answerText: string, precedingPrompt?: string, model?: string) => Promise<boolean> | void;
  precedingPrompt?: string;
  onGradeAnswer?: (q: QuizQuestion, answer: string) => Promise<QuizGradeResult>;
  onOpenDeck?: (title: string, cards: Flashcard[]) => void;
  onRunCommand?: (command: string) => void;
  onZoomImage: (src: string) => void;
}

const MessageSenderHeader: React.FC<{
  message: ChatMessage;
  customModel: string;
  youLabel: string;
  systemLabel: string;
  assistantLabel: string;
}> = ({ message, customModel, youLabel, systemLabel, assistantLabel }) => {
  if (message.role === 'user') {
    return <span className="sr-only">{youLabel}</span>;
  }
  if (message.role === 'system') {
    return (
      <div className="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
        {message.streaming && <Loader2 size={10} className="text-muted-foreground/60 animate-spin motion-reduce:animate-none" />}
        <span>{systemLabel}</span>
      </div>
    );
  }
  const modelLabel =
    message.provider && message.provider !== 'custom' ? message.provider : customModel || null;
  return (
    <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-foreground/85">
      <VesperMark size={13} className="text-primary shrink-0" />
      <span>{assistantLabel}</span>
      {modelLabel && (
        <span className="font-mono text-[10px] text-muted-foreground/75 truncate max-w-[200px]">
          · {modelLabel}
        </span>
      )}
    </div>
  );
};

const QueuedBadge: React.FC<{ msgId: string; onUnqueue?: (msgId: string) => void }> = ({
  msgId,
  onUnqueue,
}) => (
  <span className="mb-1 inline-flex items-center gap-1 rounded-full bg-highlight/15 text-amber-800 dark:text-highlight pl-2 pr-1 py-0.5 text-[10px] font-medium">
    <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none" aria-hidden="true" />
    Queued — runs after research
    {onUnqueue && (
      <button
        type="button"
        onClick={() => onUnqueue(msgId)}
        className="ml-0.5 rounded-full p-0.5 hover:bg-amber-800/15 dark:hover:bg-highlight/20"
        aria-label="Remove from queue and return to input"
        title="Take it back — returns the text to the input"
      >
        <XCircle size={12} />
      </button>
    )}
  </span>
);

const MessageImages: React.FC<{
  images?: string[];
  role: ChatMessage['role'];
  hasText: boolean;
  onZoom: (src: string) => void;
}> = ({ images, role, hasText, onZoom }) => {
  if (!images || images.length === 0) return null;
  const label = role === 'user' ? 'Attached image' : 'Generated image';
  return (
    <div className={`flex flex-wrap gap-2 ${hasText ? 'mt-2' : ''}`}>
      {images.map((src, i) => (
        <button
          key={i}
          type="button"
          onClick={() => onZoom(src)}
          className="block rounded-lg overflow-hidden border border-border/60 hover:border-primary/50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`${label} — click to enlarge`}
        >
          <img src={src} alt={label} className="max-h-56 max-w-full object-contain" />
        </button>
      ))}
    </div>
  );
};

const MessageActionPills: React.FC<{
  actions?: { label: string; command: string }[];
  busy: boolean;
  onRunCommand?: (command: string) => void;
}> = ({ actions, busy, onRunCommand }) => {
  if (!actions || actions.length === 0 || !onRunCommand) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {actions.map((a, ai) => (
        <button
          key={ai}
          type="button"
          onClick={() => onRunCommand(a.command)}
          disabled={busy}
          className={`inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
            ai === 0
              ? 'bg-primary text-primary-foreground hover:bg-primary/90'
              : 'border border-border text-muted-foreground hover:text-foreground hover:bg-accent'
          }`}
        >
          {a.label}
        </button>
      ))}
    </div>
  );
};

const MessageBodySlot: React.FC<{ props: MessageRowProps }> = ({ props }) => {
  const { message } = props;
  if (message.role === 'system' && message.error) {
    return <ErrorRecovery raw={message.error} onSettings={props.onOpenSettings} onRetry={props.onRetryLast} />;
  }
  if (message.role === 'assistant' || message.role === 'system') {
    const defaultExpanded = !!(message.quiz?.length || message.actions?.length);
    return (
      <CollapsibleMessage text={message.text} streaming={message.streaming} defaultExpanded={defaultExpanded}>
        <MarkdownMessage
          text={message.text}
          compact={message.role === 'system'}
          streaming={message.streaming}
          renderLive={message.renderLive}
          resolveCitations={props.resolveCitations}
          onOpenDocument={props.onOpenDocument}
          onOpenExternalLink={props.onOpenExternalLink}
          sources={message.sources}
        />
      </CollapsibleMessage>
    );
  }
  if (props.isEditing) {
    return (
      <MessageEditor
        initial={message.text}
        discards={props.discardsIfEdited}
        onCancel={props.onCancelEdit}
        onSave={text => { props.onCancelEdit(); props.onEditAndRerun?.(message.id, text); }}
      />
    );
  }
  return (
    <CollapsibleMessage text={message.text}>
      <MarkdownMessage
        text={message.text}
        compact
        resolveCitations={props.resolveCitations}
        onOpenDocument={props.onOpenDocument}
        onOpenExternalLink={props.onOpenExternalLink}
      />
    </CollapsibleMessage>
  );
};

const UserMessageFooter: React.FC<{ props: MessageRowProps }> = ({ props }) => {
  const { message, isLastUser, busy, isEditing, onEditAndRerun, onCancelAndEdit } = props;
  if (message.role !== 'user' || message.queued || isEditing || !onEditAndRerun) return null;
  if (busy && isLastUser && onCancelAndEdit) {
    return (
      <div className="flex items-center gap-2 px-1 mt-0.5">
        <button
          type="button"
          onClick={() => onCancelAndEdit(message.id)}
          className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground hover:text-foreground transition-colors"
          title="Undo: stop the reply, remove this message, and put its text back in the input"
        >
          <StopCircle size={10} />
          <span>Cancel &amp; edit</span>
        </button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 px-1 mt-0.5 opacity-0 group-hover:opacity-100 hover:opacity-100 focus-within:opacity-100 transition-opacity">
      <button
        type="button"
        onClick={() => props.onStartEdit(message.id)}
        disabled={busy}
        className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        title="Edit this message and ask again"
      >
        <Pencil size={10} />
        <span>Edit</span>
      </button>
    </div>
  );
};

function messageBubbleClass(m: ChatMessage): string {
  if (m.role === 'user') {
    const queuedCls = m.queued ? 'opacity-70' : '';
    return `[contain:layout] max-w-[82%] rounded-2xl rounded-br-sm border px-3.5 py-2 text-[13.5px] bg-secondary/85 border-border/70 text-foreground ${queuedCls}`;
  }
  if (m.role === 'system') {
    return '[contain:layout] w-full bg-muted/40 border border-border/60 text-muted-foreground rounded-xl px-3 py-2';
  }
  return '[contain:layout] w-full text-foreground';
}

const AssistantExtras: React.FC<{
  message: ChatMessage;
  busy: boolean;
  onGradeAnswer?: (q: QuizQuestion, answer: string) => Promise<QuizGradeResult>;
  onOpenDeck?: (title: string, cards: Flashcard[]) => void;
  onRunCommand?: (command: string) => void;
}> = ({ message, busy, onGradeAnswer, onOpenDeck, onRunCommand }) => {
  if (message.role !== 'assistant') return null;
  const hasQuiz = !!message.quiz?.length && !!onGradeAnswer;
  const hasDeck = !!message.deck?.length && !!onOpenDeck;

  return (
    <>
      {hasQuiz && <QuizCard quiz={message.quiz!} onGrade={onGradeAnswer!} />}
      {hasDeck && (
        <button
          type="button"
          onClick={() => onOpenDeck!(message.deckTitle || 'Study deck', message.deck!)}
          className="mt-2 inline-flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-3 py-2 text-sm font-medium text-foreground hover:bg-primary/10 transition-colors"
        >
          <BookOpen size={15} className="text-primary" />
          Study deck · {message.deck!.length} cards
        </button>
      )}
      <MessageActionPills actions={message.actions} busy={busy} onRunCommand={onRunCommand} />
    </>
  );
};

const AssistantFooter: React.FC<{
  message: ChatMessage;
  busy: boolean;
  customModel: string;
  precedingPrompt?: string;
  onRegenerate?: (assistantMsgId: string) => void;
  onSaveNote?: (answerText: string, precedingPrompt?: string, model?: string) => Promise<boolean> | void;
}> = ({ message, busy, customModel, precedingPrompt, onRegenerate, onSaveNote }) => {
  if (message.role !== 'assistant' || message.streaming) return null;
  const model = message.provider && message.provider !== 'custom' ? message.provider : customModel || undefined;
  return (
    <div className="flex items-center gap-1.5 px-1 mt-1 opacity-70 hover:opacity-100 focus-within:opacity-100 transition-opacity">
      <CopyButton text={message.text} />
      {onSaveNote && message.text.trim() && (
        <SaveNoteButton onSave={() => onSaveNote(message.text, precedingPrompt, model)} />
      )}
      {onRegenerate && <RegenerateButton onConfirm={() => onRegenerate(message.id)} disabled={busy} />}
    </div>
  );
};

/** Single message row (plan card or user/assistant/system turn). */
export const MessageRow = React.memo<MessageRowProps>((props) => {
  const { message } = props;

  if (message.plan) {
    return (
      <div className="flex justify-start">
        <div className="w-full max-w-[95%]">
          <ErrorBoundary compact label="plan card">
            <PlanCard
              msgId={message.id}
              plan={message.plan}
              onStart={props.onStartPlan}
              onCancel={props.onCancelPlan}
              onDismiss={props.onDismissPlan}
            />
          </ErrorBoundary>
        </div>
      </div>
    );
  }

  const align = message.role === 'user' ? 'items-end' : 'items-start';
  return (
    <div className={`flex flex-col w-full ${align} gap-1 group`}>
      <MessageSenderHeader
        message={message}
        customModel={props.customModel}
        youLabel={props.youLabel}
        systemLabel={props.systemLabel}
        assistantLabel={props.assistantLabel}
      />
      {message.queued && <QueuedBadge msgId={message.id} onUnqueue={props.onUnqueue} />}

      <div className={messageBubbleClass(message)}>
        <ErrorBoundary compact label="message">
          <MessageBodySlot props={props} />
        </ErrorBoundary>
        <MessageImages images={message.images} role={message.role} hasText={!!message.text?.trim()} onZoom={props.onZoomImage} />
        <AssistantExtras
          message={message}
          busy={props.busy}
          onGradeAnswer={props.onGradeAnswer}
          onOpenDeck={props.onOpenDeck}
          onRunCommand={props.onRunCommand}
        />
      </div>

      <UserMessageFooter props={props} />
      <AssistantFooter
        message={message}
        busy={props.busy}
        customModel={props.customModel}
        precedingPrompt={props.precedingPrompt}
        onRegenerate={props.onRegenerate}
        onSaveNote={props.onSaveNote}
      />
    </div>
  );
});
MessageRow.displayName = 'MessageRow';
