import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

const DIALOG_SELECTOR = '[aria-modal="true"], [role="dialog"]';

function isElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return true;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

function trapTabKey(e: KeyboardEvent, dialog: HTMLElement | null): void {
  if (!dialog) return;
  const focusables = getFocusableElements(dialog);
  if (focusables.length === 0) {
    e.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;

  if (!active || !dialog.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }
  if (e.shiftKey) {
    const afterFirst = Boolean(first.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (active === first || !afterFirst) {
      e.preventDefault();
      last.focus();
    }
    return;
  }
  const beforeLast = Boolean(active.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING);
  if (active === last || !beforeLast) {
    e.preventDefault();
    first.focus();
  }
}

function setSiblingsInert(dialog: HTMLElement | null): () => void {
  const parent = dialog?.parentElement;
  if (!dialog || !parent) return () => {};
  const marked: HTMLElement[] = [];
  for (const child of Array.from(parent.children)) {
    if (child === dialog || !(child instanceof HTMLElement)) continue;
    if (child.matches(DIALOG_SELECTOR) || child.hasAttribute('inert')) continue;
    child.setAttribute('inert', '');
    marked.push(child);
  }
  return () => {
    for (const el of marked) el.removeAttribute('inert');
  };
}

/**
 * Focuses an initial element when a modal overlay mounts, traps Tab/Shift+Tab
 * within the dialog container, dismisses on Escape, and restores focus to the
 * previously focused element on unmount.
 */
export function useModalDialogFocus(
  initialFocusRef: RefObject<HTMLElement>,
  onDismiss: () => void,
): void {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const resolveDialog = (): HTMLElement | null =>
      initialFocusRef.current?.closest<HTMLElement>(DIALOG_SELECTOR) ?? null;

    const dialog = resolveDialog();
    const restoreInert = setSiblingsInert(dialog);
    initialFocusRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onDismissRef.current();
      } else if (e.key === 'Tab') {
        trapTabKey(e, resolveDialog() ?? dialog);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      restoreInert();
      if (prevFocus && prevFocus.isConnected !== false) {
        prevFocus.focus?.();
      }
    };
  }, [initialFocusRef]);
}
