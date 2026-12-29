// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuizQuestion } from '../../../types';
import { gradeQuestion, QuizCard, type QuizGradeResult } from '../QuizCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text)
  );
}

describe('QuizCard grading error recovery (FILE64-2)', () => {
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

  it('gradeQuestion omits uiVerdict when grading throws', async () => {
    const q: QuizQuestion = {
      type: 'open',
      prompt: 'What is osmosis?',
      modelAnswer: 'Net movement of solvent across a semipermeable membrane.',
      uiAnswer: 'Water moving across a membrane',
    };
    const failingGrade = vi.fn().mockRejectedValue(new Error('network down'));

    const result = await gradeQuestion(q, failingGrade);

    expect(result.uiGrading).toBe(false);
    expect(result.uiVerdict).toBeUndefined();
    expect(result.uiFeedback).toContain("Couldn't grade that");
  });

  it('keeps question editable, uncounted, and retryable after a grading failure', async () => {
    const quiz: QuizQuestion[] = [
      {
        type: 'open',
        prompt: 'Explain recursion.',
        modelAnswer: 'A function calling itself toward a base case.',
      },
    ];
    const onGrade = vi
      .fn<[QuizQuestion, string], Promise<QuizGradeResult>>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ verdict: 'correct', feedback: 'Clear and accurate.' });

    act(() => {
      root.render(React.createElement(QuizCard, { quiz, onGrade }));
    });

    const textarea = container.querySelector('textarea')!;
    act(() => {
      setTextareaValue(textarea, 'A function calls itself until a base case.');
    });

    const checkBtn = findButton(container, 'Check answer');
    expect(checkBtn).toBeDefined();

    await act(async () => {
      checkBtn!.click();
    });

    // Error feedback is shown, but the question is NOT locked or counted as answered.
    expect(container.textContent).toContain("Couldn't grade that");
    expect(container.textContent).not.toContain('Partial');
    expect(container.textContent).toContain('0/1 answered');
    expect(textarea.disabled).toBe(false);
    expect(findButton(container, 'Check answer')).toBeDefined();
    expect(findButton(container, 'Reveal answer')).toBeDefined();

    // Retrying succeeds and clears the error feedback.
    await act(async () => {
      findButton(container, 'Check answer')!.click();
    });

    expect(onGrade).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('1/1 answered');
    expect(container.textContent).toContain('Clear and accurate.');
    expect(container.textContent).not.toContain("Couldn't grade that");
  });

  it('allows revealing modelAnswer after a grading failure without stale error feedback', async () => {
    const quiz: QuizQuestion[] = [
      {
        type: 'open',
        prompt: 'What is a pure function?',
        modelAnswer: 'Deterministic with no side effects.',
      },
    ];
    const onGrade = vi.fn().mockRejectedValue(new Error('timeout'));

    act(() => {
      root.render(React.createElement(QuizCard, { quiz, onGrade }));
    });

    const textarea = container.querySelector('textarea')!;
    act(() => {
      setTextareaValue(textarea, 'No side effects');
    });

    await act(async () => {
      findButton(container, 'Check answer')!.click();
    });
    expect(container.textContent).toContain("Couldn't grade that");

    act(() => {
      findButton(container, 'Reveal answer')!.click();
    });

    expect(container.textContent).toContain('Model answer:');
    expect(container.textContent).toContain('Deterministic with no side effects.');
    expect(container.textContent).not.toContain("Couldn't grade that");
    expect(container.textContent).toContain('1/1 answered');
  });
});
