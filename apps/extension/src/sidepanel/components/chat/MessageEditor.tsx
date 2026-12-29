import React, { useEffect, useRef, useState } from 'react';
import { isImeComposing } from '../../../lib/ime';

export interface MessageEditorProps {
  initial: string;
  discards: number;
  onCancel: () => void;
  onSave: (text: string) => void;
}

const MessageEditorActions: React.FC<{
  changed: boolean;
  armed: boolean;
  discards: number;
  onSubmit: () => void;
  onCancel: () => void;
}> = ({ changed, armed, discards, onSubmit, onCancel }) => {
  const needsConfirm = discards > 0;
  const saveTone = armed
    ? 'bg-destructive text-destructive-foreground'
    : 'bg-primary text-primary-foreground hover:bg-primary/90';

  return (
    <div className="flex items-center gap-2 mt-1.5">
      <button
        type="button"
        onClick={onSubmit}
        disabled={!changed}
        className={`text-[11px] font-medium px-2 py-1 rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${saveTone}`}
      >
        {armed ? `Discard ${discards} and re-run?` : 'Save & re-run'}
      </button>
      <button
        type="button"
        onClick={onCancel}
        className="text-[11px] font-medium px-2 py-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
      >
        Cancel
      </button>
      {needsConfirm && !armed && (
        <span className="text-[10px] text-muted-foreground">
          replaces the {discards} message{discards === 1 ? '' : 's'} below
        </span>
      )}
    </div>
  );
};

/** Inline editor for a user message with two-step discard confirmation. */
export const MessageEditor: React.FC<MessageEditorProps> = ({
  initial,
  discards,
  onCancel,
  onSave,
}) => {
  const [text, setText] = useState(initial);
  const [armed, setArmed] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);

  const changed = text.trim() !== initial.trim() && !!text.trim();
  const submit = () => {
    if (!changed) { onCancel(); return; }
    if (discards > 0 && !armed) { setArmed(true); return; }
    onSave(text);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape') { e.preventDefault(); onCancel(); return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  };

  return (
    <div className="w-full">
      <textarea
        ref={ref}
        value={text}
        onChange={e => { setText(e.target.value); setArmed(false); }}
        dir="auto"
        onKeyDown={handleKeyDown}
        rows={Math.min(8, text.split('\n').length + 1)}
        className="w-full resize-y rounded-md border border-primary/40 bg-background px-2 py-1.5 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-ring"
        aria-label="Edit message"
      />
      <MessageEditorActions
        changed={changed}
        armed={armed}
        discards={discards}
        onSubmit={submit}
        onCancel={onCancel}
      />
      <span role="status" aria-live="polite" className="sr-only">
        {armed
          ? `Press Enter again or confirm to discard ${discards} message${discards === 1 ? '' : 's'} below and re-run.`
          : ''}
      </span>
    </div>
  );
};
