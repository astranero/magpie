import React from 'react';
import { ArrowUpRight, Compass, Layers, Microscope, Wand2 } from 'lucide-react';
import { VesperEmptyMark } from '../BrandMark';

const STARTER_COMMANDS = [
  { cmd: '/research', desc: 'Search the web for a cited report', Icon: Compass },
  { cmd: '/deepresearch', desc: 'Web + academic papers + news, cross-checked', Icon: Microscope },
  { cmd: '/analyze', desc: 'Synthesize everything in this workspace', Icon: Layers },
  { cmd: '/create-skill', desc: 'Turn findings into a reusable command', Icon: Wand2 },
] as const;

/** Minimal Linear / Arc empty-chat view with quick-launch slash commands. */
export const EmptyChatState: React.FC<{ onPickCommand: (value: string) => void }> = ({
  onPickCommand,
}) => (
  <div className="flex flex-col items-center justify-center pt-10 pb-2 gap-6">
    <div className="flex flex-col items-center gap-2.5 text-center">
      <VesperEmptyMark size={46} className="shadow-card rounded-xl" />
      <div className="space-y-1">
        <h1 className="font-display text-[17px] tracking-[-0.025em] text-foreground">
          What are you researching?
        </h1>
        <p className="text-xs text-muted-foreground max-w-[260px] leading-relaxed">
          Grounded in your library. Every claim linked to its source.
        </p>
      </div>
    </div>

    <div className="w-full rounded-xl border border-border/75 bg-card/75 shadow-card overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-border/60">
        <span className="text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground">
          Start here
        </span>
        <button
          type="button"
          onClick={() => onPickCommand('/help')}
          className="text-[10.5px] font-mono text-muted-foreground/80 hover:text-primary transition-colors"
        >
          /help →
        </button>
      </div>
      <div className="divide-y divide-border/50">
        {STARTER_COMMANDS.map(({ cmd, desc, Icon }) => (
          <button
            key={cmd}
            type="button"
            onClick={() => onPickCommand(cmd + ' ')}
            className="group w-full flex items-center gap-2.5 text-left px-3 py-2.5 hover:bg-accent/70 transition-colors"
          >
            <span className="h-6 w-6 rounded-md bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <Icon size={12} aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="font-mono text-xs font-medium text-foreground group-hover:text-primary transition-colors">
                {cmd}
              </div>
              <div className="text-[11px] text-muted-foreground truncate leading-snug">
                {desc}
              </div>
            </div>
            <ArrowUpRight
              size={12}
              aria-hidden="true"
              className="text-muted-foreground/40 group-hover:text-foreground transition-colors shrink-0"
            />
          </button>
        ))}
      </div>
    </div>
  </div>
);
