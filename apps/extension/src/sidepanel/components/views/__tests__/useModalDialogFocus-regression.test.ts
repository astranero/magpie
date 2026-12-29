// @vitest-environment jsdom
import React, { useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useModalDialogFocus } from '../useModalDialogFocus';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface HarnessProps {
  showDialog: boolean;
  showFooter?: boolean;
  onDismiss: () => void;
  tick?: number;
}

const DialogContent: React.FC<{ onDismiss: () => void; showFooter?: boolean }> = ({
  onDismiss,
  showFooter = false,
}) => {
  const firstRef = useRef<HTMLInputElement>(null);
  useModalDialogFocus(firstRef, onDismiss);

  return React.createElement(
    'div',
    { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Test modal' },
    React.createElement('input', { ref: firstRef, 'data-testid': 'first-input', type: 'text' }),
    React.createElement('button', { type: 'button', 'data-testid': 'mid-btn' }, 'Middle'),
    React.createElement('button', { type: 'button', disabled: true, 'data-testid': 'disabled-btn' }, 'Disabled'),
    React.createElement('button', { type: 'button', hidden: true, 'data-testid': 'hidden-btn' }, 'Hidden'),
    showFooter
      ? React.createElement('button', { type: 'button', 'data-testid': 'footer-btn' }, 'Footer')
      : null,
  );
};

const PageHarness: React.FC<HarnessProps> = ({ showDialog, showFooter, onDismiss }) =>
  React.createElement(
    'div',
    { 'data-testid': 'app-shell' },
    React.createElement('header', { 'data-testid': 'header' }, React.createElement('button', { type: 'button' }, 'Header Btn')),
    React.createElement(
      'main',
      { 'data-testid': 'main' },
      React.createElement('button', { type: 'button', 'data-testid': 'trigger-btn' }, 'Open Modal'),
    ),
    React.createElement('aside', { 'data-testid': 'already-inert', inert: '' }),
    showDialog ? React.createElement(DialogContent, { onDismiss, showFooter }) : null,
    React.createElement('nav', { 'data-testid': 'navbar' }, React.createElement('button', { type: 'button' }, 'Nav Btn')),
  );

function dispatchKey(key: string, opts: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts });
  window.dispatchEvent(event);
  return event;
}

describe('useModalDialogFocus regression tests (XC-13-XC13-03, FILE-52-FILE-52-01)', () => {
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

  it('does not steal focus or lose pre-modal prevFocus when parent re-renders with a new inline onDismiss', () => {
    const firstDismiss = vi.fn();
    const secondDismiss = vi.fn();

    act(() => {
      root.render(React.createElement(PageHarness, { showDialog: false, onDismiss: firstDismiss }));
    });

    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-testid="trigger-btn"]')!;
    triggerBtn.focus();
    expect(document.activeElement).toBe(triggerBtn);

    // Mount modal -> moves focus to initialFocusRef
    act(() => {
      root.render(React.createElement(PageHarness, { showDialog: true, onDismiss: firstDismiss }));
    });
    const firstInput = container.querySelector<HTMLInputElement>('[data-testid="first-input"]')!;
    const midBtn = container.querySelector<HTMLButtonElement>('[data-testid="mid-btn"]')!;
    expect(document.activeElement).toBe(firstInput);

    // User moves focus inside dialog to another control
    midBtn.focus();
    expect(document.activeElement).toBe(midBtn);

    // Parent re-renders with a brand-new inline arrow function for onDismiss
    act(() => {
      root.render(
        React.createElement(PageHarness, {
          showDialog: true,
          onDismiss: () => secondDismiss(),
          tick: 1,
        }),
      );
    });

    // Focus must NOT be yanked back to firstInput
    expect(document.activeElement).toBe(midBtn);

    // Pressing Escape must invoke the LATEST onDismiss callback
    act(() => {
      const ev = dispatchKey('Escape');
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(firstDismiss).not.toHaveBeenCalled();
    expect(secondDismiss).toHaveBeenCalledTimes(1);

    // Unmounting must restore focus to the original trigger button (NOT midBtn or body)
    act(() => {
      root.render(React.createElement(PageHarness, { showDialog: false, onDismiss: secondDismiss }));
    });
    expect(document.activeElement).toBe(triggerBtn);
  });

  it('traps Tab and Shift+Tab inside the dialog and discovers dynamically added controls', () => {
    const onDismiss = vi.fn();
    act(() => {
      root.render(React.createElement(PageHarness, { showDialog: true, showFooter: false, onDismiss }));
    });

    const firstInput = container.querySelector<HTMLInputElement>('[data-testid="first-input"]')!;
    const midBtn = container.querySelector<HTMLButtonElement>('[data-testid="mid-btn"]')!;

    // Focus is on firstInput: Shift+Tab wraps to last visible enabled focusable (midBtn)
    expect(document.activeElement).toBe(firstInput);
    const shiftTabFromFirst = dispatchKey('Tab', { shiftKey: true });
    expect(shiftTabFromFirst.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(midBtn);

    // Tab on last focusable wraps back to firstInput
    const tabFromLast = dispatchKey('Tab');
    expect(tabFromLast.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstInput);

    // Tab on firstInput when midBtn follows should NOT be prevented (browser moves forward)
    const tabFromFirst = dispatchKey('Tab');
    expect(tabFromFirst.defaultPrevented).toBe(false);

    // Dynamically mount footer button (like LinkPreview finishing loading) without remounting modal
    act(() => {
      root.render(React.createElement(PageHarness, { showDialog: true, showFooter: true, onDismiss: () => onDismiss() }));
    });
    const footerBtn = container.querySelector<HTMLButtonElement>('[data-testid="footer-btn"]')!;

    // Shift+Tab from firstInput now wraps to newly rendered footerBtn
    firstInput.focus();
    const shiftTabToFooter = dispatchKey('Tab', { shiftKey: true });
    expect(shiftTabToFooter.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(footerBtn);

    // Tab from footerBtn wraps to firstInput
    const tabFromFooter = dispatchKey('Tab');
    expect(tabFromFooter.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstInput);

    // Stray focus outside the dialog is pulled back inside on Tab / Shift+Tab
    firstInput.blur();
    expect(document.activeElement).toBe(document.body);
    const tabFromOutside = dispatchKey('Tab');
    expect(tabFromOutside.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstInput);

    firstInput.blur();
    expect(document.activeElement).toBe(document.body);
    const shiftTabFromOutside = dispatchKey('Tab', { shiftKey: true });
    expect(shiftTabFromOutside.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(footerBtn);
  });

  it('marks non-modal siblings inert while open and removes inert before restoring focus', () => {
    const StatefulWrapper: React.FC = () => {
      const [open, setOpen] = useState(false);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(PageHarness, { showDialog: open, onDismiss: () => setOpen(false) }),
        React.createElement('button', { type: 'button', 'data-testid': 'toggle', onClick: () => setOpen((v) => !v) }),
      );
    };

    act(() => {
      root.render(React.createElement(StatefulWrapper));
    });

    const header = container.querySelector('[data-testid="header"]')!;
    const main = container.querySelector('[data-testid="main"]')!;
    const navbar = container.querySelector('[data-testid="navbar"]')!;
    const alreadyInert = container.querySelector('[data-testid="already-inert"]')!;
    const triggerBtn = container.querySelector<HTMLButtonElement>('[data-testid="trigger-btn"]')!;
    const toggleBtn = container.querySelector<HTMLButtonElement>('[data-testid="toggle"]')!;

    triggerBtn.focus();
    act(() => {
      toggleBtn.click();
    });

    // Header, main, and navbar are inert while dialog is mounted
    expect(header.hasAttribute('inert')).toBe(true);
    expect(main.hasAttribute('inert')).toBe(true);
    expect(navbar.hasAttribute('inert')).toBe(true);
    expect(alreadyInert.hasAttribute('inert')).toBe(true);

    // Dismiss via Escape -> siblings lose inert, pre-existing inert stays inert, triggerBtn regains focus
    act(() => {
      dispatchKey('Escape');
    });

    expect(header.hasAttribute('inert')).toBe(false);
    expect(main.hasAttribute('inert')).toBe(false);
    expect(navbar.hasAttribute('inert')).toBe(false);
    expect(alreadyInert.hasAttribute('inert')).toBe(true);
    expect(document.activeElement).toBe(triggerBtn);
  });
});
