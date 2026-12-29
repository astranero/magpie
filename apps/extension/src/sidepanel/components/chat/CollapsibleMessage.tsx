import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';

const COLLAPSE_WORD_THRESHOLD = 150;

export interface CollapsibleMessageProps {
  text: string;
  streaming?: boolean;
  /** Render open by default (still collapsible) — used for /teach lessons. */
  defaultExpanded?: boolean;
  children: React.ReactNode;
}

const CollapseToggleButton: React.FC<{
  expanded: boolean;
  wordCount: number;
  contentId: string;
  onToggle: () => void;
}> = ({ expanded, wordCount, contentId, onToggle }) => {
  if (!expanded) {
    return (
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={false}
        aria-controls={contentId}
        aria-label={`Expand message (${wordCount} words)`}
        className="absolute bottom-0 left-0 right-0 h-16 flex items-end justify-center pb-1 bg-gradient-to-t from-card to-transparent hover:from-card/90 transition-colors cursor-pointer w-full"
      >
        <span className="flex items-center gap-1 rounded-full bg-card border border-border px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground shadow-sm">
          <ChevronDown size={10} />
          {wordCount} words
        </span>
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={true}
      aria-controls={contentId}
      aria-label="Collapse message"
      className="mt-2 flex items-center gap-1 rounded-full border border-border px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:border-primary/50 transition-colors"
    >
      <ChevronUp size={10} />
      Collapse
    </button>
  );
};

export const CollapsibleMessage: React.FC<CollapsibleMessageProps> = ({
  text,
  streaming,
  defaultExpanded,
  children,
}) => {
  const wordCount = useMemo(() => text.split(/\s+/).filter(Boolean).length, [text]);
  const isLong = wordCount > COLLAPSE_WORD_THRESHOLD;
  const [expanded, setExpanded] = useState(!!defaultExpanded);
  const contentRef = useRef<HTMLDivElement>(null);
  const contentId = useId();
  const isCollapsed = isLong && !streaming && !expanded;

  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    if (isCollapsed) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }, [isCollapsed]);

  if (!isLong || streaming) return <>{children}</>;

  return (
    <div className="relative">
      <div id={contentId} ref={contentRef} className={expanded ? undefined : 'max-h-64 overflow-hidden'}>
        {children}
      </div>
      <CollapseToggleButton
        expanded={expanded}
        wordCount={wordCount}
        contentId={contentId}
        onToggle={() => setExpanded(v => !v)}
      />
    </div>
  );
};
