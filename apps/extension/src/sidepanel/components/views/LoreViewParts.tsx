import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cloud, CloudDownload, ExternalLink, Library, BookOpen, FileUp, FolderUp, FileText } from 'lucide-react';
import { Button } from '../../../components/ui/button';
import { LocalDocument } from '../../types';
import { contentHasTag, parseFrontmatterFields, splitFrontmatter } from '../../../lib/frontmatter';
import { VesperEmptyMark } from '../BrandMark';
import { safeHttpUrl } from './documentHighlight';

// Machine-gathered research sources (a deep run captures dozens) collapse into
// one group so they don't bury the user's own curated docs.
export const isResearchSource = (d: LocalDocument): boolean =>
  contentHasTag(d.content || '', 'research-source');

export function filterLoreDocuments(list: LocalDocument[], rawQuery: string): LocalDocument[] {
  const titleFilter = rawQuery.trim().toLowerCase();
  if (!titleFilter) return list;
  if (titleFilter.startsWith('tag:')) {
    const tagToMatch = titleFilter.slice(4).trim();
    if (!tagToMatch) return list;
    return list.filter(d => {
      const { yaml } = splitFrontmatter(d.content || '');
      if (!yaml) return false;
      return parseFrontmatterFields(yaml).tags.some(t => t.toLowerCase().includes(tagToMatch));
    });
  }
  return list.filter(d => d.title.toLowerCase().includes(titleFilter));
}

export function useConfirmDelete(deleteDoc: (id: string) => void): {
  confirmDeleteDocId: string | null;
  handleDeleteClick: (docId: string) => void;
} {
  const [confirmDeleteDocId, setConfirmDeleteDocId] = useState<string | null>(null);
  const deleteTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (deleteTimerRef.current) window.clearTimeout(deleteTimerRef.current);
  }, []);

  const handleDeleteClick = (docId: string) => {
    if (deleteTimerRef.current) window.clearTimeout(deleteTimerRef.current);
    if (confirmDeleteDocId === docId) {
      setConfirmDeleteDocId(null);
      deleteDoc(docId);
      return;
    }
    setConfirmDeleteDocId(docId);
    deleteTimerRef.current = window.setTimeout(() => setConfirmDeleteDocId(null), 3500);
  };

  return { confirmDeleteDocId, handleDeleteClick };
}

export const LoreTabToggle: React.FC<{
  showLore: boolean;
  workspaceLabel: string;
  globalLabel: string;
  onSelect: (global: boolean) => void;
}> = ({ showLore, workspaceLabel, globalLabel, onSelect }) => (
  <div className="px-3 pt-2.5 pb-1.5 bg-transparent shrink-0">
    <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-muted/75 border border-border/60">
      <button
        type="button"
        aria-pressed={!showLore}
        onClick={() => onSelect(false)}
        className={`h-7 inline-flex items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          !showLore
            ? 'bg-card text-foreground shadow-sm border border-border/70'
            : 'text-muted-foreground hover:text-foreground border border-transparent'
        }`}
      >
        <BookOpen className="w-3.5 h-3.5" aria-hidden="true" /> {workspaceLabel}
      </button>
      <button
        type="button"
        aria-pressed={showLore}
        onClick={() => onSelect(true)}
        className={`h-7 inline-flex items-center justify-center gap-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          showLore
            ? 'bg-card text-foreground shadow-sm border border-border/70'
            : 'text-muted-foreground hover:text-foreground border border-transparent'
        }`}
      >
        <Library className="w-3.5 h-3.5" aria-hidden="true" /> {globalLabel}
      </button>
    </div>
  </div>
);

function isImportSectionOpen(): boolean {
  if (typeof localStorage === 'undefined') return true;
  const val = localStorage.getItem('vesper-section-import') ?? localStorage.getItem('magpie-section-import');
  return val !== 'false';
}

function saveImportSectionOpen(open: boolean): void {
  try {
    localStorage.setItem('vesper-section-import', String(open));
  } catch {
    /* ignore */
  }
}

export const LoreImportTools: React.FC<{
  importing: boolean;
  importMarkdownFiles: () => void;
  importMarkdownFolder: () => void;
  importPdfFiles: () => void;
}> = ({ importing, importMarkdownFiles, importMarkdownFolder, importPdfFiles }) => (
  <details
    className="border-b border-border/60 bg-transparent shrink-0"
    open={isImportSectionOpen()}
    onToggle={e => saveImportSectionOpen((e.target as HTMLDetailsElement).open)}
  >
    <summary className="px-3 py-1 text-[10.5px] font-medium text-muted-foreground cursor-pointer select-none hover:text-foreground">
      Import
    </summary>
    <div className="grid grid-cols-3 gap-1.5 px-3 pb-2.5">
      <Button
        variant="outline"
        className="h-7 text-[11px] rounded-lg font-medium border-border/70 bg-card/70 hover:bg-accent"
        onClick={importMarkdownFiles}
        disabled={importing}
        title="Import local .md files"
      >
        <FileUp className="w-3 h-3 mr-1" /> {importing ? 'Importing…' : '.md'}
      </Button>
      <Button
        variant="outline"
        className="h-7 text-[11px] rounded-lg font-medium border-border/70 bg-card/70 hover:bg-accent"
        onClick={importMarkdownFolder}
        disabled={importing}
        title="Import a folder of .md files — relative images are embedded"
      >
        <FolderUp className="w-3 h-3 mr-1" /> {importing ? 'Importing…' : 'Folder'}
      </Button>
      <Button
        variant="outline"
        className="h-7 text-[11px] rounded-lg font-medium border-border/70 bg-card/70 hover:bg-accent"
        onClick={importPdfFiles}
        disabled={importing}
        title="Import PDFs — text extracted by code, scanned pages read by vision model"
      >
        <FileText className="w-3 h-3 mr-1" /> PDF
      </Button>
    </div>
  </details>
);

const LoreEmptyBody: React.FC<{
  searchQuery: string;
  showLore: boolean;
  onClearSearch: () => void;
}> = ({ searchQuery, showLore, onClearSearch }) => {
  const { t } = useTranslation();
  const trimmed = searchQuery.trim();
  if (trimmed) {
    return (
      <div className="space-y-2">
        <div className="font-display text-lg text-foreground">No matching sources</div>
        <p className="text-xs text-muted-foreground leading-relaxed max-w-[240px]">
          Nothing in {showLore ? t('lore.globalLore') : t('lore.workspace')} matched <span className="font-mono text-foreground">"{trimmed}"</span>.
        </p>
        <Button variant="outline" size="sm" onClick={onClearSearch} className="mt-1 text-xs">
          Clear search
        </Button>
      </div>
    );
  }
  if (showLore) {
    return (
      <div className="space-y-1.5">
        <div className="font-display text-lg text-foreground">{t('lore.noDocuments')}</div>
        <p className="text-xs text-muted-foreground leading-relaxed max-w-[240px]">
          Everything you capture — pages, PDFs, transcripts — lands here, ready to search and cite.
          Start with <strong>{t('lore.capture')}</strong>, or import files above.
        </p>
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <div className="font-display text-lg text-foreground">{t('lore.noDocuments')}</div>
      <p className="text-xs text-muted-foreground leading-relaxed max-w-[240px]">
        <strong>{t('lore.capture')}</strong> the page you're reading, or pull existing cards in from{' '}
        {t('lore.globalLore')} — in chat, <code className="text-primary">/recall &lt;topic&gt;</code> does it for you.
      </p>
    </div>
  );
};

export const LoreEmptyState: React.FC<{
  searchQuery: string;
  showLore: boolean;
  onClearSearch: () => void;
}> = ({ searchQuery, showLore, onClearSearch }) => (
  <div className="flex flex-col items-center justify-center h-full text-center p-8 space-y-3.5">
    <VesperEmptyMark size={46} className="shadow-card rounded-xl" />
    <LoreEmptyBody searchQuery={searchQuery} showLore={showLore} onClearSearch={onClearSearch} />
  </div>
);

const ResearchSourceRow: React.FC<{
  doc: LocalDocument;
  onDocumentClick: (id: string) => void;
}> = ({ doc, onDocumentClick }) => {
  const safeUrl = safeHttpUrl(doc.url);
  return (
    <div className="group/row flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-accent transition-colors">
      {doc.favicon ? (
        <img className="w-3.5 h-3.5 object-contain shrink-0" src={doc.favicon} alt="" />
      ) : (
        <FileText size={12} className="text-muted-foreground shrink-0" aria-hidden="true" />
      )}
      <button
        type="button"
        className="flex-1 min-w-0 text-left text-xs truncate hover:underline"
        onClick={() => onDocumentClick(doc.id)}
        title={doc.title}
      >
        {doc.title}
      </button>
      <span className="text-[10px] font-mono text-muted-foreground shrink-0 tabular-nums">
        {doc.wordCount.toLocaleString()}w
      </span>
      {safeUrl && (
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground shrink-0 opacity-0 group-hover/row:opacity-100 focus:opacity-100 transition-opacity"
          onClick={() => window.open(safeUrl, '_blank', 'noopener,noreferrer')}
          title="Open original source"
          aria-label={`Open source for ${doc.title}`}
        >
          <ExternalLink size={12} />
        </button>
      )}
    </div>
  );
};

export const ResearchSourcesGroup: React.FC<{
  docs: LocalDocument[];
  onDocumentClick: (id: string) => void;
}> = ({ docs, onDocumentClick }) => (
  <details className="rounded-lg border border-border bg-card shadow-card overflow-hidden">
    <summary className="card-rule-thin px-3.5 py-2 text-[11px] font-medium text-muted-foreground cursor-pointer select-none hover:text-foreground">
      Research sources ({docs.length})
    </summary>
    <div className="p-1.5 space-y-0.5 max-h-72 overflow-y-auto no-scrollbar">
      {docs.map(doc => (
        <ResearchSourceRow key={doc.id} doc={doc} onDocumentClick={onDocumentClick} />
      ))}
    </div>
  </details>
);

const BULK_BTN_CLS =
  'font-medium text-muted-foreground hover:text-primary transition-colors rounded px-1.5 py-0.5 hover:bg-accent/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

export const LoreBulkToggleBar: React.FC<{
  activeCount: number;
  totalCount: number;
  filtered?: boolean;
  onToggleAll: (enabled: boolean) => void;
}> = ({ activeCount, totalCount, filtered, onToggleAll }) => {
  if (totalCount < 2) return null;
  const showEnable = activeCount < totalCount;
  const showMute = activeCount > 0;
  const suffix = filtered ? 'matching active' : 'active in chat';
  return (
    <div className="flex items-center justify-between px-3 py-1.5 border-b border-border/50 text-[10.5px] shrink-0">
      <span className="font-mono tabular-nums text-muted-foreground">
        {activeCount}/{totalCount} {suffix}
      </span>
      <div className="flex items-center gap-1">
        {showEnable && (
          <button type="button" onClick={() => onToggleAll(true)} className={BULK_BTN_CLS}>
            Enable all
          </button>
        )}
        {showMute && (
          <button type="button" onClick={() => onToggleAll(false)} className={BULK_BTN_CLS}>
            Mute all
          </button>
        )}
      </div>
    </div>
  );
};

export const LoreDriveFooter: React.FC<{
  syncing: boolean;
  importing: boolean;
  syncStatus?: string;
  syncToDrive: () => void;
  importFromDrive: () => void;
}> = ({ syncing, importing, syncStatus, syncToDrive, importFromDrive }) => {
  const busy = syncing || importing;
  return (
    <div className="border-t border-border bg-card shrink-0">
      <div className="flex items-center justify-between p-3">
        <Button variant="ghost" size="sm" className="h-8 text-xs text-muted-foreground" onClick={syncToDrive} disabled={busy}>
          {syncing ? 'Syncing...' : <><Cloud size={14} className="mr-1.5" /> Sync to Drive</>}
        </Button>
        <Button variant="ghost" size="sm" className="h-8 text-xs text-muted-foreground" onClick={importFromDrive} disabled={busy}>
          {importing ? 'Importing…' : <><CloudDownload size={14} className="mr-1.5" /> Import from Drive</>}
        </Button>
      </div>
      {!!syncStatus && (
        <div className="px-3 pb-2 text-[10px] font-mono text-muted-foreground" aria-live="polite">
          {syncStatus}
        </div>
      )}
    </div>
  );
};
