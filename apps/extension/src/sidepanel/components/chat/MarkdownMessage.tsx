import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import {
  buildAnchorNumberMap,
  extractAnchorOrder,
  linkifyAnchorMarkers,
  normalizeCitations,
  transformOutsideCode,
} from '../../../lib/citations';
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
  entries: { num: number; anchor: string; cite: ResolvedCitation }[];
}

export { extractAnchorOrder };

function escapeCurrencyInMath(inner: string, includeInr = false): string {
  const base = inner
    .replace(/€/g, '\\text{EUR}')
    .replace(/£/g, '\\text{GBP}')
    .replace(/¥/g, '\\text{JPY}');
  return includeInr ? base.replace(/₹/g, '\\text{INR}') : base;
}

function findUnescapedMarker(seg: string, from: number, marker: string): number {
  let j = from;
  while (j < seg.length) {
    if (seg.startsWith(marker, j)) return j;
    j += seg[j] === '\\' ? 2 : 1;
  }
  return -1;
}

function tryConsumeDelimited(
  seg: string,
  i: number,
  open: string,
  close: string,
  wrap: string
): { text: string; next: number } | null {
  if (!seg.startsWith(open, i)) return null;
  const end = findUnescapedMarker(seg, i + open.length, close);
  if (end === -1) return null;
  const inner = escapeCurrencyInMath(seg.slice(i + open.length, end), true);
  return { text: `${wrap}${inner}${wrap}`, next: end + close.length };
}

function isInvalidInlineClose(seg: string, closeIdx: number): boolean {
  const prevCh = seg[closeIdx - 1];
  const afterCh = seg[closeIdx + 1] ?? '';
  if (/\s/.test(prevCh) || prevCh === '(' || prevCh === '[') return true;
  if (prevCh === '"' && /\s/.test(seg[closeIdx - 2] ?? '')) return true;
  return afterCh === '$' || /\d/.test(afterCh);
}

function findInlineMathEnd(seg: string, openIdx: number): number {
  const nextCh = seg[openIdx + 1];
  if (!nextCh || /\s/.test(nextCh) || nextCh === '$') return -1;
  let j = openIdx + 1;
  while (j < seg.length) {
    const ch = seg[j];
    if (ch === '\n') return -1;
    if (ch === '\\') { j += 2; continue; }
    if (ch === '$') return isInvalidInlineClose(seg, j) ? -1 : j;
    j += 1;
  }
  return -1;
}

function consumeBackslashToken(seg: string, i: number): { text: string; next: number } {
  const delimited =
    tryConsumeDelimited(seg, i, '\\[', '\\]', '$$') ??
    tryConsumeDelimited(seg, i, '\\(', '\\)', '$');
  if (delimited) return delimited;
  const next = seg[i + 1];
  if (next === '\\' || next === '$') return { text: seg.slice(i, i + 2), next: i + 2 };
  return { text: '\\', next: i + 1 };
}

function consumeDollarToken(seg: string, i: number): { text: string; next: number } {
  const display = tryConsumeDelimited(seg, i, '$$', '$$', '$$');
  if (display) return display;
  if (seg[i + 1] === '$') return { text: '$$', next: i + 2 };
  const end = findInlineMathEnd(seg, i);
  if (end !== -1) {
    return { text: `$${escapeCurrencyInMath(seg.slice(i + 1, end), true)}$`, next: end + 1 };
  }
  return { text: /\d/.test(seg[i + 1] ?? '') ? '\\$' : '$', next: i + 1 };
}

function normalizeLatexSegment(seg: string): string {
  let out = '';
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i];
    if (ch === '\\') {
      const tok = consumeBackslashToken(seg, i);
      out += tok.text;
      i = tok.next;
    } else if (ch === '$') {
      const tok = consumeDollarToken(seg, i);
      out += tok.text;
      i = tok.next;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/**
 * Convert classic TeX delimiters `\( \)` / `\[ \]` to `$` / `$$` and guard
 * currency symbols outside/inside math while leaving code spans/fences untouched.
 */
export function normalizeLatexDelimiters(text: string): string {
  return transformOutsideCode(text, normalizeLatexSegment);
}

export function linkifyCitations(text: string, anchorOrder: string[]): string {
  return linkifyAnchorMarkers(text, anchorOrder);
}

function groupCitationsByDoc(
  anchorOrder: string[],
  citations: Map<string, ResolvedCitation>,
  anchorNumbers: Map<string, number>
): CitationGroup[] {
  const groups: CitationGroup[] = [];
  const groupMap = new Map<string, number>();
  anchorOrder.forEach((anchor, idx) => {
    const cite = citations.get(anchor);
    if (!cite) return;
    const num = anchorNumbers.get(anchor) ?? idx + 1;
    const existing = groupMap.get(cite.docId);
    if (existing !== undefined) {
      groups[existing].entries.push({ num, anchor, cite });
      return;
    }
    groupMap.set(cite.docId, groups.length);
    groups.push({ docId: cite.docId, docTitle: cite.docTitle, entries: [{ num, anchor, cite }] });
  });
  return groups.sort(
    (a, b) => Math.min(...a.entries.map(e => e.num)) - Math.min(...b.entries.map(e => e.num))
  );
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
      className="inline-flex items-center justify-center px-1.5 py-[0.5px] mx-0.5 text-[10px] font-mono font-semibold rounded-md bg-primary/12 text-primary border border-primary/25 cursor-pointer hover:bg-primary/22 transition-colors no-underline align-super focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      aria-label={ariaLabel}
      title={title}
      onClick={onActivate}
    >
      {children}
    </button>
  );
};

interface MarkdownLinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  node?: unknown;
  citations: Map<string, ResolvedCitation>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  onOpenExternalLink?: (url: string) => void;
}

const MarkdownLink: React.FC<MarkdownLinkProps> = ({
  node: _node,
  href,
  children,
  citations,
  onOpenDocument,
  onOpenExternalLink,
  ...props
}) => {
  void _node;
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
  <div className="mt-3.5 pt-2.5 border-t border-border/60">
    <div className="text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground/80 mb-1.5">
      Sources
    </div>
    <ol className="space-y-1 list-none p-0 m-0">
      {groups.map(group => {
        const nums = [...new Set(group.entries.map(e => e.num))].sort((a, b) => a - b);
        const firstAnchor = group.entries[0].anchor;
        return (
          <li key={group.docId} className="flex items-start gap-1.5 text-[11.5px] text-muted-foreground">
            <span className="font-mono text-[10.5px] font-semibold text-primary shrink-0 tabular-nums">
              {nums.map(n => `[${n}]`).join('')}
            </span>
            <button
              onClick={() => group.docId && onOpenDocument?.(group.docId, firstAnchor)}
              className="text-left cursor-pointer bg-transparent border-none p-0 hover:text-foreground hover:underline transition-colors leading-snug truncate max-w-[310px]"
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
  <div className="mt-3.5 pt-2.5 border-t border-border/60">
    <div className="text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-foreground/80 mb-1.5">
      Sources
    </div>
    <ol className="space-y-1 list-none p-0 m-0">
      {sources.map((src, idx) => (
        <li key={src.docId || idx} className="flex items-start gap-1.5 text-[11.5px] text-muted-foreground">
          <span className="font-mono text-[10.5px] font-semibold text-primary shrink-0 tabular-nums">[{idx + 1}]</span>
          <button
            onClick={() => src.docId && onOpenDocument?.(src.docId)}
            className="text-left cursor-pointer bg-transparent border-none p-0 hover:text-foreground hover:underline transition-colors leading-snug truncate max-w-[310px]"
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
  anchorNumbers: Map<string, number>;
  citations: Map<string, ResolvedCitation>;
  sources?: Array<{ docId: string; docTitle: string; url?: string }>;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
}> = ({ anchorOrder, anchorNumbers, citations, sources, onOpenDocument }) => {
  if (anchorOrder.length > 0 && citations.size > 0) {
    return (
      <ResolvedSourcesFooter
        groups={groupCitationsByDoc(anchorOrder, citations, anchorNumbers)}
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
    if (anchorOrder.length === 0) {
      setCitations(prev => (prev.size === 0 ? prev : new Map()));
      return undefined;
    }
    const timer = setTimeout(() => {
      const resolveText = text + '\n' + anchorOrder.map(a => `[${a}]`).join(' ');
      resolveCitations(resolveText)
        .then(list => {
          if (alive) setCitations(new Map(list.map(c => [c.anchorId, c])));
        })
        .catch(() => {});
    }, 300);
    return () => { alive = false; clearTimeout(timer); };
  }, [text, anchorOrder, resolveCitations]);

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
  const anchorNumbers = useMemo(
    () => (fastPath ? new Map<string, number>() : buildAnchorNumberMap(text, anchorOrder)),
    [text, anchorOrder, fastPath]
  );
  const citations = useCitationResolution(text, anchorOrder, resolveCitations);
  const announce = useStreamAnnounce(streaming, rawText);
  const components = useMemo<React.ComponentProps<typeof ReactMarkdown>['components']>(
    () => ({
      pre: CodeBlockPre,
      a: ({ node: _node, ...linkProps }) => {
        void _node;
        return (
          <MarkdownLink
            {...linkProps}
            citations={citations}
            onOpenDocument={onOpenDocument}
            onOpenExternalLink={onOpenExternalLink}
          />
        );
      },
    }),
    [citations, onOpenDocument, onOpenExternalLink]
  );

  if (fastPath) return <StreamingPlaintext rawText={rawText} compact={compact} announce={announce} />;

  const processed = linkifyAnchorMarkers(text, anchorOrder, anchorNumbers);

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
      <SourcesSection
        anchorOrder={anchorOrder}
        anchorNumbers={anchorNumbers}
        citations={citations}
        sources={sources}
        onOpenDocument={onOpenDocument}
      />
    </div>
  );
};

export const MarkdownMessage = React.memo(MarkdownMessageInner);
