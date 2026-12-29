import React, { useEffect, useState } from 'react';

function requestDocImage(
  docId: string,
  imgId: string,
  onDone: (dataUrl: string | null) => void,
): () => void {
  let alive = true;
  try {
    chrome.runtime.sendMessage(
      { action: 'GET_DOC_IMAGE', docId, imgId },
      (res: { found?: boolean; dataUrl?: string } | undefined) => {
        if (!alive) return;
        const url = !chrome.runtime.lastError && res?.found && res.dataUrl ? res.dataUrl : null;
        onDone(url);
      },
    );
  } catch {
    onDone(null);
  }
  return () => { alive = false; };
}

function stripInternalImageScheme(src: string): string | null {
  if (src.startsWith('vesper-img://')) return src.slice('vesper-img://'.length);
  if (src.startsWith('magpie-img://')) return src.slice('magpie-img://'.length);
  return null;
}

function useMagpieImage(
  src: string | undefined,
  docId: string | undefined,
  imgId: string | null,
): { dataUrl: string | null; failed: boolean } {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setDataUrl(null);
    setFailed(false);
    if (imgId === null || !src) return undefined;
    if (!docId || !imgId) { setFailed(true); return undefined; }

    return requestDocImage(docId, imgId, url => {
      if (url) setDataUrl(url);
      else setFailed(true);
    });
  }, [src, docId, imgId]);

  return { dataUrl, failed };
}

/**
 * Renders `vesper-img://{imgId}` (and legacy `magpie-img://{imgId}`) image refs:
 * extracted PDF figures and inlined import images live as Blobs in the docImages
 * store (never inline in the markdown), resolved on demand through the service worker.
 */
export const MagpieImage: React.FC<{ src?: string; alt?: string; docId?: string; className?: string }> = ({
  src, alt, docId, className,
}) => {
  const imgId = typeof src === 'string' ? stripInternalImageScheme(src) : null;
  const isInternal = imgId !== null;
  const { dataUrl, failed } = useMagpieImage(src, docId, imgId);

  if (!isInternal) {
    // Plain image (data: URL or http) — render directly.
    return <img src={src} alt={alt || ''} className={className} />;
  }
  if (failed) {
    return (
      <span className="block rounded-lg border border-dashed border-border px-3 py-2 text-[10px] text-muted-foreground font-mono">
        [{alt || 'figure'} — image not found]
      </span>
    );
  }
  if (!dataUrl) {
    return (
      <span className="block rounded-lg border border-border bg-muted/30 px-3 py-6 text-center text-[10px] text-muted-foreground font-mono animate-pulse motion-reduce:animate-none">
        {alt || 'loading figure…'}
      </span>
    );
  }
  return <img src={dataUrl} alt={alt || ''} className={className} />;
};

/** urlTransform allowlist extension for vesper-img:// and legacy magpie-img:// schemes. */
export function allowMagpieImgUrl(url: string): string {
  return url.startsWith('vesper-img://') || url.startsWith('magpie-img://') ? url : '';
}
