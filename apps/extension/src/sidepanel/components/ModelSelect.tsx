import React from 'react';
import {
  filterModelEntries,
  ModelDropdown,
  ModelEntry,
  ModelSelectTrigger,
  useModelDropdownState,
} from './views/ModelSelectParts';

// ─────────────────────────────────────────────
// ModelSelect — THE model picker
// ─────────────────────────────────────────────
// Every place a model is chosen (chat header, Settings main/vision/fast,
// Copilot section) renders this one component, so selection behaves and looks
// the same everywhere: a trigger button, a search box that is ALWAYS there
// (catalogs run to hundreds of entries), grouped results, keyboard nav.

export { filterModelEntries, type ModelEntry };

interface ModelSelectProps {
  entries: ModelEntry[];
  value: string;
  onSelect: (entry: ModelEntry) => void;
  placeholder?: string;
  /** Free-text entry for providers with no /models endpoint. */
  allowCustom?: boolean;
  /** Compact trigger for the chat header. */
  compact?: boolean;
  /** 'field' = full-width form control (Settings). 'pill' = rounded chip trigger. */
  variant?: 'field' | 'pill';
  /** Pretty display name — shown as the primary line in the trigger and each option. */
  formatLabel?: (model: string) => string;
  /** Small tag rendered before the label, e.g. a "Copilot" chip. */
  badge?: (entry: ModelEntry) => React.ReactNode;
  /** Rendered below the option list, e.g. a "Refresh models" action. */
  footer?: React.ReactNode;
  'aria-label'?: string;
}

export const ModelSelect: React.FC<ModelSelectProps> = (props) => {
  const { entries, value, onSelect, placeholder = 'Select a model…' } = props;
  const { allowCustom = false, compact = false, variant = 'field', formatLabel, badge, footer } = props;
  const state = useModelDropdownState(entries, allowCustom, onSelect);
  const activeEntry = entries.find(e => e.model === value);
  const displayLabel = value ? (formatLabel ? formatLabel(value) : value) : '';

  return (
    <div ref={state.rootRef} className={`relative ${variant === 'pill' ? 'inline-block' : 'w-full'}`}>
      <ModelSelectTrigger
        variant={variant}
        compact={compact}
        open={state.open}
        value={value}
        displayLabel={displayLabel}
        placeholder={placeholder}
        ariaLabel={props['aria-label']}
        activeEntry={activeEntry}
        badge={badge}
        onToggle={state.toggle}
      />
      {state.open && (
        <ModelDropdown
          variant={variant}
          totalEntries={entries.length}
          options={state.options}
          value={value}
          query={state.query}
          active={state.active}
          searchRef={state.searchRef}
          listRef={state.listRef}
          formatLabel={formatLabel}
          badge={badge}
          footer={footer}
          onQueryChange={state.setQuery}
          setActive={state.setActive}
          onPick={state.pick}
          onClose={state.close}
        />
      )}
    </div>
  );
};
