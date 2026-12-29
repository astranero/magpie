import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { reasoningTail } from '../../../lib/reasoning-stream';
import { FlyingMagpie } from '../FlyingMagpie';

function formatElapsed(elapsed: number): string {
  return elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
}

const ReasoningPreview: React.FC<{
  reasoning: string;
  tail: string;
  open: boolean;
  onToggle: () => void;
}> = ({ reasoning, tail, open, onToggle }) => {
  if (!tail) return null;
  return (
    <div className="mt-2 pt-2 border-t border-border/60">
      <button
        type="button"
        onClick={onToggle}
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
  );
};

/** Live "model is working" indicator with phase label, elapsed timer, and reasoning preview. */
export const ThinkingIndicator: React.FC<{ phase?: string; reasoning: string }> = ({
  phase,
  reasoning,
}) => {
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
            <FlyingMagpie size={22} className="-ml-0.5" />
            <span className="text-xs text-muted-foreground font-medium" aria-live="polite">{label}</span>
            {elapsed >= 3 && (
              <span className="text-[10px] font-mono text-muted-foreground/70 tabular-nums" aria-hidden="true">
                {formatElapsed(elapsed)}
              </span>
            )}
          </div>
          <ReasoningPreview reasoning={reasoning} tail={tail} open={open} onToggle={() => setOpen(o => !o)} />
        </div>
      </div>
    </div>
  );
};
