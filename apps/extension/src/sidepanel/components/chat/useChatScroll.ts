import React, { useCallback, useEffect, useRef, useState } from 'react';
import { shouldRestoreScroll } from '../../../lib/scroll-restore';
import { ChatMessage } from '../../types';

export interface UseChatScrollParams {
  messages: ChatMessage[];
  activeChatId: string;
  activeProjectId: string;
  generating: Record<string, boolean>;
  researching: Record<string, boolean>;
  isActive: boolean;
  scrollPosRef?: React.MutableRefObject<number | null>;
  scrollToBottomRef?: React.MutableRefObject<(() => void) | null>;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function findLatestUserMessageId(messages: ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].id;
  }
  return null;
}

function useScrollRestoration(
  scrollBox: React.RefObject<HTMLDivElement>,
  msgEnd: React.RefObject<HTMLDivElement>,
  isActive: boolean,
  scrollPosRef?: React.MutableRefObject<number | null>
): React.MutableRefObject<boolean> {
  const restoredScroll = useRef(false);

  useEffect(() => {
    if (scrollBox.current && shouldRestoreScroll(scrollPosRef?.current, scrollBox.current)) {
      scrollBox.current.scrollTop = scrollPosRef!.current!;
      restoredScroll.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const wasActive = useRef(isActive);
  useEffect(() => {
    const becameActive = isActive && !wasActive.current;
    wasActive.current = isActive;
    if (!becameActive) return;
    const box = scrollBox.current;
    if (box && shouldRestoreScroll(scrollPosRef?.current, box)) {
      box.scrollTop = scrollPosRef!.current!;
      return;
    }
    msgEnd.current?.scrollIntoView({ behavior: 'instant' });
  }, [isActive, scrollPosRef, scrollBox, msgEnd]);

  return restoredScroll;
}

const SMOOTH_SCROLL_GUARD_MS = 1000;

function useProgrammaticScrollGuard(scrollBox: React.RefObject<HTMLDivElement>) {
  const activeRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    activeRef.current = false;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const start = useCallback(() => {
    clear();
    activeRef.current = true;
    timerRef.current = setTimeout(clear, SMOOTH_SCROLL_GUARD_MS);
  }, [clear]);

  useEffect(() => {
    const el = scrollBox.current;
    if (!el) return () => { clear(); };
    const cancel = () => clear();
    el.addEventListener('wheel', cancel, { passive: true });
    el.addEventListener('touchstart', cancel, { passive: true });
    el.addEventListener('pointerdown', cancel, { passive: true });
    el.addEventListener('scrollend', cancel);
    return () => {
      el.removeEventListener('wheel', cancel);
      el.removeEventListener('touchstart', cancel);
      el.removeEventListener('pointerdown', cancel);
      el.removeEventListener('scrollend', cancel);
      clear();
    };
  }, [scrollBox, clear]);

  return { activeRef, start, clear };
}

function useAutoScrollOnMessages(params: {
  activeChatId: string;
  messages: ChatMessage[];
  instantScroll: boolean;
  restoredScroll: React.MutableRefObject<boolean>;
  isNearBottomRef: React.MutableRefObject<boolean>;
  lastUserMsgIdRef: React.MutableRefObject<string | null>;
  msgEnd: React.RefObject<HTMLDivElement>;
  setShowJumpToBottom: (v: boolean) => void;
}) {
  const {
    activeChatId,
    messages,
    instantScroll,
    restoredScroll,
    isNearBottomRef,
    lastUserMsgIdRef,
    msgEnd,
    setShowJumpToBottom,
  } = params;

  useEffect(() => {
    if (restoredScroll.current) { restoredScroll.current = false; return; }
    const latestUserId = findLatestUserMessageId(messages);
    const sentNewUserMsg = !!latestUserId && latestUserId !== lastUserMsgIdRef.current;
    if (latestUserId) lastUserMsgIdRef.current = latestUserId;
    if (sentNewUserMsg) {
      isNearBottomRef.current = true;
      setShowJumpToBottom(false);
    }
    if (!isNearBottomRef.current) return;
    const behavior: ScrollBehavior = prefersReducedMotion() || instantScroll ? 'auto' : 'smooth';
    msgEnd.current?.scrollIntoView({ behavior });
  }, [activeChatId, messages, instantScroll, restoredScroll, isNearBottomRef, lastUserMsgIdRef, msgEnd, setShowJumpToBottom]);
}

function useChatSwitchReset(params: {
  activeChatId: string;
  scrollPosRef?: React.MutableRefObject<number | null>;
  clearSmoothGuard: () => void;
  isNearBottomRef: React.MutableRefObject<boolean>;
  lastUserMsgIdRef: React.MutableRefObject<string | null>;
  setShowJumpToBottom: (v: boolean) => void;
}) {
  const {
    activeChatId,
    scrollPosRef,
    clearSmoothGuard,
    isNearBottomRef,
    lastUserMsgIdRef,
    setShowJumpToBottom,
  } = params;
  const prevChatIdRef = useRef(activeChatId);

  useEffect(() => {
    if (prevChatIdRef.current === activeChatId) return;
    prevChatIdRef.current = activeChatId;
    if (scrollPosRef) scrollPosRef.current = null;
    clearSmoothGuard();
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    lastUserMsgIdRef.current = null;
  }, [activeChatId, scrollPosRef, clearSmoothGuard, isNearBottomRef, lastUserMsgIdRef, setShowJumpToBottom]);
}

function useScrollToBottomHandle(params: {
  scrollToBottomRef?: React.MutableRefObject<(() => void) | null>;
  clearSmoothGuard: () => void;
  isNearBottomRef: React.MutableRefObject<boolean>;
  msgEnd: React.RefObject<HTMLDivElement>;
  setShowJumpToBottom: (v: boolean) => void;
}) {
  const { scrollToBottomRef, clearSmoothGuard, isNearBottomRef, msgEnd, setShowJumpToBottom } = params;
  useEffect(() => {
    if (!scrollToBottomRef) return;
    scrollToBottomRef.current = () => {
      clearSmoothGuard();
      isNearBottomRef.current = true;
      setShowJumpToBottom(false);
      msgEnd.current?.scrollIntoView({ behavior: 'instant' });
    };
    return () => { scrollToBottomRef.current = null; };
  }, [scrollToBottomRef, clearSmoothGuard, isNearBottomRef, msgEnd, setShowJumpToBottom]);
}

/** Smart auto-scroll, tab-switch scroll restoration, and Jump-to-latest state. */
export function useChatScroll(params: UseChatScrollParams) {
  const { activeChatId, activeProjectId, generating, researching, scrollPosRef, scrollToBottomRef } = params;
  const msgEnd = useRef<HTMLDivElement>(null);
  const scrollBox = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const lastUserMsgIdRef = useRef<string | null>(null);
  const restoredScroll = useScrollRestoration(scrollBox, msgEnd, params.isActive, scrollPosRef);
  const smoothGuard = useProgrammaticScrollGuard(scrollBox);

  useScrollToBottomHandle({
    scrollToBottomRef,
    clearSmoothGuard: smoothGuard.clear,
    isNearBottomRef,
    msgEnd,
    setShowJumpToBottom,
  });

  useChatSwitchReset({
    activeChatId,
    scrollPosRef,
    clearSmoothGuard: smoothGuard.clear,
    isNearBottomRef,
    lastUserMsgIdRef,
    setShowJumpToBottom,
  });

  useAutoScrollOnMessages({
    activeChatId,
    messages: params.messages,
    instantScroll: !!generating[activeChatId] || !!researching[activeProjectId],
    restoredScroll,
    isNearBottomRef,
    lastUserMsgIdRef,
    msgEnd,
    setShowJumpToBottom,
  });

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (scrollPosRef) scrollPosRef.current = el.scrollTop;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 90;
    if (smoothGuard.activeRef.current) {
      if (nearBottom) smoothGuard.clear();
      else return;
    }
    isNearBottomRef.current = nearBottom;
    setShowJumpToBottom(prev => (prev === !nearBottom ? prev : !nearBottom));
  };

  const jumpToLatest = () => {
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    const reduced = prefersReducedMotion();
    if (!reduced) smoothGuard.start();
    msgEnd.current?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth' });
  };

  return { msgEnd, scrollBox, showJumpToBottom, handleScroll, jumpToLatest };
}
