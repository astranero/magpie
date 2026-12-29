import React from 'react';
import { SlashCommand } from '../../../lib/commands';

export interface SlashPaletteProps {
  matches: SlashCommand[];
  paletteIdx: number;
  onHover: (idx: number) => void;
  onSelect: (cmd: SlashCommand) => void;
}

const KIND_LABELS: Partial<Record<SlashCommand['kind'], { label: string; className: string }>> = {
  research: { label: 'research', className: 'text-primary border-primary/30 bg-primary/10' },
  prompt: { label: 'lens', className: 'text-muted-foreground border-border bg-muted/40' },
};

function commandArgHint(c: SlashCommand): string {
  if (c.takesArg) return '<topic>';
  return c.cmd === '/analyze' ? '[focus]' : '';
}

/** Accessible listbox popup for `/` slash-command autocomplete. */
export const SlashPalette: React.FC<SlashPaletteProps> = ({
  matches,
  paletteIdx,
  onHover,
  onSelect,
}) => {
  if (matches.length === 0) return null;

  return (
    <div
      id="cmd-palette"
      role="listbox"
      aria-label="Command suggestions"
      className="absolute bottom-full left-0 mb-2 w-full bg-popover rounded-lg border border-border shadow-card p-1 z-50 animate-in fade-in slide-in-from-bottom-2 motion-reduce:animate-none max-h-72 overflow-y-auto no-scrollbar"
    >
      {matches.map((c, i) => {
        const argHint = commandArgHint(c);
        const kindBadge = KIND_LABELS[c.kind];
        return (
          <div
            key={c.cmd}
            id={`cmd-opt-${i}`}
            role="option"
            aria-selected={i === paletteIdx}
            className={`flex items-center gap-2.5 px-2.5 py-1.5 cursor-pointer rounded-md transition-colors ${
              i === paletteIdx ? 'bg-accent' : 'hover:bg-accent/60'
            }`}
            onMouseEnter={() => onHover(i)}
            onClick={() => onSelect(c)}
          >
            <div className="flex items-baseline gap-1.5 shrink-0 min-w-[128px]">
              <span className="font-mono font-semibold text-sm text-foreground">{c.cmd}</span>
              {argHint && <span className="font-mono text-[10px] text-muted-foreground/70">{argHint}</span>}
            </div>
            <span className="text-muted-foreground text-[11px] leading-snug truncate flex-1">{c.desc}</span>
            {kindBadge && (
              <span className={`shrink-0 text-[9px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded border ${kindBadge.className}`}>
                {kindBadge.label}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
};
