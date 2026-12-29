// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelSelect } from '../../ModelSelect';
import type { ModelEntry } from '../ModelSelectParts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENTRIES: ModelEntry[] = [
  { model: 'gpt-4o', group: 'GitHub Copilot' },
  { model: 'claude-sonnet-4', group: 'GitHub Copilot' },
  { model: 'google/gemini-2.5-pro', group: 'OpenRouter' },
];

describe('ModelSelectParts accessibility & keyboard behavior', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    Element.prototype.scrollIntoView = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
  });

  function renderSelect(props: {
    entries?: ModelEntry[];
    value?: string;
    variant?: 'field' | 'pill';
    ariaLabel?: string;
    placeholder?: string;
    onSelect?: (entry: ModelEntry) => void;
    footer?: React.ReactNode;
  } = {}) {
    const onSelect = props.onSelect ?? vi.fn();
    act(() => {
      root.render(
        React.createElement(ModelSelect, {
          entries: props.entries ?? ENTRIES,
          value: props.value ?? 'gpt-4o',
          variant: props.variant ?? 'field',
          placeholder: props.placeholder,
          'aria-label': props.ariaLabel,
          onSelect,
          footer: props.footer,
        }),
      );
    });
    return { onSelect };
  }

  function openDropdown(): {
    trigger: HTMLButtonElement;
    input: HTMLInputElement;
    listbox: HTMLElement;
    options: HTMLButtonElement[];
  } {
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    act(() => {
      trigger.click();
    });
    act(() => {
      vi.runAllTimers();
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    const listbox = container.querySelector<HTMLElement>('[role="listbox"]')!;
    const options = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    return { trigger, input, listbox, options };
  }

  it('wires search textbox + listbox ARIA attributes and updates aria-activedescendant on Arrow keys', () => {
    renderSelect();
    const { trigger, input, listbox, options } = openDropdown();

    expect(input).not.toBeNull();
    expect(listbox).not.toBeNull();
    expect(listbox.id).toBeTruthy();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(input.type).toBe('text');
    expect(input.getAttribute('role')).toBeNull();
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);

    // Every option is non-tabbable per WAI-ARIA combobox pattern
    for (const opt of options) {
      expect(opt.tabIndex).toBe(-1);
    }

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id);
  });

  it('restores focus to trigger on Escape and option selection, but not on outside click', () => {
    const { onSelect } = renderSelect();
    const { trigger, input } = openDropdown();
    expect(document.activeElement).toBe(input);

    // Escape closes and returns focus to trigger
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // ArrowDown + Enter selects second option and returns focus to trigger
    const secondOpen = openDropdown();
    act(() => {
      secondOpen.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    act(() => {
      secondOpen.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith(ENTRIES[1]);
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Outside click closes without stealing focus from outside target
    const outsideBtn = document.createElement('button');
    document.body.appendChild(outsideBtn);
    openDropdown();
    outsideBtn.focus();
    act(() => {
      outsideBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(outsideBtn);
    outsideBtn.remove();
  });

  it('does not hijack Enter on footer buttons and lets Escape from footer restore trigger focus', () => {
    const onRefresh = vi.fn();
    const { onSelect } = renderSelect({
      footer: React.createElement(
        'div',
        null,
        React.createElement('button', { type: 'button', onClick: onRefresh }, 'Refresh Models'),
      ),
    });
    const { trigger } = openDropdown();
    const footerBtn = Array.from(container.querySelectorAll('button')).find(
      b => b.textContent === 'Refresh Models',
    )!;
    expect(footerBtn).toBeDefined();

    footerBtn.focus();
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => {
      footerBtn.dispatchEvent(enterEvent);
    });
    expect(enterEvent.defaultPrevented).toBe(false);
    expect(onSelect).not.toHaveBeenCalled();
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();

    // Pressing Escape while focused on footer closes dropdown and restores trigger focus
    act(() => {
      footerBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('preserves visible keyboard focus ring on field and pill triggers (no focus:outline-none)', () => {
    renderSelect({ variant: 'field' });
    const fieldTrigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    const fieldClasses = fieldTrigger.className.split(/\s+/);
    expect(fieldClasses).not.toContain('focus:outline-none');
    expect(fieldClasses).toContain('focus-visible:outline-none');
    expect(fieldClasses).toContain('focus-visible:ring-2');
    expect(fieldClasses).toContain('focus-visible:ring-ring');

    renderSelect({ variant: 'pill' });
    const pillTrigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    const pillClasses = pillTrigger.className.split(/\s+/);
    expect(pillClasses).not.toContain('focus:outline-none');
    expect(pillClasses).toContain('focus-visible:ring-2');
    expect(pillClasses).toContain('focus-visible:ring-ring');
  });

  it('FILE39-02: exposes the selected model in the trigger accessible name instead of hiding it', () => {
    // With explicit aria-label and a selected model: combines context + selected model
    renderSelect({ ariaLabel: 'Active model', value: 'gpt-4o' });
    let trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    expect(trigger.getAttribute('aria-label')).toBe('Active model: gpt-4o');

    // With explicit aria-label and no selected model: falls back to aria-label
    renderSelect({ ariaLabel: 'Active model', value: '' });
    trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    expect(trigger.getAttribute('aria-label')).toBe('Active model');

    // Without explicit aria-label: omits aria-label so visible model text serves as accessible name
    renderSelect({ value: 'claude-sonnet-4' });
    trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    expect(trigger.getAttribute('aria-label')).toBeNull();
    expect(trigger.textContent).toContain('claude-sonnet-4');
  });

  it('FILE39-01: guards empty-option ArrowDown/Up and clamps active immediately when options shrink', () => {
    const onSelect = vi.fn();
    renderSelect({ entries: [], value: '', onSelect });
    const emptyOpen = openDropdown();
    expect(emptyOpen.options).toHaveLength(0);
    expect(emptyOpen.input.getAttribute('aria-activedescendant')).toBeNull();

    act(() => {
      emptyOpen.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      emptyOpen.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      emptyOpen.input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelect).not.toHaveBeenCalled();

    // Populate 3 entries, move active to index 2, then shrink entries to 2 items
    renderSelect({ entries: ENTRIES, value: 'gpt-4o', onSelect });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const optsBefore = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(input.getAttribute('aria-activedescendant')).toBe(optsBefore[2].id);

    // Shrink list to 2 options -> active clamps to 1, and a SINGLE ArrowUp moves to 0
    renderSelect({ entries: ENTRIES.slice(0, 2), value: 'gpt-4o', onSelect });
    const optsAfter = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    expect(input.getAttribute('aria-activedescendant')).toBe(optsAfter[1].id);
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(input.getAttribute('aria-activedescendant')).toBe(optsAfter[0].id);
  });
});
