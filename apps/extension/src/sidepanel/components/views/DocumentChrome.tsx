import React, { RefObject, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, ExternalLink, FileText, Check, MessageSquare, Search, Tag } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { LocalDocument, ResolvedCitation } from '../../types';
import {
  ChunkHighlight,
  formatBibtex,
  formatFmKey,
  locateChunkInBody,
  prettyFmValue,
  safeHttpUrl,
  stripFrontmatter,
} from './documentHighlight';

interface ChunkResponse {
  success?: boolean;
  chunk?: { text?: string };
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  );
}

function resolveChunkHighlight(
  res: ChunkResponse | undefined,
  content: string | undefined,
): ChunkHighlight | null {
  if (chrome.runtime?.lastError || !res?.success || !res.chunk) return null;
  const fullText = stripFrontmatter(content || '');
  return locateChunkInBody(fullText, res.chunk.text || '');
}

function requestChunkHighlight(
  anchorId: string,
  content: string | undefined,
  onResolved: (value: ChunkHighlight | null) => void,
): () => void {
  let alive = true;
  chrome.runtime.sendMessage(
    { action: 'GET_CHUNK_BY_ANCHOR', anchorId },
    (res: ChunkResponse) => {
      if (alive) onResolved(resolveChunkHighlight(res, content));
    },
  );
  return () => {
    alive = false;
  };
}

function clearCitationMap(prev: Map<string, ResolvedCitation>): Map<string, ResolvedCitation> {
  return prev.size === 0 ? prev : new Map();
}

function scheduleDocumentCitations(
  citeBody: string,
  anchorOrder: string[],
  resolveCitations: (text: string) => Promise<ResolvedCitation[]>,
  onUpdate: (next: Map<string, ResolvedCitation>) => void,
): () => void {
  let alive = true;
  const timer = setTimeout(() => {
    // parseResponseCitations only scans raw [anchor] markers; anchors that
    // arrive inside #cite links are appended as raw markers so they resolve.
    const resolveText = citeBody + '\n' + anchorOrder.map(a => `[${a}]`).join(' ');
    resolveCitations(resolveText)
      .then(list => {
        if (alive) onUpdate(new Map(list.map(c => [c.anchorId, c])));
      })
      .catch(() => {
        if (alive) onUpdate(new Map());
      });
  }, 150);
  return () => {
    alive = false;
    clearTimeout(timer);
  };
}

/** Fetches the highlighted chunk for `highlightAnchorId` and scrolls it into view. */
export function useChunkHighlight(
  highlightAnchorId: string | null | undefined,
  document: LocalDocument | null,
  highlightRef: RefObject<HTMLDivElement>,
): ChunkHighlight | null {
  const [highlight, setHighlight] = useState<ChunkHighlight | null>(null);

  useEffect(() => {
    if (!highlightAnchorId || typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      setHighlight(null);
      return;
    }
    return requestChunkHighlight(highlightAnchorId, document?.content, setHighlight);
  }, [highlightAnchorId, document]);

  useEffect(() => {
    if (!highlight || !highlightRef.current) return;
    const timer = setTimeout(() => {
      const behavior: ScrollBehavior = prefersReducedMotion() ? 'auto' : 'smooth';
      highlightRef.current?.scrollIntoView({ behavior, block: 'center' });
    }, 100);
    return () => clearTimeout(timer);
  }, [highlight, highlightRef]);

  return highlight;
}

/** Resolves inline `[anchor]` markers to source doc/chunk records (debounced). */
export function useDocumentCitations(
  citeBody: string,
  anchorOrder: string[],
  resolveCitations?: (text: string) => Promise<ResolvedCitation[]>,
): Map<string, ResolvedCitation> {
  const [citations, setCitations] = useState<Map<string, ResolvedCitation>>(new Map());

  useEffect(() => {
    setCitations(clearCitationMap);
    if (!resolveCitations || anchorOrder.length === 0) return;
    return scheduleDocumentCitations(citeBody, anchorOrder, resolveCitations, setCitations);
  }, [citeBody, anchorOrder, resolveCitations]);

  return citations;
}

const MetadataFieldValue: React.FC<{ fieldKey: string; value: string }> = ({ fieldKey, value }) => {
  const safeUrl = safeHttpUrl(value);
  if (safeUrl) {
    return (
      <a
        href={safeUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary hover:underline break-all inline-flex items-center gap-1 group"
      >
        {value}
        <ExternalLink size={10} className="opacity-0 group-hover:opacity-100 transition-opacity" />
      </a>
    );
  }
  return <span className="break-words font-medium">{prettyFmValue(fieldKey, value)}</span>;
};

export const DocumentMetadataCard: React.FC<{
  fmFields: Array<[string, string]>;
  fmTags: string[];
  showRaw: boolean;
  onToggleRaw: () => void;
  onTagClick?: (tag: string) => void;
}> = ({ fmFields, fmTags, showRaw, onToggleRaw, onTagClick }) => {
  // `created` duplicates `captured`'s date; skip it in the card
  const cardFields = fmFields.filter(([k]) => k !== 'title' && k !== 'created');
  return (
    <div className="mb-6 rounded-xl border border-border bg-card/60 backdrop-blur-sm shadow-sm p-4 animate-in fade-in slide-in-from-top-1 duration-200 motion-reduce:animate-none">
      <div className="flex items-center justify-between border-b border-border/60 pb-2 mb-3">
        <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <FileText size={14} className="text-muted-foreground" />
          Document Metadata
        </div>
        <button
          type="button"
          onClick={onToggleRaw}
          className="text-[10px] font-medium text-muted-foreground/60 hover:text-primary hover:bg-accent px-1.5 py-0.5 rounded transition-all"
          title="Toggle raw markdown (with YAML frontmatter)"
        >
          {showRaw ? 'Rendered view' : 'Raw Markdown'}
        </button>
      </div>

      <dl className="grid grid-cols-[6.5rem_1fr] gap-x-4 gap-y-2 text-xs items-center">
        {cardFields.map(([k, v]) => (
          <React.Fragment key={k}>
            <dt className="text-muted-foreground font-medium truncate">{formatFmKey(k)}</dt>
            <dd className="min-w-0 font-sans text-foreground">
              <MetadataFieldValue fieldKey={k} value={v} />
            </dd>
          </React.Fragment>
        ))}

        {fmTags.length > 0 && (
          <>
            <dt className="text-muted-foreground font-medium">Tags</dt>
            <dd className="min-w-0 flex flex-wrap gap-1.5">
              {fmTags.map(t => (
                <button
                  key={t}
                  type="button"
                  onClick={() => onTagClick?.(t)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-primary/20 bg-primary/5 hover:bg-primary/10 text-primary text-[10px] font-semibold transition-all duration-200 hover:scale-105 active:scale-95 motion-reduce:transition-none motion-reduce:transform-none cursor-pointer shadow-sm"
                  title={`Filter by tag "${t}"`}
                >
                  <Tag size={9} />
                  {t}
                </button>
              ))}
            </dd>
          </>
        )}
      </dl>
    </div>
  );
};

const CiteButton: React.FC<{ document: LocalDocument }> = ({ document }) => {
  const [citeCopied, setCiteCopied] = useState(false);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = () => {
    const writeText = typeof navigator !== 'undefined' ? navigator.clipboard?.writeText : undefined;
    if (typeof writeText !== 'function') return;
    Promise.resolve(writeText.call(navigator.clipboard, formatBibtex(document))).then(
      () => {
        if (!mountedRef.current) return;
        setCiteCopied(true);
        if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current);
        resetTimerRef.current = setTimeout(() => {
          resetTimerRef.current = null;
          setCiteCopied(false);
        }, 2000);
      },
      () => {},
    );
  };

  return (
    <Button
      variant="ghost"
      size="xs"
      className="shrink-0 h-7 px-2 font-mono text-[11px] rounded-md text-muted-foreground hover:text-foreground border border-border/60 bg-card/70"
      title="Copy BibTeX citation to clipboard"
      onClick={handleCopy}
    >
      {citeCopied ? (
        <><Check size={12} className="mr-1 text-emerald-500" aria-hidden="true" /> Copied</>
      ) : (
        <><FileText size={12} className="mr-1" aria-hidden="true" /> Cite</>
      )}
    </Button>
  );
};

const HEADER_ICON_BTN_CLS =
  'h-7 w-7 inline-flex items-center justify-center hover:bg-accent text-muted-foreground hover:text-foreground transition-colors rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

const DocumentHeaderActions: React.FC<{
  document: LocalDocument;
  externalUrl: string | null;
  findOpen?: boolean;
  onToggleFind?: () => void;
  onDownloadDoc?: (doc: LocalDocument) => void;
  onAskAboutDocument?: (doc: LocalDocument) => void;
}> = ({ document, externalUrl, findOpen, onToggleFind, onDownloadDoc, onAskAboutDocument }) => (
  <div className="flex items-center gap-0.5 shrink-0">
    {onToggleFind && (
      <button
        type="button"
        onClick={onToggleFind}
        aria-pressed={Boolean(findOpen)}
        aria-label="Find in document"
        title="Find in document (Cmd/Ctrl+F)"
        className={`${HEADER_ICON_BTN_CLS} ${findOpen ? 'bg-primary/14 text-primary' : ''}`}
      >
        <Search className="w-3.5 h-3.5" />
      </button>
    )}
    {onAskAboutDocument && (
      <button
        type="button"
        onClick={() => onAskAboutDocument(document)}
        aria-label="Ask Vesper about this source"
        title="Ask Vesper about this source"
        className={HEADER_ICON_BTN_CLS}
      >
        <MessageSquare className="w-3.5 h-3.5" />
      </button>
    )}
    {onDownloadDoc && (
      <button
        type="button"
        onClick={() => onDownloadDoc(document)}
        aria-label="Download as Markdown"
        title="Download as Markdown"
        className={HEADER_ICON_BTN_CLS}
      >
        <Download className="w-3.5 h-3.5" />
      </button>
    )}
    {(document.bibtex || document.title) && <CiteButton document={document} />}
    {externalUrl && (
      <a
        href={externalUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={HEADER_ICON_BTN_CLS}
        title="Open original URL"
        aria-label="Open original URL"
      >
        <ExternalLink className="w-3.5 h-3.5" />
      </a>
    )}
  </div>
);

export const DocumentHeader: React.FC<{
  document: LocalDocument;
  hostname: string | null;
  timeAgo: (iso: string) => string;
  onBack: () => void;
  findOpen?: boolean;
  onToggleFind?: () => void;
  onDownloadDoc?: (doc: LocalDocument) => void;
  onAskAboutDocument?: (doc: LocalDocument) => void;
}> = ({
  document,
  hostname,
  timeAgo,
  onBack,
  findOpen,
  onToggleFind,
  onDownloadDoc,
  onAskAboutDocument,
}) => (
  <div className="flex items-center gap-1.5 px-3 py-2 border-b border-border/70 bg-background/90 backdrop-blur-sm shrink-0">
    <Button
      variant="ghost"
      size="xs"
      onClick={onBack}
      className="h-7 px-2 rounded-md text-muted-foreground hover:text-foreground shrink-0"
    >
      <ArrowLeft className="w-3.5 h-3.5 mr-1" />
      Back
    </Button>
    <div className="flex-1 min-w-0 px-0.5">
      <h2 className="font-semibold text-[13px] tracking-[-0.01em] truncate text-foreground" title={document.title}>
        {document.title}
      </h2>
      <div className="text-[10.5px] text-muted-foreground flex gap-1.5 items-center mt-0.5">
        {document.favicon && <img src={document.favicon} alt="" className="w-3 h-3 rounded-sm shrink-0" />}
        {hostname ? (
          <span className="truncate">{hostname}</span>
        ) : (
          <span className="truncate font-mono text-[10px]">Local</span>
        )}
        <span className="opacity-45">·</span>
        <span className="shrink-0">{timeAgo(document.capturedAt)}</span>
      </div>
    </div>
    <DocumentHeaderActions
      document={document}
      externalUrl={hostname ? safeHttpUrl(document.url) : null}
      findOpen={findOpen}
      onToggleFind={onToggleFind}
      onDownloadDoc={onDownloadDoc}
      onAskAboutDocument={onAskAboutDocument}
    />
  </div>
);
