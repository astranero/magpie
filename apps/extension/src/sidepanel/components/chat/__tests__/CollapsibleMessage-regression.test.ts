// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CollapsibleMessage, type CollapsibleMessageProps } from '../CollapsibleMessage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LONG_TEXT = Array.from({ length: 180 }, (_, i) => `word${i}`).join(' ');
const Collapsible = CollapsibleMessage as React.FC<
  Omit<CollapsibleMessageProps, 'children'> & { children?: React.ReactNode }
>;

describe('CollapsibleMessage inert clipping and ARIA state (FILE-37-FILE-37-007)', () => {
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
  });

  it('marks collapsed content inert, exposes aria-expanded/aria-controls, and includes word count in label', () => {
    act(() => {
      root.render(
        React.createElement(
          Collapsible,
          { text: LONG_TEXT },
          React.createElement('a', { href: 'https://example.com' }, 'Hidden link'),
        ),
      );
    });

    const expandBtn = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement;
    expect(expandBtn).not.toBeNull();
    expect(expandBtn.getAttribute('aria-label')).toBe('Expand message (180 words)');

    const contentId = expandBtn.getAttribute('aria-controls');
    expect(contentId).toBeTruthy();
    const contentDiv = document.getElementById(contentId!) as HTMLDivElement;
    expect(contentDiv).not.toBeNull();
    expect(contentDiv.hasAttribute('inert')).toBe(true);

    // Expand -> removes inert and toggles aria-expanded to true.
    act(() => { expandBtn.click(); });
    expect(contentDiv.hasAttribute('inert')).toBe(false);
    const collapseBtn = container.querySelector('button[aria-expanded="true"]') as HTMLButtonElement;
    expect(collapseBtn).not.toBeNull();
    expect(collapseBtn.getAttribute('aria-label')).toBe('Collapse message');
    expect(collapseBtn.getAttribute('aria-controls')).toBe(contentId);

    // Collapse again -> re-applies inert.
    act(() => { collapseBtn.click(); });
    expect(contentDiv.hasAttribute('inert')).toBe(true);
  });
});
