import React, { useState } from 'react';
import { XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { diagnoseError } from '../../../lib/error-recovery';

function resolvePrimaryAction(
  action: ReturnType<typeof diagnoseError>['action'],
  actionLabel: string | null,
  onSettings?: () => void,
  onRetry?: () => void
): { run?: () => void; label: string | null } {
  if (action === 'settings') return { run: onSettings, label: actionLabel };
  if (action === 'retry') return { run: onRetry, label: actionLabel };
  return { run: undefined, label: null };
}

/** Failed turn card with diagnosed cause, recovery action, and folded raw details. */
export const ErrorRecovery: React.FC<{
  raw: string;
  onSettings?: () => void;
  onRetry?: () => void;
}> = ({ raw, onSettings, onRetry }) => {
  const [showDetail, setShowDetail] = useState(false);
  const d = diagnoseError(raw);
  const act = resolvePrimaryAction(d.action, d.actionLabel, onSettings, onRetry);
  const hasDetail = !!d.detail && d.detail !== d.title;

  return (
    <div className="w-full rounded-lg border border-red-500/30 bg-red-500/5 px-3 py-2.5 space-y-2">
      <div className="flex items-start gap-2">
        <XCircle size={14} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" aria-hidden="true" />
        <span className="text-xs text-foreground/90 leading-snug">{d.title}</span>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        {act.run && act.label && (
          <Button size="sm" className="h-7 text-xs rounded-md" onClick={act.run}>
            {act.label}
          </Button>
        )}
        {d.action !== 'retry' && onRetry && (
          <Button size="sm" variant="ghost" className="h-7 text-xs rounded-md text-muted-foreground" onClick={onRetry}>
            Retry
          </Button>
        )}
        {hasDetail && (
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
