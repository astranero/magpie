import React, { useRef, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import { sanitizeMarkdownUrl } from '../../lib/markdown-safety';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { LocalDocument, ChatMessage, ResearchPlan, ResolvedCitation, QuizQuestion } from '../types';
import { Send, StopCircle, Sparkles, ChevronDown, ChevronUp, Loader2, Microscope, Search, BookOpen, User, Copy, Check, Paperclip, FileText, RotateCcw, Pencil, Globe, Newspaper, Plug, PenLine, ShieldCheck, CheckCircle2, XCircle, Image as ImageIcon } from 'lucide-react';
import { parseResearchActivity, PHASE_ORDER, PHASE_LABEL, type ResearchPhase } from '../../lib/research-activity';
import { diagnoseError } from '../../lib/error-recovery';
import { continueList } from '../../lib/list-continue';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { paletteEntries, SlashCommand } from '../../lib/commands';
import { ErrorBoundary } from './ErrorBoundary';
import { shouldRestoreScroll } from '../../lib/scroll-restore';
import { reasoningTail } from '../../lib/reasoning-stream';
import { FlyingMagpie } from './FlyingMagpie';
import { isImeComposing } from '../../lib/ime';
import { stripInvisibleMathOps } from '../../lib/unicode-text';
import { MagpieEmptyIllustration } from './BrandMark';
import { ModelSelect } from './ModelSelect';
import { CITATION_REGEX, normalizeCitations, stripCitationsForCopy } from '../../lib/citations';

// Hoisted module-level plugin arrays so ReactMarkdown never sees fresh array
// identities on every re-render (avoids needless unified pipeline rebuilds).
const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkMath];
const MARKDOWN_REHYPE_PLUGINS: any[] = [[rehypeKatex, { strict: false, throwOnError: false }]];

/** Fenced code block wrapper with one-click Copy button. */
const CodeBlockPre: React.FC<React.HTMLAttributes<HTMLPreElement>> = ({ children, className, ...props }) => {
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);

  const handleCopyCode = () => {
    const raw = preRef.current?.innerText ?? '';
    if (!raw) return;
    navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };

  return (
    <div className="relative group/code">
      <pre ref={preRef} className={className} {...props}>
        {children}
      </pre>
      <button
        type="button"
        onClick={handleCopyCode}
        aria-label={copied ? 'Code copied' : 'Copy code block'}
        title={copied ? 'Copied!' : 'Copy code'}
        className="absolute top-1.5 right-1.5 inline-flex items-center gap-1 rounded-md border border-border bg-card/95 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100 hover:text-foreground transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copied ? <><Check size={10} className="text-emerald-600 dark:text-emerald-400" /> Copied</> : <><Copy size={10} /> Copy</>}
      </button>
    </div>
  );
};

export interface ChatViewProps {
  messages: ChatMessage[];
  input: string;
  setInput: (val: string) => void;
  send: () => void;
  clearChat: () => void;
  cancelTask: () => void;
  activeChatId: string;
  activeProjectId: string;
  generating: Record<string, boolean>;
  /** Live phase line for the thinking indicator ("Reading the page…"). */
  thinkingStatus?: Record<string, string>;
  /** Live chain of thought from a reasoning model, per chat. Never persisted. */
  reasoning?: Record<string, string>;
  /** Suggested next questions for the last answer, per chat. Never persisted. */
  followUps?: Record<string, string[]>;
  /** Where answers may come from; 'auto' lets the router decide. */
  sourceMode?: 'auto' | 'sources' | 'web' | 'general';
  onSourceModeChange?: (m: 'auto' | 'sources' | 'web' | 'general') => void;
  /** Ask the same question again, replacing this answer. */
  onRegenerate?: (assistantMsgId: string) => void;
  /** Replace an earlier question and re-run from it; later turns are discarded. */
  onEditAndRerun?: (userMsgId: string, newText: string) => void;
  /** Undo a send that's mid-generation: cancel, remove it from chat, and put
   *  its text + image back in the input. */
  onCancelAndEdit?: (userMsgId: string) => void;
  /** Grade a learner's open quiz answer (LLM). Resolves to a verdict + feedback. */
  onGradeAnswer?: (q: QuizQuestion, answer: string) => Promise<{ verdict: 'correct' | 'partial' | 'incorrect'; feedback: string }>;
  /** Open a flashcard deck in the full-panel player. */
  onOpenDeck?: (title: string, cards: import('../types').Flashcard[]) => void;
  /** Run a slash command from an in-message action button (e.g. "Continue"). */
  onRunCommand?: (command: string) => void;
  /** Open the settings/config view — the recovery action for auth/config errors. */
  onOpenSettings?: () => void;
  /** Re-run the last question — the recovery action for a transient failure. */
  onRetryLast?: () => void;
  /** Pull a queued message back out of the queue and into the input. */
  onUnqueue?: (msgId: string) => void;
  /** The image attached to the next send (downscaled data URL), or null. */
  pendingImage?: string | null;
  /** User picked an image file to attach. */
  onAttachImage?: (file: File) => void;
  /** Remove the pending attachment. */
  onClearImage?: () => void;
  /** Whether the model may return images this turn. */
  imageOutput?: boolean;
  onImageOutputChange?: (v: boolean) => void;
  researching: Record<string, boolean>;
  researchLogs: Record<string, string[]>;
  documents: LocalDocument[];
  resolveCitations: (text: string) => Promise<ResolvedCitation[]>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  pageContextEnabled?: boolean;
  pageContextTitle?: string | null;
  onTogglePageContext?: () => void;
  /** Saved scroll position — restored when returning from a cited document. */
  scrollPosRef?: React.MutableRefObject<number | null>;
  /** Callback ref — caller stores a scrollToBottom() fn here for imperative use. */
  scrollToBottomRef?: React.MutableRefObject<(() => void) | null>;
  /** User-defined commands merged into the palette. */
  customCommands?: SlashCommand[];

  /** Whether this tab is currently visible — used to scroll to bottom on tab switch. */
  isActive?: boolean;

  /** True when the configured LLM endpoint is localhost (on-device) vs cloud. */
  llmEndpointLocal?: boolean;

  /** Research plan card actions. */
  onStartPlan?: (msgId: string, plan: ResearchPlan) => void;
  onCancelPlan?: (msgId: string) => void;

  /** Open an external http(s) link as an in-panel preview. */
  onOpenExternalLink?: (url: string) => void;

  customModel?: string;
  modelEntries?: Array<{ provider: 'byok' | 'copilot'; group: string; model: string }>;
  onSelectModel?: (entry: { provider: 'byok' | 'copilot'; model: string }) => void;
  onRefreshModels?: () => Promise<void>;
  customUrl?: string;
  toggleDoc?: (docId: string, enabled: boolean) => void;
  onUploadMarkdown?: () => void;
  onUploadPdf?: () => void;
}

// ─────────────────────────────────────────────
// Research plan card — the plan lives IN the chat.
// Draft plans are refined by simply typing in the chat input.
// ─────────────────────────────────────────────

interface PlanCardProps {
  msgId: string;
  plan: ResearchPlan;
  onStart?: (msgId: string, plan: ResearchPlan) => void;
  onCancel?: (msgId: string) => void;
}

// ─────────────────────────────────────────────
// Field log — the live research view
// ─────────────────────────────────────────────
// A deep run takes minutes and used to show three raw log lines
// ("[WEB] Reading 3/8: https://…"). This reads the same log through
// parseResearchActivity and shows where the run actually is: the four phases
// with the active one lit, a source tally, the batch progress bar, and the
// newest human line. The raw log is one click away for anyone who wants it.

const PHASE_ICON: Record<string, LucideIcon> = {
  WEB: Globe, ACADEMIC: BookOpen, NEWS: Newspaper, MCP: Plug,
  SYNTHESIZING: PenLine, REFS: PenLine,
  EVALUATING: ShieldCheck, FAITHFULNESS: ShieldCheck, FIGURES: ShieldCheck, AUDIT: ShieldCheck,
  PLANNING: Sparkles,
};

const FieldLog: React.FC<{ log: string[]; onStop: () => void }> = ({ log, onStop }) => {
  const [showRaw, setShowRaw] = useState(false);
  const act = useMemo(() => parseResearchActivity(log), [log]);
  const LabelIcon = PHASE_ICON[act.latestLabel] || Loader2;
  const activeIdx = PHASE_ORDER.indexOf(act.phase as ResearchPhase);

  // The raw log is oldest-first; the line you open it to see is the newest, at
  // the bottom. Pin to the bottom on open and on every new line so the latest
  // state shows without scrolling.
  const rawRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showRaw && rawRef.current) rawRef.current.scrollTop = rawRef.current.scrollHeight;
  }, [showRaw, log.length]);

  return (
    <div className="w-full max-w-[95%] rounded-xl ink-panel shadow-card overflow-hidden animate-in fade-in motion-reduce:animate-none">
      <div className="flex items-center gap-2 px-3.5 py-2 border-b border-white/10">
        {/* The magpie flaps here while research runs — the "flying magpie while
            researching". Inked light for the dark panel by the ink-panel rules. */}
        <FlyingMagpie size={20} className="shrink-0" />
        <span className="text-xs font-medium opacity-80 flex-1">Field log — chat stays open</span>
        <button
          type="button"
          onClick={onStop}
          className="text-[11px] font-medium opacity-70 border border-current rounded-md px-1.5 py-0.5 hover:opacity-100 hover:text-red-300 transition-opacity"
          aria-label="Stop research"
        >
          Stop
        </button>
      </div>

      <div className="px-3.5 py-3 space-y-3">
        {/* Phase rail: the four stops, the reached ones lit. */}
        <ol className="flex items-center gap-1" aria-label="Research progress">
          {PHASE_ORDER.map((p, i) => {
            const done = i < activeIdx;
            const active = i === activeIdx;
            return (
              <React.Fragment key={p}>
                {i > 0 && <span className={`h-px flex-1 ${i <= activeIdx ? 'bg-highlight/60' : 'bg-white/15'}`} aria-hidden="true" />}
                <span
                  className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full whitespace-nowrap transition-colors ${
                    active ? 'bg-highlight/20 text-highlight' :
                    done ? 'text-white/70' : 'text-white/35'
                  }`}
                  aria-current={active ? 'step' : undefined}
                >
                  {PHASE_LABEL[p]}
                </span>
              </React.Fragment>
            );
          })}
        </ol>

        {/* Source tally: only once anything has been captured or missed. */}
        {(act.captured > 0 || act.failed > 0) && (
          <div className="flex items-center gap-3 text-[11px] font-mono">
            <span className="flex items-center gap-1 text-emerald-300">
              <CheckCircle2 size={11} aria-hidden="true" /> {act.captured} captured
            </span>
            {act.failed > 0 && (
              <span className="flex items-center gap-1 opacity-45">
                <XCircle size={11} aria-hidden="true" /> {act.failed} skipped
              </span>
            )}
          </div>
        )}

        {/* The batch being read right now, as a bar. */}
        {act.reading && act.reading.total > 0 && (
          <div className="space-y-1">
            <div className="flex justify-between text-[10px] font-mono opacity-60">
              <span>Reading sources</span>
              <span className="tabular-nums">{act.reading.done}/{act.reading.total}</span>
            </div>
            <div className="h-1 rounded-full bg-white/10 overflow-hidden">
              <div
                className="h-full bg-highlight transition-all duration-500"
                style={{ width: `${Math.min(100, (act.reading.done / act.reading.total) * 100)}%` }}
              />
            </div>
          </div>
        )}

        {/* The newest line, with an icon for its phase. */}
        <div className="flex items-start gap-2" aria-live="polite">
          <LabelIcon size={12} className={`mt-0.5 shrink-0 ${LabelIcon === Loader2 ? 'animate-spin motion-reduce:animate-none' : ''} text-highlight/80`} aria-hidden="true" />
          <span className="text-[11px] leading-relaxed text-white/80 break-words">
            {act.latest || 'Warming up…'}
          </span>
        </div>

        {/* Raw log, folded away. */}
        {log.length > 0 && (
          <div className="border-t border-white/10 pt-2">
            <button
              type="button"
              onClick={() => setShowRaw(v => !v)}
              className="flex items-center gap-1 text-[10px] font-mono uppercase tracking-wider opacity-50 hover:opacity-90 transition-opacity"
              aria-expanded={showRaw}
            >
              {showRaw ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
              {log.length} steps
            </button>
            {showRaw && (
              <div ref={rawRef} className="mt-1.5 max-h-40 overflow-y-auto no-scrollbar space-y-0.5">
                {log.map((line, i) => (
                  <div key={i} className="text-[10px] font-mono leading-relaxed opacity-45 break-words">{line}</div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────
// A failed turn, with a way out
// ─────────────────────────────────────────────
// diagnoseError turns the raw error string into a named cause and one
// recovery. A 401 offers "Fix the key" → Settings; a timeout offers "Retry".
// The raw detail is folded away, present but not shouting.

const ErrorRecovery: React.FC<{ raw: string; onSettings?: () => void; onRetry?: () => void }> = ({ raw, onSettings, onRetry }) => {
  const [showDetail, setShowDetail] = useState(false);
  const d = diagnoseError(raw);
  const act =
    d.action === 'settings' ? { run: onSettings, label: d.actionLabel } :
    d.action === 'retry' ? { run: onRetry, label: d.actionLabel } :
    { run: undefined, label: null };

  return (
    <div className="w-full rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2.5 space-y-2">
      <div className="flex items-start gap-2">
        <XCircle size={14} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />
        <span className="text-xs text-foreground/90 leading-snug">{d.title}</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        {act.run && act.label && (
          <Button size="sm" className="h-7 text-xs rounded-md" onClick={act.run}>{act.label}</Button>
        )}
        {/* Retry is always offered as a secondary, since even a config error
            can be transient once the config is fixed elsewhere. */}
        {d.action !== 'retry' && onRetry && (
          <Button size="sm" variant="ghost" className="h-7 text-xs rounded-md text-muted-foreground" onClick={onRetry}>Retry</Button>
        )}
        {d.detail && d.detail !== d.title && (
          <button
            type="button"
            onClick={() => setShowDetail(v => !v)}
            className="ml-auto text-[10px] font-mono uppercase tracking-wider text-muted-foreground/70 hover:text-muted-foreground"
            aria-expanded={showDetail}
          >
            {showDetail ? 'Hide' : 'Details'}
          </button>
        )}
      </div>
      {showDetail && d.detail && (
        <div className="text-[10px] font-mono text-muted-foreground/80 leading-relaxed break-words border-t border-red-500/20 pt-2">
          {d.detail}
        </div>
      )}
    </div>
  );
};

const PlanCard: React.FC<PlanCardProps> = ({ msgId, plan, onStart, onCancel }) => {
  const isAcademic = plan.sourceMode === 'academic';
  const Icon = isAcademic ? BookOpen : plan.mode === 'deep' ? Microscope : Search;
  const modeName = isAcademic ? 'Academic Research' : plan.mode === 'deep' ? 'Deep Research' : 'Research';
  const actionName = isAcademic ? 'academic research' : plan.mode === 'deep' ? 'deep research' : 'research';
  const isPending = plan.status === 'draft' || plan.status === 'refining';
  const isBusy = plan.status === 'loading' || plan.status === 'refining';
  const directives = plan.subQuestions ?? [];

  return (
    <div className={`w-full rounded-xl border bg-card shadow-card overflow-hidden transition-opacity animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none ${
      plan.status === 'cancelled' ? 'border-border opacity-55' : 'border-border'
    }`}>
      {/* Card header: quiet label + status pill */}
      <div className="card-rule-thin flex items-center gap-2 px-3.5 pt-2.5 pb-2 bg-card">
        <Icon size={13} className="text-primary shrink-0" aria-hidden="true" />
        <span className="text-xs font-medium text-muted-foreground flex-1">
          {modeName} · Plan
        </span>
        <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
          plan.status === 'started' ? 'bg-primary/10 text-primary' :
          plan.status === 'cancelled' ? 'bg-muted text-muted-foreground' :
          plan.status === 'failed' ? 'bg-red-500/15 text-red-600 dark:text-red-400' :
          isBusy ? 'bg-primary/10 text-primary animate-pulse motion-reduce:animate-none' :
          'bg-highlight/15 text-amber-700 dark:text-highlight'
        }`}>
          {plan.status === 'started' ? 'Running' :
           plan.status === 'cancelled' ? 'Cancelled' :
           plan.status === 'failed' ? 'Failed' :
           plan.status === 'loading' ? 'Planning…' :
           plan.status === 'refining' ? 'Revising…' : 'Draft'}
        </span>
      </div>

      <div className="px-3.5 py-3 space-y-3">
        {plan.status === 'loading' ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground py-2">
            <Sparkles size={12} className="animate-pulse motion-reduce:animate-none text-primary" aria-hidden="true" />
            Resolving topic &amp; drafting the research plan…
          </div>
        ) : (
          <>
            <div>
              {/* The topic is content, not metadata — it gets the display voice */}
              <div className="font-display text-[17px] leading-snug text-foreground">{plan.effectiveTopic}</div>
              {plan.effectiveTopic !== plan.topic && (
                <div className="text-[10px] text-muted-foreground mt-1 font-mono">from: "{plan.topic}"</div>
              )}
            </div>

            {/* Pipeline spec line: what the run will do + what it costs */}
            <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              {[`Gather${(plan.stages ?? 1) > 1 ? ` ×${plan.stages}` : ''}`, 'Analyze', 'Report'].map((phase, i) => (
                <React.Fragment key={phase}>
                  {i > 0 && <span className="text-border" aria-hidden="true">—</span>}
                  <span className="rounded-full bg-muted px-2 py-0.5 font-medium text-foreground/75">{phase}</span>
                </React.Fragment>
              ))}
              {plan.estMinutes && (
                <span className="ml-auto">~{plan.estMinutes} min</span>
              )}
            </div>

            {/* Directive ledger: numbered stops on the expedition, connected
                by a rail — each row is one thing the agent will go find out. */}
            {directives.length > 0 && (
              <ol className="relative">
                {directives.map((q, i) => (
                  <li key={i} className="relative flex gap-3 pb-2.5 last:pb-0 group">
                    {/* rail segment */}
                    {i < directives.length - 1 && (
                      <span className="absolute left-[9px] top-5 bottom-0 w-px bg-border" aria-hidden="true" />
                    )}
                    <span className="relative z-10 mt-0.5 w-[19px] h-[19px] shrink-0 rounded-full border border-primary/40 bg-card text-primary
                                     flex items-center justify-center text-[9px] font-mono font-bold tabular-nums
                                     group-hover:bg-primary group-hover:text-primary-foreground transition-colors">
                      {i + 1}
                    </span>
                    <span className="text-xs text-foreground/90 leading-relaxed pt-0.5">{q}</span>
                  </li>
                ))}
              </ol>
            )}

            {(plan.status === 'failed' || plan.status === 'cancelled') && (
              <div className="border-t border-border/60 pt-2.5 space-y-2">
                <div className="text-[11px] text-red-600 dark:text-red-400 leading-snug break-words">
                  {plan.status === 'cancelled' ? 'This run was stopped before it produced a report.' : `Research failed${plan.error ? `: ${plan.error}` : ''}. Nothing was saved — retry to run the same plan again.`}
                </div>
                <div className="flex gap-2">
                  <Button
                    className="flex-1 h-8 text-xs font-semibold rounded-lg"
                    onClick={() => onStart?.(msgId, plan)}
                  >
                    Retry {actionName}
                  </Button>
                  <Button
                    variant="ghost"
                    className="h-8 text-xs font-medium rounded-lg text-muted-foreground hover:text-foreground"
                    onClick={() => onCancel?.(msgId)}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            )}

            {isPending && (
              <>
                <div className="text-[11px] text-muted-foreground border-t border-border/60 pt-2.5 leading-snug">
                  Type below to change the plan — "drop question 2", "focus on X instead" — or start it.
                </div>
                <div className="flex gap-2">
                  <Button
                    className="flex-1 h-8 text-xs font-semibold rounded-lg"
                    disabled={isBusy}
                    onClick={() => onStart?.(msgId, plan)}
                  >
                    {`Start ${actionName}`}
                  </Button>
                  <Button
                    variant="ghost"
                    className="h-8 text-xs font-medium rounded-lg text-muted-foreground hover:text-foreground"
                    disabled={isBusy}
                    onClick={() => onCancel?.(msgId)}
                  >
                    Cancel
                  </Button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────
// Collapsible long message wrapper
// ─────────────────────────────────────────────

const COLLAPSE_WORD_THRESHOLD = 150;

interface CollapsibleMessageProps {
  text: string;
  streaming?: boolean;
  /** Render open by default (still collapsible) — used for /teach lessons, which
   *  are meant to be read in full, not clamped behind a "show more". */
  defaultExpanded?: boolean;
  children: React.ReactNode;
}

const CollapsibleMessage: React.FC<CollapsibleMessageProps> = ({ text, streaming, defaultExpanded, children }) => {
  const wordCount = useMemo(() => text.split(/\s+/).filter(Boolean).length, [text]);
  const isLong = wordCount > COLLAPSE_WORD_THRESHOLD;
  const [expanded, setExpanded] = useState(!!defaultExpanded);

  if (!isLong || streaming) return <>{children}</>;

  return (
    <div className="relative">
      {/* Content — clamped when collapsed */}
      <div className={expanded ? undefined : 'max-h-64 overflow-hidden'}>
        {children}
      </div>

      {/* Collapsed: clickable gradient that expands on click */}
      {!expanded && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          aria-label="Expand message"
          className="absolute bottom-0 left-0 right-0 h-16 flex items-end justify-center pb-1
                     bg-gradient-to-t from-card to-transparent
                     hover:from-card/90 transition-colors cursor-pointer w-full"
        >
          <span className="flex items-center gap-1 rounded-full bg-card border border-border
                           px-2.5 py-0.5 text-[11px] font-medium
                           text-muted-foreground shadow-sm">
            <ChevronDown size={10} />
            {wordCount} words
          </span>
        </button>
      )}

      {/* Expanded: collapse button at bottom */}
      {expanded && (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          aria-label="Collapse message"
          className="mt-2 flex items-center gap-1 rounded-full border border-border
                     px-2.5 py-0.5 text-[11px] font-medium
                     text-muted-foreground hover:text-foreground hover:border-primary/50 transition-colors"
        >
          <ChevronUp size={10} />
          Collapse
        </button>
      )}
    </div>
  );
};

// ─────────────────────────────────────────────
// Message body — markdown + numbered citation chips
// ─────────────────────────────────────────────

interface MessageBodyProps {
  text: string;
  compact?: boolean;
  streaming?: boolean;
  /** Render markdown even mid-stream (research report). */
  renderLive?: boolean;
  resolveCitations: (text: string) => Promise<ResolvedCitation[]>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  onOpenExternalLink?: (url: string) => void;
  sources?: Array<{ docId: string; docTitle: string; url?: string }>;
}

// A single anchor, no surrounding brackets (used to normalize grouped citations)
// normalizeCitations is imported from ../../lib/citations (code-block safe,
// preserves ordinary prose numbers, and unit-tested in citations.test.ts).

/**
 * Many LLMs emit LaTeX with \( \) / \[ \] delimiters (the "classic" TeX
 * style) instead of the $ / $$ that remark-math expects out of the box.
 * Convert both so either style renders. Code spans/fences are left alone
 * so backslashes inside code blocks aren't mangled.
 */
function normalizeLatexDelimiters(text: string): string {
  const codeSpanOrFence = /(```[\s\S]*?```|`[^`]*`)/g;
  const parts = text.split(codeSpanOrFence);
  for (let i = 0; i < parts.length; i++) {
    // Odd indices are the captured code spans/fences from the split — skip them
    if (i % 2 === 1) continue;
    parts[i] = parts[i]
      .replace(/(\\)?\\\[([\s\S]*?)\\\]/g, (full, escape, inner) => {
        if (escape) return full; // It was an escaped bracket, so leave it alone
        const safeInner = inner.replace(/€/g, '\\text{EUR}').replace(/£/g, '\\text{GBP}').replace(/¥/g, '\\text{JPY}');
        return `$$${safeInner}$$`;
      })
      .replace(/(\\)?\\\(([\s\S]*?)\\\)/g, (full, escape, inner) => {
        if (escape) return full; // It was an escaped parenthesis, so leave it alone
        const safeInner = inner.replace(/€/g, '\\text{EUR}').replace(/£/g, '\\text{GBP}').replace(/¥/g, '\\text{JPY}');
        return `$${safeInner}$`;
      })
      // Currency guard: LLM answers full of "$20 … $750 … $4,000" made remark-math
      // pair the dollar signs into (garbled) inline math. A `$` immediately before
      // a digit is currency, never a TeX opener — escape it so KaTeX ignores it.
      // Skip when preceded by `\` (already escaped) or `$` (display-math `$$…$$`).
      .replace(/(?<![\\$])\$(?=\d)/g, '\\$')
      // KaTeX font metrics guard: KaTeX JS throws an unhandled error "No character metrics for '€'"
      // for non-ASCII currency symbols inside math blocks. Replace them safely so KaTeX never crashes.
      .replace(/(\$\$[\s\S]*?\$\$|\$[^$\n]+\$)/g, (mathBlock) => {
        return mathBlock
          .replace(/€/g, '\\text{EUR}')
          .replace(/£/g, '\\text{GBP}')
          .replace(/¥/g, '\\text{JPY}')
          .replace(/₹/g, '\\text{INR}');
      });
  }
  return parts.join('');
}

const MessageBody: React.FC<MessageBodyProps> = React.memo(({ text: rawText, compact, streaming, renderLive, resolveCitations, onOpenDocument, onOpenExternalLink, sources }) => {
  const [citations, setCitations] = useState<Map<string, ResolvedCitation>>(new Map());
  // The raw-markdown plaintext fast-path is for fast token-by-token chat. The
  // research report streams as coalesced chunks and should arrive FORMATTED, so
  // renderLive opts it into full markdown mid-stream.
  const fastPath = !!streaming && !renderLive;

  // HOOK-ORDER RULE: every hook below runs on EVERY render, streaming or not.
  // A message flips streaming:true→false when it finalizes; if a hook sat
  // behind that branch the hook count would change mid-life → React #310
  // ("rendered more hooks than during the previous render") → white panel.
  // So the streaming FAST-PATH lives INSIDE each hook (skip the regex work),
  // and the `streaming` branch gates only the returned JSX — never a hook.

  // F2: on the plaintext fast-path, skip the O(N) regex/markdown passes — they
  // re-run on every delta. Pass rawText straight through; parse once it settles.
  const text = useMemo(
    () => fastPath ? rawText : normalizeLatexDelimiters(normalizeCitations(stripInvisibleMathOps(rawText))),
    [rawText, fastPath]
  );

  // Number the anchors in order of first appearance (skipped on the fast-path).
  const anchorOrder = useMemo(() => {
    if (fastPath) return [] as string[];
    const order: string[] = [];
    const regex = new RegExp(CITATION_REGEX.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      if (!order.includes(m[1])) order.push(m[1]);
    }
    // Anchors already wrapped in #cite links (research reports are saved
    // pre-linkified by linkifyReportCitations) — pick those up too.
    const linked = /\(#cite:([a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?)\)/gi;
    while ((m = linked.exec(text)) !== null) {
      if (!order.includes(m[1])) order.push(m[1]);
    }
    return order;
  }, [text, fastPath]);

  useEffect(() => {
    let alive = true;
    if (anchorOrder.length === 0) return undefined;  // also the streaming case
    // Debounced — resolve once the message settles, not per token.
    const timer = setTimeout(() => {
      // #cite-carried anchors aren't raw markers; append them so the resolver
      // (which scans only [anchor] text) sees every anchor on screen.
      const resolveText = text + '\n' + anchorOrder.map(a => `[${a}]`).join(' ');
      resolveCitations(resolveText).then(list => {
        if (!alive) return;
        setCitations(new Map(list.map(c => [c.anchorId, c])));
      }).catch(() => {});
    }, 300);
    return () => { alive = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, anchorOrder.length]);

  // A11y: announce the FINISHED reply once, politely — never the token stream.
  // Streaming DOM mutations, if inside a live region, make screen readers
  // "chatter" fragmented tokens (a documented AI-chat failure mode). We keep the
  // live stream out of any live region and surface the whole coherent reply here
  // only when it settles (streaming true→false), so SR users get one clean read.
  const wasStreamingRef = useRef(false);
  const [announce, setAnnounce] = useState('');
  useEffect(() => {
    if (wasStreamingRef.current && !streaming) setAnnounce(rawText);
    wasStreamingRef.current = !!streaming;
  }, [streaming, rawText]);

  // Plaintext fast-path render — AFTER all hooks, so hook order stays stable.
  // (renderLive messages fall through to the markdown renderer below.)
  if (fastPath) {
    return (
      <div>
        {/* aria-live=off: the growing token stream must NOT be announced live. */}
        <div dir="auto" aria-live="off" className={`whitespace-pre-wrap break-words font-sans ${compact ? 'text-xs' : 'text-sm'} text-foreground`}>
          {rawText}
          <span className="inline-block w-2 h-4 ml-0.5 align-middle bg-primary/60 animate-pulse motion-reduce:animate-none" aria-hidden="true" />
        </div>
        <span className="sr-only" aria-live="polite">{announce}</span>
      </div>
    );
  }

  // Replace [anchor] markers with markdown links our renderer turns into chips
  const processed = text.replace(
    new RegExp(CITATION_REGEX.source, 'g'),
    (_full, anchor) => `[${anchorOrder.indexOf(anchor) + 1}](#cite:${anchor})`
  );

  return (
    <div>
      {/* Announced once when the reply settles (populated by the effect above). */}
      <span className="sr-only" aria-live="polite">{announce}</span>
      <div dir="auto" className={`prose prose-sm dark:prose-invert max-w-none leading-relaxed prose-p:text-foreground prose-li:text-foreground prose-headings:text-foreground prose-strong:text-foreground prose-strong:font-semibold prose-img:rounded-md prose-headings-display prose-a:text-primary prose-a:font-medium prose-code:text-foreground prose-pre:bg-muted/80 prose-pre:text-foreground prose-pre:rounded-md prose-pre:border prose-pre:border-border prose-p:my-2 prose-headings:mt-4 prose-headings:mb-1.5 prose-h2:text-[13px] prose-h3:text-xs prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-ul:pl-4 prose-ol:pl-4 marker:text-muted-foreground prose-hr:my-3 prose-hr:border-border prose-table:my-2 prose-th:px-2 prose-th:py-1 prose-th:text-foreground prose-td:px-2 prose-td:py-1 prose-td:border-border prose-th:border-border first:prose-headings:mt-0 ${compact ? 'text-xs' : ''}`}>
        <ReactMarkdown
          remarkPlugins={MARKDOWN_REMARK_PLUGINS}
          rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
          urlTransform={sanitizeMarkdownUrl}
          components={{
            pre: CodeBlockPre,
            a: ({ href, children, ...props }) => {
              if (href?.startsWith('#cite:')) {
                const anchor = href.slice(6);
                const cite = citations.get(anchor);
                return (
                  // button instead of span: keyboard-focusable, announced as interactive by screen readers
                  <button
                    type="button"
                    className="inline-flex items-center justify-center px-1.5 mx-0.5 text-[10px] font-mono font-bold rounded bg-primary/10 text-primary border border-primary/30 cursor-pointer hover:bg-primary/20 transition-colors no-underline align-super focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
                    aria-label={cite ? `Citation ${String(children)}: ${cite.docTitle}${cite.sectionPath ? ` — ${cite.sectionPath}` : ''}` : `Source: ${anchor}`}
                    title={cite ? `${cite.docTitle}${cite.sectionPath ? ` — ${cite.sectionPath}` : ''}\n\nClick to view source` : `Source: ${anchor}`}
                    onClick={() => {
                      if (cite?.docId) onOpenDocument?.(cite.docId, anchor);
                      else if (cite?.docUrl) onOpenExternalLink?.(cite.docUrl);
                    }}
                  >
                    {children}
                  </button>
                );
              }
              // External links open INSIDE the panel (preview + capture);
              // Cmd/Ctrl-click keeps the browser-tab escape hatch.
              if (href && /^https?:\/\//i.test(href) && onOpenExternalLink) {
                return (
                  <a
                    href={href}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey) return;
                      e.preventDefault();
                      onOpenExternalLink(href);
                    }}
                    title={`${href}\n\nClick: open in current tab · Cmd/Ctrl-click: new tab · /follow for in-panel preview`}
                    {...props}
                  >
                    {children}
                  </a>
                );
              }
              return <a href={href} target="_blank" rel="noreferrer" {...props}>{children}</a>;
            }
          }}
        >
          {processed}
        </ReactMarkdown>
      </div>

      {/* Sources footer — grouped by document */}
      {anchorOrder.length > 0 && citations.size > 0 && (() => {
        // Group citations by docId, preserving order
        const groups: { docId: string; docTitle: string; entries: { idx: number; anchor: string; cite: ResolvedCitation }[] }[] = [];
        const groupMap = new Map<string, number>();
        anchorOrder.forEach((anchor, idx) => {
          const cite = citations.get(anchor);
          if (!cite) return;
          const existing = groupMap.get(cite.docId);
          if (existing !== undefined) {
            groups[existing].entries.push({ idx, anchor, cite });
          } else {
            groupMap.set(cite.docId, groups.length);
            groups.push({ docId: cite.docId, docTitle: cite.docTitle, entries: [{ idx, anchor, cite }] });
          }
        });

        return (
          <div className="mt-3 pt-2 border-t border-border/60">
            {/* Sources section label — text-xs floor for legibility */}
            <div className="text-xs font-medium text-muted-foreground mb-1.5">Sources</div>
            {/* One clean line per source: its citation number(s) + title link.
                (Per-chunk excerpt previews were noisy on long research reports.) */}
            <ol className="space-y-1 list-none p-0 m-0">
              {groups.map(group => {
                const nums = group.entries.map(e => e.idx + 1);
                const firstAnchor = group.entries[0].anchor;
                return (
                  <li key={group.docId} className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
                    <span className="font-semibold text-primary shrink-0 tabular-nums">
                      {nums.map(n => `[${n}]`).join('')}
                    </span>
                    <button
                      onClick={() => group.docId && onOpenDocument?.(group.docId, firstAnchor)}
                      className="text-left cursor-pointer bg-transparent border-none p-0 hover:text-primary hover:underline transition-colors leading-snug truncate max-w-[300px]"
                      title="Click to view source"
                    >
                      {group.docTitle}
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        );
      })()}

      {/* Fallback Sources footer when LLM emitted no anchor tags */}
      {(!anchorOrder.length || citations.size === 0) && sources && sources.length > 0 && (
        <div className="mt-3 pt-2 border-t border-border/60">
          <div className="text-xs font-medium text-muted-foreground mb-1.5">Sources</div>
          <ol className="space-y-1 list-none p-0 m-0">
            {sources.map((src, idx) => (
              <li key={src.docId || idx} className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
                <span className="font-semibold text-primary shrink-0 tabular-nums">
                  [{idx + 1}]
                </span>
                <button
                  onClick={() => src.docId && onOpenDocument?.(src.docId)}
                  className="text-left cursor-pointer bg-transparent border-none p-0 hover:text-primary hover:underline transition-colors leading-snug truncate max-w-[300px]"
                  title="Click to view source"
                >
                  {src.docTitle}
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}, (prev, next) =>
  prev.text === next.text &&
  prev.compact === next.compact &&
  // MUST compare streaming/renderLive: when a message finalizes (streaming
  // true→false) its text is often UNCHANGED (the last delta already delivered
  // the full answer; DONE adds nothing). Omitting these left the memo thinking
  // props were equal, so MessageBody never re-rendered off the plaintext
  // fast-path — the blinking caret and raw *markdown* stuck forever (worst on
  // general-knowledge answers, which have no citations to change the text).
  prev.streaming === next.streaming &&
  prev.renderLive === next.renderLive);

// ─────────────────────────────────────────────
/**
 * Inline editor for a user message.
 *
 * Editing an earlier question invalidates every answer that followed it, so the
 * save is a two-step confirm naming the count — the same pattern the workspace
 * delete uses. Deletion is permanent and chat history syncs to Drive, so this
 * is not a place for a silent destructive default.
 */
const MessageEditor: React.FC<{
  initial: string;
  discards: number;
  onCancel: () => void;
  onSave: (text: string) => void;
}> = ({ initial, discards, onCancel, onSave }) => {
  const [text, setText] = useState(initial);
  const [armed, setArmed] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);

  const changed = text.trim() !== initial.trim() && !!text.trim();
  // Nothing after this message → nothing to lose → no confirm step.
  const needsConfirm = discards > 0;
  const submit = () => {
    if (!changed) { onCancel(); return; }
    if (needsConfirm && !armed) { setArmed(true); return; }
    onSave(text);
  };

  return (
    <div className="w-full">
      <textarea
        ref={ref}
        value={text}
        onChange={e => { setText(e.target.value); setArmed(false); }}
        dir="auto"
        onKeyDown={e => {
          if (isImeComposing(e)) return;  // IME candidate confirm
          if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
        }}
        rows={Math.min(8, text.split('\n').length + 1)}
        className="w-full resize-y rounded-md border border-primary/40 bg-background px-2 py-1.5 text-sm leading-relaxed focus:outline-none focus:ring-2 focus:ring-ring"
        aria-label="Edit message"
      />
      <div className="flex items-center gap-2 mt-1.5">
        <button
          type="button"
          onClick={submit}
          disabled={!changed}
          className={`text-[11px] font-medium px-2 py-1 rounded-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
            armed ? 'bg-destructive text-destructive-foreground' : 'bg-primary text-primary-foreground hover:bg-primary/90'
          }`}
        >
          {armed ? `Discard ${discards} and re-run?` : 'Save & re-run'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="text-[11px] font-medium px-2 py-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
        >
          Cancel
        </button>
        {needsConfirm && !armed && (
          <span className="text-[10px] text-muted-foreground">
            replaces the {discards} message{discards === 1 ? '' : 's'} below
          </span>
        )}
      </div>
    </div>
  );
};

/**
 * Live "the model is working" indicator.
 *
 * Replaces a static `Thinking…` that sat there unchanged for the whole wait. On
 * a reasoning model (DeepSeek-R1 and friends) that wait is 30-120s before the
 * first answer token, which read as a hang — there was no way to tell a thinking
 * model from a dead one.
 *
 * Three signals, in order of usefulness:
 *   • the real phase, which the worker already reports ("Reading the page…",
 *     "Understanding the question…", "Writing the answer…")
 *   • elapsed seconds, so a long wait is visibly progressing
 *   • the tail of the chain of thought, once one is streaming — expandable to
 *     read the whole trace
 */
const ThinkingIndicator: React.FC<{ phase?: string; reasoning: string }> = ({ phase, reasoning }) => {
  const [elapsed, setElapsed] = useState(0);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const started = Date.now();
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(t);
  }, []);

  const tail = reasoning ? reasoningTail(reasoning) : '';
  const label = phase || (reasoning ? 'Thinking it through…' : 'Thinking…');

  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] min-w-0 rounded-lg rounded-bl-sm border bg-card border-border text-card-foreground text-sm shadow-card overflow-hidden">
        <div className="px-4 py-3">
        <div className="flex items-center gap-2">
          {/* The little magpie, flapping on the left while it thinks. */}
          <FlyingMagpie size={22} className="-ml-0.5" />
          {/* Only the phase is announced. The timer ticks every second and the
              reasoning tail changes constantly — in a live region either would
              make a screen reader chatter continuously. */}
          <span className="text-xs text-muted-foreground font-medium" aria-live="polite">{label}</span>
          {elapsed >= 3 && (
            <span className="text-[10px] font-mono text-muted-foreground/70 tabular-nums" aria-hidden="true">
              {elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`}
            </span>
          )}
        </div>

        {tail && (
          <div className="mt-2 pt-2 border-t border-border/60">
            <button
              type="button"
              onClick={() => setOpen(o => !o)}
              className="flex items-center gap-1 text-[10px] font-mono uppercase tracking-wider text-muted-foreground hover:text-foreground transition-colors"
              aria-expanded={open}
            >
              {open ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
              Reasoning
            </button>
            {open ? (
              <div className="mt-1.5 max-h-40 overflow-y-auto no-scrollbar text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
                {reasoning}
              </div>
            ) : (
              <div className="mt-1 text-[11px] leading-snug text-muted-foreground/80 line-clamp-2 break-words" aria-hidden="true">
                {tail}
              </div>
            )}
          </div>
        )}
        </div>
      </div>
    </div>
  );
};

// Copy Message Button Component
// ─────────────────────────────────────────────
// Regenerate discards the current answer, so it confirms first (two-step arm,
// like the workspace-delete and edit flows). Bordered chip to match Copy — the
// old bare text button was easy to miss and easy to fat-finger.
const RegenerateButton: React.FC<{ onConfirm: () => void; disabled?: boolean }> = ({ onConfirm, disabled }) => {
  const [armed, setArmed] = useState(false);
  // Auto-disarm so a stray first click doesn't leave it primed indefinitely.
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3500);
    return () => clearTimeout(t);
  }, [armed]);

  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}
      onBlur={() => setArmed(false)}
      className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
        armed
          ? 'bg-amber-500/15 border-amber-500/40 text-amber-700 dark:text-highlight'
          : 'bg-muted/50 border-border/50 text-muted-foreground hover:text-foreground'
      }`}
      title={armed ? 'Click again to replace this answer' : 'Ask again and replace this answer'}
      aria-label={armed ? 'Confirm regenerate — replaces this answer' : 'Regenerate answer'}
    >
      <RotateCcw size={10} />
      <span>{armed ? 'Replace answer?' : 'Regenerate'}</span>
    </button>
  );
};

const CopyButton: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(stripCitationsForCopy(text));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error(e);
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground transition-colors px-1.5 py-0.5 rounded bg-muted/50 border border-border/50 shadow-sm"
      title="Copy message text"
    >
      {copied ? (
        <>
          <Check size={10} className="text-emerald-700 dark:text-emerald-400" />
          <span className="text-emerald-700 dark:text-emerald-400 font-medium">Copied</span>
        </>
      ) : (
        <>
          <Copy size={10} />
          <span>Copy</span>
        </>
      )}
    </button>
  );
};

// ─────────────────────────────────────────────
// Format Model Name Helper
// ─────────────────────────────────────────────
function formatModelName(model: string): string {
  if (!model) return '';
  let name = model.split('/').pop() || model;
  name = name.replace(/:beta|:free|-instruct|-exp|-preview/gi, '');
  name = name.replace(/-/g, ' ');
  return name.split(' ').map(word => {
    if (/^gpt/i.test(word)) return word.toUpperCase();
    if (/^gemini/i.test(word)) return 'Gemini';
    if (/^claude/i.test(word)) return 'Claude';
    if (/^llama/i.test(word)) return 'Llama';
    if (/^mixtral/i.test(word)) return 'Mixtral';
    if (/^mistral/i.test(word)) return 'Mistral';
    return word.charAt(0).toUpperCase() + word.slice(1);
  }).join(' ');
}

/** ModelSelect footer slot: refreshes the active provider's catalog in place. */
const ModelRefreshFooter: React.FC<{ onRefresh?: () => Promise<void> }> = ({ onRefresh }) => {
  const [fetching, setFetching] = useState(false);
  if (!onRefresh) return null;
  const run = async () => {
    setFetching(true);
    try { await onRefresh(); } catch (e) { console.error(e); } finally { setFetching(false); }
  };
  return (
    <div className="border-t border-border/60 pt-1.5 mt-0.5 px-1.5 pb-1.5">
      <button
        type="button"
        onClick={run}
        disabled={fetching}
        className="w-full h-7 text-xs font-medium text-primary hover:bg-primary/5 border border-primary/20 rounded-lg transition-colors flex items-center justify-center gap-1.5"
      >
        {fetching ? <><Loader2 size={11} className="animate-spin" /> Fetching…</> : <><Sparkles size={11} /> Refresh Models</>}
      </button>
    </div>
  );
};


// ─────────────────────────────────────────────
// Add Context Dropdown Button (+ Button)
// ─────────────────────────────────────────────
const AddContextButton: React.FC<{
  onUploadMarkdown: () => void;
  onUploadPdf: () => void;
  onAttachImage?: (file: File) => void;
}> = ({ onUploadMarkdown, onUploadPdf, onAttachImage }) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleOutsideClick);
    }
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isOpen]);

  return (
    <div ref={containerRef} className="relative shrink-0 self-center pl-2">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="h-8 w-8 flex items-center justify-center rounded-lg border border-border hover:bg-accent text-muted-foreground hover:text-foreground transition-all duration-200 shadow-sm focus:outline-none"
        title="Add files"
        aria-label="Add files"
      >
        <Paperclip size={14} className={`transition-transform duration-200 ${isOpen ? 'rotate-45 text-primary' : ''}`} />
      </button>

      {isOpen && (
        <div className="absolute bottom-full left-0 mb-1.5 w-64 rounded-xl border border-border bg-popover text-popover-foreground shadow-card p-1.5 z-[100] flex flex-col gap-1 animate-in fade-in slide-in-from-bottom-2">
          <button
            type="button"
            onClick={() => {
              if (onUploadPdf) onUploadPdf();
              setIsOpen(false);
            }}
            className="w-full text-left p-2 rounded-lg hover:bg-accent text-foreground flex items-start gap-3 transition-colors group"
          >
            <div className="h-8 w-8 rounded-lg bg-red-500/10 text-red-500 flex items-center justify-center shrink-0 group-hover:bg-red-500/20 transition-colors">
              <FileText size={16} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold">Upload PDF Document</div>
              <div className="text-[10px] text-muted-foreground mt-0.5 leading-normal">Import academic papers, reports, or articles.</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              if (onUploadMarkdown) onUploadMarkdown();
              setIsOpen(false);
            }}
            className="w-full text-left p-2 rounded-lg hover:bg-accent text-foreground flex items-start gap-3 transition-colors group"
          >
            <div className="h-8 w-8 rounded-lg bg-indigo-500/10 text-indigo-500 flex items-center justify-center shrink-0 group-hover:bg-indigo-500/20 transition-colors">
              <FileText size={16} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold">Upload Markdown</div>
              <div className="text-[10px] text-muted-foreground mt-0.5 leading-normal">Import structured notes, outlines, or text.</div>
            </div>
          </button>

          {onAttachImage && (
            <button
              type="button"
              onClick={() => { imageInputRef.current?.click(); }}
              className="w-full text-left p-2 rounded-lg hover:bg-accent text-foreground flex items-start gap-3 transition-colors group"
            >
              <div className="h-8 w-8 rounded-lg bg-emerald-500/10 text-emerald-600 flex items-center justify-center shrink-0 group-hover:bg-emerald-500/20 transition-colors">
                <ImageIcon size={16} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="text-xs font-semibold">Attach image</div>
                <div className="text-[10px] text-muted-foreground mt-0.5 leading-normal">Send with your message. Needs a vision model.</div>
              </div>
            </button>
          )}
        </div>
      )}

      {onAttachImage && (
        <input
          ref={imageInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={e => {
            const file = e.target.files?.[0];
            if (file) onAttachImage(file);
            e.target.value = '';       // allow re-picking the same file
            setIsOpen(false);
          }}
        />
      )}
    </div>
  );
};

// ─────────────────────────────────────────────
// Quiz card — interactive retrieval practice under a /teach lesson
// ─────────────────────────────────────────────
// MCQ is checked locally (instant, free); an open question sends the typed
// answer to the LLM to grade, with a "Reveal answer" escape hatch. State is
// local to the card (the quiz is never persisted, like the research plan).
const QuizCard: React.FC<{
  quiz: QuizQuestion[];
  onGrade: (q: QuizQuestion, answer: string) => Promise<{ verdict: 'correct' | 'partial' | 'incorrect'; feedback: string }>;
}> = ({ quiz, onGrade }) => {
  const [state, setState] = useState<QuizQuestion[]>(() => quiz.map(q => ({ ...q })));
  const patch = (i: number, upd: Partial<QuizQuestion>) =>
    setState(prev => prev.map((q, j) => (j === i ? { ...q, ...upd } : q)));

  const answered = state.filter(q => q.uiVerdict).length;

  const submitMcq = (i: number) => {
    const q = state[i];
    const chosen = Number(q.uiAnswer);
    if (!Number.isInteger(chosen)) return;
    patch(i, { uiVerdict: chosen === q.answerIndex ? 'correct' : 'incorrect' });
  };
  const submitOpen = async (i: number) => {
    const q = state[i];
    if (!q.uiAnswer?.trim() || q.uiGrading) return;
    patch(i, { uiGrading: true });
    try {
      const g = await onGrade(q, q.uiAnswer.trim());
      patch(i, { uiGrading: false, uiVerdict: g.verdict, uiFeedback: g.feedback });
    } catch {
      patch(i, { uiGrading: false, uiFeedback: "Couldn't grade that — check your model connection.", uiVerdict: 'partial' });
    }
  };

  const verdictTone = (v?: string) =>
    v === 'correct' ? 'text-emerald-700 dark:text-emerald-400'
      : v === 'incorrect' ? 'text-red-600 dark:text-red-400'
        : 'text-amber-700 dark:text-amber-300';

  return (
    <div className="mt-3 rounded-xl border border-border bg-card/60 p-3">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[11px] font-semibold text-foreground">Check yourself</span>
        <span className="text-[10px] text-muted-foreground">{answered}/{state.length} answered</span>
      </div>
      <ol className="space-y-3">
        {state.map((q, i) => {
          const done = !!q.uiVerdict;
          return (
            <li key={i} className="text-sm">
              <div className="font-medium text-foreground mb-1.5">{i + 1}. {q.prompt}</div>

              {q.type === 'mcq' ? (
                <div className="space-y-1">
                  {(q.options || []).map((opt, oi) => {
                    const chosen = Number(q.uiAnswer) === oi;
                    const isCorrect = q.answerIndex === oi;
                    const showState = done && (chosen || isCorrect);
                    return (
                      <label
                        key={oi}
                        className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 cursor-pointer transition-colors ${
                          showState && isCorrect ? 'border-emerald-500/50 bg-emerald-500/10'
                            : showState && chosen ? 'border-red-500/50 bg-red-500/10'
                              : chosen ? 'border-primary/50 bg-primary/5' : 'border-border hover:bg-accent/50'
                        } ${done ? 'cursor-default' : ''}`}
                      >
                        <input
                          type="radio" name={`q${i}`} className="mt-0.5" disabled={done}
                          checked={chosen} onChange={() => patch(i, { uiAnswer: String(oi) })}
                        />
                        <span className="text-[13px] text-foreground flex-1">{opt}</span>
                        {showState && isCorrect && <CheckCircle2 size={14} className="text-emerald-600 dark:text-emerald-400 shrink-0" />}
                        {showState && chosen && !isCorrect && <XCircle size={14} className="text-red-600 dark:text-red-400 shrink-0" />}
                      </label>
                    );
                  })}
                  {!done ? (
                    <button
                      type="button" onClick={() => submitMcq(i)} disabled={q.uiAnswer == null}
                      className="mt-1 text-[11px] font-medium px-2.5 py-1 rounded-full bg-primary text-primary-foreground disabled:opacity-40 disabled:cursor-not-allowed"
                    >Check</button>
                  ) : q.explanation ? (
                    <p className="mt-1 text-[12px] text-muted-foreground">{q.explanation}</p>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-1.5">
                  <textarea
                    value={q.uiAnswer || ''} disabled={done || q.uiGrading}
                    onChange={e => patch(i, { uiAnswer: e.target.value })}
                    placeholder="Type your answer…" rows={2}
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-[13px] focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-70"
                  />
                  {!done && (
                    <div className="flex items-center gap-2">
                      <button
                        type="button" onClick={() => submitOpen(i)} disabled={!q.uiAnswer?.trim() || q.uiGrading}
                        className="text-[11px] font-medium px-2.5 py-1 rounded-full bg-primary text-primary-foreground disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
                      >
                        {q.uiGrading && <Loader2 size={11} className="animate-spin" />}
                        {q.uiGrading ? 'Checking…' : 'Check answer'}
                      </button>
                      <button
                        type="button" onClick={() => patch(i, { uiVerdict: 'revealed' })}
                        className="text-[11px] font-medium px-2.5 py-1 rounded-full border border-border text-muted-foreground hover:text-foreground hover:bg-accent"
                      >Reveal answer</button>
                    </div>
                  )}
                  {done && (
                    <div className="text-[12px]">
                      <span className={`font-semibold capitalize ${verdictTone(q.uiVerdict)}`}>
                        {q.uiVerdict === 'revealed' ? 'Answer' : q.uiVerdict}
                      </span>
                      {q.uiFeedback && <span className="text-muted-foreground"> — {q.uiFeedback}</span>}
                      {(q.uiVerdict === 'revealed' || q.uiVerdict === 'incorrect') && q.modelAnswer && (
                        <p className="mt-1 text-muted-foreground"><span className="font-medium text-foreground">Model answer:</span> {q.modelAnswer}</p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
};

// ─────────────────────────────────────────────
// Chat view
// ─────────────────────────────────────────────

export const ChatView: React.FC<ChatViewProps> = ({
  messages,
  input,
  setInput,
  send,
  clearChat,
  cancelTask,
  activeChatId,
  activeProjectId,
  generating,
  thinkingStatus = {},
  reasoning,
  followUps,
  sourceMode = 'auto',
  onSourceModeChange,
  onRegenerate,
  onEditAndRerun,
  onCancelAndEdit,
  onGradeAnswer,
  onOpenDeck,
  onRunCommand,
  onOpenSettings,
  onRetryLast,
  onUnqueue,
  pendingImage,
  onAttachImage,
  onClearImage,
  imageOutput,
  onImageOutputChange,
  researching,
  researchLogs,
  documents,
  resolveCitations,
  onOpenDocument,
  pageContextEnabled = false,
  pageContextTitle = null,
  onTogglePageContext,
  scrollPosRef,
  scrollToBottomRef,
  customCommands = [],
  isActive = false,
  llmEndpointLocal = false,
  onStartPlan,
  onCancelPlan,
  onOpenExternalLink,
  customModel = '',
  modelEntries = [],
  onSelectModel,
  onRefreshModels,
  customUrl = '',
  onUploadMarkdown,
  onUploadPdf
}) => {
  const msgEnd = useRef<HTMLDivElement>(null);
  const scrollBox = useRef<HTMLDivElement>(null);
  /** Which user message is open in the inline editor (one at a time). */
  const [editingId, setEditingId] = useState<string | null>(null);
  // A chat image opened full-size in the panel lightbox, or null.
  const [zoomImage, setZoomImage] = useState<string | null>(null);
  // Re-running while a turn is in flight would race two streams into the same
  // chat, so both controls are inert until the current one settles.
  const busy = !!generating[activeChatId];
  // Two-step clear confirmation with ref-tracked timer cleanup
  const [confirmClear, setConfirmClear] = useState(false);
  const clearTimerRef = useRef<number | null>(null);
  const { t } = useTranslation();
  // Slash-command palette keyboard navigation + non-destructive Escape dismiss
  const [paletteIdx, setPaletteIdx] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);
  // Smart auto-scroll: stay pinned while near the bottom, pause when user scrolls up
  const isNearBottomRef = useRef(true);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const lastUserMsgIdRef = useRef<string | null>(null);
  // Collapsible reasoning trace kept accessible after answer tokens start arriving
  const [showPostReasoning, setShowPostReasoning] = useState(false);

  // Panel reopened from scratch: put the reader back where they were rather
  // than at the bottom. (The visibility-change case — returning from a cited
  // document or another tab, without a remount — is handled by the effect
  // below.) The flag suppresses the auto-scroll effect exactly once; that is
  // correct HERE because both effects do fire on mount, in order.
  const restoredScroll = useRef(false);
  useEffect(() => {
    if (scrollBox.current && shouldRestoreScroll(scrollPosRef?.current, scrollBox.current)) {
      scrollBox.current.scrollTop = scrollPosRef!.current!;
      restoredScroll.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Coming back into view — from a cited source document, or from another tab.
  // The panel is hidden with display:none, which RESETS scrollTop to 0, so the
  // reader's place has to be put back explicitly or they land at the bottom of
  // a long transcript having lost where they were reading.
  //
  // scrollPosRef is kept current by the container's onScroll below. Reading
  // scrollHeight here forces the pending layout to flush, so the metrics are
  // valid even though the element only just stopped being display:none.
  //
  // NOTE: deliberately does NOT set restoredScroll. That flag suppresses the
  // messages-effect auto-scroll exactly once, and that effect does not re-run
  // on a visibility change — setting it here would leave it armed and eat the
  // next legitimate scroll-to-bottom when a reply arrives.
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
  }, [isActive, scrollPosRef]);

  // Auto-refresh provider model lists on mount / when the active endpoint changes.
  useEffect(() => {
    if (onRefreshModels) onRefreshModels().catch(() => {});
  }, [customUrl, onRefreshModels]);

  // Register imperative scrollToBottom so parent can call it on nav clicks
  useEffect(() => {
    if (scrollToBottomRef) {
      scrollToBottomRef.current = () => {
        isNearBottomRef.current = true;
        setShowJumpToBottom(false);
        msgEnd.current?.scrollIntoView({ behavior: 'instant' });
      };
    }
    return () => { if (scrollToBottomRef) scrollToBottomRef.current = null; };
  }, [scrollToBottomRef]);

  useEffect(() => {
    if (restoredScroll.current) { restoredScroll.current = false; return; }
    // When the user sends a new message, always re-engage bottom pin so the
    // newly sent prompt + reply are immediately visible even if scrolled up.
    const latestUser = [...messages].reverse().find(m => m.role === 'user');
    const sentNewUserMsg = !!latestUser && latestUser.id !== lastUserMsgIdRef.current;
    if (latestUser) lastUserMsgIdRef.current = latestUser.id;
    if (sentNewUserMsg) {
      isNearBottomRef.current = true;
      setShowJumpToBottom(false);
    }
    if (!isNearBottomRef.current) return;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const behavior: ScrollBehavior = reduced || generating[activeChatId] || researching[activeProjectId] ? 'auto' : 'smooth';
    msgEnd.current?.scrollIntoView({ behavior });
  }, [messages, generating, researching, activeChatId, activeProjectId]);

  // Keep active slash-palette option scrolled into view during arrow navigation
  useEffect(() => {
    if (!input.startsWith('/') || input.includes(' ') || paletteDismissed) return;
    document.getElementById(`cmd-opt-${paletteIdx}`)?.scrollIntoView({ block: 'nearest' });
  }, [paletteIdx, input, paletteDismissed]);

  // Reset per-chat scroll pin & reasoning drawer when switching chats or starting a new turn
  useEffect(() => {
    setShowPostReasoning(false);
    isNearBottomRef.current = true;
    setShowJumpToBottom(false);
    lastUserMsgIdRef.current = null;
  }, [activeChatId]);

  useEffect(() => {
    if (generating[activeChatId] || !reasoning?.[activeChatId]?.trim()) {
      setShowPostReasoning(false);
    }
  }, [generating, reasoning, activeChatId]);

  useEffect(() => () => {
    if (clearTimerRef.current) window.clearTimeout(clearTimerRef.current);
  }, []);

  const handleClearClick = () => {
    if (confirmClear) {
      if (clearTimerRef.current) window.clearTimeout(clearTimerRef.current);
      setConfirmClear(false);
      clearChat();
    } else {
      if (clearTimerRef.current) window.clearTimeout(clearTimerRef.current);
      setConfirmClear(true);
      clearTimerRef.current = window.setTimeout(() => setConfirmClear(false), 3000);
    }
  };

  const isEmpty = messages.length === 0;
  const hasDraftPlan = messages.some(m => m.plan && (m.plan.status === 'draft' || m.plan.status === 'refining'));

  // The field log is a running status panel, but a message the user QUEUES
  // during the run is newer than it — so the log must sit ABOVE the queued
  // messages, not pinned to the very bottom. Render it just before the first
  // queued message; if none, it stays at the end.
  const firstQueuedIdx = researching[activeProjectId] ? messages.findIndex(m => m.queued) : -1;

  // The user message whose answer is currently generating — the last non-queued
  // user message. Its "Cancel & edit" button stops that generation and reopens
  // the message for editing (you can't edit while a reply is streaming).
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user' && !messages[i].queued) { lastUserIdx = i; break; }
  }
  const fieldLog = researching[activeProjectId] ? (
    <div className="flex justify-start" key="field-log">
      <FieldLog log={researchLogs[activeProjectId] || []} onStop={cancelTask} />
    </div>
  ) : null;

  return (
    <div className="flex-1 flex flex-col h-full bg-transparent overflow-hidden relative">
      {/* Image lightbox — full-size in the panel. A data: URL can't be opened
          as a new tab (Chrome blocks it), so images are viewed here. */}
      {zoomImage && (
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 p-4 cursor-zoom-out animate-in fade-in"
          onClick={() => setZoomImage(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Image preview"
        >
          <img src={zoomImage} alt="Enlarged" className="max-h-full max-w-full object-contain rounded-lg shadow-2xl" />
          <button
            type="button"
            onClick={() => setZoomImage(null)}
            className="absolute top-3 right-3 rounded-full bg-white/15 hover:bg-white/25 text-white p-1.5"
            aria-label="Close"
          >
            <XCircle size={18} />
          </button>
        </div>
      )}
      {/* Context bar */}
      <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-border bg-card shrink-0">
        <div className="flex items-center gap-2 min-w-0 text-xs text-muted-foreground font-medium">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" aria-hidden="true" />
          <span className="shrink-0">{documents.filter(d => d.enabled !== false).length} sources</span>
          {/* Where the answer is generated — retrieval/embeddings are always
              on-device; this flags whether the LLM endpoint is local or cloud. */}
          <span
            className={`flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded-full border normal-case tracking-normal ${
              llmEndpointLocal
                ? 'border-emerald-600/40 text-emerald-700 dark:text-emerald-400'
                : 'border-amber-600/40 text-amber-800 dark:text-amber-300'
            }`}
            title={llmEndpointLocal
              ? 'Answers are generated by a local model on this device. Nothing leaves your machine.'
              : 'Retrieval & embeddings run on-device, but the LLM endpoint is a cloud provider — your prompt + retrieved context are sent there.'}
          >
            <span aria-hidden="true">{llmEndpointLocal ? '🔒' : '☁'}</span>
            {llmEndpointLocal ? 'Local' : 'Cloud'}
          </span>
          {/* Ephemeral page context toggle — chat about the current tab without capturing it */}
          {pageContextTitle && onTogglePageContext && (
            <button
              type="button"
              onClick={onTogglePageContext}
              aria-label={pageContextEnabled
                ? `Page context on: ${pageContextTitle}. Click to disable.`
                : `Page context off: ${pageContextTitle}. Click to include this page in chat.`}
              aria-pressed={pageContextEnabled}
              className={`flex items-center gap-1 min-w-0 px-1.5 py-0.5 rounded-full border transition-colors normal-case tracking-normal ${
                pageContextEnabled
                  ? 'border-primary bg-primary/15 text-primary'
                  : 'border-border text-muted-foreground hover:border-primary/50 hover:text-foreground'
              }`}
              title={pageContextEnabled
                ? `Current page is included in chat context (not saved): ${pageContextTitle}`
                : `Click to include the current page in chat context (not saved): ${pageContextTitle}`}
            >
              <span className="shrink-0" aria-hidden="true">📄</span>
              <span className="truncate max-w-[130px]">{pageContextTitle}</span>
              <span className="shrink-0 font-bold uppercase" aria-hidden="true">{pageContextEnabled ? 'ON' : 'OFF'}</span>
            </button>
          )}
        </div>
        <Button
          variant="ghost"
          size="sm"
          className={`h-6 text-xs px-2 rounded-md font-medium shrink-0 transition-colors ${
            confirmClear
              ? 'text-destructive bg-destructive/10 hover:bg-destructive hover:text-destructive-foreground'
              : 'text-muted-foreground'
          }`}
          onClick={handleClearClick}
          title={confirmClear ? 'Click again to confirm clear' : 'Clear chat history'}
        >
          {confirmClear ? 'Confirm?' : 'Clear'}
        </Button>
      </div>

      {/* Messages + anchored Jump-to-latest wrapper (never overlaps composer) */}
      <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollBox}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (scrollPosRef) scrollPosRef.current = el.scrollTop;
          const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
          const nearBottom = distFromBottom <= 90;
          isNearBottomRef.current = nearBottom;
          setShowJumpToBottom(prev => (prev === !nearBottom ? prev : !nearBottom));
        }}
        className="flex-1 overflow-y-auto no-scrollbar p-4 space-y-6"
      >
        {/* Command hint card — shown in empty state to surface slash commands */}
        {isEmpty && (
          <div className="flex flex-col items-center gap-2 pt-8 pb-3 text-center">
            <MagpieEmptyIllustration size={72} className="text-muted-foreground mb-2" />
            <div className="font-display text-xl text-foreground">Ask your treasure trove</div>
            <div className="w-8 border-t-2 border-[hsl(var(--rule)/0.6)]" aria-hidden="true" />
            <div className="text-xs text-muted-foreground max-w-[250px] leading-relaxed">
              Everything you've collected is searchable. Answers cite their sources.
            </div>
          </div>
        )}
        {isEmpty && (
          <div className="rounded-xl border border-border bg-card shadow-card overflow-hidden text-xs">
            <div className="card-rule-thin px-4 pt-2.5 pb-2 text-xs font-medium text-muted-foreground">Start here</div>
            <div className="p-2.5 space-y-0.5">
              {[
                { cmd: '/research', desc: 'Search the web, get a cited report' },
                { cmd: '/deepresearch', desc: 'Deeper: web + papers + news, cross-checked' },
                { cmd: '/analyze', desc: 'Summarize everything in this workspace' },
                { cmd: '/create-skill', desc: 'Turn your findings into a reusable command' },
              ].map(({ cmd, desc }) => (
                <button
                  key={cmd}
                  type="button"
                  onClick={() => setInput(cmd + ' ')}
                  className="w-full flex items-baseline gap-2 text-left hover:bg-accent transition-colors px-1.5 py-1.5 rounded-md"
                >
                  <span className="font-mono font-bold text-primary shrink-0">{cmd}</span>
                  <span className="text-muted-foreground truncate">{desc}</span>
                </button>
              ))}
              <button
                type="button"
                onClick={() => { setInput('/help'); }}
                className="text-muted-foreground/70 hover:text-muted-foreground transition-colors mt-1 px-1.5 text-[11px]"
              >
                All commands: <span className="font-mono">/help</span> →
              </button>
            </div>
          </div>
        )}

        {messages.map((m, mi) => (
          <React.Fragment key={m.id}>
          {/* Field log sits just before the first message queued during the run. */}
          {mi === firstQueuedIdx && fieldLog}
          {m.plan ? (
          <div className="flex justify-start">
            <div className="w-full max-w-[95%]">
              <ErrorBoundary compact label="plan card">
                <PlanCard msgId={m.id} plan={m.plan} onStart={onStartPlan} onCancel={onCancelPlan} />
              </ErrorBoundary>
            </div>
          </div>
        ) : (
          <div key={m.id} className={`flex flex-col w-full ${m.role === 'user' ? 'items-end' : 'items-start'} gap-1`}>
            {/* Sender Header */}
            <div className="flex items-center gap-1.5 px-1 text-[11px] font-semibold text-muted-foreground">
              {m.role === 'user' ? (
                <>
                  <span>{t('chat.you')}</span>
                  <User size={10} className="text-muted-foreground/70" />
                </>
              ) : m.role === 'system' ? (
                <>
                  {m.streaming && <Loader2 size={10} className="text-muted-foreground/60 animate-spin" />}
                  <span>{t('chat.system')}</span>
                </>
              ) : (
                <>
                  <Sparkles size={10} className="text-primary shrink-0" />
                  <span>{t('chat.assistant')}</span>
                  {/* Show the model that GENERATED this message (stored in provider field),
                      not the currently-selected model which changes all labels retroactively */}
                  {(m.provider && m.provider !== 'custom') ? (
                    <span className="font-mono text-[9px] px-1.5 py-0.5 rounded bg-muted border border-border text-muted-foreground">
                      {m.provider}
                    </span>
                  ) : customModel && m.role === 'assistant' ? (
                    <span className="font-mono text-[9px] px-1.5 py-0.5 rounded bg-muted border border-border text-muted-foreground">
                      {customModel}
                    </span>
                  ) : null}
                </>
              )}
            </div>

            {m.queued && (
              <span className="mb-1 inline-flex items-center gap-1 rounded-full bg-highlight/15 text-amber-700 dark:text-highlight pl-2 pr-1 py-0.5 text-[10px] font-medium">
                <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none" aria-hidden="true" />
                Queued — runs after research
                {onUnqueue && (
                  <button
                    type="button"
                    onClick={() => onUnqueue(m.id)}
                    className="ml-0.5 rounded-full p-0.5 hover:bg-amber-700/15 dark:hover:bg-highlight/20"
                    aria-label="Remove from queue and return to input"
                    title="Take it back — returns the text to the input"
                  >
                    <XCircle size={12} />
                  </button>
                )}
              </span>
            )}

            <div
              className={`[contain:layout] w-full ${m.role === 'user' ? 'max-w-[70%] rounded-xl border px-3 py-2 text-sm' : 'w-full'} ${
                m.role === 'user'
                  ? `bg-primary/10 border-primary/20 text-foreground ${m.queued ? 'opacity-70' : ''}`
                  : m.role === 'system'
                  ? 'bg-muted/40 border-border/60 text-muted-foreground w-full rounded-lg'
                  : 'w-full text-foreground'
              }`}
            >
              {/* One malformed message (broken markdown/KaTeX) must not white-
                  screen the whole panel — quarantine it per message. */}
              <ErrorBoundary compact label="message">
                {m.role === 'system' && m.error ? (
                  <ErrorRecovery raw={m.error} onSettings={onOpenSettings} onRetry={onRetryLast} />
                ) : m.role === 'assistant' || m.role === 'system' ? (
                  <CollapsibleMessage text={m.text} streaming={m.streaming} defaultExpanded={!!(m.quiz?.length || m.actions?.length)}>
                    <MessageBody text={m.text} compact={m.role === 'system'} streaming={m.streaming} renderLive={m.renderLive} resolveCitations={resolveCitations} onOpenDocument={onOpenDocument} onOpenExternalLink={onOpenExternalLink} sources={m.sources} />
                  </CollapsibleMessage>
                ) : editingId === m.id ? (
                  <MessageEditor
                    initial={m.text}
                    discards={messages.length - mi - 1}
                    onCancel={() => setEditingId(null)}
                    onSave={(text) => { setEditingId(null); onEditAndRerun?.(m.id, text); }}
                  />
                ) : (
                  <CollapsibleMessage text={m.text}>
                    {/* Render the user's own message as Markdown too, so typed
                        lists, **bold**, `code` and tables display properly. */}
                    <MessageBody text={m.text} compact resolveCitations={resolveCitations} onOpenDocument={onOpenDocument} onOpenExternalLink={onOpenExternalLink} />
                  </CollapsibleMessage>
                )}
              </ErrorBoundary>

              {/* Images on this turn — the user's attachment or ones the model
                  generated — INSIDE the bubble so they read as part of the same
                  message, not a detached thumbnail. Click opens a lightbox in
                  the panel (a data: URL cannot be navigated to as a new tab —
                  Chrome blocks it, which is the "opens a broken page" bug). */}
              {m.images && m.images.length > 0 && (
                <div className={`flex flex-wrap gap-2 ${m.text?.trim() ? 'mt-2' : ''}`}>
                  {m.images.map((src, i) => (
                    <button
                      key={i}
                      type="button"
                      onClick={() => setZoomImage(src)}
                      className="block rounded-lg overflow-hidden border border-border/60 hover:border-primary/50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={m.role === 'user' ? 'Attached image — click to enlarge' : 'Generated image — click to enlarge'}
                    >
                      <img
                        src={src}
                        alt={m.role === 'user' ? 'Attached image' : 'Generated image'}
                        className="max-h-56 max-w-full object-contain"
                      />
                    </button>
                  ))}
                </div>
              )}

              {/* Interactive quiz under a /teach lesson. */}
              {m.role === 'assistant' && m.quiz && m.quiz.length > 0 && onGradeAnswer && (
                <QuizCard quiz={m.quiz} onGrade={onGradeAnswer} />
              )}

              {/* Open a flashcard deck in the full-panel player. */}
              {m.role === 'assistant' && m.deck && m.deck.length > 0 && onOpenDeck && (
                <button
                  type="button"
                  onClick={() => onOpenDeck(m.deckTitle || 'Study deck', m.deck!)}
                  className="mt-2 inline-flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/5 px-3 py-2 text-sm font-medium text-foreground hover:bg-primary/10 transition-colors"
                >
                  <BookOpen size={15} className="text-primary" />
                  Study deck · {m.deck.length} cards
                </button>
              )}

              {/* Command action buttons (e.g. /teach "Continue → next lesson"). */}
              {m.role === 'assistant' && m.actions && m.actions.length > 0 && onRunCommand && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {m.actions.map((a, ai) => (
                    <button
                      key={ai}
                      type="button"
                      onClick={() => onRunCommand(a.command)}
                      disabled={busy}
                      className={`inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-full transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                        ai === 0
                          ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                          : 'border border-border text-muted-foreground hover:text-foreground hover:bg-accent'
                      }`}
                    >
                      {a.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Action row for the user's own messages */}
            {m.role === 'user' && !m.queued && editingId !== m.id && onEditAndRerun && (
              // While the answer to THIS message is generating, "Edit" is
              // blocked — offer "Cancel & edit" instead: stop the reply and
              // reopen the message. Kept visible (not hover-only) so it's
              // reachable mid-generation without hunting for it.
              busy && mi === lastUserIdx && onCancelAndEdit ? (
                <div className="flex items-center gap-2 px-1 mt-0.5">
                  <button
                    type="button"
                    onClick={() => onCancelAndEdit(m.id)}
                    className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground hover:text-foreground transition-colors"
                    title="Undo: stop the reply, remove this message, and put its text back in the input"
                  >
                    <StopCircle size={10} />
                    <span>Cancel &amp; edit</span>
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2 px-1 mt-0.5 opacity-0 hover:opacity-100 focus-within:opacity-100 transition-opacity">
                  <button
                    type="button"
                    onClick={() => setEditingId(m.id)}
                    disabled={busy}
                    className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                    title="Edit this message and ask again"
                  >
                    <Pencil size={10} />
                    <span>Edit</span>
                  </button>
                </div>
              )
            )}

            {/* Action row for assistant messages. Kept faintly visible rather
                than fully hidden — the old opacity-0 meant Copy and Regenerate
                only existed once you happened to hover the message. */}
            {m.role === 'assistant' && !m.streaming && (
              <div className="flex items-center gap-2 px-1 mt-1 opacity-70 hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <CopyButton text={m.text} />
                {onRegenerate && (
                  <RegenerateButton onConfirm={() => onRegenerate(m.id)} disabled={busy} />
                )}
              </div>
            )}
          </div>
          )}
          </React.Fragment>
        ))}
        {/* No message was queued during the run → field log stays at the end. */}
        {firstQueuedIdx === -1 && fieldLog}
        {generating[activeChatId] && !researching[activeProjectId] && (messages[messages.length - 1]?.role !== 'assistant' || !messages[messages.length - 1]?.text) && (
          <ThinkingIndicator
            phase={thinkingStatus[activeChatId]}
            reasoning={reasoning?.[activeChatId] || ''}
          />
        )}
        {/* Preserve reasoning trace access after answer tokens arrive */}
        {!!reasoning?.[activeChatId]?.trim() && messages[messages.length - 1]?.role === 'assistant' && !!messages[messages.length - 1]?.text && (
          <div className="rounded-lg border border-border/70 bg-card/70 px-3 py-1.5 text-[11px] text-muted-foreground">
            <button
              type="button"
              onClick={() => setShowPostReasoning(v => !v)}
              aria-expanded={showPostReasoning}
              className="flex items-center gap-1.5 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
            >
              {showPostReasoning ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              <span>{showPostReasoning ? 'Hide reasoning trace' : 'Show reasoning trace'}</span>
            </button>
            {showPostReasoning && (
              <div className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap font-mono text-[10px] leading-relaxed text-muted-foreground border-t border-border/60 pt-2">
                {reasoning[activeChatId]}
              </div>
            )}
          </div>
        )}
        {/* Suggested next questions. Rendered OUTSIDE the message list on
            purpose: they belong to the conversation's current state, not to a
            saved turn, and must never be mistaken for part of the reply. */}
        {!generating[activeChatId] && (followUps?.[activeChatId]?.length ?? 0) > 0 && (
          <div className="flex flex-wrap gap-1.5 pt-1" aria-label="Suggested follow-up questions">
            {followUps![activeChatId].map((q, i) => (
              <button
                key={i}
                type="button"
                dir="auto"
                onClick={() => { setInput(q); requestAnimationFrame(() => send()); }}
                className="text-left text-[11px] leading-snug px-2.5 py-1.5 rounded-full border border-border bg-card hover:bg-accent hover:border-primary/40 text-muted-foreground hover:text-foreground transition-colors max-w-full"
              >
                {q}
              </button>
            ))}
          </div>
        )}
        <div ref={msgEnd} />
      </div>

      {/* Floating jump-to-latest pill anchored to scroll region bottom */}
      {showJumpToBottom && !isEmpty && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 z-30">
          <button
            type="button"
            onClick={() => {
              isNearBottomRef.current = true;
              setShowJumpToBottom(false);
              const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
              msgEnd.current?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth' });
            }}
            className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full border border-border bg-card/95 backdrop-blur px-3 py-1 text-[11px] font-medium text-foreground shadow-card hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Jump to latest message"
          >
            <ChevronDown size={13} aria-hidden="true" />
            <span>{generating[activeChatId] ? 'Streaming · Jump to latest' : 'Jump to latest'}</span>
          </button>
        </div>
      )}
      </div>

      {/* Input */}
      <div className="p-3 bg-background border-t border-border shrink-0 flex flex-col gap-2">
        {/* Model selection toolbar */}
        {modelEntries.length > 0 && (
          <div className="flex items-center justify-between px-1">
            <ModelSelect
              aria-label="Active model"
              variant="pill"
              formatLabel={formatModelName}
              badge={e => e.meta === 'copilot' ? (
                <span className="text-[9px] font-mono uppercase tracking-wide px-1 rounded bg-primary/10 text-primary shrink-0">Copilot</span>
              ) : null}
              footer={<ModelRefreshFooter onRefresh={onRefreshModels} />}
              entries={modelEntries.map(e => ({ model: e.model, group: e.group, meta: e.provider }))}
              value={customModel}
              placeholder="Select model…"
              onSelect={e => onSelectModel?.({ provider: (e.meta as 'byok' | 'copilot') || 'byok', model: e.model })}
            />
            <span className="text-[10px] text-muted-foreground font-mono">
              {documents.filter(d => d.enabled !== false).length} active source(s)
            </span>
          </div>
        )}

        {/* Where the answer may come from. Its OWN row above the input pill:
            placed inside it, this became a flex sibling of the paperclip and
            the textarea and squeezed the field into a two-line placeholder.
            The router already decides this well; the control exists so the
            decision is visible and can be overruled, which is what a silent
            router earns. */}
        {(onSourceModeChange || onImageOutputChange) && (
          <div className="flex items-center gap-0.5 px-1 pb-1" role="radiogroup" aria-label="Answer source">
            {onSourceModeChange && ([
              ['auto', 'Auto', 'Let Magpie decide'],
              ['sources', 'Sources', 'Only my saved sources'],
              ['web', 'Web', 'Search the web'],
              ['general', 'General', "The model's own knowledge"],
            ] as const).map(([mode, label, title]) => (
              <button
                key={mode}
                type="button"
                role="radio"
                aria-checked={sourceMode === mode}
                title={title}
                onClick={() => onSourceModeChange(mode)}
                className={`text-[10px] font-medium px-2 py-0.5 rounded-full transition-colors ${
                  sourceMode === mode
                    ? 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                {label}
              </button>
            ))}
            {/* Image output: off by default. Only when on does the turn ask the
                provider for images (a param some providers reject), so normal
                chat is never at risk. */}
            {onImageOutputChange && (
              <button
                type="button"
                role="switch"
                aria-checked={!!imageOutput}
                aria-label="Generate images in the reply"
                title={imageOutput
                  ? 'On: the model may reply with generated images (needs an image-capable model). Click to turn off.'
                  : 'Off: replies are text only. Click to let the model generate images (needs an image-capable model).'}
                onClick={() => onImageOutputChange(!imageOutput)}
                className={`ml-auto flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full transition-colors ${
                  imageOutput ? 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground hover:text-foreground hover:bg-accent'
                }`}
              >
                <ImageIcon size={11} /> {imageOutput ? 'Image reply: on' : 'Image reply'}
              </button>
            )}
          </div>
        )}

        {/* Pending attachment: a thumbnail chip above the pill, removable. */}
        {pendingImage && (
          <div className="px-1 pb-1.5">
            <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-card p-1 pr-2 shadow-sm">
              <img src={pendingImage} alt="Attachment preview" className="h-9 w-9 rounded object-cover" />
              <span className="text-[10px] text-muted-foreground">Image attached</span>
              <button
                type="button"
                onClick={() => onClearImage?.()}
                aria-label="Remove attachment"
                className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <XCircle size={13} />
              </button>
            </div>
          </div>
        )}

        {(() => {
          const paletteMatches = (input.startsWith('/') && !input.includes(' ') && !paletteDismissed)
            ? paletteEntries(input, customCommands)
            : [];
          const paletteOpen = paletteMatches.length > 0;
          return (
        <div className="relative flex items-end w-full rounded-xl border border-input bg-card shadow-card focus-within:border-primary/70 focus-within:ring-2 focus-within:ring-primary/15 transition-all">
          {paletteOpen && (
              <div
                id="cmd-palette"
                role="listbox"
                aria-label="Command suggestions"
                className="absolute bottom-full left-0 mb-2 w-full bg-popover rounded-lg border border-border shadow-card p-1 z-50 animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none max-h-72 overflow-y-auto no-scrollbar"
              >
                {paletteMatches.map((c, i) => {
                  const argHint = c.takesArg ? '<topic>' : c.cmd === '/analyze' ? '[focus]' : '';
                  const kind = c.kind === 'research' ? 'research' : c.kind === 'prompt' ? 'lens' : '';
                  return (
                    <div
                      key={c.cmd}
                      id={`cmd-opt-${i}`}
                      role="option"
                      aria-selected={i === paletteIdx}
                      className={`flex items-center gap-2.5 px-2.5 py-1.5 cursor-pointer rounded-md transition-colors ${i === paletteIdx ? 'bg-accent' : 'hover:bg-accent/60'}`}
                      onMouseEnter={() => setPaletteIdx(i)}
                      onClick={() => { setInput(c.cmd + (c.takesArg ? ' ' : '')); setPaletteIdx(0); setPaletteDismissed(false); document.getElementById('chat-input')?.focus(); }}
                    >
                      <div className="flex items-baseline gap-1.5 shrink-0 min-w-[128px]">
                        <span className="font-mono font-semibold text-sm text-foreground">{c.cmd}</span>
                        {argHint && <span className="font-mono text-[10px] text-muted-foreground/70">{argHint}</span>}
                      </div>
                      <span className="text-muted-foreground text-[11px] leading-snug truncate flex-1">{c.desc}</span>
                      {kind && (
                        <span className={`shrink-0 text-[9px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                          kind === 'research' ? 'text-primary border-primary/30 bg-primary/10'
                          : 'text-muted-foreground border-border bg-muted/40'}`}>{kind}</span>
                      )}
                    </div>
                  );
                })}
              </div>
          )}

          {/* Add Context Button (+ Button) */}
          <AddContextButton
            onUploadMarkdown={onUploadMarkdown!}
            onUploadPdf={onUploadPdf!}
            onAttachImage={onAttachImage}
          />

          <textarea
            id="chat-input"
            rows={1}
            aria-controls={paletteOpen ? 'cmd-palette' : undefined}
            aria-expanded={paletteOpen}
            aria-activedescendant={paletteOpen ? `cmd-opt-${paletteIdx}` : undefined}
            className="flex-1 w-full max-h-40 resize-none bg-transparent px-3 py-2.5 text-sm leading-relaxed placeholder:text-muted-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 font-sans no-scrollbar"
            placeholder={hasDraftPlan
              ? t('chat.placeholderPlan')
              : t('chat.placeholder')}
            value={input}
            onChange={e => {
              setInput(e.target.value);
              setPaletteIdx(0); // reset palette selection on any input change
              setPaletteDismissed(false);
              // Auto-grow up to max-h; shrink back when cleared
              const el = e.currentTarget;
              el.style.height = 'auto';
              el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
            }}
            // Right-to-left scripts (Arabic, Hebrew, Persian, Urdu) need the
            // browser to pick direction from the first strong character. Without
            // dir="auto" the caret, punctuation and text alignment are all wrong.
            dir="auto"
            onKeyDown={e => {
              // IME GUARD — must come before every Enter branch below.
              //
              // With a Chinese/Japanese/Korean input method, Enter CONFIRMS the
              // candidate you are choosing. Handled as "send", it ships a
              // half-composed message and destroys the composition. `keyCode
              // 229` is the legacy signal some browsers still emit instead of
              // setting isComposing.
              if (isImeComposing(e)) return;
              // Slash palette keyboard navigation
              if (input.startsWith('/') && !input.includes(' ') && !paletteDismissed) {
                const matches = paletteEntries(input, customCommands);
                if (matches.length > 0) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setPaletteIdx(i => (i + 1) % matches.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setPaletteIdx(i => (i - 1 + matches.length) % matches.length); return; }
                  if (e.key === 'Tab') {
                    e.preventDefault();
                    const sel = matches[paletteIdx];
                    if (sel) { setInput(sel.cmd + (sel.takesArg ? ' ' : '')); setPaletteIdx(0); }
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    const sel = matches[paletteIdx];
                    if (sel) { setInput(sel.cmd + (sel.takesArg ? ' ' : '')); setPaletteIdx(0); }
                    // For no-arg commands (/clear, /help, /analyze, /create-skill),
                    // dispatch immediately instead of trapping Enter forever.
                    if (sel && !sel.takesArg) requestAnimationFrame(() => send());
                    return;
                  }
                  if (e.key === 'Escape') { e.preventDefault(); setPaletteDismissed(true); setPaletteIdx(0); return; }
                }
              }
              // Cmd/Ctrl+Enter always sends — the escape hatch for sending a
              // message that ends in a list without first breaking out of it.
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                send();
                const el = e.currentTarget;
                requestAnimationFrame(() => { el.style.height = 'auto'; });
                return;
              }
              // Apply list continuation to a list line. Shared by both Enter
              // and Shift+Enter so they behave identically inside a list.
              const applyListContinue = (el: HTMLTextAreaElement): boolean => {
                const pos = el.selectionStart ?? input.length;
                const r = continueList(input, pos);
                if (!r) return false;
                setInput(r.value);
                requestAnimationFrame(() => {
                  el.selectionStart = el.selectionEnd = r.caret;
                  el.style.height = 'auto';
                  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
                });
                return true;
              };
              if (e.key === 'Enter' && e.shiftKey) {
                // Shift+Enter: continue the list if in one, else a plain newline.
                if (applyListContinue(e.currentTarget)) e.preventDefault();
                // not a list line → default newline behavior
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                // Enter is the default: inside a list it continues the list;
                // otherwise it sends. (Cmd/Ctrl+Enter above forces a send.)
                if (applyListContinue(e.currentTarget)) return;
                // While a reply streams, send() no-ops — typing stays possible
                // (the textarea is never disabled, so focus is never ejected).
                send();
                // Reset height after sending
                const el = e.currentTarget;
                requestAnimationFrame(() => { el.style.height = 'auto'; });
              }
            }}
            autoComplete="off"
            aria-label="Chat input"
          />
          <div className="pr-1.5 pb-1.5 flex shrink-0">
            {generating[activeChatId] ? (
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 rounded-lg text-destructive hover:text-destructive hover:bg-destructive/10"
                onClick={cancelTask}
                title={t('chat.stop')}
                aria-label={t('chat.stop')}
              >
                <StopCircle size={18} />
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="icon"
                className={`h-8 w-8 rounded-lg transition-colors ${input.trim() ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'text-muted-foreground'}`}
                onClick={send}
                disabled={!input.trim()}
                title={t('chat.send')}
                aria-label={t('chat.send')}
              >
                <Send size={14} className={input.trim() ? 'ml-0.5' : ''} />
              </Button>
            )}
          </div>
        </div>
          );
        })()}
      </div>
    </div>
  );
};
