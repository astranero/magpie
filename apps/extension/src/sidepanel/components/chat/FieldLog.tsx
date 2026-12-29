import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Globe,
  Loader2,
  Newspaper,
  PenLine,
  Plug,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import {
  parseResearchActivity,
  PHASE_LABEL,
  PHASE_ORDER,
  type ResearchPhase,
} from '../../../lib/research-activity';
import { FlyingMagpie } from '../FlyingMagpie';

const PHASE_ICON: Record<string, LucideIcon> = {
  WEB: Globe,
  ACADEMIC: BookOpen,
  NEWS: Newspaper,
  MCP: Plug,
  AGENTS: Bot,
  SYNTHESIZING: PenLine,
  REFS: PenLine,
  EVALUATING: ShieldCheck,
  FAITHFULNESS: ShieldCheck,
  FIGURES: ShieldCheck,
  AUDIT: ShieldCheck,
  PLANNING: Sparkles,
  INDEX: Database,
  QUEUE: Clock,
  DONE: CheckCircle2,
  ERROR: XCircle,
};

const TERMINAL_LINE_RE = /^\s*\[(?:ERROR|DONE)\]/;

export function resolvePhaseRailState(
  log: string[],
  phase: ResearchPhase
): { activeIdx: number; erroredIdx: number } {
  if (phase === 'done') return { activeIdx: PHASE_ORDER.length, erroredIdx: -1 };
  if (phase === 'error') {
    const prior = parseResearchActivity(log.filter(line => !TERMINAL_LINE_RE.test(line)));
    const idx = PHASE_ORDER.indexOf(prior.phase);
    const clamped = idx >= 0 ? idx : 0;
    return { activeIdx: clamped, erroredIdx: clamped };
  }
  const idx = PHASE_ORDER.indexOf(phase);
  return { activeIdx: idx >= 0 ? idx : 0, erroredIdx: -1 };
}

function resolveActivityIcon(label: string, phase: ResearchPhase): LucideIcon {
  const mapped = PHASE_ICON[label];
  if (mapped) return mapped;
  if (phase === 'done') return CheckCircle2;
  if (phase === 'error') return XCircle;
  return Loader2;
}

function phaseBadgeClass(done: boolean, active: boolean, errored: boolean): string {
  if (errored) return 'bg-red-500/20 text-red-300';
  if (active) return 'bg-highlight/20 text-highlight';
  if (done) return 'text-white/85';
  return 'text-white/60';
}

const PhaseRail: React.FC<{ activeIdx: number; erroredIdx: number }> = ({ activeIdx, erroredIdx }) => (
  <ol className="flex flex-wrap items-center gap-x-1 gap-y-1.5" aria-label="Research progress">
    {PHASE_ORDER.map((p, i) => {
      const done = i < activeIdx;
      const errored = i === erroredIdx;
      const active = i === activeIdx && !errored;
      return (
        <li
          key={p}
          className={`flex items-center gap-1 ${i > 0 ? 'flex-1 min-w-fit' : 'shrink-0'}`}
          aria-current={active || errored ? 'step' : undefined}
        >
          {i > 0 && (
            <span
              className={`h-px flex-1 min-w-[8px] ${i <= activeIdx ? 'bg-highlight/60' : 'bg-white/15'}`}
              aria-hidden="true"
            />
          )}
          <span
            className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full whitespace-nowrap transition-colors ${phaseBadgeClass(done, active, errored)}`}
          >
            {PHASE_LABEL[p]}
          </span>
        </li>
      );
    })}
  </ol>
);

const SourceTally: React.FC<{ captured: number; failed: number }> = ({ captured, failed }) => {
  if (captured <= 0 && failed <= 0) return null;
  return (
    <div className="flex items-center gap-3 text-[11px] font-mono">
      <span className="flex items-center gap-1 text-emerald-300">
        <CheckCircle2 size={11} aria-hidden="true" /> {captured} captured
      </span>
      {failed > 0 && (
        <span className="flex items-center gap-1 opacity-70">
          <XCircle size={11} aria-hidden="true" /> {failed} skipped
        </span>
      )}
    </div>
  );
};

const ReadingProgress: React.FC<{ reading?: { done: number; total: number } | null }> = ({
  reading,
}) => {
  if (!reading || reading.total <= 0) return null;
  const pct = Math.min(100, (reading.done / reading.total) * 100);
  return (
    <div className="space-y-1">
      <div className="flex justify-between text-[10px] font-mono opacity-70">
        <span>Reading sources</span>
        <span className="tabular-nums">
          {reading.done}/{reading.total}
        </span>
      </div>
      <div className="h-1 rounded-full bg-white/10 overflow-hidden">
        <div className="h-full bg-highlight transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
};

const RawLogDrawer: React.FC<{ log: string[]; showRaw: boolean; onToggle: () => void }> = ({
  log,
  showRaw,
  onToggle,
}) => {
  const rawRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showRaw && rawRef.current) rawRef.current.scrollTop = rawRef.current.scrollHeight;
  }, [showRaw, log.length]);

  if (log.length === 0) return null;
  return (
    <div className="border-t border-white/10 pt-2">
      <button
        type="button"
        onClick={onToggle}
        className="flex items-center gap-1 text-[10px] font-mono uppercase tracking-wider opacity-70 hover:opacity-100 transition-opacity"
        aria-expanded={showRaw}
      >
        {showRaw ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
        {log.length} steps
      </button>
      {showRaw && (
        <div ref={rawRef} className="mt-1.5 max-h-40 overflow-y-auto no-scrollbar space-y-0.5">
          {log.map((line, i) => (
            <div key={i} className="text-[10px] font-mono leading-relaxed opacity-70 break-words">
              {line}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const PHASE_ICON_TONE: Partial<Record<ResearchPhase, string>> = {
  error: 'text-red-300',
  done: 'text-emerald-300',
};

/** Live research activity panel rendered in chat while deep research runs. */
export const FieldLog: React.FC<{ log: string[]; onStop: () => void }> = ({ log, onStop }) => {
  const [showRaw, setShowRaw] = useState(false);
  const act = useMemo(() => parseResearchActivity(log), [log]);
  const { activeIdx, erroredIdx } = useMemo(
    () => resolvePhaseRailState(log, act.phase),
    [log, act.phase]
  );
  const LabelIcon = resolveActivityIcon(act.latestLabel, act.phase);
  const spinClass =
    !act.finished && LabelIcon === Loader2 ? 'animate-spin motion-reduce:animate-none' : '';
  const iconTone = PHASE_ICON_TONE[act.phase] ?? 'text-highlight';

  return (
    <div className="w-full max-w-[95%] rounded-xl ink-panel [.village_&]:[--highlight:24_85%_64%] shadow-card overflow-hidden animate-in fade-in motion-reduce:animate-none">
      <div className="flex items-center gap-2 px-3.5 py-2 border-b border-white/10">
        <FlyingMagpie size={20} className="shrink-0" />
        <span className="text-xs font-medium opacity-80 flex-1">Field log — chat stays open</span>
        <button
          type="button"
          onClick={onStop}
          className="text-[11px] font-medium opacity-75 border border-current rounded-md px-1.5 py-0.5 hover:opacity-100 hover:text-red-300 transition-opacity"
          aria-label="Stop research"
        >
          Stop
        </button>
      </div>

      <div className="px-3.5 py-3 space-y-3">
        <PhaseRail activeIdx={activeIdx} erroredIdx={erroredIdx} />
        <SourceTally captured={act.captured} failed={act.failed} />
        <ReadingProgress reading={act.reading} />
        <div className="flex items-start gap-2" aria-live="polite">
          <LabelIcon
            size={12}
            className={`mt-0.5 shrink-0 ${spinClass} ${iconTone}`}
            aria-hidden="true"
          />
          <span className="text-[11px] leading-relaxed text-white/85 break-words">
            {act.latest || 'Warming up…'}
          </span>
        </div>
        <RawLogDrawer log={log} showRaw={showRaw} onToggle={() => setShowRaw(v => !v)} />
      </div>
    </div>
  );
};
