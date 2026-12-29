// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../ErrorRecovery', () => ({
  ErrorRecovery: () => null,
}));
vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));

import type { ChatMessage } from '../../../types';
import { MessageRow, type MessageRowProps } from '../MessageRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function buildProps(message: ChatMessage): MessageRowProps {
  return {
    message,
    discardsIfEdited: 0,
    isEditing: false,
    isLastUser: true,
    busy: false,
    customModel: 'gpt-4o',
    youLabel: 'You',
    systemLabel: 'System',
    assistantLabel: 'Magpie',
    resolveCitations: vi.fn().mockResolvedValue([]),
    onStartEdit: vi.fn(),
    onCancelEdit: vi.fn(),
    onEditAndRerun: vi.fn(),
    onZoomImage: vi.fn(),
  };
}

describe('MessageRow hover edit visibility and contrast (FILE-31-04, XC14-07)', () => {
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

  it('adds group on row container and group-hover:opacity-100 on UserMessageFooter (FILE-31-04)', () => {
    const msg: ChatMessage = { id: 'u1', role: 'user', text: 'Hello there' };
    act(() => {
      root.render(React.createElement(MessageRow, buildProps(msg)));
    });

    const row = container.firstElementChild as HTMLElement;
    expect(row.className.split(/\s+/)).toContain('group');

    const editBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Edit'),
    );
    expect(editBtn).toBeDefined();
    const footer = editBtn!.parentElement as HTMLElement;
    expect(footer.className).toContain('group-hover:opacity-100');
  });

  it('uses WCAG AA text-amber-800 on queued badge instead of text-amber-700', () => {
    const msg: ChatMessage = { id: 'u2', role: 'user', text: 'Queued question', queued: true };
    act(() => {
      root.render(React.createElement(MessageRow, buildProps(msg)));
    });

    const badge = Array.from(container.querySelectorAll('span')).find((el) =>
      el.textContent?.includes('Queued — runs after research'),
    );
    expect(badge).toBeDefined();
    expect(badge!.className).toContain('text-amber-800');
    expect(badge!.className).not.toContain('text-amber-700');
  });

  it('guards streaming system spinner with motion-reduce:animate-none (XC13-11)', () => {
    const msg: ChatMessage = { id: 's1', role: 'system', text: 'Searching…', streaming: true };
    act(() => {
      root.render(React.createElement(MessageRow, buildProps(msg)));
    });

    const spinner = container.querySelector('.animate-spin');
    expect(spinner).not.toBeNull();
    expect(spinner!.getAttribute('class')).toContain('motion-reduce:animate-none');
  });
});
