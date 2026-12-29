// @vitest-environment jsdom
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ImageLightbox } from '../ChatTimelineExtras';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('ImageLightbox accessibility & focus management (FILE-31-03)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('moves focus to Close on open, traps Tab/Shift+Tab, dismisses on Escape, and restores focus', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const onCloseSpy = vi.fn();

    const Harness: React.FC = () => {
      const [src, setSrc] = useState<string | null>(null);
      const [tick, setTick] = useState(0);
      return React.createElement(
        'div',
        null,
        React.createElement(
          'button',
          { type: 'button', id: 'thumb-btn', onClick: () => setSrc('data:image/png;base64,AAA') },
          'Open thumbnail',
        ),
        React.createElement(
          'button',
          { type: 'button', id: 'bg-btn', onClick: () => setTick(n => n + 1) },
          `Background ${tick}`,
        ),
        // Inline closure mimics ChatView.tsx re-rendering with fresh onClose references.
        React.createElement(ImageLightbox, {
          src,
          onClose: () => {
            onCloseSpy();
            setSrc(null);
          },
        }),
      );
    };

    act(() => {
      root.render(React.createElement(Harness));
    });

    const thumbBtn = host.querySelector('#thumb-btn') as HTMLButtonElement;
    const bgBtn = host.querySelector('#bg-btn') as HTMLButtonElement;
    thumbBtn.focus();
    expect(document.activeElement).toBe(thumbBtn);
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    // Open lightbox from the focused thumbnail button.
    act(() => { thumbBtn.click(); });

    const dialog = host.querySelector('[role="dialog"]') as HTMLDivElement;
    const closeBtn = dialog?.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.className).toContain('motion-reduce:animate-none');
    expect(document.activeElement).toBe(closeBtn);

    // Tab and Shift+Tab must stay trapped inside the dialog, never reaching bgBtn.
    const tabEvt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(tabEvt); });
    expect(tabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);
    expect(document.activeElement).not.toBe(bgBtn);

    const shiftTabEvt = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(shiftTabEvt); });
    expect(shiftTabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Re-rendering parent while open (fresh onClose identity) must not lose prevFocus.
    act(() => { bgBtn.click(); });
    expect(document.activeElement).toBe(closeBtn);

    // Escape dismisses the lightbox and restores focus to the triggering thumbnail.
    const escEvt = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { window.dispatchEvent(escEvt); });
    expect(escEvt.defaultPrevented).toBe(true);
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(thumbBtn);

    // Clicking the Close button invokes onClose once (no backdrop bubble double-call).
    onCloseSpy.mockClear();
    act(() => { thumbBtn.click(); });
    const closeBtn2 = host.querySelector('button[aria-label="Close"]') as HTMLButtonElement;
    act(() => { closeBtn2.click(); });
    expect(onCloseSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(thumbBtn);

    act(() => { root.unmount(); });
  });
});
