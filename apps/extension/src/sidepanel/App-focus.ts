import { useEffect, useRef, type RefObject } from 'react';
import type { View } from './types';

const FIRST_FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export function isSubview(view: View): boolean {
  return view === 'document' || view === 'flashcards';
}

export function focusSubviewEntry(container: HTMLElement | null): void {
  if (!container) return;
  const backBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button:not([disabled])'))
    .find((btn) => /\bback\b/i.test(btn.textContent || btn.getAttribute('aria-label') || ''));
  if (backBtn) {
    backBtn.focus();
    return;
  }
  const heading = container.querySelector<HTMLElement>('h1, h2, h3');
  if (heading) {
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus();
    return;
  }
  container.focus();
}

function isFocusDroppedToBody(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  return !active || active === document.body || active === document.documentElement || !active.isConnected;
}

/**
 * Preserves keyboard focus across DocumentView / DeckView transitions:
 * captures the triggering element BEFORE React hides the outgoing view,
 * and restores focus on return when closing the subview drops focus to body.
 */
export function useSubviewReturnFocus(
  view: View,
  getViewContainer: (v: View) => HTMLElement | null,
): void {
  const prevViewRef = useRef<View>(view);
  const savedReturnRef = useRef<{ view: View; el: HTMLElement | null } | null>(null);

  if (!isSubview(prevViewRef.current) && isSubview(view)) {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const el = active instanceof HTMLElement && active !== document.body && active !== document.documentElement
      ? active
      : null;
    savedReturnRef.current = { view: prevViewRef.current, el };
  }

  useEffect(() => {
    const prevView = prevViewRef.current;
    prevViewRef.current = view;

    if (!isSubview(prevView) || isSubview(view)) return;
    const saved = savedReturnRef.current;
    savedReturnRef.current = null;
    if (!isFocusDroppedToBody()) return;

    if (saved && saved.view === view && saved.el && saved.el.isConnected) {
      saved.el.focus();
      return;
    }
    const host = getViewContainer(view);
    if (!host) return;
    const firstFocusable = host.querySelector<HTMLElement>(FIRST_FOCUSABLE_SELECTOR);
    (firstFocusable ?? host).focus();
  }, [view, getViewContainer]);
}

/**
 * Mounted INSIDE `<Suspense>` alongside lazy subviews so entry focus runs
 * right after the lazy chunk resolves and renders its Back button/heading.
 */
export function SubviewFocusTarget({
  containerRef,
  focusKey,
}: {
  containerRef: RefObject<HTMLDivElement>;
  focusKey: string;
}): null {
  useEffect(() => {
    focusSubviewEntry(containerRef.current);
  }, [containerRef, focusKey]);
  return null;
}
