import React, { useMemo, useRef, useState } from 'react';
import {
  DriveFile,
  DriveImportFilterBar,
  DriveImportFooter,
  DriveImportHeader,
  DriveImportRow,
  filterAndSortDriveFiles,
  toggleAllDriveFiles,
  toggleDriveSelection,
} from './views/DriveImportParts';
import { useModalDialogFocus } from './views/useModalDialogFocus';

export type { DriveFile };

interface DriveImportDialogProps {
  files: DriveFile[];
  onCancel: () => void;
  onImport: (fileIds: string[]) => void;
}

/**
 * Choose which Drive files to import.
 *
 * Files already in the library are listed but not selectable. Hiding them would
 * make the count disagree with what the user can see in Drive; showing them as
 * selectable would promise an import that the de-duplicator then skips.
 */
export const DriveImportDialog: React.FC<DriveImportDialogProps> = ({ files, onCancel, onImport }) => {
  const importable = useMemo(() => files.filter(f => !f.alreadyImported), [files]);
  // Start with NOTHING selected; "Select all" is one click away for the bulk case.
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);

  useModalDialogFocus(searchRef, onCancel);

  const shown = useMemo(() => filterAndSortDriveFiles(files, query), [files, query]);
  const shownImportable = shown.filter(f => !f.alreadyImported);
  const allShownSelected = shownImportable.length > 0 && shownImportable.every(f => selected.has(f.id));
  const emptyMessage = files.length === 0
    ? 'No Markdown files found in your Drive folder.'
    : 'Nothing matches that filter.';

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background" role="dialog" aria-modal="true" aria-label="Import from Drive">
      <DriveImportHeader
        importableCount={importable.length}
        alreadyCount={files.length - importable.length}
        onCancel={onCancel}
      />
      <DriveImportFilterBar
        searchRef={searchRef}
        query={query}
        onQueryChange={setQuery}
        allShownSelected={allShownSelected}
        shownImportableCount={shownImportable.length}
        selectedCount={selected.size}
        onToggleAll={() => setSelected(prev => toggleAllDriveFiles(prev, shownImportable, allShownSelected))}
      />
      <div className="flex-1 overflow-y-auto no-scrollbar">
        {shown.length === 0 && (
          <p className="px-4 py-6 text-xs text-muted-foreground text-center">{emptyMessage}</p>
        )}
        {shown.map(file => (
          <DriveImportRow
            key={file.id}
            file={file}
            checked={selected.has(file.id)}
            onToggle={id => setSelected(prev => toggleDriveSelection(prev, id))}
          />
        ))}
      </div>
      <DriveImportFooter
        selectedCount={selected.size}
        onCancel={onCancel}
        onConfirm={() => onImport([...selected])}
      />
    </div>
  );
};
