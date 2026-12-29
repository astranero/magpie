// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import type { Flashcard } from '../../../types';
import { FlashcardFace, useDeckKeyboard, useDeckState } from '../DeckViewParts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('FlashcardFace screen-reader accessible name (FILE-47-007)', () => {
  let container: HTMLDivElement;
  let root: Root;

  const sampleCard: Flashcard = {
    front: 'What is the powerhouse of the cell?',
    back: 'Mitochondria generate ATP via oxidative phosphorylation.',
    hint: 'Starts with M',
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('exposes question, optional hint, aria-pressed=false, and sr-only flip instruction without aria-label override', () => {
    const onToggleFlip = vi.fn();
    act(() => {
      root.render(
        React.createElement(FlashcardFace, {
          card: sampleCard,
          flipped: false,
          showHint: true,
          onToggleFlip,
        })
      );
    });

    const button = container.querySelector('button');
    expect(button).not.toBeNull();
    expect(button!.hasAttribute('aria-label')).toBe(false);
    expect(button!.getAttribute('aria-pressed')).toBe('false');
    expect(button!.textContent).toContain('Question');
    expect(button!.textContent).toContain(sampleCard.front);
    expect(button!.textContent).toContain(sampleCard.hint!);

    const srOnly = button!.querySelector('.sr-only');
    expect(srOnly).not.toBeNull();
    expect(srOnly!.textContent).toContain('click to reveal the answer');

    act(() => {
      button!.click();
    });
    expect(onToggleFlip).toHaveBeenCalledTimes(1);
  });

  it('exposes answer, aria-pressed=true, and sr-only flip-back instruction when flipped', () => {
    act(() => {
      root.render(
        React.createElement(FlashcardFace, {
          card: sampleCard,
          flipped: true,
          showHint: true,
          onToggleFlip: vi.fn(),
        })
      );
    });

    const button = container.querySelector('button');
    expect(button).not.toBeNull();
    expect(button!.hasAttribute('aria-label')).toBe(false);
    expect(button!.getAttribute('aria-pressed')).toBe('true');
    expect(button!.textContent).toContain('Answer');
    expect(button!.textContent).toContain(sampleCard.back);
    expect(button!.textContent).not.toContain(sampleCard.hint!);

    const srOnly = button!.querySelector('.sr-only');
    expect(srOnly).not.toBeNull();
    expect(srOnly!.textContent).toContain('click to see the question');
  });
});

describe('useDeckKeyboard modifier-key guard (FILE-47-008)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('ignores Cmd/Ctrl/Alt modified shortcuts while handling unmodified deck keys', () => {
    const onFlip = vi.fn();
    const onAdvance = vi.fn();
    const onStep = vi.fn();
    const onBack = vi.fn();

    const Harness: React.FC<{ flipped: boolean }> = ({ flipped }) => {
      useDeckKeyboard({ flipped, onFlip, onAdvance, onStep, onBack });
      return React.createElement('div', null, 'deck');
    };

    act(() => {
      root.render(React.createElement(Harness, { flipped: true }));
    });

    const modifiedEvents = [
      new KeyboardEvent('keydown', { key: 'ArrowLeft', metaKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'ArrowRight', ctrlKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '1', metaKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '2', ctrlKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: ' ', metaKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: 'Escape', altKey: true, cancelable: true }),
    ];

    for (const ev of modifiedEvents) {
      act(() => {
        window.dispatchEvent(ev);
      });
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(onFlip).not.toHaveBeenCalled();
    expect(onAdvance).not.toHaveBeenCalled();
    expect(onStep).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();

    const plainTwo = new KeyboardEvent('keydown', { key: '2', cancelable: true });
    act(() => {
      window.dispatchEvent(plainTwo);
    });
    expect(plainTwo.defaultPrevented).toBe(true);
    expect(onAdvance).toHaveBeenCalledWith(true);
  });
});

describe('useDeckState atomic advance and cards prop reset (FILE-47-009)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('updates queue and known atomically under React.StrictMode and resets when cards prop changes', () => {
    const deckA: Flashcard[] = [
      { front: 'A1', back: 'B1', hint: 'H1' },
      { front: 'A2', back: 'B2' },
      { front: 'A3', back: 'B3' },
      { front: 'A4', back: 'B4' },
    ];
    const deckB: Flashcard[] = [
      { front: 'X1', back: 'Y1' },
      { front: 'X2', back: 'Y2' },
    ];

    let api!: ReturnType<typeof useDeckState>;
    const Harness: React.FC<{ cards: Flashcard[] }> = ({ cards }) => {
      api = useDeckState(cards);
      return React.createElement('div', null, `${api.queue.join(',')}|${api.known.size}`);
    };

    act(() => {
      root.render(React.createElement(React.StrictMode, null, React.createElement(Harness, { cards: deckA })));
    });
    expect(api.queue).toEqual([0, 1, 2, 3]);
    expect(api.known.size).toBe(0);

    // Flip, show hint, and advance with gotIt=true under StrictMode.
    act(() => {
      api.setFlipped(true);
      api.setShowHint(true);
    });
    act(() => {
      api.advance(true);
    });
    expect(api.queue).toEqual([1, 2, 3]);
    expect(Array.from(api.known)).toEqual([0]);
    expect(api.flipped).toBe(false);
    expect(api.showHint).toBe(false);

    // Advance with gotIt=true again so head is index 2 (out of bounds for 2-card deckB).
    act(() => {
      api.advance(true);
    });
    expect(api.queue).toEqual([2, 3]);
    expect(Array.from(api.known)).toEqual([0, 1]);

    // Switch to shorter deckB while mounted: queue/known/flipped/showHint must reset cleanly.
    act(() => {
      api.setFlipped(true);
      api.setShowHint(true);
    });
    act(() => {
      root.render(React.createElement(React.StrictMode, null, React.createElement(Harness, { cards: deckB })));
    });
    expect(api.queue).toEqual([0, 1]);
    expect(api.known.size).toBe(0);
    expect(api.flipped).toBe(false);
    expect(api.showHint).toBe(false);
  });
});
