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
import { FlashcardFace } from '../DeckViewParts';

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
