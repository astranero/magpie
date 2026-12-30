import React, { useState } from 'react';
import { ArrowUp, Image as ImageIcon, Loader2, Sparkles, Square, XCircle } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { ClearChatButton, EndpointBadge, ExportChatButton, PageContextToggle } from './ChatContextBar';

export type SourceMode = 'auto' | 'sources' | 'web' | 'general';

const MODEL_BRAND_FORMATTERS: Array<[RegExp, (w: string) => string]> = [
  [/^gpt/i, w => w.toUpperCase()],
  [/^gemini/i, () => 'Gemini'],
  [/^claude/i, () => 'Claude'],
  [/^llama/i, () => 'Llama'],
  [/^mixtral/i, () => 'Mixtral'],
  [/^mistral/i, () => 'Mistral'],
];

function formatModelWord(word: string): string {
  const hit = MODEL_BRAND_FORMATTERS.find(([re]) => re.test(word));
  if (hit) return hit[1](word);
  return word.charAt(0).toUpperCase() + word.slice(1);
}

export function formatModelName(model: string): string {
  if (!model) return '';
  const tail = (model.split('/').pop() || model)
    .replace(/:beta|:free|-instruct|-exp|-preview/gi, '')
    .replace(/-/g, ' ');
  return tail.split(' ').map(formatModelWord).join(' ');
}

const SOURCE_MODES: ReadonlyArray<readonly [SourceMode, string, string]> = [
  ['auto', 'Auto', 'Let Vesper decide'],
  ['sources', 'Sources', 'Only my saved sources'],
  ['web', 'Web', 'Search the web'],
  ['general', 'General', "The model's own knowledge"],
];

export const ModelRefreshFooter: React.FC<{ onRefresh?: () => Promise<void> }> = ({ onRefresh }) => {
  const [fetching, setFetching] = useState(false);
  if (!onRefresh) return null;

  const run = async () => {
    setFetching(true);
    try { await onRefresh(); } catch (e) { console.error(e); } finally { setFetching(false); }
  };

  return (
    <div className="border-t border-border/60 pt-1.5 mt-0.5 px-1.5 pb-1.5">
      <button
        type="button"
        onClick={run}
        disabled={fetching}
        className="w-full h-7 text-xs font-medium text-primary hover:bg-primary/10 border border-primary/20 rounded-md transition-colors flex items-center justify-center gap-1.5"
      >
        {fetching ? (
          <><Loader2 size={11} className="animate-spin motion-reduce:animate-none" /> Fetching…</>
        ) : (
          <><Sparkles size={11} /> Refresh Models</>
        )}
      </button>
    </div>
  );
};

const SourceModeRadios: React.FC<{
  sourceMode: SourceMode;
  onSourceModeChange: (m: SourceMode) => void;
}> = ({ sourceMode, onSourceModeChange }) => (
  <div className="flex items-center gap-0.5" role="radiogroup" aria-label="Answer source">
    {SOURCE_MODES.map(([mode, label, title]) => (
      <button
        key={mode}
        type="button"
        role="radio"
        aria-checked={sourceMode === mode}
        title={title}
        onClick={() => onSourceModeChange(mode)}
        className={`text-[10.5px] font-medium px-2 py-0.5 rounded-md transition-colors ${
          sourceMode === mode
            ? 'bg-primary/14 text-primary'
            : 'text-muted-foreground hover:text-foreground hover:bg-accent/70'
        }`}
      >
        {label}
      </button>
    ))}
  </div>
);

const ComposerContextMeta: React.FC<{
  llmEndpointLocal?: boolean;
  pageContextTitle?: string | null;
  pageContextEnabled?: boolean;
  onTogglePageContext?: () => void;
  hasMessages?: boolean;
  onExportChat?: () => void;
  onClearChat?: () => void;
}> = ({
  llmEndpointLocal,
  pageContextTitle,
  pageContextEnabled,
  onTogglePageContext,
  hasMessages,
  onExportChat,
  onClearChat,
}) => (
  <div className="flex items-center justify-end gap-1 min-w-0 flex-1">
    {pageContextTitle && onTogglePageContext && (
      <PageContextToggle
        title={pageContextTitle}
        enabled={Boolean(pageContextEnabled)}
        onToggle={onTogglePageContext}
      />
    )}
    {llmEndpointLocal !== undefined && <EndpointBadge local={llmEndpointLocal} />}
    {hasMessages && onExportChat && <ExportChatButton onExportChat={onExportChat} />}
    {hasMessages && onClearChat && <ClearChatButton onClearChat={onClearChat} />}
  </div>
);

export const ComposerTopStrip: React.FC<{
  sourceMode: SourceMode;
  onSourceModeChange?: (m: SourceMode) => void;
  llmEndpointLocal?: boolean;
  pageContextTitle?: string | null;
  pageContextEnabled?: boolean;
  onTogglePageContext?: () => void;
  hasMessages?: boolean;
  onExportChat?: () => void;
  onClearChat?: () => void;
}> = (p) => {
  const showMeta =
    p.llmEndpointLocal !== undefined ||
    Boolean(p.pageContextTitle && p.onTogglePageContext) ||
    Boolean(p.hasMessages && (p.onClearChat || p.onExportChat));
  if (!p.onSourceModeChange && !showMeta) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 px-2.5 pt-2 pb-1.5 border-b border-border/50">
      {p.onSourceModeChange ? (
        <SourceModeRadios sourceMode={p.sourceMode} onSourceModeChange={p.onSourceModeChange} />
      ) : (
        <span />
      )}
      {showMeta && (
        <ComposerContextMeta
          llmEndpointLocal={p.llmEndpointLocal}
          pageContextTitle={p.pageContextTitle}
          pageContextEnabled={p.pageContextEnabled}
          onTogglePageContext={p.onTogglePageContext}
          hasMessages={p.hasMessages}
          onExportChat={p.onExportChat}
          onClearChat={p.onClearChat}
        />
      )}
    </div>
  );
};

export const PendingImageChip: React.FC<{ pendingImage?: string | null; onClearImage?: () => void }> = ({
  pendingImage,
  onClearImage,
}) => {
  if (!pendingImage) return null;
  return (
    <div className="px-2.5 pt-2">
      <div className="inline-flex items-center gap-2 rounded-lg border border-border/80 bg-muted/50 p-1 pr-2">
        <img src={pendingImage} alt="Attachment preview" className="h-8 w-8 rounded object-cover" />
        <span className="text-[11px] text-muted-foreground">Image attached</span>
        <button
          type="button"
          onClick={() => onClearImage?.()}
          aria-label="Remove attachment"
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <XCircle size={12} />
        </button>
      </div>
    </div>
  );
};

export const SendStopButton: React.FC<{
  isGenerating: boolean;
  hasInput: boolean;
  onSend: () => void;
  onCancel: () => void;
  sendLabel: string;
  stopLabel: string;
}> = ({ isGenerating, hasInput, onSend, onCancel, sendLabel, stopLabel }) => (
  <div className="flex shrink-0">
    {isGenerating ? (
      <Button
        variant="ghost"
        size="icon-sm"
        className="h-7 w-7 rounded-lg bg-destructive/15 text-destructive hover:text-destructive hover:bg-destructive/25"
        onClick={onCancel}
        title={stopLabel}
        aria-label={stopLabel}
      >
        <Square size={11} className="fill-current" />
      </Button>
    ) : (
      <Button
        variant="ghost"
        size="icon-sm"
        className={`h-7 w-7 rounded-lg transition-all ${
          hasInput
            ? 'bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm'
            : 'bg-muted/70 text-muted-foreground/60'
        }`}
        onClick={onSend}
        disabled={!hasInput}
        title={sendLabel}
        aria-label={sendLabel}
      >
        <ArrowUp size={14} strokeWidth={2.25} />
      </Button>
    )}
  </div>
);

export const ImageReplySwitch: React.FC<{
  imageOutput?: boolean;
  onImageOutputChange?: (v: boolean) => void;
}> = ({ imageOutput, onImageOutputChange }) => {
  if (!onImageOutputChange) return null;
  const imgTitle = imageOutput
    ? 'On: the model may reply with generated images (needs an image-capable model). Click to turn off.'
    : 'Off: replies are text only. Click to let the model generate images (needs an image-capable model).';
  return (
    <button
      type="button"
      role="switch"
      aria-checked={!!imageOutput}
      aria-label="Generate images in the reply"
      title={imgTitle}
      onClick={() => onImageOutputChange(!imageOutput)}
      className={`inline-flex items-center gap-1 h-7 px-2 rounded-lg text-[10.5px] font-medium transition-colors ${
        imageOutput
          ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
          : 'text-muted-foreground hover:text-foreground hover:bg-accent/70'
      }`}
    >
      <ImageIcon size={12} />
      <span className="hidden sm:inline">{imageOutput ? 'Image on' : 'Image'}</span>
    </button>
  );
};
