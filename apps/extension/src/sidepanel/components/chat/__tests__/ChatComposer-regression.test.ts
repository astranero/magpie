// @vitest-environment jsdom
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SLASH_COMMANDS } from '../../../../lib/commands';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', rest, children),
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import { ChatComposer, handlePaletteKey, type PaletteKeyContext } from '../ChatComposer';

function makeKeyEvent(
  key: string,
  opts: { shiftKey?: boolean } = {},
): { event: React.KeyboardEvent<HTMLTextAreaElement>; preventDefault: ReturnType<typeof vi.fn> } {
  const preventDefault = vi.fn();
  const event = {
    key,
    shiftKey: Boolean(opts.shiftKey),
    preventDefault,
  } as unknown as React.KeyboardEvent<HTMLTextAreaElement>;
  return { event, preventDefault };
}

function findCmd(name: string) {
  const found = SLASH_COMMANDS.find(c => c.cmd === name);
  if (!found) throw new Error(`Missing command ${name}`);
  return found;
}

describe('ChatComposer SlashPalette keyboard handling (XC-13-01)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('commits partial no-arg command on Tab and dismisses palette so focus is never trapped', () => {
    const setInput = vi.fn();
    const setPaletteIdx = vi.fn();
    const setPaletteDismissed = vi.fn();
    const send = vi.fn();

    const ctx: PaletteKeyContext = {
      input: '/cl',
      matches: [findCmd('/clear')],
      paletteIdx: 0,
      setPaletteIdx,
      setPaletteDismissed,
      setInput,
      send,
    };

    const { event, preventDefault } = makeKeyEvent('Tab');
    expect(handlePaletteKey(event, ctx)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(setInput).toHaveBeenCalledWith('/clear');
    expect(setPaletteDismissed).toHaveBeenCalledWith(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not intercept Tab when input already equals the matched no-arg command', () => {
    for (const cmdName of ['/analyze', '/create-skill', '/clear', '/help']) {
      const cmd = findCmd(cmdName);
      const ctx: PaletteKeyContext = {
        input: cmdName,
        matches: [cmd],
        paletteIdx: 0,
        setPaletteIdx: vi.fn(),
        setPaletteDismissed: vi.fn(),
        setInput: vi.fn(),
        send: vi.fn(),
      };
      const { event, preventDefault } = makeKeyEvent('Tab');
      expect(handlePaletteKey(event, ctx)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
    }
  });

  it('never intercepts Shift+Tab when palette is open', () => {
    const ctx: PaletteKeyContext = {
      input: '/cl',
      matches: [findCmd('/clear')],
      paletteIdx: 0,
      setPaletteIdx: vi.fn(),
      setPaletteDismissed: vi.fn(),
      setInput: vi.fn(),
      send: vi.fn(),
    };
    const { event, preventDefault } = makeKeyEvent('Tab', { shiftKey: true });
    expect(handlePaletteKey(event, ctx)).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('commits arg-taking command with trailing space and dismisses palette on Tab', () => {
    const setInput = vi.fn();
    const setPaletteDismissed = vi.fn();
    const ctx: PaletteKeyContext = {
      input: '/re',
      matches: [findCmd('/research')],
      paletteIdx: 0,
      setPaletteIdx: vi.fn(),
      setPaletteDismissed,
      setInput,
      send: vi.fn(),
    };
    const { event, preventDefault } = makeKeyEvent('Tab');
    expect(handlePaletteKey(event, ctx)).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(setInput).toHaveBeenCalledWith('/research ');
    expect(setPaletteDismissed).toHaveBeenCalledWith(true);
  });

  it('commits via Enter (scheduling send for no-arg commands only) and ignores Shift+Enter', () => {
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(cb => {
      cb(0);
      return 1;
    });
    const sendNoArg = vi.fn();
    const noArgCtx: PaletteKeyContext = {
      input: '/cl',
      matches: [findCmd('/clear')],
      paletteIdx: 0,
      setPaletteIdx: vi.fn(),
      setPaletteDismissed: vi.fn(),
      setInput: vi.fn(),
      send: sendNoArg,
    };
    const enterNoArg = makeKeyEvent('Enter');
    expect(handlePaletteKey(enterNoArg.event, noArgCtx)).toBe(true);
    expect(enterNoArg.preventDefault).toHaveBeenCalledTimes(1);
    expect(noArgCtx.setInput).toHaveBeenCalledWith('/clear');
    expect(noArgCtx.setPaletteDismissed).toHaveBeenCalledWith(true);
    expect(sendNoArg).toHaveBeenCalledTimes(1);

    const sendWithArg = vi.fn();
    const argCtx: PaletteKeyContext = {
      input: '/re',
      matches: [findCmd('/research')],
      paletteIdx: 0,
      setPaletteIdx: vi.fn(),
      setPaletteDismissed: vi.fn(),
      setInput: vi.fn(),
      send: sendWithArg,
    };
    const enterArg = makeKeyEvent('Enter');
    expect(handlePaletteKey(enterArg.event, argCtx)).toBe(true);
    expect(argCtx.setInput).toHaveBeenCalledWith('/research ');
    expect(sendWithArg).not.toHaveBeenCalled();

    const shiftEnter = makeKeyEvent('Enter', { shiftKey: true });
    expect(handlePaletteKey(shiftEnter.event, noArgCtx)).toBe(false);
    expect(shiftEnter.preventDefault).not.toHaveBeenCalled();
    rafSpy.mockRestore();
  });

  it('renders ChatComposer without trapping Tab or Shift+Tab on #chat-input', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const Harness: React.FC<{ initial: string }> = ({ initial }) => {
      const [input, setInput] = useState(initial);
      return React.createElement(ChatComposer, {
        input,
        setInput,
        send: vi.fn(),
        cancelTask: vi.fn(),
        isGenerating: false,
        hasDraftPlan: false,
        activeSourceCount: 0,
        sourceMode: 'auto',
        customCommands: [],
        customModel: '',
        modelEntries: [],
      });
    };

    act(() => {
      root.render(React.createElement(Harness, { initial: '/cl' }));
    });

    const textarea = host.querySelector('#chat-input') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(host.querySelector('#cmd-palette')).not.toBeNull();

    // First Tab autocompletes /cl -> /clear and dismisses the palette.
    const tab1 = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { textarea.dispatchEvent(tab1); });
    expect(tab1.defaultPrevented).toBe(true);
    expect(textarea.value).toBe('/clear');
    expect(host.querySelector('#cmd-palette')).toBeNull();

    // Second Tab and Shift+Tab must NOT be prevented (no keyboard trap).
    const tab2 = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { textarea.dispatchEvent(tab2); });
    expect(tab2.defaultPrevented).toBe(false);

    const shiftTab = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    act(() => { textarea.dispatchEvent(shiftTab); });
    expect(shiftTab.defaultPrevented).toBe(false);

    // Starting directly with a full no-arg command (e.g. /help from EmptyChatState)
    // must never intercept Tab or Shift+Tab even while the palette is open.
    act(() => { root.unmount(); });
    const root2 = createRoot(host);
    act(() => {
      root2.render(React.createElement(Harness, { initial: '/help' }));
    });
    const textarea2 = host.querySelector('#chat-input') as HTMLTextAreaElement;
    const helpTab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    act(() => { textarea2.dispatchEvent(helpTab); });
    expect(helpTab.defaultPrevented).toBe(false);

    act(() => { root2.unmount(); });
  });
});
