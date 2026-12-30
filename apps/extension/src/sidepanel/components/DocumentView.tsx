import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { LocalDocument, ResolvedCitation } from '../types';
import { normalizeCitations } from '../../lib/citations';
import { splitFrontmatter } from '../../lib/frontmatter';
import { stripInvisibleMathOps } from '../../lib/unicode-text';
import { demoteRunawayHeadings } from '../../lib/extraction-quality';
import {
  extractAnchorOrder,
  parseDocumentFrontmatter,
  safeHostname,
} from './views/documentHighlight';
import { DocumentContent, makeMdComponents } from './views/DocumentMarkdown';
import {
  DocumentHeader,
  DocumentMetadataCard,
  useChunkHighlight,
  useDocumentCitations,
} from './views/DocumentChrome';
import { DocumentFindBar } from './views/DocumentFindBar';

interface DocumentViewProps {
  document: LocalDocument | null;
  highlightAnchorId?: string | null;
  onBack: () => void;
  timeAgo: (iso: string) => string;
  /** Open an external http(s) link as an in-panel preview instead of a tab. */
  onOpenExternalLink?: (url: string) => void;
  /** Jump to a source document at a specific chunk (citation chips). */
  onOpenDocument?: (docId: string, anchorId?: string) => void;
  /** Resolve [anchor] markers to their source doc/chunk via the chunk store. */
  resolveCitations?: (text: string) => Promise<ResolvedCitation[]>;
  onTagClick?: (tag: string) => void;
  onDownloadDoc?: (doc: LocalDocument) => void;
  onAskAboutDocument?: (doc: LocalDocument) => void;
}

const MissingDocumentView: React.FC<{ onBack: () => void }> = ({ onBack }) => (
  <div className="flex-1 flex flex-col p-4">
    <Button variant="outline" className="w-fit mb-4" onClick={onBack}>
      <ArrowLeft className="w-4 h-4 mr-2" />
      Back
    </Button>
    <p>Document not found.</p>
  </div>
);

function useFindShortcut(enabled: boolean, onOpenFind: () => void): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.shiftKey) return;
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'f') return;
      if (window.document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      e.preventDefault();
      onOpenFind();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [enabled, onOpenFind]);
}

export const DocumentView: React.FC<DocumentViewProps> = (props) => {
  const { document, highlightAnchorId, onBack, timeAgo } = props;
  const { onOpenExternalLink, onOpenDocument, resolveCitations, onTagClick, onDownloadDoc, onAskAboutDocument } = props;
  const highlightRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  // All hooks run BEFORE the `!document` early return so hook count stays
  // constant when opening a doc (null -> present), avoiding React #310.
  const highlight = useChunkHighlight(highlightAnchorId, document, highlightRef);
  const [showRaw, setShowRaw] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusSignal, setFindFocusSignal] = useState(0);
  const openFind = React.useCallback(() => { setFindOpen(true); setFindFocusSignal((n) => n + 1); }, []);
  useFindShortcut(Boolean(document), openFind);
  const citeBody = useMemo(() => (document?.content ? normalizeCitations(splitFrontmatter(document.content).body) : ''), [document]);
  const anchorOrder = useMemo(() => extractAnchorOrder(citeBody), [citeBody]);
  const citations = useDocumentCitations(citeBody, anchorOrder, resolveCitations);

  if (!document) return <MissingDocumentView onBack={onBack} />;

  const hostname = document.url ? safeHostname(document.url) : null;
  const content = document.content || '*No content available for this document.*';
  const { fmFields, fmTags, body } = parseDocumentFrontmatter(document.content, content);
  const contentToRender = stripInvisibleMathOps(showRaw ? content : demoteRunawayHeadings(body));
  const mdComponents = makeMdComponents(onOpenExternalLink, citations, onOpenDocument, document.id);

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-transparent">
      <DocumentHeader
        document={document} hostname={hostname} timeAgo={timeAgo} onBack={onBack}
        findOpen={findOpen} onToggleFind={() => setFindOpen(v => !v)}
        onDownloadDoc={onDownloadDoc} onAskAboutDocument={onAskAboutDocument}
      />
      <DocumentFindBar
        open={findOpen} contentRef={contentRef} docId={document.id}
        contentRevision={`${showRaw}:${Boolean(highlight)}`} focusSignal={findFocusSignal}
        onClose={() => setFindOpen(false)}
      />
      <div ref={contentRef} className="flex-1 overflow-y-auto p-5 bg-transparent">
        <div className="prose prose-sm dark:prose-invert max-w-none prose-img:rounded-md prose-img:border prose-img:border-border prose-headings:font-bold prose-a:text-primary prose-code:text-foreground prose-pre:bg-muted/80 prose-pre:text-foreground prose-pre:rounded-md prose-pre:border prose-pre:border-border">
          {fmFields.length > 0 && (
            <DocumentMetadataCard fmFields={fmFields} fmTags={fmTags} showRaw={showRaw} onToggleRaw={() => setShowRaw(s => !s)} onTagClick={onTagClick} />
          )}
          <DocumentContent
            document={document} highlight={highlight} highlightRef={highlightRef} showRaw={showRaw}
            body={body} content={content} contentToRender={contentToRender} anchorOrder={anchorOrder} mdComponents={mdComponents}
          />
        </div>
      </div>
    </div>
  );
};
