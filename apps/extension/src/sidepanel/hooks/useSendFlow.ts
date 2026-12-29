import { useCallback, useRef, type MutableRefObject } from 'react';
import type { TFunction } from 'i18next';
import { buildHelpText, findPromptCommand, type SlashCommand } from '../../lib/commands';
import type { ChatMessage, Flashcard, QuizQuestion, ResearchPlan, View } from '../types';
import {
  msg,
  persistChatMessage,
  uid,
  type ActiveDeckState,
  type QueuedChatItem,
  type ShowToastFn,
} from './sidepanelUtils';

export interface UseSendFlowArgs {
  activeChatId: string;
  activeProjectId: string;
  messages: Record<string, ChatMessage[]>;
  setMessages: React.Dispatch<React.SetStateAction<Record<string, ChatMessage[]>>>;
  updateMessage: (chatId: string, msgId: string, updater: (m: ChatMessage) => ChatMessage) => void;
  inputRef: MutableRefObject<string>;
  setInput: React.Dispatch<React.SetStateAction<string>>;
  pendingImageRef: MutableRefObject<string | null>;
  setPendingImage: React.Dispatch<React.SetStateAction<string | null>>;
  imageOutputRef: MutableRefObject<boolean>;
  includePageContext: boolean;
  generating: Record<string, boolean>;
  setGenerating: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  customCommands: SlashCommand[];
  researching: Record<string, boolean>;
  queuedRef: MutableRefObject<Record<string, QueuedChatItem[]>>;
  setActiveDeck: React.Dispatch<React.SetStateAction<ActiveDeckState | null>>;
  setView: (v: View) => void;
  showToast: ShowToastFn;
  loadDocuments: (projectId: string) => Promise<void>;
  clearChat: () => Promise<void>;
  openLinkPreview: (url: string) => Promise<void>;
  maybeAutoNameProject: (candidate: string) => Promise<void>;
  sendCommandOverStream: (userQuery: string, label: string, systemPrompt: string) => void;
  runChatStream: (
    chatId: string,
    projectId: string,
    text: string,
    forcePageContext: boolean,
    existingUserMsgId?: string,
    opts?: { imageDataUrl?: string; allowImageOutput?: boolean }
  ) => Promise<void>;
  startDeepResearchCommand: (topic: string, mode?: 'quick' | 'deep', sourceMode?: 'auto' | 'academic') => Promise<void>;
  findDraftPlan: (chatId: string) => ChatMessage | undefined;
  refineResearchPlan: (planMsg: ChatMessage, feedback: string) => Promise<void>;
  executeDeepResearch: (planMsgId: string, plan: ResearchPlan) => Promise<void>;
  t: TFunction;
}

const BARE_USAGE: Record<string, string> = {
  page: '/page <question>',
  recall: '/recall <topic>',
  follow: '/follow <url>',
  research: '/research <topic>',
  deepresearch: '/deepresearch <topic>',
  academic: '/academic <topic>',
};

const CONFIRM_PLAN_RE = /^(start|go|run|yes|confirm|start research|looks good|lgtm)[.!]?$/i;

const ANALYZE_SYSTEM_PROMPT =
  'You are a research librarian analyzing a document collection. Using the provided sources, produce: ## Collection Overview (how many distinct sources/topics are represented), ## Topic Clusters (group the material into themes), ## Key Findings Per Cluster, ## Gaps & Unanswered Questions (what is missing or thin). Cite sources.';

function appendMessages(ctx: UseSendFlowArgs, chatId: string, items: ChatMessage[]): void {
  ctx.setMessages((prev) => ({ ...prev, [chatId]: [...(prev[chatId] || []), ...items] }));
}

async function tryHandleDraftPlan(text: string, ctx: UseSendFlowArgs): Promise<boolean> {
  const draftPlanMsg = ctx.findDraftPlan(ctx.activeChatId);
  if (!draftPlanMsg?.plan || text.startsWith('/')) return false;
  const plan = draftPlanMsg.plan;
  if (plan.status === 'loading' || plan.status === 'refining') {
    ctx.showToast('error', 'Plan is still updating — one moment');
    return true;
  }
  ctx.setInput('');
  if (CONFIRM_PLAN_RE.test(text)) {
    await ctx.executeDeepResearch(draftPlanMsg.id, plan);
  } else {
    await ctx.refineResearchPlan(draftPlanMsg, text);
  }
  return true;
}

async function handleRecallCommand(topic: string, rawText: string, ctx: UseSendFlowArgs): Promise<void> {
  if (!topic) { ctx.showToast('error', 'Please provide a topic after /recall'); return; }
  ctx.setInput('');
  const pendingId = uid();
  appendMessages(ctx, ctx.activeChatId, [
    { id: uid(), role: 'user', text: rawText },
    { id: pendingId, role: 'system', text: `Searching your Global Lore for "${topic}"…`, streaming: true },
  ]);
  const res = await msg('RECALL_DOCS', { query: topic, projectId: ctx.activeProjectId });
  const linked = (res.linked as Array<{ id: string; title: string; snippet: string }>) || [];
  let body: string;
  if (res.success === false) {
    body = `Recall failed${res.error ? `: ${res.error}` : ''}.`;
  } else if (linked.length === 0) {
    body = `No relevant documents found in your Global Lore for "${topic}".`;
  } else {
    const lines = linked.map((d) => `- **${d.title}**${d.snippet ? `\n  …${d.snippet}…` : ''}`).join('\n');
    body = `Pulled ${linked.length} document${linked.length === 1 ? '' : 's'} into this workspace — now available for chat:\n\n${lines}`;
  }
  ctx.updateMessage(ctx.activeChatId, pendingId, (m) => ({ ...m, text: body, streaming: false }));
  if (linked.length > 0) void ctx.loadDocuments(ctx.activeProjectId);
}

function handleFollowCommand(rawUrl: string, ctx: UseSendFlowArgs): void {
  if (!rawUrl) { ctx.showToast('error', 'Please provide a URL after /follow'); return; }
  const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  ctx.setInput('');
  void ctx.openLinkPreview(url);
}

async function handleFlashcardCommand(topic: string, rawText: string, ctx: UseSendFlowArgs): Promise<void> {
  ctx.setInput('');
  const chatId = ctx.activeChatId;
  appendMessages(ctx, chatId, [{ id: uid(), role: 'user', text: rawText }]);
  void persistChatMessage(chatId, { role: 'user', text: rawText }, new Date().toISOString());
  ctx.setGenerating((prev) => ({ ...prev, [chatId]: true }));
  const res = await msg('FLASHCARDS', { projectId: ctx.activeProjectId, chatId, topic, includePageContext: ctx.includePageContext });
  ctx.setGenerating((prev) => ({ ...prev, [chatId]: false }));

  const deckCards = res.cards as Flashcard[] | undefined;
  const replyTs = new Date(Date.now() + 1).toISOString();
  if (res.success !== false && Array.isArray(deckCards) && deckCards.length) {
    const deckTitle = String(res.title || 'Study deck');
    const dtext = `**${deckTitle}** — ${deckCards.length} cards, built from this workspace's research and saved to Lore. Tap **Study deck** to play; reopen it any time.`;
    appendMessages(ctx, chatId, [{ id: uid(), role: 'assistant', text: dtext, deck: deckCards, deckTitle }]);
    void persistChatMessage(chatId, { role: 'assistant', text: dtext, deck: deckCards, deckTitle }, replyTs);
    ctx.setActiveDeck({ title: deckTitle, cards: deckCards });
    ctx.setView('flashcards');
    if (res.docId) void ctx.loadDocuments(ctx.activeProjectId);
    return;
  }
  const etext = `Couldn't build a deck: ${res.error || 'unknown error'}`;
  appendMessages(ctx, chatId, [{ id: uid(), role: 'assistant', text: etext }]);
  void persistChatMessage(chatId, { role: 'assistant', text: etext }, replyTs);
}

interface TeachSyllabusItem {
  n: number;
  title: string;
  covers?: string;
  goal?: string;
}

function formatTeachLessonBody(res: Record<string, unknown>): string {
  const header = res.missionCreated
    ? `**Course started.** I've set this workspace's mission to:\n\n> ${res.mission}\n\nNot your goal? Tap **Reset course** to rebuild it from your research.\n\n---\n\n`
    : '';
  const syllabus = Array.isArray(res.syllabus) ? (res.syllabus as TeachSyllabusItem[]) : [];
  const planLines = syllabus.map((s) => `${s.n}. **${s.title}** — ${s.covers || s.goal}`).join('\n');
  const plan = planLines ? `**Course plan** (built from this workspace's research):\n\n${planLines}\n\n---\n\n` : '';
  return `${header}${plan}## Lesson ${res.lessonNumber}: ${res.title}\n\n${res.body}\n\n---\n*Saved to Lore. Use the buttons below to continue or start over.*`;
}

function formatTeachResponse(res: Record<string, unknown>): {
  body: string;
  quiz?: QuizQuestion[];
  actions?: { label: string; command: string }[];
} {
  if (res.reset) {
    const delPart = res.deleted ? ` and removed ${res.deleted} lesson/plan doc(s)` : '';
    return {
      body: `**Course reset.** Cleared the mission${delPart}. Run \`/teach\` again and I'll build a fresh course from this workspace's research.`,
      actions: [{ label: 'Start course', command: '/teach' }],
    };
  }
  if (res.courseComplete) {
    return { body: String(res.body || 'Course complete.'), actions: [{ label: '↻ Restart course', command: '/teach reset' }] };
  }
  if (res.success !== false && res.title) {
    return {
      body: formatTeachLessonBody(res),
      quiz: Array.isArray(res.quiz) && res.quiz.length ? (res.quiz as QuizQuestion[]) : undefined,
      actions: [
        { label: 'Continue → next lesson', command: '/teach' },
        { label: 'Reset course', command: '/teach reset' },
      ],
    };
  }
  return { body: `Couldn't build the lesson: ${res.error || 'unknown error'}` };
}

async function handleTeachCommand(topic: string, rawText: string, ctx: UseSendFlowArgs): Promise<void> {
  ctx.setInput('');
  const chatId = ctx.activeChatId;
  appendMessages(ctx, chatId, [{ id: uid(), role: 'user', text: rawText }]);
  void persistChatMessage(chatId, { role: 'user', text: rawText }, new Date().toISOString());
  ctx.setGenerating((prev) => ({ ...prev, [chatId]: true }));
  const res = await msg('TEACH', { projectId: ctx.activeProjectId, chatId, topic, includePageContext: ctx.includePageContext });
  ctx.setGenerating((prev) => ({ ...prev, [chatId]: false }));

  const { body, quiz, actions } = formatTeachResponse(res);
  appendMessages(ctx, chatId, [{ id: uid(), role: 'assistant', text: body, ...(quiz ? { quiz } : {}), ...(actions ? { actions } : {}) }]);
  void persistChatMessage(chatId, { role: 'assistant', text: body, quiz, actions }, new Date(Date.now() + 1).toISOString());
  if (res.success !== false && res.title) void ctx.loadDocuments(ctx.activeProjectId);
}

async function handleCreateSkillCommand(instruction: string, rawText: string, ctx: UseSendFlowArgs): Promise<void> {
  ctx.setInput('');
  const chatId = ctx.activeChatId;
  appendMessages(ctx, chatId, [{ id: uid(), role: 'user', text: rawText }]);
  ctx.setGenerating((prev) => ({ ...prev, [chatId]: true }));
  const res = await msg('CREATE_SKILL', { projectId: ctx.activeProjectId, chatId, instruction });
  ctx.setGenerating((prev) => ({ ...prev, [chatId]: false }));

  const body = res.success !== false && res.cmd
    ? `**Skill created: \`${res.cmd}\`**\n\n${res.desc}\n\nUse it right away — type \`${res.cmd} <your question>\` in any chat. It's saved under Config → Custom Commands (edit or delete there), and a copy lives in Lore as **Skill: ${res.cmd}**.\n\n<details><summary>What the skill knows</summary>\n\n${res.systemPrompt}\n\n</details>`
    : `Skill creation failed: ${res.error || 'unknown error'}`;
  appendMessages(ctx, chatId, [{ id: uid(), role: 'system', text: body }]);
  if (res.success !== false && res.cmd) void ctx.loadDocuments(ctx.activeProjectId);
}

async function runResearchSlash(
  topic: string,
  cmdLabel: string,
  mode: 'quick' | 'deep',
  sourceMode: 'auto' | 'academic',
  ctx: UseSendFlowArgs
): Promise<void> {
  if (!topic) { ctx.showToast('error', `Please provide a topic after ${cmdLabel}`); return; }
  ctx.setInput('');
  await ctx.startDeepResearchCommand(topic, mode, sourceMode);
}

type SlashDispatchResult = 'handled' | 'not-handled' | { pageQuery: string };

function parseSlashParts(text: string): { cmd: string; arg: string } | null {
  if (!text.startsWith('/')) return null;
  const sp = text.indexOf(' ');
  const cmd = (sp === -1 ? text : text.slice(0, sp)).toLowerCase();
  const arg = sp === -1 ? '' : text.slice(sp + 1).trim();
  return { cmd, arg };
}

async function dispatchBuiltinSlash(text: string, ctx: UseSendFlowArgs): Promise<SlashDispatchResult> {
  const bareArg = text.match(/^\/(page|recall|follow|research|deepresearch|academic)\s*$/i);
  if (bareArg) {
    ctx.showToast('error', ctx.t('commands.usageHint', { usage: BARE_USAGE[bareArg[1].toLowerCase()] }));
    return 'handled';
  }
  const parsed = parseSlashParts(text);
  if (!parsed) return 'not-handled';
  const { cmd, arg } = parsed;

  if (cmd === '/page') {
    if (!arg) { ctx.showToast('error', 'Please provide a question after /page'); return 'handled'; }
    return { pageQuery: arg };
  }

  const handlers: Record<string, () => Promise<void> | void> = {
    '/recall': () => handleRecallCommand(arg, text, ctx),
    '/clear': () => { ctx.setInput(''); void ctx.clearChat(); },
    '/follow': () => handleFollowCommand(arg, ctx),
    '/deepresearch': () => runResearchSlash(arg, '/deepresearch', 'deep', 'auto', ctx),
    '/academic': () => runResearchSlash(arg, '/academic', 'deep', 'academic', ctx),
    '/research': () => runResearchSlash(arg, '/research', 'quick', 'auto', ctx),
    '/flashcard': () => handleFlashcardCommand(arg, text, ctx),
    '/teach': () => handleTeachCommand(arg, text, ctx),
    '/create-skill': () => handleCreateSkillCommand(arg, text, ctx),
    '/analyze': () => {
      ctx.setInput('');
      ctx.sendCommandOverStream(arg || 'Analyze the source documents in this workspace.', '📊 Workspace Analysis', ANALYZE_SYSTEM_PROMPT);
    },
    '/help': () => {
      ctx.setInput('');
      appendMessages(ctx, ctx.activeChatId, [{ id: uid(), role: 'system', text: buildHelpText(ctx.customCommands) }]);
    },
  };
  if (!(cmd in handlers)) return 'not-handled';
  await handlers[cmd]();
  return 'handled';
}

function tryHandlePromptCommand(text: string, ctx: UseSendFlowArgs): boolean {
  const matched = findPromptCommand(text, ctx.customCommands);
  if (!matched) return false;
  if (!matched.query) {
    const history = ctx.messages[ctx.activeChatId] || [];
    if (history.length === 0) {
      ctx.showToast('error', `Please provide a query after ${matched.command.cmd}`);
      return true;
    }
    ctx.setInput('');
    ctx.sendCommandOverStream('the above conversation', matched.command.label!, matched.command.systemPrompt!);
    return true;
  }
  ctx.setInput('');
  ctx.sendCommandOverStream(matched.query, matched.command.label!, matched.command.systemPrompt!);
  return true;
}

async function dispatchChatTurn(messageText: string, forcePageContext: boolean, ctx: UseSendFlowArgs): Promise<void> {
  const currentChatId = ctx.activeChatId;
  const currentProjectId = ctx.activeProjectId;
  ctx.setInput('');
  const imageDataUrl = ctx.pendingImageRef.current || undefined;
  const allowImageOutput = ctx.imageOutputRef.current;
  if (imageDataUrl) ctx.setPendingImage(null);

  if (ctx.researching[currentProjectId]) {
    const queuedId = uid();
    appendMessages(ctx, currentChatId, [{
      id: queuedId,
      role: 'user',
      text: forcePageContext ? `[📄 Current Page] ${messageText}` : messageText,
      queued: true,
      ...(imageDataUrl ? { images: [imageDataUrl] } : {}),
    }]);
    (ctx.queuedRef.current[currentChatId] ||= []).push({
      id: queuedId, text: messageText, forcePageContext, projectId: currentProjectId, imageDataUrl, allowImageOutput,
    });
    return;
  }

  ctx.maybeAutoNameProject(messageText).catch(() => {});
  await ctx.runChatStream(currentChatId, currentProjectId, messageText, forcePageContext, undefined, {
    imageDataUrl, allowImageOutput,
  });
}

export function useSendFlow(args: UseSendFlowArgs) {
  const argsRef = useRef(args);
  argsRef.current = args;

  const send = useCallback(async () => {
    const ctx = argsRef.current;
    const text = ctx.inputRef.current.trim();
    if (!text || ctx.generating[ctx.activeChatId]) return;
    if (await tryHandleDraftPlan(text, ctx)) return;

    const builtin = await dispatchBuiltinSlash(text, ctx);
    if (builtin === 'handled') return;

    const forcePageContext = builtin !== 'not-handled';
    const messageText = forcePageContext ? builtin.pageQuery : text;
    if (!forcePageContext && tryHandlePromptCommand(text, ctx)) return;

    await dispatchChatTurn(messageText, forcePageContext, ctx);
  }, []);

  const runCommand = useCallback((cmd: string) => {
    const ctx = argsRef.current;
    if (ctx.generating[ctx.activeChatId]) return;
    ctx.inputRef.current = cmd;
    ctx.setInput(cmd);
    void send();
  }, [send]);

  return { send, runCommand };
}
