import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Image as ImageIcon, Loader2, Sparkles, Square, XCircle } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { paletteEntries, SlashCommand } from '../../../lib/commands';
import { extractPastedImage } from '../../../lib/file-picker-fallback';
import { isImeComposing } from '../../../lib/ime';
import { continueList } from '../../../lib/list-continue';
import { ModelSelect } from '../ModelSelect';
import { AddContextButton } from './AddContextButton';
import { ClearChatButton, EndpointBadge, ExportChatButton, PageContextToggle } from './ChatContextBar';
import { SlashPalette } from './SlashPalette';

export type SourceMode = 'auto' | 'sources' | 'web' | 'general';

export interface ChatComposerProps {
  input: string;
  setInput: (val: string) => void;
  isActive?: boolean;
  focusInputNonce?: number;
  send: () => void;
  cancelTask: () => void;
  clearChat?: () => void;
  onExportChat?: () => void;
  onCapturePage?: () => void;
  hasMessages?: boolean;
  llmEndpointLocal?: boolean;
  pageContextTitle?: string | null;
  pageContextEnabled?: boolean;
  onTogglePageContext?: () => void;
  isGenerating: boolean;
  hasDraftPlan: boolean;
  activeSourceCount: number;
  sourceMode: SourceMode;
  onSourceModeChange?: (m: SourceMode) => void;
  imageOutput?: boolean;
  onImageOutputChange?: (v: boolean) => void;
  pendingImage?: string | null;
  onAttachImage?: (file: File) => void;
  onClearImage?: () => void;
  customCommands: SlashCommand[];
  customModel: string;
  modelEntries: Array<{ provider: 'byok' | 'copilot'; group: string; model: string }>;
  onSelectModel?: (entry: { provider: 'byok' | 'copilot'; model: string }) => void;
  onRefreshModels?: () => Promise<void>;
  onUploadMarkdown?: () => void;
  onUploadPdf?: () => void;
}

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

function formatModelName(model: string): string {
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

const ModelRefreshFooter: React.FC<{ onRefresh?: () => Promise<void> }> = ({ onRefresh }) => {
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

const ComposerTopStrip: React.FC<{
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

const PendingImageChip: React.FC<{ pendingImage?: string | null; onClearImage?: () => void }> = ({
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

const SendStopButton: React.FC<{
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

const ImageReplySwitch: React.FC<{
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

function applyListContinuation(
  el: HTMLTextAreaElement,
  input: string,
  setInput: (val: string) => void
): boolean {
  const pos = el.selectionStart ?? input.length;
  const r = continueList(input, pos);
  if (!r) return false;
  setInput(r.value);
  requestAnimationFrame(() => {
    el.selectionStart = el.selectionEnd = r.caret;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  });
  return true;
}

export interface PaletteKeyContext {
  input: string;
  matches: SlashCommand[];
  paletteIdx: number;
  setPaletteIdx: React.Dispatch<React.SetStateAction<number>>;
  setPaletteDismissed: (v: boolean) => void;
  setInput: (val: string) => void;
  send: () => void;
}

function clampPaletteIndex(idx: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(idx, length - 1));
}

function handlePaletteNavigation(
  e: React.KeyboardEvent<HTMLTextAreaElement>,
  ctx: PaletteKeyContext
): boolean {
  const len = ctx.matches.length;
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    ctx.setPaletteIdx(i => (clampPaletteIndex(i, len) + 1) % len);
    return true;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    ctx.setPaletteIdx(i => (clampPaletteIndex(i, len) - 1 + len) % len);
    return true;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    ctx.setPaletteDismissed(true);
    ctx.setPaletteIdx(0);
    return true;
  }
  return false;
}

function commitPaletteSelection(
  sel: SlashCommand,
  autoSend: boolean,
  ctx: PaletteKeyContext
): void {
  ctx.setInput(sel.cmd + (sel.takesArg ? ' ' : ''));
  ctx.setPaletteIdx(0);
  ctx.setPaletteDismissed(true);
  if (autoSend && !sel.takesArg) requestAnimationFrame(() => ctx.send());
}

export function handlePaletteKey(
  e: React.KeyboardEvent<HTMLTextAreaElement>,
  ctx: PaletteKeyContext
): boolean {
  if (ctx.matches.length === 0) return false;
  if (handlePaletteNavigation(e, ctx)) return true;
  if (e.shiftKey) return false;

  const isTab = e.key === 'Tab';
  const isEnter = e.key === 'Enter';
  if (!isTab && !isEnter) return false;

  const sel = ctx.matches[clampPaletteIndex(ctx.paletteIdx, ctx.matches.length)];
  if (!sel || (isTab && ctx.input === sel.cmd)) return false;

  e.preventDefault();
  commitPaletteSelection(sel, isEnter, ctx);
  return true;
}

function handleEnterKey(
  e: React.KeyboardEvent<HTMLTextAreaElement>,
  input: string,
  setInput: (val: string) => void,
  send: () => void
): void {
  const el = e.currentTarget;
  if (e.metaKey || e.ctrlKey) {
    e.preventDefault();
    send();
    return;
  }
  if (e.shiftKey) {
    if (applyListContinuation(el, input, setInput)) e.preventDefault();
    return;
  }
  e.preventDefault();
  if (applyListContinuation(el, input, setInput)) return;
  send();
}

function autoResizeTextarea(el: HTMLTextAreaElement): void {
  el.style.height = 'auto';
  if (!el.value) return;
  if (el.scrollHeight > 0) {
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }
}

function useComposerSyncEffects(
  input: string,
  textareaRef: React.RefObject<HTMLTextAreaElement>,
  safePaletteIdx: number,
  matchCount: number,
  setPaletteDismissed: (v: boolean) => void,
): void {
  useEffect(() => {
    const el = textareaRef.current;
    if (el) autoResizeTextarea(el);
  }, [input, textareaRef]);
  useEffect(() => { if (!input) setPaletteDismissed(false); }, [input, setPaletteDismissed]);
  useEffect(() => {
    if (matchCount > 0) {
      document.getElementById(`cmd-opt-${safePaletteIdx}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [safePaletteIdx, matchCount]);
}

function useComposerInputState(
  props: Pick<ChatComposerProps, 'input' | 'setInput' | 'send' | 'customCommands'>,
  textareaRef: React.RefObject<HTMLTextAreaElement>,
) {
  const [paletteIdx, setPaletteIdx] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);

  const slashActive = props.input.startsWith('/') && !props.input.includes(' ') && !paletteDismissed;
  const paletteMatches = slashActive ? paletteEntries(props.input, props.customCommands) : [];
  const safePaletteIdx = clampPaletteIndex(paletteIdx, paletteMatches.length);

  useComposerSyncEffects(props.input, textareaRef, safePaletteIdx, paletteMatches.length, setPaletteDismissed);

  const handleSelectPalette = (c: SlashCommand) => {
    props.setInput(c.cmd + (c.takesArg ? ' ' : ''));
    setPaletteIdx(0);
    setPaletteDismissed(true);
    textareaRef.current?.focus();
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    props.setInput(e.target.value);
    setPaletteIdx(0);
    setPaletteDismissed(false);
    autoResizeTextarea(e.currentTarget);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(e)) return;
    const ctx: PaletteKeyContext = {
      input: props.input, matches: paletteMatches, paletteIdx: safePaletteIdx, setPaletteIdx, setPaletteDismissed, setInput: props.setInput, send: props.send,
    };
    if (handlePaletteKey(e, ctx)) return;
    if (e.key === 'Enter') handleEnterKey(e, props.input, props.setInput, props.send);
  };

  return {
    paletteMatches, safePaletteIdx, setPaletteIdx, handleSelectPalette, handleInputChange, handleKeyDown,
  };
}

function useComposerFocusRequest(
  textareaRef: React.RefObject<HTMLTextAreaElement>,
  focusInputNonce: number | undefined,
  isActive: boolean,
): void {
  const handledNonceRef = useRef(0);
  useEffect(() => {
    if (!focusInputNonce || !isActive || handledNonceRef.current === focusInputNonce) return;
    const el = textareaRef.current;
    if (!el) return;
    handledNonceRef.current = focusInputNonce;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange?.(len, len);
  }, [focusInputNonce, isActive, textareaRef]);
}

/** Floating Linear / Arc precision composer with top mode strip, clean textarea, and bottom action bar. */
export const ChatComposer = React.memo<ChatComposerProps>((props) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { t } = useTranslation();
  const state = useComposerInputState(props, textareaRef);
  useComposerFocusRequest(textareaRef, props.focusInputNonce, props.isActive !== false);
  const paletteOpen = state.paletteMatches.length > 0;
  const placeholder = props.hasDraftPlan ? t('chat.placeholderPlan') : t('chat.placeholder');

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!props.onAttachImage) return;
    const img = extractPastedImage(e.clipboardData);
    if (!img) return;
    e.preventDefault();
    props.onAttachImage(img);
  };

  return (
    <div className="px-3 pb-3 pt-1 shrink-0 bg-gradient-to-t from-background via-background/95 to-transparent">
      <div className="relative flex flex-col rounded-2xl border border-border/80 bg-card/95 backdrop-blur-xl shadow-floating focus-within:border-primary/55 focus-within:ring-2 focus-within:ring-primary/15 transition-all">
        <SlashPalette
          matches={state.paletteMatches}
          paletteIdx={state.safePaletteIdx}
          onHover={state.setPaletteIdx}
          onSelect={state.handleSelectPalette}
        />

        <ComposerTopStrip
          sourceMode={props.sourceMode}
          onSourceModeChange={props.onSourceModeChange}
          llmEndpointLocal={props.llmEndpointLocal}
          pageContextTitle={props.pageContextTitle}
          pageContextEnabled={props.pageContextEnabled}
          onTogglePageContext={props.onTogglePageContext}
          hasMessages={props.hasMessages}
          onExportChat={props.onExportChat}
          onClearChat={props.clearChat}
        />

        <PendingImageChip pendingImage={props.pendingImage} onClearImage={props.onClearImage} />

        <textarea
          ref={textareaRef}
          id="chat-input"
          role="combobox"
          aria-haspopup="listbox"
          aria-autocomplete="list"
          rows={1}
          aria-controls={paletteOpen ? 'cmd-palette' : undefined}
          aria-expanded={paletteOpen}
          aria-activedescendant={paletteOpen ? `cmd-opt-${state.safePaletteIdx}` : undefined}
          className="w-full max-h-40 resize-none bg-transparent px-3 py-2 text-[13.5px] leading-relaxed placeholder:text-muted-foreground/75 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 font-sans no-scrollbar"
          placeholder={placeholder}
          value={props.input}
          onChange={state.handleInputChange}
          onPaste={handlePaste}
          dir="auto"
          onKeyDown={state.handleKeyDown}
          autoComplete="off"
          aria-label="Chat input"
        />

        <div className="flex items-center justify-between gap-1.5 px-2 pb-2 pt-0.5">
          <div className="flex items-center gap-1 min-w-0">
            <AddContextButton
              pageContextTitle={props.pageContextTitle}
              onCapturePage={props.onCapturePage}
              onUploadMarkdown={props.onUploadMarkdown}
              onUploadPdf={props.onUploadPdf}
              onAttachImage={props.onAttachImage}
            />
            {props.modelEntries.length > 0 && (
              <ModelSelect
                aria-label="Active model"
                variant="pill"
                formatLabel={formatModelName}
                badge={e =>
                  e.meta === 'copilot' ? (
                    <span className="text-[9px] font-mono uppercase tracking-wide px-1 rounded bg-primary/12 text-primary shrink-0">
                      Copilot
                    </span>
                  ) : null
                }
                footer={<ModelRefreshFooter onRefresh={props.onRefreshModels} />}
                entries={props.modelEntries.map(e => ({ model: e.model, group: e.group, meta: e.provider }))}
                value={props.customModel}
                placeholder="Model…"
                onSelect={e =>
                  props.onSelectModel?.({ provider: (e.meta as 'byok' | 'copilot') || 'byok', model: e.model })
                }
              />
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <ImageReplySwitch
              imageOutput={props.imageOutput}
              onImageOutputChange={props.onImageOutputChange}
            />
            <SendStopButton
              isGenerating={props.isGenerating}
              hasInput={!!props.input.trim()}
              onSend={props.send}
              onCancel={props.cancelTask}
              sendLabel={t('chat.send')}
              stopLabel={t('chat.stop')}
            />
          </div>
        </div>
      </div>
    </div>
  );
});
ChatComposer.displayName = 'ChatComposer';
