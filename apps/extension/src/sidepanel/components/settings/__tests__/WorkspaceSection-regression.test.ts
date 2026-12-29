// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceRulesSection } from '../WorkspaceSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('WorkspaceRulesSection accessibility (FILE-49-3)', () => {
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

  it('gives the workspace instructions textarea an explicit accessible name', () => {
    act(() => {
      root.render(
        React.createElement(WorkspaceRulesSection, {
          workspaceName: 'Research',
          workspaceRules: 'Prefer concise bullets.',
          saveWorkspaceRules: vi.fn(),
        }),
      );
    });

    // Expand the collapsible section to reveal the textarea.
    const toggle = container.querySelector('button[aria-expanded]');
    expect(toggle).not.toBeNull();
    if (toggle!.getAttribute('aria-expanded') === 'false') {
      act(() => {
        (toggle as HTMLButtonElement).click();
      });
    }

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    const ariaLabel = textarea!.getAttribute('aria-label');
    const ariaLabelledBy = textarea!.getAttribute('aria-labelledby');
    const hasAssociatedLabel = Boolean(
      textarea!.id && container.querySelector(`label[for="${textarea!.id}"]`),
    );
    expect(Boolean(ariaLabel?.trim()) || Boolean(ariaLabelledBy?.trim()) || hasAssociatedLabel).toBe(
      true,
    );
    expect(ariaLabel).toBe('Workspace instructions');
  });
});
