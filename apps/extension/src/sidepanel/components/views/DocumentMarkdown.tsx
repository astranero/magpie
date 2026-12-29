import React, { RefObject } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { LocalDocument, ResolvedCitation } from '../../types';
import { sanitizeMarkdownUrl } from '../../../lib/markdown-safety';
import { MagpieImage } from '../MagpieImage';
import {
  ChunkHighlight,
  linkifyDocumentAnchors,
  snapHighlightBounds,
} from './documentHighlight';

function formatCitationSummary(cite: ResolvedCitation): string {
  return cite.sectionPath ? `${cite.docTitle} — ${cite.sectionPath}` : cite.docTitle;
}

const CitationChip: React.FC<{
  anchor: string;
  cite?: ResolvedCitation;
  children?: React.ReactNode;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  onOpenExternalLink?: (url: string) => void;
}> = ({ anchor, cite, children, onOpenDocument, onOpenExternalLink }) => {
  const summary = cite ? formatCitationSummary(cite) : null;
  const ariaLabel = summary ? `Citation ${String(children)}: ${summary}` : `Source: ${anchor}`;
  const title = summary ? `${summary}\n\nClick to view source` : `Source: ${anchor}`;

  const handleClick = () => {
    if (cite?.docId) onOpenDocument?.(cite.docId, anchor);
    else if (cite?.docUrl) onOpenExternalLink?.(cite.docUrl);
  };

  return (
    <button
      type="button"
      className="inline-flex items-center justify-center px-1.5 mx-0.5 text-[10px] font-mono font-bold rounded bg-primary/10 text-primary border border-primary/30 cursor-pointer hover:bg-primary/20 transition-colors no-underline align-super focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
      aria-label={ariaLabel}
      title={title}
      onClick={handleClick}
    >
      {children}
    </button>
  );
};

const ExternalLinkAnchor: React.FC<{
  href: string;
  children?: React.ReactNode;
  onOpenExternalLink: (url: string) => void;
  rest: React.AnchorHTMLAttributes<HTMLAnchorElement>;
}> = ({ href, children, onOpenExternalLink, rest }) => (
  <a
    href={href}
    onClick={(e: React.MouseEvent) => {
      if (e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      onOpenExternalLink(href);
    }}
    title={`${href}\n\nClick: open in current tab · Cmd/Ctrl-click: new tab · /follow for in-panel preview`}
    {...rest}
  >
    {children}
  </a>
);

const MarkdownLink: React.FC<{
  href?: string;
  children?: React.ReactNode;
  citations?: Map<string, ResolvedCitation>;
  onOpenExternalLink?: (url: string) => void;
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  rest: React.AnchorHTMLAttributes<HTMLAnchorElement>;
}> = ({ href, children, citations, onOpenExternalLink, onOpenDocument, rest }) => {
  if (!href) {
    return <span>{children}</span>;
  }
  if (href.startsWith('#cite:')) {
    const anchor = href.slice(6);
    return (
      <CitationChip
        anchor={anchor}
        cite={citations?.get(anchor)}
        onOpenDocument={onOpenDocument}
        onOpenExternalLink={onOpenExternalLink}
      >
        {children}
      </CitationChip>
    );
  }
  if (href.startsWith('#')) {
    return <a href={href} {...rest}>{children}</a>;
  }
  if (/^https?:\/\//i.test(href) && onOpenExternalLink) {
    return (
      <ExternalLinkAnchor href={href} onOpenExternalLink={onOpenExternalLink} rest={rest}>
        {children}
      </ExternalLinkAnchor>
    );
  }
  return <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>{children}</a>;
};

/** Shared markdown link renderer: `#cite:` anchors become chunk-jump chips;
 *  http(s) links open in-panel by default, real tab on Cmd/Ctrl-click. */
export function makeMdComponents(
  onOpenExternalLink?: (url: string) => void,
  citations?: Map<string, ResolvedCitation>,
  onOpenDocument?: (docId: string, anchorId?: string) => void,
  docId?: string,
): Components {
  return {
    img: ({ src, alt }) => (
      <MagpieImage src={src} alt={alt} docId={docId} className="max-w-full rounded-lg border border-border my-2" />
    ),
    a: ({ href, children, node: _node, ...rest }) => {
      void _node;
      return (
        <MarkdownLink
          href={href}
          citations={citations}
          onOpenExternalLink={onOpenExternalLink}
          onOpenDocument={onOpenDocument}
          rest={rest}
        >
          {children}
        </MarkdownLink>
      );
    },
  };
}

const MarkdownBlock: React.FC<{
  components: Components;
  children: string;
}> = ({ components, children }) => (
  <ReactMarkdown
    remarkPlugins={[remarkGfm, remarkMath]}
    rehypePlugins={[[rehypeKatex, { strict: false, throwOnError: false }]]}
    urlTransform={sanitizeMarkdownUrl}
    components={components}
  >
    {children}
  </ReactMarkdown>
);

const UnlocatedHighlightView: React.FC<{
  highlightText: string;
  fullText: string;
  rawContent: string;
  showRaw: boolean;
  anchorOrder: string[];
  highlightRef: RefObject<HTMLDivElement>;
  mdComponents: Components;
}> = ({ highlightText, fullText, rawContent, showRaw, anchorOrder, highlightRef, mdComponents }) => (
  <>
    <div ref={highlightRef} className="rounded-lg border border-primary/50 bg-primary/5 shadow-card p-3 mb-4">
      <div className="text-xs font-medium text-primary mb-2 pb-1.5 border-b-2 border-primary/20">
        [CITED] Position not found — doc may have changed
      </div>
      <MarkdownBlock components={mdComponents}>
        {linkifyDocumentAnchors(highlightText, anchorOrder)}
      </MarkdownBlock>
    </div>
    <MarkdownBlock components={mdComponents}>
      {showRaw ? rawContent : linkifyDocumentAnchors(fullText, anchorOrder)}
    </MarkdownBlock>
  </>
);

const SlicedHighlightView: React.FC<{
  fullText: string;
  charStart: number;
  charEnd: number;
  fmLength: number;
  showRaw: boolean;
  anchorOrder: string[];
  highlightRef: RefObject<HTMLDivElement>;
  mdComponents: Components;
}> = ({ fullText, charStart, charEnd, fmLength, showRaw, anchorOrder, highlightRef, mdComponents }) => {
  const { start, end } = snapHighlightBounds(fullText, charStart + fmLength, charEnd + fmLength);
  const formatSegment = (seg: string) => (showRaw ? seg : linkifyDocumentAnchors(seg, anchorOrder));
  const before = fullText.slice(0, start);
  const highlighted = fullText.slice(start, end);
  const after = fullText.slice(end);
  return (
    <>
      {before && <MarkdownBlock components={mdComponents}>{formatSegment(before)}</MarkdownBlock>}
      <div
        ref={highlightRef}
        className="rounded-r-xl border border-primary/25 border-l-2 border-l-primary bg-primary/[0.07] px-3.5 py-2.5 my-3 transition-all duration-300"
      >
        <div className="inline-flex items-center px-1.5 py-0.5 rounded bg-primary/15 text-primary font-mono text-[10px] font-semibold tracking-wide mb-2">
          [CITED]
        </div>
        <MarkdownBlock components={mdComponents}>{formatSegment(highlighted)}</MarkdownBlock>
      </div>
      {after && <MarkdownBlock components={mdComponents}>{formatSegment(after)}</MarkdownBlock>}
    </>
  );
};

export const DocumentContent: React.FC<{
  document: LocalDocument;
  highlight: ChunkHighlight | null;
  highlightRef: RefObject<HTMLDivElement>;
  showRaw: boolean;
  body: string;
  content: string;
  contentToRender: string;
  anchorOrder: string[];
  mdComponents: Components;
}> = ({
  document,
  highlight,
  highlightRef,
  showRaw,
  body,
  content,
  contentToRender,
  anchorOrder,
  mdComponents,
}) => {
  if (!highlight || !document.content) {
    const rendered = showRaw ? contentToRender : linkifyDocumentAnchors(contentToRender, anchorOrder);
    return <MarkdownBlock components={mdComponents}>{rendered}</MarkdownBlock>;
  }
  const fullText = showRaw ? content : body;
  if (highlight.charStart < 0 || highlight.charEnd < 0) {
    return (
      <UnlocatedHighlightView
        highlightText={highlight.text}
        fullText={fullText}
        rawContent={content}
        showRaw={showRaw}
        anchorOrder={anchorOrder}
        highlightRef={highlightRef}
        mdComponents={mdComponents}
      />
    );
  }
  const fmLength = showRaw ? document.content.length - body.length : 0;
  return (
    <SlicedHighlightView
      fullText={fullText}
      charStart={highlight.charStart}
      charEnd={highlight.charEnd}
      fmLength={fmLength}
      showRaw={showRaw}
      anchorOrder={anchorOrder}
      highlightRef={highlightRef}
      mdComponents={mdComponents}
    />
  );
};
