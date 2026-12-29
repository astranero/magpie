// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddContextButton } from '../AddContextButton';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('AddContextButton focus indicator and menu accessibility (FILE-32-FILE32-4, FILE-32-FILE32-5)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
  });

  it('uses focus-visible ring instead of bare focus:outline-none on trigger', () => {
    act(() => {
      root.render(React.createElement(AddContextButton, { onUploadPdf: vi.fn() }));
    });

    const trigger = container.querySelector('button[aria-label="Add files"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.className).not.toMatch(/(?:^|\s)focus:outline-none(?:\s|$)/);
    expect(trigger.className).toContain('focus-visible:outline-none');
    expect(trigger.className).toContain('focus-visible:ring-2');
    expect(trigger.className).toContain('focus-visible:ring-ring');
  });

  it('exposes aria-expanded/aria-haspopup, menu/menuitem roles, and closes on Escape returning focus', () => {
    act(() => {
      root.render(
        React.createElement(AddContextButton, {
          onUploadPdf: vi.fn(),
          onUploadMarkdown: vi.fn(),
          onAttachImage: vi.fn(),
        }),
      );
    });

    const trigger = container.querySelector('button[aria-label="Add files"]') as HTMLButtonElement;
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[role="menu"]')).toBeNull();

    act(() => { trigger.click(); });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const menu = container.querySelector('[role="menu"]');
    expect(menu).not.toBeNull();
    const items = menu!.querySelectorAll('[role="menuitem"]');
    expect(items.length).toBe(3);

    // Move focus to a menuitem, then press Escape.
    (items[0] as HTMLButtonElement).focus();
    expect(document.activeElement).toBe(items[0]);

    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(esc); });

    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(trigger);
  });

  it('respects prefers-reduced-motion on menu entrance and trigger/icon transitions and links aria-controls (XC-13-XC13-06)', () => {
    act(() => {
      root.render(
        React.createElement(AddContextButton, {
          onUploadPdf: vi.fn(),
          onUploadMarkdown: vi.fn(),
        }),
      );
    });

    const trigger = container.querySelector('button[aria-label="Add files"]') as HTMLButtonElement;
    const triggerClasses = trigger.className.split(/\s+/);
    expect(triggerClasses).toContain('motion-reduce:transition-none');
    expect(trigger.getAttribute('aria-controls')).toBeNull();

    const icon = trigger.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('class') ?? '').toContain('motion-reduce:transition-none');

    act(() => { trigger.click(); });

    const menu = container.querySelector('[role="menu"]') as HTMLElement | null;
    expect(menu).not.toBeNull();
    expect(menu!.id).toBeTruthy();
    expect(trigger.getAttribute('aria-controls')).toBe(menu!.id);

    const menuClasses = menu!.className.split(/\s+/);
    expect(menuClasses).toContain('motion-reduce:animate-none');

    const items = Array.from(menu!.querySelectorAll('[role="menuitem"]')) as HTMLButtonElement[];
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      const classes = item.className.split(/\s+/);
      expect(classes).not.toContain('focus:outline-none');
      expect(classes).toContain('focus-visible:outline-none');
      expect(classes).toContain('focus-visible:ring-2');
      expect(classes).toContain('motion-reduce:transition-none');
    }
  });
});
