import React, { useEffect, useRef, useState } from 'react';
import { BookmarkPlus, Check, Copy, RotateCcw } from 'lucide-react';
import { stripCitationsForCopy } from '../../../lib/citations';

/** Two-step armed Regenerate button to avoid accidental answer replacement. */
export const RegenerateButton: React.FC<{ onConfirm: () => void; disabled?: boolean }> = ({
  onConfirm,
  disabled,
}) => {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3500);
    return () => clearTimeout(t);
  }, [armed]);

  const handleClick = () => {
    if (armed) {
      setArmed(false);
      onConfirm();
    } else {
      setArmed(true);
    }
  };

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={handleClick}
      onBlur={() => setArmed(false)}
      className={`inline-flex items-center gap-1 text-[10.5px] font-medium px-2 py-0.5 rounded-md border transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        armed
          ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-highlight'
          : 'bg-transparent border-transparent hover:bg-accent/80 hover:border-border/60 text-muted-foreground hover:text-foreground'
      }`}
      title={armed ? 'Click again to replace this answer' : 'Ask again and replace this answer'}
      aria-label={armed ? 'Confirm regenerate — replaces this answer' : 'Regenerate answer'}
    >
      <RotateCcw size={10} />
      <span>{armed ? 'Replace answer?' : 'Regenerate'}</span>
    </button>
  );
};

/** Copy assistant message text with citation markers stripped. */
export const CopyButton: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(stripCitationsForCopy(text));
      if (!mountedRef.current) return;
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch (e) {
      console.error(e);
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 text-[10.5px] font-medium text-muted-foreground hover:text-foreground transition-colors px-2 py-0.5 rounded-md border border-transparent hover:bg-accent/80 hover:border-border/60"
      title="Copy message text"
    >
      {copied ? (
        <>
          <Check size={10} className="text-emerald-700 dark:text-emerald-400" />
          <span className="text-emerald-700 dark:text-emerald-400 font-medium">Copied</span>
        </>
      ) : (
        <>
          <Copy size={10} />
          <span>Copy</span>
        </>
      )}
    </button>
  );
};

function useMountedRef(): React.MutableRefObject<boolean> {
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  return mountedRef;
}

function useSaveNoteState(onSave: () => Promise<boolean> | void) {
  const [state, setState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const mountedRef = useMountedRef();

  useEffect(() => {
    if (state !== 'saved') return undefined;
    const t = setTimeout(() => setState('idle'), 2200);
    return () => clearTimeout(t);
  }, [state]);

  const triggerSave = async () => {
    if (state === 'saving') return;
    setState('saving');
    try {
      const ok = await onSave();
      if (mountedRef.current) setState(ok === false ? 'idle' : 'saved');
    } catch {
      if (mountedRef.current) setState('idle');
    }
  };

  return { state, triggerSave };
}

/** Save an assistant reply straight into the active workspace as an indexed Markdown note. */
export const SaveNoteButton: React.FC<{ onSave: () => Promise<boolean> | void }> = ({ onSave }) => {
  const { state, triggerSave } = useSaveNoteState(onSave);
  return (
    <button
      type="button"
      onClick={triggerSave}
      disabled={state === 'saving'}
      className="inline-flex items-center gap-1 text-[10.5px] font-medium text-muted-foreground hover:text-foreground transition-colors px-2 py-0.5 rounded-md border border-transparent hover:bg-accent/80 hover:border-border/60 disabled:opacity-50"
      title="Save this answer as a searchable note in your workspace"
      aria-label="Save answer as workspace note"
    >
      {state === 'saved' ? (
        <>
          <Check size={10} className="text-emerald-700 dark:text-emerald-400" />
          <span className="text-emerald-700 dark:text-emerald-400 font-medium">Saved</span>
        </>
      ) : (
        <>
          <BookmarkPlus size={10} />
          <span>{state === 'saving' ? 'Saving…' : 'Save note'}</span>
        </>
      )}
    </button>
  );
};
