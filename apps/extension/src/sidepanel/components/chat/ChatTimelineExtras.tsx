import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, XCircle } from 'lucide-react';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function trapDialogTabKey(e: KeyboardEvent, dialog: HTMLElement | null): void {
  if (!dialog) return;
  const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  if (focusables.length === 0) {
    e.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (focusables.length === 1) {
    e.preventDefault();
    first.focus();
    return;
  }
  const active = document.activeElement as HTMLElement | null;
  const inside = active !== null && dialog.contains(active);
  if (e.shiftKey) {
    if (!inside || active === first) {
      e.preventDefault();
      last.focus();
    }
    return;
  }
  if (!inside || active === last) {
    e.preventDefault();
    first.focus();
  }
}

function useDialogFocusTrap(
  dialogRef: React.RefObject<HTMLDivElement>,
  initialFocusRef: React.RefObject<HTMLElement>,
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    initialFocusRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') trapDialogTabKey(e, dialogRef.current);
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocus?.focus?.();
    };
  }, [dialogRef, initialFocusRef]);
}

const ImageLightboxDialog: React.FC<{ src: string; onClose: () => void }> = ({ src, onClose }) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  useDialogFocusTrap(dialogRef, closeBtnRef, onClose);

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 p-4 cursor-zoom-out animate-in fade-in motion-reduce:animate-none"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Image preview"
    >
      <img src={src} alt="Enlarged" className="max-h-full max-w-full object-contain rounded-lg shadow-2xl" />
      <button
        ref={closeBtnRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="absolute top-3 right-3 rounded-full bg-white/15 hover:bg-white/25 text-white p-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
        aria-label="Close"
      >
        <XCircle size={18} />
      </button>
    </div>
  );
};

/** Full-size in-panel image lightbox (data: URLs cannot open in a Chrome tab). */
export const ImageLightbox: React.FC<{ src: string | null; onClose: () => void }> = ({
  src,
  onClose,
}) => (src ? <ImageLightboxDialog src={src} onClose={onClose} /> : null);

/** Collapsible reasoning trace kept accessible after answer tokens arrive. */
export const PostReasoningDrawer: React.FC<{
  activeChatId: string;
  isGenerating: boolean;
  reasoningText: string;
  visible: boolean;
}> = ({ activeChatId, isGenerating, reasoningText, visible }) => {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [activeChatId]);

  useEffect(() => {
    if (isGenerating || !reasoningText.trim()) setOpen(false);
  }, [isGenerating, reasoningText, activeChatId]);

  if (!visible) return null;

  return (
    <div className="rounded-lg border border-border/70 bg-card/70 px-3 py-1.5 text-[11px] text-muted-foreground">
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        className="flex items-center gap-1.5 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
      >
        {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
        <span>{open ? 'Hide reasoning trace' : 'Show reasoning trace'}</span>
      </button>
      {open && (
        <div className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap font-mono text-[10px] leading-relaxed text-muted-foreground border-t border-border/60 pt-2">
          {reasoningText}
        </div>
      )}
    </div>
  );
};

/** Suggested follow-up question chips displayed below the latest completed answer. */
export const FollowUpChips: React.FC<{
  questions: string[];
  onPick: (question: string) => void;
}> = ({ questions, onPick }) => {
  if (questions.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5 pt-1" aria-label="Suggested follow-up questions">
      {questions.map((q, i) => (
        <button
          key={i}
          type="button"
          dir="auto"
          onClick={() => onPick(q)}
          className="text-left text-[11.5px] leading-snug px-3 py-2 rounded-xl border border-border/75 bg-card/70 hover:bg-accent/80 hover:border-primary/35 text-muted-foreground hover:text-foreground transition-colors max-w-full"
        >
          {q}
        </button>
      ))}
    </div>
  );
};

/** Floating jump-to-latest pill anchored to the scroll region bottom. */
export const JumpToLatestPill: React.FC<{
  visible: boolean;
  streaming: boolean;
  onJump: () => void;
}> = ({ visible, streaming, onJump }) => {
  if (!visible) return null;
  return (
    <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-30">
      <button
        type="button"
        onClick={onJump}
        className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-border bg-card/95 backdrop-blur px-3 py-1 text-[11px] font-medium text-foreground shadow-card hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Jump to latest message"
      >
        <ChevronDown size={13} aria-hidden="true" />
        <span>{streaming ? 'Streaming · Jump to latest' : 'Jump to latest'}</span>
      </button>
    </div>
  );
};
