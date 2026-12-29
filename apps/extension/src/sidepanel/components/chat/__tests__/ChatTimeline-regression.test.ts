// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const markdownRenderCounts = vi.hoisted(() => new Map<string, number>());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('../../../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', rest, children),
}));
vi.mock('../ErrorRecovery', () => ({
  ErrorRecovery: () => null,
}));
vi.mock('../PlanCard', () => ({
  PlanCard: () => null,
}));
vi.mock('../MarkdownMessage', () => ({
  MarkdownMessage: ({ text }: { text: string }) => {
    markdownRenderCounts.set(text, (markdownRenderCounts.get(text) || 0) + 1);
    return React.createElement('div', null, text);
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ChatTimeline, type ChatTimelineProps } from '../ChatTimeline';

describe('ChatTimeline resets editingId across activeChatId switches (FILE-64-FILE64-5)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    markdownRenderCounts.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    container.remove();
    vi.restoreAllMocks();
  });

  const makeProps = (overrides: Partial<ChatTimelineProps> = {}): ChatTimelineProps => ({
    messages: [{ id: 'msg-1', role: 'user', text: 'Original prompt' }],
    activeChatId: 'chat-a',
    isGenerating: false,
    isResearching: false,
    researchLog: [],
    reasoningText: '',
    followUpQuestions: [],
    customModel: '',
    scrollBoxRef: React.createRef<HTMLDivElement>(),
    msgEndRef: React.createRef<HTMLDivElement>(),
    showJumpToBottom: false,
    onScroll: vi.fn(),
    onJumpToLatest: vi.fn(),
    onPickStarter: vi.fn(),
    onPickFollowUp: vi.fn(),
    onCancelTask: vi.fn(),
    resolveCitations: vi.fn().mockResolvedValue([]),
    onEditAndRerun: vi.fn(),
    onZoomImage: vi.fn(),
    ...overrides,
  });

  it('closes MessageEditor when activeChatId changes and stays closed when returning', () => {
    const chatAMsgs = [{ id: 'msg-a1', role: 'user' as const, text: 'Chat A question' }];
    const chatBMsgs = [{ id: 'msg-b1', role: 'user' as const, text: 'Chat B question' }];

    act(() => {
      root.render(React.createElement(ChatTimeline, makeProps({ activeChatId: 'chat-a', messages: chatAMsgs })));
    });

    const editBtn = container.querySelector('button[title="Edit this message and ask again"]') as HTMLButtonElement;
    expect(editBtn).not.toBeNull();
    act(() => { editBtn.click(); });
    expect(container.querySelector('textarea')).not.toBeNull();

    // Switch to Chat B.
    act(() => {
      root.render(React.createElement(ChatTimeline, makeProps({ activeChatId: 'chat-b', messages: chatBMsgs })));
    });
    expect(container.querySelector('textarea')).toBeNull();

    // Switch back to Chat A — editingId must have been reset.
    act(() => {
      root.render(React.createElement(ChatTimeline, makeProps({ activeChatId: 'chat-a', messages: chatAMsgs })));
    });
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('skips re-rendering historical MessageRow items across streaming frames (XC-16-06)', () => {
    const baseProps = makeProps({ isGenerating: true });
    const histUser = { id: 'u-1', role: 'user' as const, text: 'Historical question' };
    const histAsst = { id: 'a-1', role: 'assistant' as const, text: 'Historical answer' };
    const latestUser = { id: 'u-2', role: 'user' as const, text: 'Current question' };

    // Initial render before first assistant streaming delta
    act(() => {
      root.render(React.createElement(ChatTimeline, { ...baseProps, messages: [histUser, histAsst, latestUser] }));
    });
    expect(markdownRenderCounts.get('Historical question')).toBe(1);
    expect(markdownRenderCounts.get('Historical answer')).toBe(1);

    // Frame 1: streaming assistant message is appended (messages.length grows 3 -> 4)
    act(() => {
      root.render(
        React.createElement(ChatTimeline, {
          ...baseProps,
          messages: [histUser, histAsst, latestUser, { id: 'a-2', role: 'assistant', text: 'Tok 1', streaming: true }],
        }),
      );
    });
    // Frame 2 & Frame 3: streaming deltas update only the last assistant message
    act(() => {
      root.render(
        React.createElement(ChatTimeline, {
          ...baseProps,
          messages: [histUser, histAsst, latestUser, { id: 'a-2', role: 'assistant', text: 'Tok 1 Tok 2', streaming: true }],
        }),
      );
    });
    act(() => {
      root.render(
        React.createElement(ChatTimeline, {
          ...baseProps,
          messages: [histUser, histAsst, latestUser, { id: 'a-2', role: 'assistant', text: 'Tok 1 Tok 2 Tok 3', streaming: true }],
        }),
      );
    });

    // Historical non-streaming messages must NOT re-render during streaming frames
    expect(markdownRenderCounts.get('Historical question')).toBe(1);
    expect(markdownRenderCounts.get('Historical answer')).toBe(1);
    expect(markdownRenderCounts.get('Current question')).toBe(1);
    expect(markdownRenderCounts.get('Tok 1 Tok 2 Tok 3')).toBe(1);
  });
});
