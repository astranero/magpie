import React, { RefObject } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { X, ExternalLink, Loader2, BookmarkPlus, Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { sanitizeMarkdownUrl } from '../../../lib/markdown-safety';
import { stripInvisibleMathOps } from '../../../lib/unicode-text';

export interface LinkPreviewState {
  url: string;
  title?: string;
  markdown?: string;
  loading: boolean;
  error?: string;
  captured?: boolean;
  capturing?: boolean;
}

const PreviewMarkdownLink: React.FC<{
  href?: string;
  children?: React.ReactNode;
  onFollow: (url: string) => void;
  rest: Record<string, unknown>;
}> = ({ href, children, onFollow, rest }) => {
  if (href && /^https?:\/\//i.test(href)) {
    return (
      <a
        href={href}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return; // modifier-click = real tab
          e.preventDefault();
          onFollow(href);
        }}
        title={`${href}\n\nClick: preview here · Cmd/Ctrl-click: open in browser`}
        {...rest}
      >
        {children}
      </a>
    );
  }
  return <a href={href} target="_blank" rel="noreferrer" {...rest}>{children}</a>;
};

export const LinkPreviewHeader: React.FC<{
  url: string;
  title?: string;
  closeBtnRef: RefObject<HTMLButtonElement>;
  onClose: () => void;
}> = ({ url, title, closeBtnRef, onClose }) => (
  <div className="card-rule-thin shrink-0 bg-card px-3.5 pt-2.5 pb-2">
    <div className="flex items-center gap-2">
      <span className="text-xs font-medium text-muted-foreground flex-1">
        Link preview — not saved
      </span>
      <button
        type="button"
        onClick={() => window.open(url, '_blank')}
        className="text-muted-foreground hover:text-foreground shrink-0"
        title="Open in browser tab"
        aria-label="Open in browser tab"
      >
        <ExternalLink size={13} />
      </button>
      <button
        ref={closeBtnRef}
        type="button"
        onClick={onClose}
        className="text-muted-foreground hover:text-foreground shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        title="Close preview"
        aria-label="Close preview"
      >
        <X size={15} />
      </button>
    </div>
    <div className="mt-1 min-w-0">
      <div className="font-display text-[15px] leading-snug truncate">{title || url}</div>
      <div className="text-[10px] font-mono text-muted-foreground truncate">{url}</div>
    </div>
  </div>
);

export const LinkPreviewBody: React.FC<{
  preview: LinkPreviewState;
  onFollow: (url: string) => void;
}> = ({ preview, onFollow }) => {
  if (preview.loading) {
    return (
      <div className="flex items-center justify-center gap-2 h-full text-xs text-muted-foreground">
        <Loader2 size={14} className="animate-spin motion-reduce:animate-none text-primary" aria-hidden="true" />
        Fetching page…
      </div>
    );
  }
  if (preview.error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive">
        {preview.error}
        <div className="mt-2 text-muted-foreground">
          Some sites block fetching — use the ↗ button above to open it in a browser tab instead.
        </div>
      </div>
    );
  }
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none prose-img:rounded-md prose-headings-display prose-a:text-primary prose-code:text-foreground prose-pre:bg-muted/80 prose-pre:text-foreground prose-pre:rounded-md prose-pre:border prose-pre:border-border">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[[rehypeKatex, { strict: false, throwOnError: false }]]}
        urlTransform={sanitizeMarkdownUrl}
        components={{
          a: ({ href, children, ...props }) => (
            <PreviewMarkdownLink href={href} onFollow={onFollow} rest={props}>
              {children}
            </PreviewMarkdownLink>
          ),
        }}
      >
        {stripInvisibleMathOps(preview.markdown || '')}
      </ReactMarkdown>
    </div>
  );
};

function renderCaptureButtonLabel(captured?: boolean, capturing?: boolean): React.ReactNode {
  if (captured) return <><Check size={13} className="mr-1.5" /> Captured to workspace</>;
  if (capturing) {
    return <><Loader2 size={13} className="mr-1.5 animate-spin motion-reduce:animate-none" /> Capturing…</>;
  }
  return <><BookmarkPlus size={13} className="mr-1.5" /> Capture to workspace</>;
}

export const LinkPreviewFooter: React.FC<{
  captured?: boolean;
  capturing?: boolean;
  onCapture: () => void;
  onClose: () => void;
}> = ({ captured, capturing, onCapture, onClose }) => (
  <div className="shrink-0 border-t border-border bg-card px-3.5 py-2.5 flex gap-2">
    <Button
      className="flex-1 h-8 text-xs font-semibold rounded-lg"
      onClick={onCapture}
      disabled={capturing || captured}
    >
      {renderCaptureButtonLabel(captured, capturing)}
    </Button>
    <Button
      variant="ghost"
      className="h-8 text-xs font-medium rounded-lg text-muted-foreground hover:text-foreground"
      onClick={onClose}
    >
      Close
    </Button>
  </div>
);
