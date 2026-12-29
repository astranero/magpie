import React, { RefObject, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, Search, Check } from 'lucide-react';
import { isImeComposing } from '../../../lib/ime';

export interface ModelEntry {
  model: string;
  /** Group header, e.g. "GitHub Copilot" or "openrouter.ai · your API key". */
  group?: string;
  /** Carried through to onSelect untouched (e.g. provider discriminator). */
  meta?: unknown;
}

/** Pure so it's unit-testable: case-insensitive substring on model AND group. */
export function filterModelEntries(entries: ModelEntry[], query: string): ModelEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter(e =>
    e.model.toLowerCase().includes(q) || (e.group || '').toLowerCase().includes(q));
}

export function buildModelOptions(
  entries: ModelEntry[],
  query: string,
  allowCustom: boolean,
): ModelEntry[] {
  const filtered = filterModelEntries(entries, query);
  const trimmed = query.trim();
  if (!allowCustom || !trimmed || filtered.some(e => e.model === trimmed)) {
    return filtered;
  }
  return [...filtered, { model: trimmed, group: 'Custom id' }];
}

export function attachGroupHeaders(
  options: ModelEntry[],
): Array<{ entry: ModelEntry; header?: string }> {
  let lastGroup: string | undefined;
  return options.map(entry => {
    const header = entry.group !== lastGroup ? entry.group : undefined;
    lastGroup = entry.group;
    return { entry, header };
  });
}

export function useOutsideClick(
  ref: RefObject<HTMLElement>,
  active: boolean,
  onOutside: () => void,
): void {
  useEffect(() => {
    if (!active) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOutside();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [ref, active, onOutside]);
}

export function useModelDropdownState(
  entries: ModelEntry[],
  allowCustom: boolean,
  onSelect: (entry: ModelEntry) => void,
) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const options = useMemo(() => buildModelOptions(entries, query, allowCustom), [entries, query, allowCustom]);
  const focusTrigger = useCallback(() => {
    const trigger = rootRef.current?.querySelector<HTMLButtonElement>(
      '[data-model-select-trigger="true"], button[aria-haspopup="listbox"]',
    );
    trigger?.focus();
  }, []);
  const closeOnOutside = useCallback(() => setOpen(false), []);
  const close = useCallback(() => {
    setOpen(false);
    focusTrigger();
  }, [focusTrigger]);
  const toggle = useCallback(() => setOpen(o => !o), []);
  const pick = useCallback((entry: ModelEntry) => {
    setOpen(false);
    onSelect(entry);
    focusTrigger();
  }, [onSelect, focusTrigger]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    const timer = setTimeout(() => searchRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [open]);
  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => {
    setActive(a => (options.length === 0 ? 0 : Math.min(a, options.length - 1)));
  }, [options.length]);
  useOutsideClick(rootRef, open, closeOnOutside);
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return { open, query, setQuery, active, setActive, rootRef, searchRef, listRef, options, close, toggle, pick };
}

function getTriggerClassName(variant: 'field' | 'pill', compact: boolean): string {
  if (variant === 'pill') {
    return 'inline-flex items-center gap-1 h-7 px-2 rounded-lg border border-transparent hover:border-border/70 bg-transparent hover:bg-accent/70 text-[11.5px] font-medium text-foreground/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring transition-colors';
  }
  const sizeClass = compact ? 'h-7 px-2 text-[11px]' : 'h-9 px-3 text-xs';
  return `w-full flex items-center justify-between gap-2 rounded-lg border border-border bg-background text-left font-mono ${sizeClass} hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus:border-primary transition-colors`;
}

function getTriggerLabelClassName(variant: 'field' | 'pill', hasValue: boolean): string {
  if (variant === 'pill') return 'truncate max-w-[140px] font-sans font-medium';
  return `truncate ${hasValue ? 'text-foreground' : 'text-muted-foreground'}`;
}

export const ModelSelectTrigger: React.FC<{
  variant: 'field' | 'pill';
  compact: boolean;
  open: boolean;
  value: string;
  displayLabel: string;
  placeholder: string;
  ariaLabel?: string;
  activeEntry?: ModelEntry;
  badge?: (entry: ModelEntry) => React.ReactNode;
  onToggle: () => void;
}> = ({
  variant,
  compact,
  open,
  value,
  displayLabel,
  placeholder,
  ariaLabel,
  activeEntry,
  badge,
  onToggle,
}) => {
  const showBadge = variant === 'pill' && badge && activeEntry;
  const iconSize = variant === 'pill' || compact ? 11 : 14;
  const accessibleLabel = ariaLabel
    ? (displayLabel ? `${ariaLabel}: ${displayLabel}` : ariaLabel)
    : undefined;
  return (
    <button
      type="button"
      data-model-select-trigger="true"
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={accessibleLabel}
      onClick={onToggle}
      className={getTriggerClassName(variant, compact)}
    >
      {showBadge && badge(activeEntry)}
      <span className={getTriggerLabelClassName(variant, Boolean(value))}>
        {displayLabel || placeholder}
      </span>
      <ChevronDown size={iconSize} className="shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  );
};

const ModelOptionLabel: React.FC<{
  model: string;
  isActive: boolean;
  formatLabel?: (model: string) => string;
}> = ({ model, isActive, formatLabel }) => {
  if (!formatLabel) {
    return <span className="truncate font-mono">{model}</span>;
  }
  const subClass = isActive ? 'text-primary/70' : 'text-muted-foreground/60';
  return (
    <span className="truncate flex flex-col items-start gap-0.5 min-w-0">
      <span className="font-sans font-semibold text-xs leading-none truncate w-full">{formatLabel(model)}</span>
      <span className={`font-mono text-[9px] truncate w-full ${subClass}`}>{model}</span>
    </span>
  );
};

const ModelOptionRow: React.FC<{
  id: string;
  entry: ModelEntry;
  header?: string;
  isSelected: boolean;
  isActive: boolean;
  formatLabel?: (model: string) => string;
  badge?: (entry: ModelEntry) => React.ReactNode;
  onHover: () => void;
  onPick: () => void;
}> = ({ id, entry, header, isSelected, isActive, formatLabel, badge, onHover, onPick }) => {
  const rowTone = isActive ? 'bg-primary/10 text-primary' : 'text-foreground hover:bg-muted';
  return (
    <>
      {header && (
        <div className="px-3 pt-2 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
          {header}
        </div>
      )}
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={isSelected}
        data-active={isActive || undefined}
        onMouseEnter={onHover}
        onClick={onPick}
        className={`w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs transition-colors ${rowTone}`}
      >
        {!formatLabel && <span className="w-3 shrink-0">{isSelected && <Check size={12} aria-hidden="true" />}</span>}
        {badge?.(entry)}
        <ModelOptionLabel model={entry.model} isActive={isActive} formatLabel={formatLabel} />
        {isSelected && <span className="ml-auto text-[9px] uppercase font-sans shrink-0 text-muted-foreground">Active</span>}
      </button>
    </>
  );
};

export interface DropdownKeyContext {
  options: ModelEntry[];
  active: number;
  setActive: React.Dispatch<React.SetStateAction<number>>;
  onPick: (entry: ModelEntry) => void;
  onClose: () => void;
  searchRef?: RefObject<HTMLInputElement>;
}

function isFromSearchInput(e: React.KeyboardEvent, searchRef?: RefObject<HTMLInputElement>): boolean {
  if (searchRef?.current) return e.target === searchRef.current;
  return (e.target as HTMLElement | null)?.tagName === 'INPUT';
}

function isFromListOrSearch(e: React.KeyboardEvent, searchRef?: RefObject<HTMLInputElement>): boolean {
  if (isFromSearchInput(e, searchRef)) return true;
  return Boolean((e.target as Element | null)?.closest?.('[role="listbox"]'));
}

function stepClampedIndex(current: number, delta: number, count: number): number {
  const clamped = Math.min(Math.max(current, 0), count - 1);
  return Math.min(Math.max(clamped + delta, 0), count - 1);
}

function handleDropdownKeyDown(e: React.KeyboardEvent, ctx: DropdownKeyContext): void {
  if (isImeComposing(e)) return; // searching by a CJK model name
  if (e.key === 'Escape') {
    e.preventDefault();
    ctx.onClose();
    return;
  }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && isFromListOrSearch(e, ctx.searchRef)) {
    e.preventDefault();
    if (ctx.options.length === 0) return;
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    ctx.setActive(a => stepClampedIndex(a, delta, ctx.options.length));
    return;
  }
  if (e.key === 'Enter' && isFromSearchInput(e, ctx.searchRef)) {
    e.preventDefault();
    if (ctx.options[ctx.active]) ctx.onPick(ctx.options[ctx.active]);
  }
}

interface ModelDropdownProps {
  variant: 'field' | 'pill';
  totalEntries: number;
  options: ModelEntry[];
  value: string;
  query: string;
  active: number;
  searchRef: RefObject<HTMLInputElement>;
  listRef: RefObject<HTMLDivElement>;
  formatLabel?: (model: string) => string;
  badge?: (entry: ModelEntry) => React.ReactNode;
  footer?: React.ReactNode;
  onQueryChange: (q: string) => void;
  setActive: React.Dispatch<React.SetStateAction<number>>;
  onPick: (entry: ModelEntry) => void;
  onClose: () => void;
}

export const ModelDropdown: React.FC<ModelDropdownProps> = (props) => {
  const { variant, totalEntries, options, value, query, active, searchRef, listRef } = props;
  const { formatLabel, badge, footer, onQueryChange, setActive, onPick, onClose } = props;
  const listboxId = useId();
  const clampedActive = options.length > 0 ? Math.min(Math.max(active, 0), options.length - 1) : -1;
  const activeOptionId = clampedActive >= 0 ? `${listboxId}-opt-${clampedActive}` : undefined;
  const grouped = attachGroupHeaders(options);
  const posClass = variant === 'pill' ? 'bottom-full left-0 mb-1.5 w-64' : 'mt-1 w-full min-w-[220px]';
  const keyCtx: DropdownKeyContext = {
    options, active: clampedActive, setActive, onPick, onClose, searchRef,
  };

  return (
    <div
      className={`absolute z-50 rounded-lg border border-border bg-popover shadow-lg ${posClass}`}
      onKeyDown={e => handleDropdownKeyDown(e, keyCtx)}
    >
      <div className="relative flex items-center border-b border-border">
        <Search size={12} className="absolute left-2.5 text-muted-foreground pointer-events-none" aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          value={query}
          onChange={e => onQueryChange(e.target.value)}
          placeholder={`Search ${totalEntries} models…`}
          aria-label="Search models"
          className="w-full h-8 bg-transparent pl-8 pr-2 text-xs font-mono placeholder:text-muted-foreground focus:outline-none"
        />
      </div>
      <div ref={listRef} id={listboxId} role="listbox" aria-label="Models" className="max-h-64 overflow-y-auto py-1">
        {options.length === 0 && (
          <div className="px-3 py-2 text-[11px] text-muted-foreground font-mono">No models match.</div>
        )}
        {grouped.map(({ entry, header }, i) => (
          <ModelOptionRow
            key={`${entry.group ?? ''}::${entry.model}`}
            id={`${listboxId}-opt-${i}`}
            entry={entry}
            header={header}
            isSelected={entry.model === value}
            isActive={i === clampedActive}
            formatLabel={formatLabel}
            badge={badge}
            onHover={() => setActive(i)}
            onPick={() => onPick(entry)}
          />
        ))}
      </div>
      {footer}
    </div>
  );
};
