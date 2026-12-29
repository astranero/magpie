// @vitest-environment jsdom
import React, { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import { DriveImportFilterBar } from '../DriveImportParts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('DriveImportFilterBar accessibility (FILE-62-03)', () => {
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

  it('gives the filter input an explicit aria-label and marks the decorative Search icon aria-hidden', () => {
    act(() => {
      root.render(
        React.createElement(DriveImportFilterBar, {
          searchRef: createRef<HTMLInputElement>(),
          query: '',
          onQueryChange: vi.fn(),
          allShownSelected: false,
          shownImportableCount: 3,
          selectedCount: 1,
          onToggleAll: vi.fn(),
        }),
      );
    });

    const input = container.querySelector('input');
    expect(input).not.toBeNull();
    expect(input!.getAttribute('aria-label')).toBe('Filter Drive files by name');

    const icon = container.querySelector('svg');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('aria-hidden')).toBe('true');
  });
});
