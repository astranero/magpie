import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { CITATION_REGEX, normalizeCitations } from '../../../lib/citations';
import { sanitizeMarkdownUrl } from '../../../lib/markdown-safety';
import { stripInvisibleMathOps } from '../../../lib/unicode-text';
import { ResolvedCitation } from '../../types';
import { CodeBlockPre } from './CodeBlockPre';

const MARKDOWN_REMARK_PLUGINS = [remarkGfm, remarkMath];
const MARKDOWN_REHYPE_PLUGINS: NonNullable<
  React.ComponentProps<typeof ReactMarkdown>['rehypePlugins']
> = [[rehypeKatex, { strict: false, throwOnError: false }]];

const PROSE_CLASS =
  'prose prose-sm dark:prose-invert max-w-none leading-relaxed prose-p:text-foreground prose-li:text-foreground prose-headings:text-foreground prose-strong:text-foreground prose-strong:font-semibold prose-img:rounded-md prose-headings-display prose-a:text-primary prose-a:font-medium prose-code:text-foreground prose-pre:bg-muted/80 prose-pre:text-foreground prose-pre:rounded-md prose-pre:border prose-pre:border-border prose-p:my-2 prose-headings:mt-4 prose-headings:mb-1.5 prose-h2:text-[13px] prose-h3:text-xs prose-ul:my-2 prose-ol:my-2 prose-li:my-0.5 prose-ul:pl-4 prose-ol:pl-4 marker:text-muted-foreground prose-hr:my-3 prose-hr:border-border prose-table:my-2 prose-th:px-2 prose-th:py-1 prose-th:text-foreground prose-td:px-2 prose-td:py-1 prose-td:border-border prose-th:border-border first:prose-headings:mt-0';

export interface MarkdownMessageProps {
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

interface CitationGroup {
  docId: string;
  docTitle: string;
  entries: { idx: number; anchor: string; cite: ResolvedCitation }[];
}

function escapeCurrencyInMath(inner: string, includeInr = false): string {
  const base = inner
    .replace(/€/g, '\\text{EUR}')
    .replace(/£/g, '\\text{GBP}')
    .replace(/¥/g, '\\text{JPY}');
  return includeInr ? base.replace(/₹/g, '\\text{INR}') : base;
}

/**
 * Convert classic TeX delimiters `\( \)` / `\[ \]` to `$` / `$$` and guard
 * currency symbols outside/inside math while leaving code spans/fences untouched.
 */
function normalizeLatexDelimiters(text: string): string {
  const parts = text.split(/(```[\s\S]*?```|`[^`]*`)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(/(\\)?\\\[([\s\S]*?)\\\]/g, (full, esc, inner) =>
        esc ? full : `$$${escapeCurrencyInMath(inner)}$$`
      )
      .replace(/(\\)?\\\(([\s\S]*?)\\\)/g, (full, esc, inner) =>
        esc ? full : `$${escapeCurrencyInMath(inner)}$`
      )
      .replace(/(?<![\\$])\$(?=\d)/g, '\\$')
      .replace(/(\$\$[\s\S]*?\$\$|\$[^$\n]+\$)/g, block => escapeCurrencyInMath(block, true));
  }
  return parts.join('');
}

function extractAnchorOrder(text: string): string[] {
  const seen = new Set<string>();
  const patterns = [
    new RegExp(CITATION_REGEX.source, 'g'),
    /\(#cite:([a-z]\w{1,8}\.s\d+\.p\d+(?:\.\d+)?)\)/gi,
  ];
  for (const re of patterns) {
    for (const match of text.matchAll(re)) {
      if (match[1]) seen.add(match[1]);
    }
  }
  return [...seen];
}

function groupCitationsByDoc(
  anchorOrder: string[],
  citations: Map<string, ResolvedCitation>
): CitationGroup[] {
  const groups: CitationGroup[] = [];
  const groupMap = new Map<string, number>();
  anchorOrder.forEach((anchor, idx) => {
    const cite = citations.get(anchor);
    if (!cite) return;
    const existing = groupMap.get(cite.docId);
    if (existing !== undefined) {
      groups[existing].entries.push({ idx, anchor, cite });
      return;
    }
    groupMap.set(cite.docId, groups.length);
    groups.push({ docId: cite.docId, docTitle: cite.docTitle, entries: [{ idx, anchor, cite }] });
  });
  return groups;
}

function formatCiteSection(cite: ResolvedCitation): string {
  return cite.sectionPath ? ` — ${cite.sectionPath}` : '';
}

const CitationChip: React.FC<{
  anchor: string;
  cite?: ResolvedCitation;
  children: React.ReactNode;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  onOpenExternalLink?: (url: string) => void;
}> = ({ anchor, cite, children, onOpenDocument, onOpenExternalLink }) => {
  const section = cite ? formatCiteSection(cite) : '';
  const ariaLabel = cite
    ? `Citation ${String(children)}: ${cite.docTitle}${section}`
    : `Source: ${anchor}`;
  const title = cite
    ? `${cite.docTitle}${section}\n\nClick to view source`
    : `Source: ${anchor}`;

  const onActivate = () => {
    if (!cite) return;
    if (cite.docId) {
      onOpenDocument?.(cite.docId, anchor);
      return;
    }
    if (cite.docUrl) onOpenExternalLink?.(cite.docUrl);
  };

  return (
    <button
      type="button"
      className="inline-flex items-center justify-center px-1.5 mx-0.5 text-[10px] font-mono font-bold rounded bg-primary/10 text-primary border border-primary/30 cursor-pointer hover:bg-primary/20 transition-colors no-underline align-super focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      aria-label={ariaLabel}
      title={title}
      onClick={onActivate}
    >
      {children}
    </button>
  );
};

interface MarkdownLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  citations: Map<string, ResolvedCitation>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  onOpenExternalLink?: (url: string) => void;
}

const MarkdownLink: React.FC<MarkdownLinkProps> = ({
  href,
  children,
  citations,
  onOpenDocument,
  onOpenExternalLink,
  ...props
}) => {
  if (href?.startsWith('#cite:')) {
    const anchor = href.slice(6);
    return (
      <CitationChip
        anchor={anchor}
        cite={citations.get(anchor)}
        onOpenDocument={onOpenDocument}
        onOpenExternalLink={onOpenExternalLink}
      >
        {children}
      </CitationChip>
    );
  }

  if (href && /^https?:\/\//i.test(href) && onOpenExternalLink) {
    return (
      <a
        href={href}
        onClick={e => {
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

  return (
    <a href={href} target="_blank" rel="noreferrer" {...props}>
      {children}
    </a>
  );
};

const ResolvedSourcesFooter: React.FC<{
  groups: CitationGroup[];
  onOpenDocument?: (docId: string, anchorId?: string) => void;
}> = ({ groups, onOpenDocument }) => (
  <div className="mt-3 pt-2 border-t border-border/60">
    <div className="text-xs font-medium text-muted-foreground mb-1.5">Sources</div>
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

const FallbackSourcesFooter: React.FC<{
  sources: Array<{ docId: string; docTitle: string; url?: string }>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
}> = ({ sources, onOpenDocument }) => (
  <div className="mt-3 pt-2 border-t border-border/60">
    <div className="text-xs font-medium text-muted-foreground mb-1.5">Sources</div>
    <ol className="space-y-1 list-none p-0 m-0">
      {sources.map((src, idx) => (
        <li key={src.docId || idx} className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
          <span className="font-semibold text-primary shrink-0 tabular-nums">[{idx + 1}]</span>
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
);

const StreamingPlaintext: React.FC<{ rawText: string; compact?: boolean; announce: string }> = ({
  rawText,
  compact,
  announce,
}) => (
  <div>
    <div
      dir="auto"
      aria-live="off"
      className={`whitespace-pre-wrap break-words font-sans ${compact ? 'text-xs' : 'text-sm'} text-foreground`}
    >
      {rawText}
      <span
        className="inline-block w-2 h-4 ml-0.5 align-middle bg-primary/60 animate-pulse motion-reduce:animate-none"
        aria-hidden="true"
      />
    </div>
    <span className="sr-only" aria-live="polite">{announce}</span>
  </div>
);

const SourcesSection: React.FC<{
  anchorOrder: string[];
  citations: Map<string, ResolvedCitation>;
  sources?: Array<{ docId: string; docTitle: string; url?: string }>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
}> = ({ anchorOrder, citations, sources, onOpenDocument }) => {
  if (anchorOrder.length > 0 && citations.size > 0) {
    return (
      <ResolvedSourcesFooter
        groups={groupCitationsByDoc(anchorOrder, citations)}
        onOpenDocument={onOpenDocument}
      />
    );
  }
  if (sources && sources.length > 0) {
    return <FallbackSourcesFooter sources={sources} onOpenDocument={onOpenDocument} />;
  }
  return null;
};

function useCitationResolution(
  text: string,
  anchorOrder: string[],
  resolveCitations: (text: string) => Promise<ResolvedCitation[]>
): Map<string, ResolvedCitation> {
  const [citations, setCitations] = useState<Map<string, ResolvedCitation>>(new Map());

  useEffect(() => {
    let alive = true;
    if (anchorOrder.length === 0) return undefined;
    const timer = setTimeout(() => {
      const resolveText = text + '\n' + anchorOrder.map(a => `[${a}]`).join(' ');
      resolveCitations(resolveText)
        .then(list => {
          if (alive) setCitations(new Map(list.map(c => [c.anchorId, c])));
        })
        .catch(() => {});
    }, 300);
    return () => { alive = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, anchorOrder.length]);

  return citations;
}

function useStreamAnnounce(streaming: boolean | undefined, rawText: string): string {
  const wasStreamingRef = useRef(false);
  const [announce, setAnnounce] = useState('');

  useEffect(() => {
    if (wasStreamingRef.current && !streaming) setAnnounce(rawText);
    wasStreamingRef.current = !!streaming;
  }, [streaming, rawText]);

  return announce;
}

const MarkdownMessageInner: React.FC<MarkdownMessageProps> = ({
  text: rawText,
  compact,
  streaming,
  renderLive,
  resolveCitations,
  onOpenDocument,
  onOpenExternalLink,
  sources,
}) => {
  const fastPath = !!streaming && !renderLive;

  // HOOK-ORDER RULE: every hook below runs unconditionally before the fastPath return.
  const text = useMemo(
    () => (fastPath ? rawText : normalizeLatexDelimiters(normalizeCitations(stripInvisibleMathOps(rawText)))),
    [rawText, fastPath]
  );
  const anchorOrder = useMemo(() => (fastPath ? [] : extractAnchorOrder(text)), [text, fastPath]);
  const citations = useCitationResolution(text, anchorOrder, resolveCitations);
  const announce = useStreamAnnounce(streaming, rawText);
  const components = useMemo<React.ComponentProps<typeof ReactMarkdown>['components']>(
    () => ({
      pre: CodeBlockPre,
      a: linkProps => (
        <MarkdownLink
          {...linkProps}
          citations={citations}
          onOpenDocument={onOpenDocument}
          onOpenExternalLink={onOpenExternalLink}
        />
      ),
    }),
    [citations, onOpenDocument, onOpenExternalLink]
  );

  if (fastPath) return <StreamingPlaintext rawText={rawText} compact={compact} announce={announce} />;

  const processed = text.replace(
    new RegExp(CITATION_REGEX.source, 'g'),
    (_full, anchor) => `[${anchorOrder.indexOf(anchor) + 1}](#cite:${anchor})`
  );

  return (
    <div>
      <span className="sr-only" aria-live="polite">{announce}</span>
      <div dir="auto" className={`${PROSE_CLASS} ${compact ? 'text-xs' : ''}`}>
        <ReactMarkdown
          remarkPlugins={MARKDOWN_REMARK_PLUGINS}
          rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
          urlTransform={sanitizeMarkdownUrl}
          components={components}
        >
          {processed}
        </ReactMarkdown>
      </div>
      <SourcesSection anchorOrder={anchorOrder} citations={citations} sources={sources} onOpenDocument={onOpenDocument} />
    </div>
  );
};

export const MarkdownMessage = React.memo(
  MarkdownMessageInner,
  (prev, next) =>
    prev.text === next.text &&
    prev.compact === next.compact &&
    prev.streaming === next.streaming &&
    prev.renderLive === next.renderLive
);
