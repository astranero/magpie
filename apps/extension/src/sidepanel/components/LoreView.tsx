import React, { useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { LocalDocument } from '../types';
import { LoreSearchBar, useLibrarySearch } from './views/LoreSearchBar';
import { LoreDocumentList } from './views/LoreDocumentCard';
import {
  filterLoreDocuments,
  isResearchSource,
  LoreBulkToggleBar,
  LoreDriveFooter,
  LoreImportTools,
  LoreTabToggle,
  useConfirmDelete,
} from './views/LoreViewParts';

interface LoreViewProps {
  documents: LocalDocument[];
  globalDocuments: LocalDocument[];
  authed: boolean;
  syncing: boolean;
  /** Live progress line for a running sync/import. */
  syncStatus?: string;
  toggleDoc: (id: string, checked: boolean) => void;
  toggleAllDocs?: (docIds: string[], enabled: boolean) => void;
  downloadDoc: (doc: LocalDocument) => void;
  deleteDoc: (id: string) => void;
  linkDocument: (id: string) => void;
  unlinkDocument: (id: string) => void;
  syncToDrive: () => void;
  importFromDrive: () => void;
  importing: boolean;
  importMarkdownFiles: () => void;
  importMarkdownFolder: () => void;
  importPdfFiles: () => void;
  timeAgo: (iso: string) => string;
  onDocumentClick: (id: string, anchorId?: string) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
}

export const LoreView: React.FC<LoreViewProps> = (props) => {
  const { documents, globalDocuments, searchQuery, setSearchQuery } = props;
  const { t } = useTranslation();
  const [showLore, setShowLore] = useState(false);
  const { confirmDeleteDocId, handleDeleteClick } = useConfirmDelete(props.deleteDoc);
  const { searchHits, searching, searchError } = useLibrarySearch(searchQuery);

  const docsToShow = useMemo(
    () => filterLoreDocuments(showLore ? globalDocuments : documents, searchQuery),
    [showLore, globalDocuments, documents, searchQuery],
  );
  const projectDocIds = useMemo(() => new Set(documents.map(d => d.id)), [documents]);
  const curatedDocs = useMemo(() => docsToShow.filter(d => !isResearchSource(d)), [docsToShow]);
  const researchSourceDocs = useMemo(() => docsToShow.filter(isResearchSource), [docsToShow]);
  const activeCuratedCount = useMemo(() => curatedDocs.filter(d => d.enabled !== false).length, [curatedDocs]);

  const handleToggleAll = (enabled: boolean) => {
    const ids = curatedDocs.map(d => d.id);
    if (props.toggleAllDocs) props.toggleAllDocs(ids, enabled);
    else ids.forEach(id => props.toggleDoc(id, enabled));
  };

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-transparent">
      <LoreTabToggle showLore={showLore} workspaceLabel={t('lore.workspace')} globalLabel={t('lore.globalLore')} onSelect={setShowLore} />
      <LoreSearchBar searchQuery={searchQuery} setSearchQuery={setSearchQuery} placeholder={t('lore.search')} searching={searching} searchError={searchError} searchHits={searchHits} onDocumentClick={props.onDocumentClick} />
      {!showLore && (
        <>
          <LoreImportTools importing={props.importing} importMarkdownFiles={props.importMarkdownFiles} importMarkdownFolder={props.importMarkdownFolder} importPdfFiles={props.importPdfFiles} />
          <LoreBulkToggleBar
            activeCount={activeCuratedCount}
            totalCount={curatedDocs.length}
            filtered={Boolean(searchQuery.trim())}
            onToggleAll={handleToggleAll}
          />
        </>
      )}
      <LoreDocumentList
        isEmpty={docsToShow.length === 0} curatedDocs={curatedDocs} researchSourceDocs={researchSourceDocs}
        projectDocIds={projectDocIds} showLore={showLore} searchQuery={searchQuery} confirmDeleteDocId={confirmDeleteDocId}
        timeAgo={props.timeAgo} toggleDoc={props.toggleDoc} downloadDoc={props.downloadDoc}
        linkDocument={props.linkDocument} unlinkDocument={props.unlinkDocument}
        onDocumentClick={props.onDocumentClick} onDeleteClick={handleDeleteClick} onClearSearch={() => setSearchQuery('')}
      />
      {props.authed && (
        <LoreDriveFooter syncing={props.syncing} importing={props.importing} syncStatus={props.syncStatus} syncToDrive={props.syncToDrive} importFromDrive={props.importFromDrive} />
      )}
    </div>
  );
};
