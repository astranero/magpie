import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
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
  SYNTHESIZING: PenLine,
  REFS: PenLine,
  EVALUATING: ShieldCheck,
  FAITHFULNESS: ShieldCheck,
  FIGURES: ShieldCheck,
  AUDIT: ShieldCheck,
  PLANNING: Sparkles,
};

function phaseBadgeClass(done: boolean, active: boolean): string {
  if (active) return 'bg-highlight/20 text-highlight';
  if (done) return 'text-white/70';
  return 'text-white/35';
}

const PhaseRail: React.FC<{ activeIdx: number }> = ({ activeIdx }) => (
  <ol className="flex items-center gap-1" aria-label="Research progress">
    {PHASE_ORDER.map((p, i) => {
      const done = i < activeIdx;
      const active = i === activeIdx;
      return (
        <React.Fragment key={p}>
          {i > 0 && (
            <span
              className={`h-px flex-1 ${i <= activeIdx ? 'bg-highlight/60' : 'bg-white/15'}`}
              aria-hidden="true"
            />
          )}
          <span
            className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full whitespace-nowrap transition-colors ${phaseBadgeClass(done, active)}`}
            aria-current={active ? 'step' : undefined}
          >
            {PHASE_LABEL[p]}
          </span>
        </React.Fragment>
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
        <span className="flex items-center gap-1 opacity-45">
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
      <div className="flex justify-between text-[10px] font-mono opacity-60">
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
        className="flex items-center gap-1 text-[10px] font-mono uppercase tracking-wider opacity-50 hover:opacity-90 transition-opacity"
        aria-expanded={showRaw}
      >
        {showRaw ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
        {log.length} steps
      </button>
      {showRaw && (
        <div ref={rawRef} className="mt-1.5 max-h-40 overflow-y-auto no-scrollbar space-y-0.5">
          {log.map((line, i) => (
            <div key={i} className="text-[10px] font-mono leading-relaxed opacity-45 break-words">
              {line}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

/** Live research activity panel rendered in chat while deep research runs. */
export const FieldLog: React.FC<{ log: string[]; onStop: () => void }> = ({ log, onStop }) => {
  const [showRaw, setShowRaw] = useState(false);
  const act = useMemo(() => parseResearchActivity(log), [log]);
  const LabelIcon = PHASE_ICON[act.latestLabel] || Loader2;
  const activeIdx = PHASE_ORDER.indexOf(act.phase as ResearchPhase);
  const spinClass = LabelIcon === Loader2 ? 'animate-spin motion-reduce:animate-none' : '';

  return (
    <div className="w-full max-w-[95%] rounded-xl ink-panel shadow-card overflow-hidden animate-in fade-in motion-reduce:animate-none">
      <div className="flex items-center gap-2 px-3.5 py-2 border-b border-white/10">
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
        <PhaseRail activeIdx={activeIdx} />
        <SourceTally captured={act.captured} failed={act.failed} />
        <ReadingProgress reading={act.reading} />
        <div className="flex items-start gap-2" aria-live="polite">
          <LabelIcon size={12} className={`mt-0.5 shrink-0 ${spinClass} text-highlight/80`} aria-hidden="true" />
          <span className="text-[11px] leading-relaxed text-white/80 break-words">
            {act.latest || 'Warming up…'}
          </span>
        </div>
        <RawLogDrawer log={log} showRaw={showRaw} onToggle={() => setShowRaw(v => !v)} />
      </div>
    </div>
  );
};
