// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../select';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Select UI overflow and wrapping regressions (FILE-74-01, FILE-74-02)', () => {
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

  it('truncates long SelectValue labels inside width-constrained SelectTrigger without pushing out the chevron', () => {
    const longLabel = 'Agentic — the model opens files/links/web on demand (strong models)';

    act(() => {
      root.render(
        React.createElement(
          Select,
          { value: 'agentic', open: true },
          React.createElement(
            SelectTrigger,
            { className: 'w-full rounded-lg text-xs' },
            React.createElement(SelectValue, null, longLabel),
          ),
          React.createElement(
            SelectContent,
            null,
            React.createElement(SelectItem, { value: 'agentic' }, longLabel),
          ),
        ),
      );
    });

    const trigger = document.querySelector<HTMLElement>('[data-slot="select-trigger"]');
    const value = document.querySelector<HTMLElement>('[data-slot="select-value"]');
    expect(trigger).not.toBeNull();
    expect(value).not.toBeNull();

    const triggerClasses = (trigger!.getAttribute('class') || '').split(/\s+/);
    expect(triggerClasses).toContain('min-w-0');
    expect(triggerClasses).toContain('max-w-full');

    const valueClasses = (value!.getAttribute('class') || '').split(/\s+/);
    expect(valueClasses).toContain('block');
    expect(valueClasses).toContain('min-w-0');
    expect(valueClasses).toContain('flex-1');
    expect(valueClasses).toContain('truncate');
    expect(valueClasses).not.toContain('flex');
  });

  it('allows long SelectItem labels to wrap inside anchor-width SelectContent without overlapping CheckIcon', () => {
    const longLabel = 'Agentic — the model opens files/links/web on demand (strong models)';

    act(() => {
      root.render(
        React.createElement(
          Select,
          { value: 'agentic', open: true },
          React.createElement(
            SelectTrigger,
            { className: 'w-full' },
            React.createElement(SelectValue, null, longLabel),
          ),
          React.createElement(
            SelectContent,
            null,
            React.createElement(SelectItem, { value: 'agentic' }, longLabel),
          ),
        ),
      );
    });

    const item = document.querySelector<HTMLElement>('[data-slot="select-item"]');
    expect(item).not.toBeNull();

    const itemText = Array.from(item!.children).find(
      (child) => child.textContent?.includes('Agentic'),
    );
    expect(itemText).toBeDefined();

    const itemTextClasses = (itemText!.getAttribute('class') || '').split(/\s+/);
    expect(itemTextClasses).toContain('min-w-0');
    expect(itemTextClasses).toContain('whitespace-normal');
    expect(itemTextClasses).not.toContain('shrink-0');
    expect(itemTextClasses).not.toContain('whitespace-nowrap');
  });
});
