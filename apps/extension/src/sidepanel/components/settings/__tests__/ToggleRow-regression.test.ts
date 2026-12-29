// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToggleSwitchRow } from '../ToggleRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ToggleSwitchRow accessibility regressions (FILE-31-01, FILE-31-02, XC-13-06)', () => {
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

  it('keeps a visible keyboard focus ring and reduced-motion transitions (FILE-31-01, XC-13-06)', () => {
    act(() => {
      root.render(
        React.createElement(ToggleSwitchRow, {
          label: 'Web fallback',
          description: 'Search the web when nothing matches.',
          checked: true,
          title: 'Toggle web-search fallback',
          onToggle: vi.fn(),
        }),
      );
    });

    const btn = container.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    expect(btn).not.toBeNull();
    const classes = btn!.className.split(/\s+/);
    expect(classes).not.toContain('focus:outline-none');
    expect(classes).toContain('focus-visible:outline-none');
    expect(classes).toContain('focus-visible:ring-2');
    expect(classes).toContain('focus-visible:ring-ring');
    expect(classes).toContain('motion-reduce:transition-none');

    const thumb = btn!.querySelector('span');
    expect(thumb).not.toBeNull();
    expect(thumb!.className.split(/\s+/)).toContain('motion-reduce:transition-none');
    expect(thumb!.getAttribute('aria-hidden')).toBe('true');
  });

  it('associates switch with label and description via unique aria-labelledby and aria-describedby (FILE-31-02)', () => {
    const onToggleA = vi.fn();
    const onToggleB = vi.fn();

    act(() => {
      root.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(ToggleSwitchRow, {
            label: 'Auto-add captures',
            description: 'Link new captures to the active workspace.',
            checked: false,
            title: 'Toggle auto-add',
            onToggle: onToggleA,
          }),
          React.createElement(ToggleSwitchRow, {
            label: 'Jina Reader proxy',
            description: 'Scrape pages through r.jina.ai.',
            checked: true,
            title: 'Toggle Jina',
            onToggle: onToggleB,
          }),
        ),
      );
    });

    const switches = Array.from(container.querySelectorAll('button[role="switch"]'));
    expect(switches).toHaveLength(2);

    const [first, second] = switches;
    const firstLabelId = first.getAttribute('aria-labelledby');
    const firstDescId = first.getAttribute('aria-describedby');
    const secondLabelId = second.getAttribute('aria-labelledby');
    const secondDescId = second.getAttribute('aria-describedby');

    expect(firstLabelId).toBeTruthy();
    expect(firstDescId).toBeTruthy();
    expect(secondLabelId).toBeTruthy();
    expect(secondDescId).toBeTruthy();
    expect(firstLabelId).not.toBe(secondLabelId);
    expect(firstDescId).not.toBe(secondDescId);

    expect(document.getElementById(firstLabelId!)?.textContent).toBe('Auto-add captures');
    expect(document.getElementById(firstDescId!)?.textContent).toBe(
      'Link new captures to the active workspace.',
    );
    expect(document.getElementById(secondLabelId!)?.textContent).toBe('Jina Reader proxy');
    expect(document.getElementById(secondDescId!)?.textContent).toBe(
      'Scrape pages through r.jina.ai.',
    );

    act(() => {
      (first as HTMLButtonElement).click();
    });
    expect(onToggleA).toHaveBeenCalledTimes(1);
    expect(onToggleB).not.toHaveBeenCalled();
  });
});
