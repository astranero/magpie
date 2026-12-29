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

  it('scopes MCQ radio input names per QuizCard instance so cards do not collide (FILE64-3)', () => {
    const mcqQuiz: QuizQuestion[] = [
      {
        type: 'mcq',
        prompt: 'Which planet is red?',
        options: ['Earth', 'Mars'],
        answerIndex: 1,
      },
    ];
    const onGrade = vi.fn();

    act(() => {
      root.render(
        React.createElement(
          'div',
          null,
          React.createElement(QuizCard, { quiz: mcqQuiz, onGrade }),
          React.createElement(QuizCard, { quiz: mcqQuiz, onGrade }),
        ),
      );
    });

    const radios = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    expect(radios).toHaveLength(4);
    expect(radios[0].name).toBe(radios[1].name);
    expect(radios[2].name).toBe(radios[3].name);
    expect(radios[0].name).not.toBe(radios[2].name);

    // Selecting option in first card and then second card keeps both checked.
    act(() => {
      radios[1].click();
    });
    act(() => {
      radios[2].click();
    });
    expect(radios[1].checked).toBe(true);
    expect(radios[2].checked).toBe(true);
  });

  it('disables Reveal answer during in-flight grading and avoids stale verdict overwrite (FILE64-4)', async () => {
    let resolveGrade!: (res: QuizGradeResult) => void;
    const pendingGrade = new Promise<QuizGradeResult>((resolve) => {
      resolveGrade = resolve;
    });
    const onGrade = vi.fn().mockReturnValue(pendingGrade);
    const quiz: QuizQuestion[] = [
      {
        type: 'open',
        prompt: 'Define idempotence.',
        modelAnswer: 'Applying an operation multiple times yields the same result.',
      },
    ];

    act(() => {
      root.render(React.createElement(QuizCard, { quiz, onGrade }));
    });

    const textarea = container.querySelector('textarea')!;
    expect(textarea.getAttribute('aria-label')).toBe('Answer for question 1');

    act(() => {
      setTextareaValue(textarea, 'Same result each time');
    });

    act(() => {
      findButton(container, 'Check answer')!.click();
    });

    const revealBtn = findButton(container, 'Reveal answer');
    expect(revealBtn?.disabled).toBe(true);

    const spinner = container.querySelector('.animate-spin');
    expect(spinner).not.toBeNull();
    expect(spinner!.getAttribute('class')).toContain('motion-reduce:animate-none');

    await act(async () => {
      resolveGrade({ verdict: 'incorrect', feedback: 'Too brief.' });
      await pendingGrade;
    });

    const verdictEl = Array.from(container.querySelectorAll('span')).find(
      (s) => s.textContent?.trim() === 'incorrect',
    );
    expect(verdictEl?.className).toContain('text-red-700');
    expect(verdictEl?.className).not.toContain('text-red-600');
  });

  it('assigns distinct accessible aria-labels to every open-answer textarea (XC13-12)', () => {
    const quiz: QuizQuestion[] = [
      { type: 'open', prompt: 'First question?', modelAnswer: 'First answer.' },
      { type: 'open', prompt: 'Second question?', modelAnswer: 'Second answer.' },
    ];
    act(() => {
      root.render(React.createElement(QuizCard, { quiz, onGrade: vi.fn() }));
    });
    const textareas = Array.from(container.querySelectorAll('textarea'));
    expect(textareas).toHaveLength(2);
    expect(textareas.map((el) => el.getAttribute('aria-label'))).toEqual([
      'Answer for question 1',
      'Answer for question 2',
    ]);
  });
});
