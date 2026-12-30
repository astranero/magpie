// @vitest-environment jsdom
import React, { act, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_STREAM_PORT, RUNTIME_ACTION } from '../../lib/messages';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('idb-keyval', () => ({
  get: vi.fn(async () => undefined),
  set: vi.fn(async () => undefined),
  del: vi.fn(async () => undefined),
}));
vi.mock('../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));
vi.mock('../components/chat/ErrorRecovery', () => ({
  ErrorRecovery: () => null,
}));

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

import { ChatComposer } from '../components/chat/ChatComposer';
import { ChatView, type ChatViewProps } from '../components/ChatView';
import { useSidepanelController } from '../hooks/useSidepanelController';
import { buildChatViewProps } from '../hooks/viewProps';

const EXT_ID = 'ext-prefill-focus-test';
const origChrome = (globalThis as { chrome?: unknown }).chrome;

function installChromeMock() {
  let onMessageListener: ((msg: Record<string, unknown>, sender: { id?: string }) => void) | null = null;
  const mockChrome = {
    runtime: {
      id: EXT_ID,
      sendMessage: vi.fn((_msg: unknown, cb?: (res: unknown) => void) => cb?.({ success: true })),
      connect: vi.fn(() => ({
        postMessage: vi.fn(),
        disconnect: vi.fn(),
        onMessage: { addListener: vi.fn() },
        onDisconnect: { addListener: vi.fn() },
      })),
      onMessage: {
        addListener: vi.fn((fn: (msg: Record<string, unknown>, sender: { id?: string }) => void) => {
          onMessageListener = fn;
        }),
        removeListener: vi.fn(),
      },
      lastError: undefined,
    },
    tabs: {
      query: vi.fn((_q: unknown, cb?: (tabs: Array<{ id: number; title: string; url: string }>) => void) => {
        cb?.([{ id: 42, title: 'Paper', url: 'https://example.org/paper' }]);
        return Promise.resolve([{ id: 42, title: 'Paper', url: 'https://example.org/paper' }]);
      }),
      onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    storage: {
      local: {
        get: vi.fn((_keys: unknown, cb?: (res: Record<string, unknown>) => void) => {
          cb?.({});
          return Promise.resolve({});
        }),
        set: vi.fn(() => Promise.resolve()),
        remove: vi.fn(() => Promise.resolve()),
      },
      session: {
        get: vi.fn(() => Promise.resolve({})),
        set: vi.fn(() => Promise.resolve()),
        remove: vi.fn(() => Promise.resolve()),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    sidePanel: { open: vi.fn() },
  };
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: mockChrome,
  });
  return {
    emitRuntimeMessage: (payload: Record<string, unknown>) => {
      onMessageListener?.(payload, { id: EXT_ID });
    },
  };
}

describe('Deterministic cold-mount prefill focus & caret placement', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: origChrome,
    });
    vi.restoreAllMocks();
  });

  it('focuses #chat-input and places caret at end even when lazy ChatView resolves asynchronously after onPrefillChat fires', async () => {
    const chromeMock = installChromeMock();

    // Defer ChatView chunk resolution to simulate cold-start Suspense while prefill arrives
    let resolveChatChunk!: (mod: { default: React.FC<ChatViewProps> }) => void;
    const LazyChatView = React.lazy(
      () => new Promise<{ default: React.FC<ChatViewProps> }>((res) => { resolveChatChunk = res; }),
    );

    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const t = ((k: string) => k) as unknown as Parameters<typeof useSidepanelController>[0];
    const Harness: React.FC = () => {
      const ctrl = useSidepanelController(t, {
        streamPortName: CHAT_STREAM_PORT,
        runtimeAction: RUNTIME_ACTION,
      });
      const chatViewProps = buildChatViewProps(ctrl);
      return React.createElement(
        'div',
        null,
        React.createElement(
          Suspense,
          { fallback: React.createElement('div', { 'data-testid': 'chat-loading' }, 'Loading…') },
          React.createElement(LazyChatView, { ...chatViewProps, modelEntries: [] }),
        ),
      );
    };

    await act(async () => {
      root.render(React.createElement(Harness));
      await Promise.resolve();
    });

    // ChatView is still suspended — #chat-input does NOT exist in DOM yet
    expect(container.querySelector('[data-testid="chat-loading"]')).not.toBeNull();
    expect(document.getElementById('chat-input')).toBeNull();

    // Right-click "Ask Vesper about selection" arrives while ChatView is still suspended
    const prefillText = '> Selected passage from paper\n\nExplain this: ';
    await act(async () => {
      chromeMock.emitRuntimeMessage({
        action: RUNTIME_ACTION.PREFILL_CHAT_INPUT,
        text: prefillText,
        tabId: 42,
      });
      await Promise.resolve();
    });

    // Simulate multiple animation frames passing before the lazy chunk finishes loading
    await act(async () => {
      while (rafQueue.length > 0) rafQueue.shift()!(16);
      await Promise.resolve();
    });
    expect(document.getElementById('chat-input')).toBeNull();

    // Now the lazy ChatView chunk resolves and mounts ChatComposer asynchronously
    await act(async () => {
      resolveChatChunk({ default: ChatView });
      await Promise.resolve();
      await Promise.resolve();
    });

    const textarea = document.getElementById('chat-input') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe(prefillText);
    expect(document.activeElement).toBe(textarea);
    expect(textarea!.selectionStart).toBe(prefillText.length);
    expect(textarea!.selectionEnd).toBe(prefillText.length);
  });

  it('handles repeated prefill with identical text, inactive-to-active transitions, and never steals focus on unrelated switches', () => {
    const baseProps = {
      input: '',
      setInput: vi.fn(),
      send: vi.fn(),
      cancelTask: vi.fn(),
      isGenerating: false,
      hasDraftPlan: false,
      activeSourceCount: 0,
      sourceMode: 'auto' as const,
      customCommands: [],
      customModel: '',
      modelEntries: [],
    };

    const otherBtn = document.createElement('button');
    otherBtn.textContent = 'Outside';
    document.body.appendChild(otherBtn);
    otherBtn.focus();

    // 1. Initial mount with no focus request (focusInputNonce=0) must NOT steal focus
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, isActive: true, focusInputNonce: 0 }));
    });
    expect(document.activeElement).toBe(otherBtn);

    // 2. Focus request arrives while inactive -> waits until view becomes active
    const seeded = 'Explain argyrodite';
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, input: seeded, isActive: false, focusInputNonce: 1 }));
    });
    expect(document.activeElement).toBe(otherBtn);

    // Switching active fulfills pending focus request and places caret at end
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, input: seeded, isActive: true, focusInputNonce: 1 }));
    });
    const textarea = container.querySelector('#chat-input') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(seeded.length);
    expect(textarea.selectionEnd).toBe(seeded.length);

    // 3. User moves caret and switches tabs away & back -> handled nonce must NOT steal focus or move caret
    textarea.setSelectionRange(2, 2);
    otherBtn.focus();
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, input: seeded, isActive: false, focusInputNonce: 1 }));
    });
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, input: seeded, isActive: true, focusInputNonce: 1 }));
    });
    expect(document.activeElement).toBe(otherBtn);
    expect(textarea.selectionStart).toBe(2);

    // 4. New nonce with the SAME text still re-focuses and moves caret to end
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, input: seeded, isActive: true, focusInputNonce: 2 }));
    });
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(seeded.length);
    expect(textarea.selectionEnd).toBe(seeded.length);

    // 5. Empty-string prefill still focuses #chat-input with caret at (0, 0)
    otherBtn.focus();
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, input: '', isActive: true, focusInputNonce: 3 }));
    });
    expect(document.activeElement).toBe(textarea);
    expect(textarea.selectionStart).toBe(0);
    expect(textarea.selectionEnd).toBe(0);

    otherBtn.remove();
  });

  it('focuses #chat-input on cold-mount Cmd/Ctrl+K and does not steal focus if ChatView remounts after handling', async () => {
    installChromeMock();
    let resolveChatChunk!: (mod: { default: React.FC<ChatViewProps> }) => void;
    const LazyChatView = React.lazy(
      () => new Promise<{ default: React.FC<ChatViewProps> }>((res) => { resolveChatChunk = res; }),
    );
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const t = ((k: string) => k) as unknown as Parameters<typeof useSidepanelController>[0];
    let triggerRemount!: () => void;
    const Harness: React.FC = () => {
      const [mountKey, setMountKey] = React.useState(0);
      triggerRemount = () => setMountKey((k) => k + 1);
      const ctrl = useSidepanelController(t, {
        streamPortName: CHAT_STREAM_PORT,
        runtimeAction: RUNTIME_ACTION,
      });
      const chatViewProps = buildChatViewProps(ctrl);
      return React.createElement(
        'div',
        null,
        React.createElement('button', { id: 'outside-ctrl', type: 'button' }, 'Outside'),
        React.createElement(
          Suspense,
          { fallback: React.createElement('div', { 'data-testid': 'chat-loading' }, 'Loading…') },
          React.createElement(LazyChatView, { key: mountKey, ...chatViewProps, modelEntries: [] }),
        ),
      );
    };

    await act(async () => {
      root.render(React.createElement(Harness));
      await Promise.resolve();
    });

    // Cmd/Ctrl+K fires while ChatView is still suspended, and animation frames elapse
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
      while (rafQueue.length > 0) rafQueue.shift()!(16);
      await Promise.resolve();
    });
    expect(document.getElementById('chat-input')).toBeNull();

    // Lazy ChatView resolves -> #chat-input gets focused deterministically
    await act(async () => {
      resolveChatChunk({ default: ChatView });
      await Promise.resolve();
      await Promise.resolve();
    });
    const textarea = document.getElementById('chat-input') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(document.activeElement).toBe(textarea);

    // Move focus outside and remount ChatView -> already-handled nonce must NOT steal focus
    const outsideBtn = document.getElementById('outside-ctrl') as HTMLButtonElement;
    outsideBtn.focus();
    expect(document.activeElement).toBe(outsideBtn);
    await act(async () => {
      triggerRemount();
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(outsideBtn);

    // Subsequent Cmd/Ctrl+K after acknowledgement still bumps a fresh monotonic nonce and focuses
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
      await Promise.resolve();
    });
    const remountedTextarea = document.getElementById('chat-input') as HTMLTextAreaElement | null;
    expect(remountedTextarea).not.toBeNull();
    expect(document.activeElement).toBe(remountedTextarea);
  });

  it('auto-resizes multi-line prefill on inactive-to-active transition and scrolls overflowed caret into view', () => {
    const baseProps = {
      input: '> Line 1\n> Line 2\n> Line 3\n\nExplain: ',
      setInput: vi.fn(),
      send: vi.fn(),
      cancelTask: vi.fn(),
      isGenerating: false,
      hasDraftPlan: false,
      activeSourceCount: 0,
      sourceMode: 'auto' as const,
      customCommands: [],
      customModel: '',
      modelEntries: [],
    };

    // Start hidden (scrollHeight=0 while display:none)
    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, isActive: false, focusInputNonce: 1 }));
    });
    const textarea = container.querySelector('#chat-input') as HTMLTextAreaElement;
    expect(textarea.style.height).toBe('auto');

    // Simulate layout becoming visible with tall multi-line content (> 160px cap)
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 240 });
    textarea.scrollTop = 0;

    act(() => {
      root.render(React.createElement(ChatComposer, { ...baseProps, isActive: true, focusInputNonce: 1 }));
    });
    expect(document.activeElement).toBe(textarea);
    expect(textarea.style.height).toBe('160px');
    expect(textarea.scrollTop).toBe(240);
  });
});
