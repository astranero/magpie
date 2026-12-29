import React, { useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

/** Fenced code block wrapper with one-click Copy button. */
export const CodeBlockPre: React.FC<React.HTMLAttributes<HTMLPreElement>> = ({
  children,
  className,
  ...props
}) => {
  const preRef = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);

  const handleCopyCode = () => {
    const raw = preRef.current?.innerText ?? '';
    if (!raw) return;
    navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }).catch(() => {});
  };

  return (
    <div className="relative group/code">
      <pre ref={preRef} className={className} {...props}>
        {children}
      </pre>
      <button
        type="button"
        onClick={handleCopyCode}
        aria-label={copied ? 'Code copied' : 'Copy code block'}
        title={copied ? 'Copied!' : 'Copy code'}
        className="absolute top-1.5 right-1.5 inline-flex items-center gap-1 rounded-md border border-border bg-card/95 px-1.5 py-0.5 text-[10px] font-mono text-muted-foreground opacity-0 group-hover/code:opacity-100 focus-visible:opacity-100 hover:text-foreground transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copied ? (
          <>
            <Check size={10} className="text-emerald-600 dark:text-emerald-400" /> Copied
          </>
        ) : (
          <>
            <Copy size={10} /> Copy
          </>
        )}
      </button>
    </div>
  );
};
