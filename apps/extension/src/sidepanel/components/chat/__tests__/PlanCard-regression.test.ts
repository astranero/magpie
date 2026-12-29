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

import type { ResearchPlan } from '../../../types';
import { PlanCard } from '../PlanCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makePlan(status: ResearchPlan['status'], error?: string): ResearchPlan {
  return {
    topic: 'Quantum error correction',
    effectiveTopic: 'Quantum error correction',
    subQuestions: ['What are surface codes?'],
    mode: 'deep',
    sourceMode: 'auto',
    status,
    error,
  };
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes(text),
  );
}

describe('PlanCard stopped actions and accessible contrast (FILE-73-002, XC14-07)', () => {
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

  it('invokes onDismiss instead of onCancel from Dismiss button, and omits Dismiss when no onDismiss handler is passed', () => {
    const onCancel = vi.fn();
    const onDismiss = vi.fn();

    // Without onDismiss, cancelled and failed plans do not render a no-op Dismiss button.
    act(() => {
      root.render(
        React.createElement(PlanCard, { msgId: 'p1', plan: makePlan('cancelled'), onCancel }),
      );
    });
    expect(findButton(container, 'Dismiss')).toBeUndefined();
    expect(findButton(container, 'Retry deep research')).toBeDefined();

    // Cancelled message uses neutral muted text, not red error styling.
    const cancelMsg = Array.from(container.querySelectorAll('div')).find(
      (d) => d.children.length === 0 && d.textContent?.includes('This run was stopped before it produced a report.'),
    );
    expect(cancelMsg?.className).toContain('text-muted-foreground');
    expect(cancelMsg?.className).not.toContain('text-red-');

    // With onDismiss provided, Dismiss calls onDismiss (never onCancel).
    act(() => {
      root.render(
        React.createElement(PlanCard, {
          msgId: 'p2',
          plan: makePlan('failed', 'Network timeout'),
          onCancel,
          onDismiss,
        }),
      );
    });
    const dismissBtn = findButton(container, 'Dismiss');
    expect(dismissBtn).toBeDefined();
    act(() => {
      dismissBtn!.click();
    });
    expect(onDismiss).toHaveBeenCalledWith('p2');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('uses WCAG AA contrast tones (red-700, amber-800) for failed and draft status badges', () => {
    act(() => {
      root.render(
        React.createElement(PlanCard, { msgId: 'p-fail', plan: makePlan('failed', 'Boom') }),
      );
    });
    const failBadge = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent?.trim() === 'Failed',
    );
    expect(failBadge?.className).toContain('text-red-700');
    expect(failBadge?.className).not.toContain('text-red-600');

    const failText = Array.from(container.querySelectorAll('div')).find(
      (d) => d.children.length === 0 && d.textContent?.includes('Research failed: Boom'),
    );
    expect(failText?.className).toContain('text-red-700');
    expect(failText?.className).not.toContain('text-red-600');

    act(() => {
      root.render(React.createElement(PlanCard, { msgId: 'p-draft', plan: makePlan('draft') }));
    });
    const draftBadge = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent?.trim() === 'Draft',
    );
    expect(draftBadge?.className).toContain('text-amber-800');
    expect(draftBadge?.className).not.toContain('text-amber-700');
  });
});
