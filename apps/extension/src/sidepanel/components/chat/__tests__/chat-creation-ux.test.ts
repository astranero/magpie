// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', rest, children),
}));
vi.mock('../ErrorRecovery', () => ({
  ErrorRecovery: () => null,
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import { ChatComposer } from '../ChatComposer';
import { ChatView } from '../../ChatView';
import { SaveNoteButton } from '../MessageActionButtons';

describe('Slice 2 chat creation UX (paste image, capture-from-chat, export chat, save note)', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    vi.restoreAllMocks();
  });

  it('attaches pasted clipboard screenshots in ChatComposer without breaking text paste', () => {
    const onAttachImage = vi.fn();
    act(() => {
      root.render(
        React.createElement(ChatComposer, {
          input: '',
          setInput: vi.fn(),
          send: vi.fn(),
          cancelTask: vi.fn(),
          isGenerating: false,
          hasDraftPlan: false,
          activeSourceCount: 0,
          sourceMode: 'auto',
          customCommands: [],
          customModel: '',
          modelEntries: [],
          onAttachImage,
        }),
      );
    });

    const textarea = host.querySelector('#chat-input') as HTMLTextAreaElement;
    const png = new File(['IMG'], 'clipboard.png', { type: 'image/png' });

    const pasteImg = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteImg, 'clipboardData', {
      value: { items: [{ type: 'image/png', getAsFile: () => png }] },
    });
    act(() => { textarea.dispatchEvent(pasteImg); });
    expect(pasteImg.defaultPrevented).toBe(true);
    expect(onAttachImage).toHaveBeenCalledWith(png);

    // Text-only paste must NOT be prevented
    const pasteTxt = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteTxt, 'clipboardData', {
      value: { items: [{ type: 'text/plain', getAsFile: () => null }] },
    });
    act(() => { textarea.dispatchEvent(pasteTxt); });
    expect(pasteTxt.defaultPrevented).toBe(false);
    expect(onAttachImage).toHaveBeenCalledTimes(1);
  });

  it('surfaces Export conversation button when chat has messages and Capture Current Page inside paperclip menu', () => {
    const onExportChat = vi.fn();
    const onCapturePage = vi.fn();
    act(() => {
      root.render(
        React.createElement(ChatComposer, {
          input: '',
          setInput: vi.fn(),
          send: vi.fn(),
          cancelTask: vi.fn(),
          hasMessages: true,
          onExportChat,
          onCapturePage,
          pageContextTitle: 'ArXiv Paper: Solid Electrolytes',
          isGenerating: false,
          hasDraftPlan: false,
          activeSourceCount: 1,
          sourceMode: 'auto',
          customCommands: [],
          customModel: '',
          modelEntries: [],
        }),
      );
    });

    const exportBtn = host.querySelector('button[aria-label="Export conversation as Markdown"]') as HTMLButtonElement;
    expect(exportBtn).not.toBeNull();
    act(() => { exportBtn.click(); });
    expect(onExportChat).toHaveBeenCalledTimes(1);

    const addBtn = host.querySelector('button[aria-label="Add files"]') as HTMLButtonElement;
    act(() => { addBtn.click(); });
    const captureItem = Array.from(host.querySelectorAll('button[role="menuitem"]')).find((b) =>
      b.textContent?.includes('Capture Current Page'),
    ) as HTMLButtonElement | undefined;
    expect(captureItem).toBeDefined();
    act(() => { captureItem!.click(); });
    expect(onCapturePage).toHaveBeenCalledTimes(1);
  });

  it('SaveNoteButton shows Saved feedback after successful save', async () => {
    const onSave = vi.fn(async () => true);
    act(() => {
      root.render(React.createElement(SaveNoteButton, { onSave }));
    });
    const btn = host.querySelector('button[aria-label="Save answer as workspace note"]') as HTMLButtonElement;
    expect(btn.textContent).toContain('Save note');

    await act(async () => { btn.click(); });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(btn.textContent).toContain('Saved');
  });

  it('ChatView ignores non-file text drags and clears file drop overlay on window dragend', () => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const onDropFiles = vi.fn();
    act(() => {
      root.render(
        React.createElement(ChatView, {
          messages: [],
          input: '',
          setInput: vi.fn(),
          send: vi.fn(),
          clearChat: vi.fn(),
          cancelTask: vi.fn(),
          activeChatId: 'c1',
          activeProjectId: 'p1',
          generating: {},
          researching: {},
          researchLogs: {},
          documents: [],
          resolveCitations: vi.fn(async () => []),
          isActive: true,
          onDropFiles,
        }),
      );
    });

    const container = host.firstElementChild as HTMLDivElement;

    // Non-file text drop must NOT preventDefault
    const textDrop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(textDrop, 'dataTransfer', {
      value: { types: ['text/plain'], files: [] },
    });
    act(() => { container.dispatchEvent(textDrop); });
    expect(textDrop.defaultPrevented).toBe(false);
    expect(onDropFiles).not.toHaveBeenCalled();

    // File dragenter shows overlay, window dragend resets it so it can never get stuck
    const fileEnter = new Event('dragenter', { bubbles: true, cancelable: true });
    Object.defineProperty(fileEnter, 'dataTransfer', {
      value: { types: ['Files'], files: [] },
    });
    act(() => { container.dispatchEvent(fileEnter); });
    expect(host.textContent).toContain('Drop to add to Vesper');

    act(() => { window.dispatchEvent(new Event('dragend')); });
    expect(host.textContent).not.toContain('Drop to add to Vesper');
  });
});
