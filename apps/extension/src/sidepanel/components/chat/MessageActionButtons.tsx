import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, RotateCcw } from 'lucide-react';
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
      className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        armed
          ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-highlight'
          : 'bg-muted/50 border-border/50 text-muted-foreground hover:text-foreground'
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
      className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground transition-colors px-1.5 py-0.5 rounded bg-muted/50 border border-border/50 shadow-sm"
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
