// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../types';
import { useChatScroll, type UseChatScrollParams } from '../useChatScroll';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface HarnessHandle {
  scrollIntoViewMock: ReturnType<typeof vi.fn>;
  jumpToLatest: () => void;
  getShowJump: () => boolean;
  getScrollBox: () => HTMLDivElement | null;
}

function setBoxMetrics(el: HTMLDivElement, metrics: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  Object.defineProperty(el, 'scrollHeight', { value: metrics.scrollHeight, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: metrics.clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', { value: metrics.scrollTop, writable: true, configurable: true });
}

const ScrollHarness: React.FC<{
  params: UseChatScrollParams;
  handleRef: React.MutableRefObject<HarnessHandle>;
}> = ({ params, handleRef }) => {
  const scroll = useChatScroll(params);
  handleRef.current.jumpToLatest = scroll.jumpToLatest;
  handleRef.current.getShowJump = () => scroll.showJumpToBottom;
  handleRef.current.getScrollBox = () => scroll.scrollBox.current;

  return React.createElement(
    'div',
    {
      ref: scroll.scrollBox,
      onScroll: scroll.handleScroll,
      'data-testid': 'scroll-box',
    },
    React.createElement('div', {
      ref: (el: HTMLDivElement | null) => {
        (scroll.msgEnd as React.MutableRefObject<HTMLDivElement | null>).current = el;
        if (el) {
          el.scrollIntoView = handleRef.current.scrollIntoViewMock;
        }
      },
    }),
  );
};

describe('useChatScroll chat switching and smooth-scroll guard (FILE-56-07, FILE-56-08)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let handleRef: React.MutableRefObject<HarnessHandle>;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    handleRef = {
      current: {
        scrollIntoViewMock: vi.fn(),
        jumpToLatest: () => {},
        getShowJump: () => false,
        getScrollBox: () => null,
      },
    };
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('scrolls to bottom and clears stale scrollPosRef when switching from a scrolled-up chat to a chat without user messages (FILE-56-07)', () => {
    const scrollPosRef: React.MutableRefObject<number | null> = { current: null };
    const chatAMsgs: ChatMessage[] = [{ id: 'a1', role: 'user', text: 'First chat' }];
    const chatBMsgs: ChatMessage[] = [{ id: 'b1', role: 'assistant', text: 'Welcome note only' }];

    const renderWith = (activeChatId: string, messages: ChatMessage[]) => {
      act(() => {
        root.render(
          React.createElement(ScrollHarness, {
            handleRef,
            params: {
              messages,
              activeChatId,
              activeProjectId: 'p1',
              generating: {},
              researching: {},
              isActive: true,
              scrollPosRef,
            },
          }),
        );
      });
    };

    renderWith('chat-a', chatAMsgs);
    const box = handleRef.current.getScrollBox()!;
    setBoxMetrics(box, { scrollHeight: 1200, clientHeight: 400, scrollTop: 200 });

    // Simulate user scrolling up in chat A.
    act(() => {
      box.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(handleRef.current.getShowJump()).toBe(true);
    expect(scrollPosRef.current).toBe(200);

    handleRef.current.scrollIntoViewMock.mockClear();

    // Switch to chat B (no user messages -> sentNewUserMsg is false).
    renderWith('chat-b', chatBMsgs);

    expect(scrollPosRef.current).toBeNull();
    expect(handleRef.current.getShowJump()).toBe(false);
    expect(handleRef.current.scrollIntoViewMock).toHaveBeenCalledTimes(1);
  });

  it('ignores intermediate smooth-scroll events after jumpToLatest during streaming, but yields to user wheel input (FILE-56-08)', () => {
    const msg1: ChatMessage[] = [{ id: 'm1', role: 'assistant', text: 'Part 1' }];
    const msg2: ChatMessage[] = [{ id: 'm1', role: 'assistant', text: 'Part 1 + Part 2' }];

    const renderWith = (messages: ChatMessage[], generating: boolean) => {
      act(() => {
        root.render(
          React.createElement(ScrollHarness, {
            handleRef,
            params: {
              messages,
              activeChatId: 'chat-1',
              activeProjectId: 'p1',
              generating: { 'chat-1': generating },
              researching: {},
              isActive: true,
            },
          }),
        );
      });
    };

    renderWith(msg1, true);
    const box = handleRef.current.getScrollBox()!;
    setBoxMetrics(box, { scrollHeight: 1500, clientHeight: 400, scrollTop: 300 });
    act(() => {
      box.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(handleRef.current.getShowJump()).toBe(true);

    // Click jumpToLatest while streaming.
    handleRef.current.scrollIntoViewMock.mockClear();
    act(() => {
      handleRef.current.jumpToLatest();
    });
    expect(handleRef.current.getShowJump()).toBe(false);

    // Intermediate smooth-scroll frame still >90px above bottom must NOT re-show jump pill or abort auto-scroll.
    setBoxMetrics(box, { scrollHeight: 1500, clientHeight: 400, scrollTop: 600 });
    act(() => {
      box.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(handleRef.current.getShowJump()).toBe(false);

    handleRef.current.scrollIntoViewMock.mockClear();
    renderWith(msg2, true);
    expect(handleRef.current.scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'auto' });

    // User wheel interrupts the programmatic smooth scroll guard immediately.
    act(() => {
      box.dispatchEvent(new Event('wheel', { bubbles: true }));
      box.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(handleRef.current.getShowJump()).toBe(true);
  });
});
