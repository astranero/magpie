// ─────────────────────────────────────────────
// In-Document Find Bar (Block-Safe Search for DocumentView)
// ─────────────────────────────────────────────
// Highlights matching prose blocks via CSS classes without mutating React's
// rendered DOM nodes, keeping KaTeX math and citation chips intact.

import React, { RefObject, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';

const SEARCHABLE_BLOCKS = 'p, li, h1, h2, h3, h4, td, th, blockquote, pre';
const MATCH_CLASS = 'vesper-find-match';
const ACTIVE_CLASS = 'vesper-find-active';

function clearBlockHighlights(container: HTMLElement | null): void {
  if (!container) return;
  container.querySelectorAll(`.${MATCH_CLASS}, .${ACTIVE_CLASS}`).forEach((el) => {
    el.classList.remove(MATCH_CLASS, ACTIVE_CLASS);
  });
}

function findMatchingBlocks(container: HTMLElement | null, query: string): HTMLElement[] {
  if (!container) return [];
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: HTMLElement[] = [];
  container.querySelectorAll<HTMLElement>(SEARCHABLE_BLOCKS).forEach((el) => {
    const text = (el.textContent || '').toLowerCase();
    if (text.includes(needle)) matches.push(el);
  });
  return matches;
}

function applyBlockHighlights(matches: HTMLElement[], activeIdx: number): void {
  matches.forEach((el, idx) => {
    el.classList.add(MATCH_CLASS);
    if (idx === activeIdx) {
      el.classList.add(ACTIVE_CLASS);
      el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
  });
}

export interface DocumentFindBarProps {
  open: boolean;
  contentRef: RefObject<HTMLDivElement>;
  docKey: string;
  onClose: () => void;
}

function useDocumentFindState(
  open: boolean,
  contentRef: RefObject<HTMLDivElement>,
  docKey: string,
) {
  const [query, setQuery] = useState('');
  const [matchCount, setMatchCount] = useState(0);
  const [activeIdx, setActiveIdx] = useState(0);
  const matchesRef = useRef<HTMLElement[]>([]);

  const resetMatches = () => {
    clearBlockHighlights(contentRef.current);
    matchesRef.current = [];
    setMatchCount(0);
    setActiveIdx(0);
  };

  useEffect(() => {
    setQuery('');
    resetMatches();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  useEffect(() => {
    if (!open) { resetMatches(); return; }
    const container = contentRef.current;
    clearBlockHighlights(container);
    const hits = findMatchingBlocks(container, query);
    matchesRef.current = hits;
    setMatchCount(hits.length);
    setActiveIdx(0);
    if (hits.length > 0) applyBlockHighlights(hits, 0);
    return () => clearBlockHighlights(container);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query, docKey]);

  const stepMatch = (delta: number) => {
    const hits = matchesRef.current;
    if (hits.length === 0) return;
    const next = (activeIdx + delta + hits.length) % hits.length;
    clearBlockHighlights(contentRef.current);
    applyBlockHighlights(hits, next);
    setActiveIdx(next);
  };

  return { query, setQuery, matchCount, activeIdx, stepMatch };
}

const FindNavControls: React.FC<{
  counterLabel: string;
  hasMatches: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}> = ({ counterLabel, hasMatches, onPrev, onNext, onClose }) => (
  <>
    {counterLabel && (
      <span className="text-[10px] font-mono tabular-nums text-muted-foreground shrink-0">
        {counterLabel}
      </span>
    )}
    <button
      type="button"
      disabled={!hasMatches}
      onClick={onPrev}
      aria-label="Previous match"
      title="Previous match (Shift+Enter)"
      className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-35"
    >
      <ChevronUp size={13} />
    </button>
    <button
      type="button"
      disabled={!hasMatches}
      onClick={onNext}
      aria-label="Next match"
      title="Next match (Enter)"
      className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent disabled:opacity-35"
    >
      <ChevronDown size={13} />
    </button>
    <button
      type="button"
      onClick={onClose}
      aria-label="Close find bar"
      title="Close (Esc)"
      className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent"
    >
      <X size={12} />
    </button>
  </>
);

/** Compact obsidian find bar with match count and Enter / Shift+Enter navigation. */
export const DocumentFindBar: React.FC<DocumentFindBarProps> = ({
  open,
  contentRef,
  docKey,
  onClose,
}) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const { query, setQuery, matchCount, activeIdx, stepMatch } = useDocumentFindState(open, contentRef, docKey);

  useEffect(() => {
    if (open) requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
    if (e.key === 'Enter') { e.preventDefault(); stepMatch(e.shiftKey ? -1 : 1); }
  };

  const trimmed = query.trim();
  const counterLabel = !trimmed ? '' : matchCount > 0 ? `${activeIdx + 1}/${matchCount}` : '0';

  return (
    <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-border/70 bg-card/85 shrink-0">
      <Search size={12} className="text-muted-foreground shrink-0" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Find in document…"
        aria-label="Find in document"
        className="flex-1 min-w-0 h-6 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
      />
      <FindNavControls
        counterLabel={counterLabel}
        hasMatches={matchCount > 0}
        onPrev={() => stepMatch(-1)}
        onNext={() => stepMatch(1)}
        onClose={onClose}
      />
    </div>
  );
};
