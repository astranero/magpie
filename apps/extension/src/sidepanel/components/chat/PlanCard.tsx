import React from 'react';
import { BookOpen, Microscope, Search, Sparkles } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { ResearchPlan } from '../../types';

export interface PlanCardProps {
  msgId: string;
  plan: ResearchPlan;
  onStart?: (msgId: string, plan: ResearchPlan) => void;
  onCancel?: (msgId: string) => void;
  onDismiss?: (msgId: string) => void;
}

const STATUS_BADGE: Record<ResearchPlan['status'], { className: string; label: string }> = {
  started: { className: 'bg-primary/10 text-primary', label: 'Running' },
  cancelled: { className: 'bg-muted text-muted-foreground', label: 'Cancelled' },
  failed: { className: 'bg-red-500/15 text-red-700 dark:text-red-400', label: 'Failed' },
  loading: { className: 'bg-primary/10 text-primary animate-pulse motion-reduce:animate-none', label: 'Planning…' },
  refining: { className: 'bg-primary/10 text-primary animate-pulse motion-reduce:animate-none', label: 'Revising…' },
  draft: { className: 'bg-highlight/15 text-amber-800 dark:text-highlight', label: 'Draft' },
};

function getPlanModeMeta(plan: ResearchPlan): { Icon: LucideIcon; modeName: string; actionName: string } {
  if (plan.sourceMode === 'academic') {
    return { Icon: BookOpen, modeName: 'Academic Research', actionName: 'academic research' };
  }
  if (plan.mode === 'deep') {
    return { Icon: Microscope, modeName: 'Deep Research', actionName: 'deep research' };
  }
  return { Icon: Search, modeName: 'Research', actionName: 'research' };
}

const PlanPipelineStrip: React.FC<{ stages?: number; estMinutes?: number }> = ({ stages, estMinutes }) => {
  const gatherLabel = `Gather${(stages ?? 1) > 1 ? ` ×${stages}` : ''}`;
  const phases = [gatherLabel, 'Analyze', 'Report'];
  return (
    <div className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
      {phases.map((phase, i) => (
        <React.Fragment key={phase}>
          {i > 0 && <span className="text-muted-foreground/40" aria-hidden="true">→</span>}
          <span className="rounded-md bg-muted/80 border border-border/60 px-2 py-0.5 font-medium text-foreground/80">
            {phase}
          </span>
        </React.Fragment>
      ))}
      {estMinutes && <span className="ml-auto font-mono tabular-nums text-[10px]">~{estMinutes} min</span>}
    </div>
  );
};

const PlanDirectivesList: React.FC<{ directives: string[] }> = ({ directives }) => {
  if (directives.length === 0) return null;
  return (
    <ol className="relative">
      {directives.map((q, i) => (
        <li key={i} className="relative flex gap-3 pb-2.5 last:pb-0 group">
          {i < directives.length - 1 && (
            <span className="absolute left-[9px] top-5 bottom-0 w-px bg-border" aria-hidden="true" />
          )}
          <span className="relative z-10 mt-0.5 w-[19px] h-[19px] shrink-0 rounded-full border border-primary/40 bg-card text-primary flex items-center justify-center text-[9px] font-mono font-bold tabular-nums group-hover:bg-primary group-hover:text-primary-foreground transition-colors">
            {i + 1}
          </span>
          <span className="text-xs text-foreground/90 leading-relaxed pt-0.5">{q}</span>
        </li>
      ))}
    </ol>
  );
};

const PlanStoppedActions: React.FC<{
  msgId: string;
  plan: ResearchPlan;
  actionName: string;
  onStart?: (msgId: string, plan: ResearchPlan) => void;
  onDismiss?: (msgId: string) => void;
}> = ({ msgId, plan, actionName, onStart, onDismiss }) => {
  if (plan.status !== 'failed' && plan.status !== 'cancelled') return null;
  const isCancelled = plan.status === 'cancelled';
  const reason = isCancelled
    ? 'This run was stopped before it produced a report.'
    : `Research failed${plan.error ? `: ${plan.error}` : ''}. Nothing was saved — retry to run the same plan again.`;
  const reasonTone = isCancelled ? 'text-muted-foreground' : 'text-red-700 dark:text-red-400';

  return (
    <div className="border-t border-border/60 pt-2.5 space-y-2">
      <div className={`text-[11px] leading-snug break-words ${reasonTone}`}>{reason}</div>
      <div className="flex gap-2">
        <Button className="flex-1 h-8 text-xs font-semibold rounded-lg" onClick={() => onStart?.(msgId, plan)}>
          Retry {actionName}
        </Button>
        {onDismiss && (
          <Button
            variant="ghost"
            className="h-8 text-xs font-medium rounded-lg text-muted-foreground hover:text-foreground"
            onClick={() => onDismiss(msgId)}
          >
            Dismiss
          </Button>
        )}
      </div>
    </div>
  );
};

const PlanPendingActions: React.FC<{
  msgId: string;
  plan: ResearchPlan;
  actionName: string;
  onStart?: (msgId: string, plan: ResearchPlan) => void;
  onCancel?: (msgId: string) => void;
}> = ({ msgId, plan, actionName, onStart, onCancel }) => {
  if (plan.status !== 'draft' && plan.status !== 'refining') return null;
  const isBusy = plan.status === 'refining';

  return (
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
  );
};

/** Interactive in-chat research plan card. */
export const PlanCard: React.FC<PlanCardProps> = ({ msgId, plan, onStart, onCancel, onDismiss }) => {
  const { Icon, modeName, actionName } = getPlanModeMeta(plan);
  const badge = STATUS_BADGE[plan.status];
  const cardBorder = plan.status === 'cancelled' ? 'border-border opacity-55' : 'border-border';

  return (
    <div className={`w-full rounded-xl border bg-card shadow-card overflow-hidden transition-opacity animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none ${cardBorder}`}>
      <div className="card-rule-thin flex items-center gap-2 px-3.5 py-2.5 bg-card">
        <Icon size={13} className="text-primary shrink-0" aria-hidden="true" />
        <span className="text-[11.5px] font-medium text-muted-foreground flex-1">{modeName} · Plan</span>
        <span className={`text-[10.5px] font-medium px-2 py-0.5 rounded-md ${badge.className}`}>
          {badge.label}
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
              <div className="font-display text-[17px] leading-snug text-foreground">{plan.effectiveTopic}</div>
              {plan.effectiveTopic !== plan.topic && (
                <div className="text-[10px] text-muted-foreground mt-1 font-mono">from: "{plan.topic}"</div>
              )}
            </div>
            <PlanPipelineStrip stages={plan.stages} estMinutes={plan.estMinutes} />
            <PlanDirectivesList directives={plan.subQuestions ?? []} />
            <PlanStoppedActions msgId={msgId} plan={plan} actionName={actionName} onStart={onStart} onDismiss={onDismiss} />
            <PlanPendingActions msgId={msgId} plan={plan} actionName={actionName} onStart={onStart} onCancel={onCancel} />
          </>
        )}
      </div>
    </div>
  );
};
