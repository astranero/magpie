// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageEditor } from '../MessageEditor';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('MessageEditor discard live-region announcement (FILE-75-05)', () => {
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

  it('announces discard confirmation in a polite status live region when armed via Enter', () => {
    const onCancel = vi.fn();
    const onSave = vi.fn();

    act(() => {
      root.render(
        React.createElement(MessageEditor, {
          initial: 'Original question',
          discards: 3,
          onCancel,
          onSave,
        }),
      );
    });

    const liveRegion = container.querySelector('[role="status"][aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe('');

    const textarea = container.querySelector('textarea')!;
    act(() => {
      setTextareaValue(textarea, 'Updated question');
    });

    // First Enter arms confirmation without saving yet.
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(onSave).not.toHaveBeenCalled();
    expect(liveRegion?.textContent).toContain('discard 3 messages');

    // Second Enter confirms and saves.
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith('Updated question');
  });
});
