// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { View } from '../../types';
import { useSidepanelHotkeys } from '../useSidepanelHotkeys';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('useSidepanelHotkeys', () => {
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

  function mountHarness(view: View, handlers: {
    setView: (v: View) => void;
    onCloseSubview: () => void;
    onFocusChat?: () => void;
  }) {
    const Harness: React.FC = () => {
      useSidepanelHotkeys({ view, ...handlers });
      return React.createElement(
        'div',
        null,
        React.createElement('textarea', { id: 'chat-input' }),
        React.createElement('input', { 'aria-label': 'Search library' }),
      );
    };
    act(() => { root.render(React.createElement(Harness)); });
  }

  it('switches views on Cmd/Ctrl+1/2/3 and ignores Alt-modified chords', () => {
    const setView = vi.fn();
    const onCloseSubview = vi.fn();
    mountHarness('chat', { setView, onCloseSubview });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', ctrlKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', metaKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', altKey: true, metaKey: true, cancelable: true }));
    });

    expect(setView).toHaveBeenNthCalledWith(1, 'lore');
    expect(setView).toHaveBeenNthCalledWith(2, 'settings');
    expect(setView).toHaveBeenNthCalledWith(3, 'chat');
    expect(setView).toHaveBeenCalledTimes(3);
  });

  it('jumps to chat and focuses #chat-input on Cmd/Ctrl+K', () => {
    const setView = vi.fn();
    const onCloseSubview = vi.fn();
    mountHarness('lore', { setView, onCloseSubview });

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
    });

    expect(setView).toHaveBeenCalledWith('chat');
    expect(document.activeElement?.id).toBe('chat-input');
    rafSpy.mockRestore();
  });

  it('delegates Cmd/Ctrl+K and Cmd/Ctrl+1 focus to onFocusChat when provided without rAF', () => {
    const setView = vi.fn();
    const onCloseSubview = vi.fn();
    const onFocusChat = vi.fn();
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    mountHarness('lore', { setView, onCloseSubview, onFocusChat });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', ctrlKey: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true, cancelable: true }));
    });

    expect(setView).toHaveBeenNthCalledWith(1, 'chat');
    expect(setView).toHaveBeenNthCalledWith(2, 'chat');
    expect(setView).toHaveBeenNthCalledWith(3, 'lore');
    expect(onFocusChat).toHaveBeenCalledTimes(2);
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('closes document/flashcards subview on Escape when not typing in an input or modal dialog', () => {
    const setView = vi.fn();
    const onCloseSubview = vi.fn();
    mountHarness('document', { setView, onCloseSubview });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onCloseSubview).toHaveBeenCalledTimes(1);

    // When an input IS focused, Escape must not close the subview
    const searchInput = host.querySelector('input[aria-label="Search library"]') as HTMLInputElement;
    searchInput.focus();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    });
    expect(onCloseSubview).toHaveBeenCalledTimes(1);
  });

  it('blocks Cmd/Ctrl+1/2/3 and Cmd/Ctrl+K while a modal dialog is open', () => {
    const setView = vi.fn();
    const onCloseSubview = vi.fn();
    mountHarness('chat', { setView, onCloseSubview });

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);

    try {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', metaKey: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, cancelable: true }));
      });
      expect(setView).not.toHaveBeenCalled();
    } finally {
      dialog.remove();
    }
  });
});
