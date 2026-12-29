// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));
vi.mock('../chat/ChatContextBar', () => ({
  ChatContextBar: () => null,
  ClearChatButton: () => null,
  EndpointBadge: () => null,
  PageContextToggle: () => null,
}));
vi.mock('../chat/ErrorRecovery', () => ({
  ErrorRecovery: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

import { ChatView, type ChatViewProps } from '../ChatView';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeBaseProps(overrides: Partial<ChatViewProps> = {}): ChatViewProps {
  return {
    messages: [{ id: 'a1', role: 'assistant', text: 'Answer text' }],
    input: '',
    setInput: vi.fn(),
    send: vi.fn(),
    clearChat: vi.fn(),
    cancelTask: vi.fn(),
    activeChatId: 'chat-1',
    activeProjectId: 'proj-1',
    generating: {},
    researching: {},
    researchLogs: {},
    documents: [],
    resolveCitations: vi.fn(async () => []),
    isActive: true,
    customUrl: 'https://openrouter.ai/api/v1',
    ...overrides,
  };
}

describe('ChatView regression tests (XC-16-XC-16-05 & FILE-78-FILE-78-04)', () => {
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
    vi.restoreAllMocks();
  });

  it('XC-16-XC-16-05: does not fire onRefreshModels while hidden in Settings during URL/key edits, and refreshes once when returning active', () => {
    const refresh1 = vi.fn(async () => {});
    const refresh2 = vi.fn(async () => {});
    const refresh3 = vi.fn(async () => {});
    const refreshFinal = vi.fn(async () => {});

    // 1. Mount ChatView active -> refreshes once
    act(() => {
      root.render(React.createElement(ChatView, makeBaseProps({ isActive: true, onRefreshModels: refresh1 })));
    });
    expect(refresh1).toHaveBeenCalledTimes(1);

    // 2. Re-render on chat stream token with same stable callback -> does NOT re-fetch
    act(() => {
      root.render(
        React.createElement(
          ChatView,
          makeBaseProps({
            isActive: true,
            messages: [{ id: 'a1', role: 'assistant', text: 'Answer text streaming...' }],
            onRefreshModels: refresh1,
          }),
        ),
      );
    });
    expect(refresh1).toHaveBeenCalledTimes(1);

    // 3. Switch to Settings (ChatView stays mounted with isActive=false) and type into Base URL / API Key
    act(() => {
      root.render(
        React.createElement(
          ChatView,
          makeBaseProps({ isActive: false, customUrl: 'https://a', onRefreshModels: refresh2 }),
        ),
      );
    });
    act(() => {
      root.render(
        React.createElement(
          ChatView,
          makeBaseProps({ isActive: false, customUrl: 'https://api', onRefreshModels: refresh3 }),
        ),
      );
    });
    act(() => {
      root.render(
        React.createElement(
          ChatView,
          makeBaseProps({ isActive: false, customUrl: 'https://api.example.com/v1', onRefreshModels: refreshFinal }),
        ),
      );
    });
    expect(refresh2).not.toHaveBeenCalled();
    expect(refresh3).not.toHaveBeenCalled();
    expect(refreshFinal).not.toHaveBeenCalled();

    // 4. Return to Chat (isActive=true) -> refreshes ONCE with finalized callback
    act(() => {
      root.render(
        React.createElement(
          ChatView,
          makeBaseProps({ isActive: true, customUrl: 'https://api.example.com/v1', onRefreshModels: refreshFinal }),
        ),
      );
    });
    expect(refreshFinal).toHaveBeenCalledTimes(1);
  });

  it('FILE-78-FILE-78-04: clicking a follow-up chip invokes onRunCommand synchronously without racing requestAnimationFrame', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');
    const onRunCommand = vi.fn();
    const setInput = vi.fn();
    const send = vi.fn();

    act(() => {
      root.render(
        React.createElement(
          ChatView,
          makeBaseProps({
            followUps: { 'chat-1': ['What are the tradeoffs?'] },
            onRunCommand,
            setInput,
            send,
          }),
        ),
      );
    });

    const chip = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('What are the tradeoffs?'),
    );
    expect(chip).toBeDefined();

    rafSpy.mockClear();
    act(() => {
      chip!.click();
    });

    expect(onRunCommand).toHaveBeenCalledTimes(1);
    expect(onRunCommand).toHaveBeenCalledWith('What are the tradeoffs?');
    expect(send).not.toHaveBeenCalled();
    expect(rafSpy).not.toHaveBeenCalled();
  });
});
