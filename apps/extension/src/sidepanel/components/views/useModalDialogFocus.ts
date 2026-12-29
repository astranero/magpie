import { useEffect, RefObject } from 'react';

/**
 * Focuses an initial element when a modal overlay mounts, dismisses on Escape,
 * and restores focus to the previously focused element on unmount.
 */
export function useModalDialogFocus(
  initialFocusRef: RefObject<HTMLElement>,
  onDismiss: () => void,
): void {
  useEffect(() => {
    const prevFocus = document.activeElement as HTMLElement | null;
    initialFocusRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onDismiss();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocus?.focus?.();
    };
  }, [initialFocusRef, onDismiss]);
}
