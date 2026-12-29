import React from 'react';
import { Flashcard } from '../types';
import {
  DeckCompleteState,
  DeckFooter,
  DeckHeader,
  FlashcardControls,
  FlashcardFace,
  useDeckKeyboard,
  useDeckState,
} from './views/DeckViewParts';

// ─────────────────────────────────────────────
// Flashcard deck player
// ─────────────────────────────────────────────
// A full-panel study player launched from a /flashcard message. Click (or Space)
// flips the card; "Got it" retires it for this round, "Again" recycles it to the
// back so weak cards keep coming back. Back returns to chat — the chat view stays
// mounted underneath, so the user lands on the same scroll spot.

interface DeckViewProps {
  title: string;
  cards: Flashcard[];
  onBack: () => void;
}

export const DeckView: React.FC<DeckViewProps> = ({ title, cards, onBack }) => {
  const state = useDeckState(cards);
  useDeckKeyboard({
    flipped: state.flipped,
    onFlip: state.flip,
    onAdvance: state.advance,
    onStep: state.step,
    onBack,
  });

  const card = state.queue[0] != null ? cards[state.queue[0]] : null;
  const done = state.queue.length === 0;

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-transparent">
      <DeckHeader title={title} knownCount={state.known.size} totalCount={cards.length} onBack={onBack} />
      <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-4 gap-4">
        {done ? (
          <DeckCompleteState cardCount={cards.length} onReset={state.reset} />
        ) : card && (
          <>
            <FlashcardFace
              card={card}
              flipped={state.flipped}
              showHint={state.showHint}
              onToggleFlip={state.flip}
            />
            <FlashcardControls
              flipped={state.flipped}
              hasHint={Boolean(card.hint)}
              showHint={state.showHint}
              onShowHint={() => state.setShowHint(true)}
              onReveal={() => state.setFlipped(true)}
              onAdvance={state.advance}
            />
          </>
        )}
      </div>
      {!done && <DeckFooter remaining={state.queue.length} onStep={state.step} />}
    </div>
  );
};
