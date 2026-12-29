import React from 'react';
import { MagpieEmptyIllustration } from '../BrandMark';

const STARTER_COMMANDS = [
  { cmd: '/research', desc: 'Search the web, get a cited report' },
  { cmd: '/deepresearch', desc: 'Deeper: web + papers + news, cross-checked' },
  { cmd: '/analyze', desc: 'Summarize everything in this workspace' },
  { cmd: '/create-skill', desc: 'Turn your findings into a reusable command' },
] as const;

/** Empty-chat hero illustration and starter slash-command card. */
export const EmptyChatState: React.FC<{ onPickCommand: (value: string) => void }> = ({
  onPickCommand,
}) => (
  <>
    <div className="flex flex-col items-center gap-2 pt-8 pb-3 text-center">
      <MagpieEmptyIllustration size={72} className="text-muted-foreground mb-2" />
      <div className="font-display text-xl text-foreground">Ask your treasure trove</div>
      <div className="w-8 border-t-2 border-[hsl(var(--rule)/0.6)]" aria-hidden="true" />
      <div className="text-xs text-muted-foreground max-w-[250px] leading-relaxed">
        Everything you've collected is searchable. Answers cite their sources.
      </div>
    </div>

    <div className="rounded-xl border border-border bg-card shadow-card overflow-hidden text-xs">
      <div className="card-rule-thin px-4 pt-2.5 pb-2 text-xs font-medium text-muted-foreground">
        Start here
      </div>
      <div className="p-2.5 space-y-0.5">
        {STARTER_COMMANDS.map(({ cmd, desc }) => (
          <button
            key={cmd}
            type="button"
            onClick={() => onPickCommand(cmd + ' ')}
            className="w-full flex items-baseline gap-2 text-left hover:bg-accent transition-colors px-1.5 py-1.5 rounded-md"
          >
            <span className="font-mono font-bold text-primary shrink-0">{cmd}</span>
            <span className="text-muted-foreground truncate">{desc}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={() => onPickCommand('/help')}
          className="text-muted-foreground/70 hover:text-muted-foreground transition-colors mt-1 px-1.5 text-[11px]"
        >
          All commands: <span className="font-mono">/help</span> →
        </button>
      </div>
    </div>
  </>
);
