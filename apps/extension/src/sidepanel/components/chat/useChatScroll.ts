import React, { useEffect, useRef, useState } from 'react';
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

function useAutoScrollOnMessages(params: {
  messages: ChatMessage[];
  instantScroll: boolean;
  restoredScroll: React.MutableRefObject<boolean>;
  isNearBottomRef: React.MutableRefObject<boolean>;
  lastUserMsgIdRef: React.MutableRefObject<string | null>;
  msgEnd: React.RefObject<HTMLDivElement>;
  setShowJumpToBottom: (v: boolean) => void;
}) {
  const {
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
  }, [messages, instantScroll, restoredScroll, isNearBottomRef, lastUserMsgIdRef, msgEnd, setShowJumpToBottom]);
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

  useEffect(() => {
    if (!scrollToBottomRef) return;
    scrollToBottomRef.current = () => {
      isNearBottomRef.current = true;
      setShowJumpToBottom(false);
      msgEnd.current?.scrollIntoView({ behavior: 'instant' });
    };
    return () => { scrollToBottomRef.current = null; };
  }, [scrollToBottomRef]);

  useAutoScrollOnMessages({
    messages: params.messages,
    instantScroll: !!generating[activeChatId] || !!researching[activeProjectId],
    restoredScroll,
    isNearBottomRef,
    lastUserMsgIdRef,
    msgEnd,
    setShowJumpToBottom,
  });

  useEffect(() => {
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    lastUserMsgIdRef.current = null;
  }, [activeChatId]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (scrollPosRef) scrollPosRef.current = el.scrollTop;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 90;
    isNearBottomRef.current = nearBottom;
    setShowJumpToBottom(prev => (prev === !nearBottom ? prev : !nearBottom));
  };

  const jumpToLatest = () => {
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    msgEnd.current?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  };

  return { msgEnd, scrollBox, showJumpToBottom, handleScroll, jumpToLatest };
}
