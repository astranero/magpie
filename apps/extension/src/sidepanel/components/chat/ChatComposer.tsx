import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Image as ImageIcon, Loader2, Send, Sparkles, StopCircle, XCircle } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { paletteEntries, SlashCommand } from '../../../lib/commands';
import { isImeComposing } from '../../../lib/ime';
import { continueList } from '../../../lib/list-continue';
import { ModelSelect } from '../ModelSelect';
import { AddContextButton } from './AddContextButton';
import { SlashPalette } from './SlashPalette';

export type SourceMode = 'auto' | 'sources' | 'web' | 'general';

export interface ChatComposerProps {
  input: string;
  setInput: (val: string) => void;
  send: () => void;
  cancelTask: () => void;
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
  ['auto', 'Auto', 'Let Magpie decide'],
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
        className="w-full h-7 text-xs font-medium text-primary hover:bg-primary/5 border border-primary/20 rounded-lg transition-colors flex items-center justify-center gap-1.5"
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

const ModelToolbar: React.FC<{
  modelEntries: ChatComposerProps['modelEntries'];
  customModel: string;
  activeSourceCount: number;
  onSelectModel?: ChatComposerProps['onSelectModel'];
  onRefreshModels?: ChatComposerProps['onRefreshModels'];
}> = ({ modelEntries, customModel, activeSourceCount, onSelectModel, onRefreshModels }) => {
  if (modelEntries.length === 0) return null;
  return (
    <div className="flex items-center justify-between px-1">
      <ModelSelect
        aria-label="Active model"
        variant="pill"
        formatLabel={formatModelName}
        badge={e =>
          e.meta === 'copilot' ? (
            <span className="text-[9px] font-mono uppercase tracking-wide px-1 rounded bg-primary/10 text-primary shrink-0">
              Copilot
            </span>
          ) : null
        }
        footer={<ModelRefreshFooter onRefresh={onRefreshModels} />}
        entries={modelEntries.map(e => ({ model: e.model, group: e.group, meta: e.provider }))}
        value={customModel}
        placeholder="Select model…"
        onSelect={e =>
          onSelectModel?.({ provider: (e.meta as 'byok' | 'copilot') || 'byok', model: e.model })
        }
      />
      <span className="text-[10px] text-muted-foreground font-mono">
        {activeSourceCount} active source(s)
      </span>
    </div>
  );
};

const SourceModeBar: React.FC<{
  sourceMode: SourceMode;
  onSourceModeChange?: (m: SourceMode) => void;
  imageOutput?: boolean;
  onImageOutputChange?: (v: boolean) => void;
}> = ({ sourceMode, onSourceModeChange, imageOutput, onImageOutputChange }) => {
  if (!onSourceModeChange && !onImageOutputChange) return null;
  const imgTitle = imageOutput
    ? 'On: the model may reply with generated images (needs an image-capable model). Click to turn off.'
    : 'Off: replies are text only. Click to let the model generate images (needs an image-capable model).';

  return (
    <div className="flex items-center gap-0.5 px-1 pb-1">
      {onSourceModeChange && (
        <div className="flex items-center gap-0.5" role="radiogroup" aria-label="Answer source">
          {SOURCE_MODES.map(([mode, label, title]) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={sourceMode === mode}
              title={title}
              onClick={() => onSourceModeChange(mode)}
              className={`text-[10px] font-medium px-2 py-0.5 rounded-full transition-colors ${
                sourceMode === mode
                  ? 'bg-primary/10 text-primary'
                  : 'text-muted-foreground hover:text-foreground hover:bg-accent'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {onImageOutputChange && (
        <button
          type="button"
          role="switch"
          aria-checked={!!imageOutput}
          aria-label="Generate images in the reply"
          title={imgTitle}
          onClick={() => onImageOutputChange(!imageOutput)}
          className={`ml-auto flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full transition-colors ${
            imageOutput
              ? 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-400'
              : 'text-muted-foreground hover:text-foreground hover:bg-accent'
          }`}
        >
          <ImageIcon size={11} /> {imageOutput ? 'Image reply: on' : 'Image reply'}
        </button>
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
    <div className="px-1 pb-1.5">
      <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-card p-1 pr-2 shadow-sm">
        <img src={pendingImage} alt="Attachment preview" className="h-9 w-9 rounded object-cover" />
        <span className="text-[10px] text-muted-foreground">Image attached</span>
        <button
          type="button"
          onClick={() => onClearImage?.()}
          aria-label="Remove attachment"
          className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <XCircle size={13} />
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
  <div className="pr-1.5 pb-1.5 flex shrink-0">
    {isGenerating ? (
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8 rounded-lg text-destructive hover:text-destructive hover:bg-destructive/10"
        onClick={onCancel}
        title={stopLabel}
        aria-label={stopLabel}
      >
        <StopCircle size={18} />
      </Button>
    ) : (
      <Button
        variant="ghost"
        size="icon"
        className={`h-8 w-8 rounded-lg transition-colors ${
          hasInput ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'text-muted-foreground'
        }`}
        onClick={onSend}
        disabled={!hasInput}
        title={sendLabel}
        aria-label={sendLabel}
      >
        <Send size={14} className={hasInput ? 'ml-0.5' : ''} />
      </Button>
    )}
  </div>
);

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

interface ChatInputPillProps {
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  input: string;
  placeholder: string;
  paletteMatches: SlashCommand[];
  paletteIdx: number;
  isGenerating: boolean;
  sendLabel: string;
  stopLabel: string;
  onHoverPalette: (i: number) => void;
  onSelectPalette: (c: SlashCommand) => void;
  onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onSend: () => void;
  onCancel: () => void;
  onUploadMarkdown?: () => void;
  onUploadPdf?: () => void;
  onAttachImage?: (file: File) => void;
}

const ChatInputPill: React.FC<ChatInputPillProps> = (p) => {
  const paletteOpen = p.paletteMatches.length > 0;
  const activeIdx = clampPaletteIndex(p.paletteIdx, p.paletteMatches.length);
  return (
    <div className="relative flex items-end w-full rounded-xl border border-input bg-card shadow-card focus-within:border-primary/70 focus-within:ring-2 focus-within:ring-primary/15 transition-all">
      <SlashPalette
        matches={p.paletteMatches}
        paletteIdx={activeIdx}
        onHover={p.onHoverPalette}
        onSelect={p.onSelectPalette}
      />
      <AddContextButton
        onUploadMarkdown={p.onUploadMarkdown}
        onUploadPdf={p.onUploadPdf}
        onAttachImage={p.onAttachImage}
      />
      <textarea
        ref={p.textareaRef}
        id="chat-input"
        role="combobox"
        aria-haspopup="listbox"
        aria-autocomplete="list"
        rows={1}
        aria-controls={paletteOpen ? 'cmd-palette' : undefined}
        aria-expanded={paletteOpen}
        aria-activedescendant={paletteOpen ? `cmd-opt-${activeIdx}` : undefined}
        className="flex-1 w-full max-h-40 resize-none bg-transparent px-3 py-2.5 text-sm leading-relaxed placeholder:text-muted-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 font-sans no-scrollbar"
        placeholder={p.placeholder}
        value={p.input}
        onChange={p.onChange}
        dir="auto"
        onKeyDown={p.onKeyDown}
        autoComplete="off"
        aria-label="Chat input"
      />
      <SendStopButton
        isGenerating={p.isGenerating}
        hasInput={!!p.input.trim()}
        onSend={p.onSend}
        onCancel={p.onCancel}
        sendLabel={p.sendLabel}
        stopLabel={p.stopLabel}
      />
    </div>
  );
};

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

/** Bottom chat input bar with model toolbar, source mode controls, slash palette, and textarea. */
export const ChatComposer = React.memo<ChatComposerProps>((props) => {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { t } = useTranslation();
  const state = useComposerInputState(props, textareaRef);

  return (
    <div className="p-3 bg-background border-t border-border shrink-0 flex flex-col gap-2">
      <ModelToolbar
        modelEntries={props.modelEntries} customModel={props.customModel}
        activeSourceCount={props.activeSourceCount} onSelectModel={props.onSelectModel} onRefreshModels={props.onRefreshModels}
      />
      <SourceModeBar
        sourceMode={props.sourceMode} onSourceModeChange={props.onSourceModeChange}
        imageOutput={props.imageOutput} onImageOutputChange={props.onImageOutputChange}
      />
      <PendingImageChip pendingImage={props.pendingImage} onClearImage={props.onClearImage} />
      <ChatInputPill
        textareaRef={textareaRef}
        input={props.input} placeholder={props.hasDraftPlan ? t('chat.placeholderPlan') : t('chat.placeholder')}
        paletteMatches={state.paletteMatches} paletteIdx={state.safePaletteIdx} isGenerating={props.isGenerating}
        sendLabel={t('chat.send')} stopLabel={t('chat.stop')}
        onHoverPalette={state.setPaletteIdx} onSelectPalette={state.handleSelectPalette}
        onChange={state.handleInputChange} onKeyDown={state.handleKeyDown} onSend={props.send} onCancel={props.cancelTask}
        onUploadMarkdown={props.onUploadMarkdown} onUploadPdf={props.onUploadPdf} onAttachImage={props.onAttachImage}
      />
    </div>
  );
});
ChatComposer.displayName = 'ChatComposer';
