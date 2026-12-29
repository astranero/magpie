import { useCallback, useRef, useState, type MutableRefObject } from 'react';
import type { ChatMessage, ResearchPlan } from '../types';
import { msg, uid } from './sidepanelUtils';

interface UseResearchPlansArgs {
  activeProjectId: string;
  activeChatId: string;
  messages: Record<string, ChatMessage[]>;
  setMessages: React.Dispatch<React.SetStateAction<Record<string, ChatMessage[]>>>;
  updateMessage: (chatId: string, msgId: string, updater: (m: ChatMessage) => ChatMessage) => void;
  maybeAutoNameProject: (candidate: string) => Promise<void>;
}

export interface ResearchCtx extends UseResearchPlansArgs {
  setResearching: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setResearchLogs: React.Dispatch<React.SetStateAction<Record<string, string[]>>>;
  researchStartedAtRef: MutableRefObject<Record<string, number>>;
}

function commandForResearchMode(mode: 'quick' | 'deep', sourceMode: 'auto' | 'academic'): string {
  if (sourceMode === 'academic') return '/academic';
  return mode === 'deep' ? '/deepresearch' : '/research';
}

function isPendingPlanStatus(status: ResearchPlan['status']): boolean {
  return status === 'draft' || status === 'refining' || status === 'loading';
}

async function runStartDeepResearch(
  ctx: ResearchCtx,
  topic: string,
  mode: 'quick' | 'deep',
  sourceMode: 'auto' | 'academic'
): Promise<void> {
  if (!ctx.activeProjectId || !ctx.activeChatId) return;
  const currentChatId = ctx.activeChatId;
  const planMsgId = `plan-${Date.now()}`;
  const cmd = commandForResearchMode(mode, sourceMode);

  ctx.setMessages((prev) => ({
    ...prev,
    [currentChatId]: [
      ...(prev[currentChatId] || []),
      { id: uid(), role: 'user', text: `${cmd} ${topic}` },
      {
        id: planMsgId,
        role: 'assistant',
        text: '',
        plan: { topic, effectiveTopic: topic, subQuestions: [], mode, sourceMode, status: 'loading' },
      },
    ],
  }));

  try {
    const preview = await msg('PREVIEW_DEEP_RESEARCH', {
      projectId: ctx.activeProjectId, chatId: currentChatId, topic, mode, sourceMode,
    });
    ctx.updateMessage(currentChatId, planMsgId, (m) => ({
      ...m,
      plan: {
        ...m.plan!,
        effectiveTopic: (preview.effectiveTopic as string) || topic,
        subQuestions: (preview.subQuestions as string[]) || [],
        stages: (preview.stages as number) || undefined,
        estMinutes: (preview.estMinutes as number) || undefined,
        status: 'draft',
      },
    }));
  } catch {
    ctx.updateMessage(currentChatId, planMsgId, (m) => ({ ...m, plan: { ...m.plan!, status: 'draft' } }));
  }
}

async function runRefineResearchPlan(ctx: ResearchCtx, planMsg: ChatMessage, feedback: string): Promise<void> {
  const currentChatId = ctx.activeChatId;
  const plan = planMsg.plan!;
  ctx.setMessages((prev) => ({
    ...prev,
    [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'user', text: feedback }],
  }));
  ctx.updateMessage(currentChatId, planMsg.id, (m) => ({ ...m, plan: { ...m.plan!, status: 'refining' } }));

  const res = await msg('REFINE_RESEARCH_PLAN', {
    effectiveTopic: plan.effectiveTopic,
    subQuestions: plan.subQuestions,
    feedback,
  });

  if (res.success !== false && res.effectiveTopic) {
    ctx.updateMessage(currentChatId, planMsg.id, (m) => ({
      ...m,
      plan: {
        ...m.plan!,
        effectiveTopic: res.effectiveTopic as string,
        subQuestions: (res.subQuestions as string[]) || m.plan!.subQuestions,
        status: 'draft',
      },
    }));
    return;
  }

  ctx.updateMessage(currentChatId, planMsg.id, (m) => ({ ...m, plan: { ...m.plan!, status: 'draft' } }));
  ctx.setMessages((prev) => ({
    ...prev,
    [currentChatId]: [
      ...(prev[currentChatId] || []),
      {
        id: uid(),
        role: 'system',
        text: `Couldn't apply that change (${res.error || 'no revision returned'}). The plan is unchanged — try rephrasing, or press Start.`,
      },
    ],
  }));
}

export async function runExecuteDeepResearch(ctx: ResearchCtx, planMsgId: string, plan: ResearchPlan): Promise<void> {
  const projectId = ctx.activeProjectId;
  const chatId = ctx.activeChatId;
  if (!projectId || !chatId) return;
  ctx.updateMessage(chatId, planMsgId, (m) => ({ ...m, plan: { ...m.plan!, status: 'started' } }));
  ctx.researchStartedAtRef.current[projectId] = Date.now();
  ctx.setResearching((prev) => ({ ...prev, [projectId]: true }));
  ctx.setResearchLogs((prev) => ({ ...prev, [projectId]: [] }));
  ctx.maybeAutoNameProject(plan.effectiveTopic).catch(() => {});

  let res: Record<string, unknown>;
  try {
    res = await msg('START_DEEP_RESEARCH', {
      projectId,
      chatId,
      topic: plan.effectiveTopic,
      preResolved: true,
      mode: plan.mode,
      sourceMode: plan.sourceMode ?? 'auto',
    });
  } catch (err) {
    res = { success: false, error: err instanceof Error ? err.message : String(err) };
  }

  if (res.success === false) {
    const errText = String(res.error || 'Failed to start research');
    ctx.setResearching((prev) => ({ ...prev, [projectId]: false }));
    ctx.updateMessage(chatId, planMsgId, (m) => ({
      ...m,
      plan: { ...m.plan!, status: 'failed', error: errText },
    }));
  }
}

export function useResearchPlans(args: UseResearchPlansArgs) {
  const [researching, setResearching] = useState<Record<string, boolean>>({});
  const [researchLogs, setResearchLogs] = useState<Record<string, string[]>>({});
  const researchStartedAtRef = useRef<Record<string, number>>({});

  const ctxRef = useRef<ResearchCtx>({ ...args, setResearching, setResearchLogs, researchStartedAtRef });
  ctxRef.current = { ...args, setResearching, setResearchLogs, researchStartedAtRef };

  const startDeepResearchCommand = useCallback(
    (topic: string, mode: 'quick' | 'deep' = 'quick', sourceMode: 'auto' | 'academic' = 'auto') =>
      runStartDeepResearch(ctxRef.current, topic, mode, sourceMode),
    []
  );

  const findDraftPlan = useCallback((chatId: string): ChatMessage | undefined => {
    return [...(ctxRef.current.messages[chatId] || [])]
      .reverse()
      .find((m) => m.plan && isPendingPlanStatus(m.plan.status));
  }, []);

  const refineResearchPlan = useCallback(
    (planMsg: ChatMessage, feedback: string) => runRefineResearchPlan(ctxRef.current, planMsg, feedback),
    []
  );

  const cancelResearchPlan = useCallback((planMsgId: string) => {
    const c = ctxRef.current;
    c.updateMessage(c.activeChatId, planMsgId, (m) => ({ ...m, plan: { ...m.plan!, status: 'cancelled' } }));
  }, []);

  const executeDeepResearch = useCallback(
    (planMsgId: string, plan: ResearchPlan) => runExecuteDeepResearch(ctxRef.current, planMsgId, plan),
    []
  );

  return {
    researching, setResearching, researchLogs, setResearchLogs, researchStartedAtRef,
    startDeepResearchCommand, findDraftPlan, refineResearchPlan, cancelResearchPlan, executeDeepResearch,
  };
}
