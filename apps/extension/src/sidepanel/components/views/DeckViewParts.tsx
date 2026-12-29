import React, { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  ArrowLeft,
  RotateCcw,
  Shuffle,
  Check,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  Lightbulb,
  CheckCircle2,
} from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { Flashcard } from '../../types';

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const CONTROL_TAGS = new Set(['BUTTON', 'A']);

export interface DeckKeyHandlers {
  flipped: boolean;
  onFlip: () => void;
  onAdvance: (gotIt: boolean) => void;
  onStep: (dir: 1 | -1) => void;
  onBack: () => void;
}

export function buildCardOrder(length: number, shuffle: boolean): number[] {
  const order = Array.from({ length }, (_, i) => i);
  if (!shuffle) return order;
  // Fisher-Yates. Math.random is fine in the UI (workflow-script ban doesn't apply).
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

export function rotateQueue(prev: number[], dir: 1 | -1): number[] {
  if (prev.length < 2) return prev;
  return dir === 1
    ? [...prev.slice(1), prev[0]]
    : [prev[prev.length - 1], ...prev.slice(0, -1)];
}

interface DeckState {
  queue: number[];
  known: Set<number>;
  flipped: boolean;
  showHint: boolean;
}

type DeckAction =
  | { type: 'reset'; length: number; shuffle: boolean }
  | { type: 'advance'; gotIt: boolean }
  | { type: 'step'; dir: 1 | -1 }
  | { type: 'flip' }
  | { type: 'setFlag'; key: 'flipped' | 'showHint'; value: React.SetStateAction<boolean> };

function createDeckState(length: number, shuffle = false): DeckState {
  return {
    queue: buildCardOrder(length, shuffle),
    known: new Set(),
    flipped: false,
    showHint: false,
  };
}

function advanceDeckState(state: DeckState, gotIt: boolean): DeckState {
  if (state.queue.length === 0) {
    return { ...state, flipped: false, showHint: false };
  }
  const [head, ...rest] = state.queue;
  if (gotIt) {
    const known = new Set(state.known);
    known.add(head);
    return { queue: rest, known, flipped: false, showHint: false };
  }
  return { ...state, queue: [...rest, head], flipped: false, showHint: false };
}

function resolveToggle(current: boolean, value: React.SetStateAction<boolean>): boolean {
  return typeof value === 'function' ? value(current) : value;
}

function deckReducer(state: DeckState, action: DeckAction): DeckState {
  switch (action.type) {
    case 'reset':
      return createDeckState(action.length, action.shuffle);
    case 'advance':
      return advanceDeckState(state, action.gotIt);
    case 'step':
      return { ...state, queue: rotateQueue(state.queue, action.dir), flipped: false, showHint: false };
    case 'flip':
      return { ...state, flipped: !state.flipped };
    case 'setFlag':
      return { ...state, [action.key]: resolveToggle(state[action.key], action.value) };
  }
}

export function useDeckState(cards: Flashcard[]) {
  const [state, dispatch] = useReducer(deckReducer, cards.length, (len) =>
    createDeckState(len, false),
  );
  const prevCardsRef = useRef(cards);

  useEffect(() => {
    if (prevCardsRef.current === cards) return;
    prevCardsRef.current = cards;
    dispatch({ type: 'reset', length: cards.length, shuffle: false });
  }, [cards]);

  const reset = useCallback((shuffle = false) => {
    dispatch({ type: 'reset', length: cards.length, shuffle });
  }, [cards.length]);

  const advance = useCallback((gotIt: boolean) => {
    dispatch({ type: 'advance', gotIt });
  }, []);

  const step = useCallback((dir: 1 | -1) => {
    dispatch({ type: 'step', dir });
  }, []);

  const flip = useCallback(() => {
    dispatch({ type: 'flip' });
  }, []);

  const setFlipped = useCallback((value: React.SetStateAction<boolean>) => {
    dispatch({ type: 'setFlag', key: 'flipped', value });
  }, []);

  const setShowHint = useCallback((value: React.SetStateAction<boolean>) => {
    dispatch({ type: 'setFlag', key: 'showHint', value });
  }, []);

  return {
    queue: state.queue,
    flipped: state.flipped,
    showHint: state.showHint,
    known: state.known,
    setFlipped,
    setShowHint,
    reset,
    advance,
    step,
    flip,
  };
}

function isEditableTarget(target: HTMLElement | null): boolean {
  if (!target) return false;
  return EDITABLE_TAGS.has(target.tagName) || Boolean(target.isContentEditable);
}

function isInteractiveControl(target: HTMLElement | null): boolean {
  if (!target || typeof target.getAttribute !== 'function') return false;
  return CONTROL_TAGS.has(target.tagName) || target.getAttribute('role') === 'button';
}

function resolveDeckKeyAction(
  key: string,
  isControl: boolean,
  h: DeckKeyHandlers,
): (() => void) | null {
  if (key === ' ' || key === 'Enter') return isControl ? null : h.onFlip;
  const direct: Record<string, () => void> = {
    ArrowRight: () => (h.flipped ? h.onAdvance(true) : h.onStep(1)),
    ArrowLeft: () => h.onStep(-1),
    Escape: h.onBack,
  };
  if (direct[key]) return direct[key];
  if (!h.flipped) return null;
  const flippedActions: Record<string, () => void> = {
    '1': () => h.onAdvance(false),
    '2': () => h.onAdvance(true),
  };
  return flippedActions[key] ?? null;
}

/** Keyboard: Space/Enter flip (when not on a control), ←/→ navigate, 1=Again 2=Got it, Esc=Back. */
export function useDeckKeyboard(handlers: DeckKeyHandlers): void {
  const { flipped, onFlip, onAdvance, onStep, onBack } = handlers;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (isEditableTarget(target)) return;
      const action = resolveDeckKeyAction(e.key, isInteractiveControl(target), {
        flipped,
        onFlip,
        onAdvance,
        onStep,
        onBack,
      });
      if (!action) return;
      e.preventDefault();
      action();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flipped, onFlip, onAdvance, onStep, onBack]);
}

export const DeckHeader: React.FC<{
  title: string;
  knownCount: number;
  totalCount: number;
  onBack: () => void;
}> = ({ title, knownCount, totalCount, onBack }) => {
  const pct = totalCount ? Math.round((knownCount / totalCount) * 100) : 0;
  return (
    <div className="flex items-center gap-2 px-3 py-2 border-b border-border bg-card shrink-0">
      <button
        type="button"
        onClick={onBack}
        className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground rounded-lg px-2 py-1 hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        title="Back to chat (Esc)"
      >
        <ArrowLeft size={14} /> Back
      </button>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold truncate" title={title}>{title}</div>
        <div className="h-1 mt-1 rounded-full bg-muted overflow-hidden">
          <div className="h-full bg-primary transition-all motion-reduce:transition-none" style={{ width: `${pct}%` }} />
        </div>
      </div>
      <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">{knownCount}/{totalCount}</span>
    </div>
  );
};

export const DeckCompleteState: React.FC<{
  cardCount: number;
  onReset: (shuffle: boolean) => void;
}> = ({ cardCount, onReset }) => (
  <div className="text-center space-y-3">
    <div className="inline-flex h-12 w-12 items-center justify-center rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-400">
      <CheckCircle2 size={26} aria-hidden="true" />
    </div>
    <div className="font-display text-lg font-semibold">Deck complete</div>
    <div className="text-sm text-muted-foreground">You got through all {cardCount} cards.</div>
    <div className="flex gap-2 justify-center pt-2">
      <Button type="button" size="sm" onClick={() => onReset(false)}>
        <RotateCcw size={13} /> Study again
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={() => onReset(true)}>
        <Shuffle size={13} /> Shuffle
      </Button>
    </div>
  </div>
);

export const FlashcardFace: React.FC<{
  card: Flashcard;
  flipped: boolean;
  showHint: boolean;
  onToggleFlip: () => void;
}> = ({ card, flipped, showHint, onToggleFlip }) => {
  const showHintLine = !flipped && showHint && Boolean(card.hint);
  const textClass = flipped ? 'text-[15px] leading-relaxed' : 'text-lg font-medium';
  return (
    <button
      type="button"
      onClick={onToggleFlip}
      aria-pressed={flipped}
      className="w-full max-w-md min-h-[220px] rounded-2xl border border-border bg-card shadow-card p-6 flex flex-col items-center justify-center text-center transition-transform motion-reduce:transition-none active:scale-[0.99] cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="text-[10px] uppercase tracking-wide text-muted-foreground mb-2">
        {flipped ? 'Answer' : 'Question'}
      </span>
      <span className={`${textClass} text-foreground whitespace-pre-wrap`}>
        {flipped ? card.back : card.front}
      </span>
      {showHintLine && (
        <span className="mt-3 inline-flex items-center gap-1.5 text-xs text-muted-foreground italic">
          <Lightbulb size={12} className="shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          {card.hint}
        </span>
      )}
      <span className="sr-only">
        {flipped ? ' — click to see the question' : ' — click to reveal the answer'}
      </span>
    </button>
  );
};

export const FlashcardControls: React.FC<{
  flipped: boolean;
  hasHint: boolean;
  showHint: boolean;
  onShowHint: () => void;
  onReveal: () => void;
  onAdvance: (gotIt: boolean) => void;
}> = ({ flipped, hasHint, showHint, onShowHint, onReveal, onAdvance }) => {
  if (!flipped) {
    return (
      <div className="flex items-center gap-2">
        {hasHint && !showHint && (
          <Button type="button" variant="outline" size="sm" onClick={onShowHint}>
            <Lightbulb size={12} /> Hint
          </Button>
        )}
        <Button type="button" size="sm" onClick={onReveal}>
          Show answer
        </Button>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => onAdvance(false)}
        className="border-amber-600/50 text-amber-800 dark:text-amber-300 hover:bg-amber-500/15"
      >
        <RefreshCw size={13} /> Again
      </Button>
      <Button
        type="button"
        size="sm"
        onClick={() => onAdvance(true)}
        className="bg-emerald-700 border-emerald-700 text-white hover:bg-emerald-800"
      >
        <Check size={13} /> Got it
      </Button>
    </div>
  );
};

export const DeckFooter: React.FC<{
  remaining: number;
  onStep: (dir: 1 | -1) => void;
}> = ({ remaining, onStep }) => (
  <div className="flex items-center justify-between px-3 py-2 border-t border-border bg-card shrink-0">
    <button
      type="button"
      onClick={() => onStep(-1)}
      disabled={remaining < 2}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-30 px-2 py-1 rounded-lg hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ChevronLeft size={14} /> Prev
    </button>
    <span className="text-[11px] text-muted-foreground tabular-nums">{remaining} left</span>
    <button
      type="button"
      onClick={() => onStep(1)}
      disabled={remaining < 2}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-30 px-2 py-1 rounded-lg hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      Next <ChevronRight size={14} />
    </button>
  </div>
);
