// ─────────────────────────────────────────────
// Sidepanel Keyboard-First Navigation Shortcuts
// ─────────────────────────────────────────────
// Cmd/Ctrl+1 -> Chat, Cmd/Ctrl+2 -> Sources, Cmd/Ctrl+3 -> Settings,
// Cmd/Ctrl+K -> Focus Chat composer, Escape -> Back from Document/Deck subview.

import { useEffect, useRef } from 'react';
import { isImeComposing } from '../../lib/ime';
import type { View } from '../types';

export interface UseSidepanelHotkeysArgs {
  view: View;
  setView: (v: View) => void;
  onCloseSubview: () => void;
  onFocusChat?: () => void;
}

const VIEW_BY_DIGIT: Record<string, View> = {
  '1': 'chat',
  '2': 'lore',
  '3': 'settings',
};

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return (el as HTMLElement).isContentEditable === true;
}

function hasOpenModalDialog(): boolean {
  return Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'));
}

function focusChatComposerSoon(): void {
  requestAnimationFrame(() => {
    const input = document.getElementById('chat-input') as HTMLTextAreaElement | null;
    if (!input) return;
    input.focus();
    const len = input.value.length;
    input.setSelectionRange?.(len, len);
  });
}

function requestChatComposerFocus(onFocusChat?: () => void): void {
  if (onFocusChat) {
    onFocusChat();
    return;
  }
  focusChatComposerSoon();
}

function handleModChord(
  e: KeyboardEvent,
  setView: (v: View) => void,
  onFocusChat?: () => void,
): boolean {
  const targetView = VIEW_BY_DIGIT[e.key];
  if (targetView) {
    e.preventDefault();
    setView(targetView);
    if (targetView === 'chat') requestChatComposerFocus(onFocusChat);
    return true;
  }
  if (e.key.toLowerCase() === 'k') {
    e.preventDefault();
    setView('chat');
    requestChatComposerFocus(onFocusChat);
    return true;
  }
  return false;
}

function isPlainModChord(e: KeyboardEvent): boolean {
  return (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

function shouldCloseSubviewOnEscape(e: KeyboardEvent, view: View): boolean {
  if (e.key !== 'Escape') return false;
  if (view !== 'document' && view !== 'flashcards') return false;
  return !isEditableElement(document.activeElement);
}

/** Register keyboard-first navigation shortcuts inside the Vesper side panel. */
export function useSidepanelHotkeys(args: UseSidepanelHotkeysArgs): void {
  const ref = useRef(args);
  ref.current = args;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.defaultPrevented || hasOpenModalDialog()) return;
      const { view, setView, onCloseSubview, onFocusChat } = ref.current;
      if (isPlainModChord(e) && handleModChord(e, setView, onFocusChat)) return;
      if (shouldCloseSubviewOnEscape(e, view)) {
        e.preventDefault();
        onCloseSubview();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}
