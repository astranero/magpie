import React, { useEffect, useRef } from 'react';
import {
  LinkPreviewBody,
  LinkPreviewFooter,
  LinkPreviewHeader,
  LinkPreviewState,
} from './views/LinkPreviewParts';
import { useModalDialogFocus } from './views/useModalDialogFocus';

export type { LinkPreviewState };

interface LinkPreviewProps {
  preview: LinkPreviewState;
  onClose: () => void;
  onCapture: () => void;
  /** Links inside the preview chain into a new preview — browse without leaving the panel. */
  onFollow: (url: string) => void;
}

/**
 * In-panel page preview. Clicking a link in chat or a document fetches the
 * target through the research scrape pipeline and shows it HERE — the user
 * never leaves the side panel. Nothing is stored unless they hit Capture.
 */
export const LinkPreview: React.FC<LinkPreviewProps> = ({ preview, onClose, onCapture, onFollow }) => {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useModalDialogFocus(closeBtnRef, onClose);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [preview.url]);

  return (
    <div
      className="absolute inset-0 z-50 flex flex-col bg-background animate-in fade-in slide-in-from-bottom-4 motion-reduce:animate-none"
      role="dialog"
      aria-modal="true"
      aria-label="Link preview"
    >
      <LinkPreviewHeader
        url={preview.url}
        title={preview.title}
        closeBtnRef={closeBtnRef}
        onClose={onClose}
      />
      <div ref={scrollRef} className="flex-1 overflow-y-auto no-scrollbar px-4 py-3">
        <LinkPreviewBody preview={preview} onFollow={onFollow} />
      </div>
      {!preview.loading && !preview.error && (
        <LinkPreviewFooter
          captured={preview.captured}
          capturing={preview.capturing}
          onCapture={onCapture}
          onClose={onClose}
        />
      )}
    </div>
  );
};
