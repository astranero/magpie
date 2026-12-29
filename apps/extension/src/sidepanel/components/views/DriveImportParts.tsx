import React, { RefObject } from 'react';
import { Button } from '../../../components/ui/button';
import { Search, X, Check, FolderDown } from 'lucide-react';

export interface DriveFile {
  id: string;
  name: string;
  createdTime?: string;
  alreadyImported?: boolean;
}

export function filterAndSortDriveFiles(files: DriveFile[], query: string): DriveFile[] {
  const q = query.trim().toLowerCase();
  const list = q ? files.filter(f => f.name.toLowerCase().includes(q)) : files;
  // Importable first: the disabled rows are reference, not the task.
  return [...list].sort((a, b) => Number(!!a.alreadyImported) - Number(!!b.alreadyImported));
}

export function toggleDriveSelection(prev: Set<string>, id: string): Set<string> {
  const next = new Set(prev);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function toggleAllDriveFiles(
  prev: Set<string>,
  items: DriveFile[],
  removeAll: boolean,
): Set<string> {
  const next = new Set(prev);
  for (const f of items) {
    if (removeAll) next.delete(f.id);
    else next.add(f.id);
  }
  return next;
}

export const DriveImportHeader: React.FC<{
  importableCount: number;
  alreadyCount: number;
  onCancel: () => void;
}> = ({ importableCount, alreadyCount, onCancel }) => (
  <div className="flex items-start gap-2 px-4 py-3 border-b border-border">
    <FolderDown size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
    <div className="min-w-0 flex-1">
      <h2 className="text-sm font-semibold leading-tight">Import from Drive</h2>
      <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
        {importableCount} available
        {alreadyCount > 0 && ` · ${alreadyCount} already in your library`}
      </p>
    </div>
    <button
      type="button"
      onClick={onCancel}
      aria-label="Close"
      className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent"
    >
      <X size={14} />
    </button>
  </div>
);

export const DriveImportFilterBar: React.FC<{
  searchRef: RefObject<HTMLInputElement>;
  query: string;
  onQueryChange: (val: string) => void;
  allShownSelected: boolean;
  shownImportableCount: number;
  selectedCount: number;
  onToggleAll: () => void;
}> = ({
  searchRef,
  query,
  onQueryChange,
  allShownSelected,
  shownImportableCount,
  selectedCount,
  onToggleAll,
}) => (
  <div className="px-4 py-2 border-b border-border space-y-2">
    <div className="relative">
      <Search
        size={13}
        aria-hidden="true"
        className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
      <input
        ref={searchRef}
        aria-label="Filter Drive files by name"
        value={query}
        onChange={e => onQueryChange(e.target.value)}
        placeholder="Filter by name…"
        dir="auto"
        className="w-full h-8 pl-7 pr-2 text-xs rounded-md border border-input bg-card focus:outline-none focus:ring-1 focus:ring-ring"
      />
    </div>
    <div className="flex items-center justify-between">
      <button
        type="button"
        onClick={onToggleAll}
        disabled={shownImportableCount === 0}
        className="text-[11px] text-primary hover:underline disabled:opacity-40 disabled:no-underline"
      >
        {allShownSelected ? 'Clear' : 'Select'} {query ? 'shown' : 'all'} ({shownImportableCount})
      </button>
      <span className="text-[11px] text-muted-foreground tabular-nums">{selectedCount} selected</span>
    </div>
  </div>
);

export const DriveImportRow: React.FC<{
  file: DriveFile;
  checked: boolean;
  onToggle: (id: string) => void;
}> = ({ file, checked, onToggle }) => {
  const done = !!file.alreadyImported;
  return (
    <label
      className={`flex items-center gap-2.5 px-4 py-2 border-b border-border/50 last:border-b-0 ${
        done ? 'opacity-50' : 'cursor-pointer hover:bg-accent/50'
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={done}
        onChange={() => onToggle(file.id)}
        className="shrink-0 h-3.5 w-3.5 accent-primary"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-xs truncate" dir="auto">{file.name.replace(/\.md$/i, '')}</span>
        {file.createdTime && (
          <span className="block text-[10px] text-muted-foreground font-mono">
            {new Date(file.createdTime).toLocaleDateString()}
          </span>
        )}
      </span>
      {done && (
        <span className="shrink-0 flex items-center gap-1 text-[10px] text-muted-foreground">
          <Check size={10} /> in library
        </span>
      )}
    </label>
  );
};

export const DriveImportFooter: React.FC<{
  selectedCount: number;
  onCancel: () => void;
  onConfirm: () => void;
}> = ({ selectedCount, onCancel, onConfirm }) => (
  <div className="flex items-center gap-2 px-4 py-3 border-t border-border">
    <Button variant="ghost" size="sm" className="flex-1 h-8 text-xs" onClick={onCancel}>Cancel</Button>
    <Button
      size="sm"
      className="flex-1 h-8 text-xs"
      disabled={selectedCount === 0}
      onClick={onConfirm}
    >
      Import {selectedCount > 0 ? selectedCount : ''}
    </Button>
  </div>
);
