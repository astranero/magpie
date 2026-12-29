import React from 'react';
import { Download, ExternalLink, Trash2, Plus, Minus, BookOpen, FileText } from 'lucide-react';
import { LocalDocument } from '../../types';
import { LoreEmptyState, ResearchSourcesGroup } from './LoreViewParts';
import { safeHttpUrl } from './documentHighlight';

const DocActiveSwitch: React.FC<{
  doc: LocalDocument;
  toggleDoc: (id: string, checked: boolean) => void;
}> = ({ doc, toggleDoc }) => {
  const enabled = doc.enabled !== false;
  const trackClass = enabled ? 'bg-primary border-primary' : 'bg-muted border-muted-foreground/45';
  const knobClass = enabled ? 'translate-x-3.5' : 'translate-x-0.5';
  return (
    <div className="flex items-center gap-1.5 shrink-0 self-center" title={enabled ? 'Active in Chat' : 'Muted in Chat'}>
      <span className={`text-[10px] font-semibold tracking-tight ${enabled ? 'text-primary' : 'text-muted-foreground'}`}>
        {enabled ? 'Active' : 'Muted'}
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={`${enabled ? 'Mute' : 'Activate'} ${doc.title} in chat`}
        onClick={() => toggleDoc(doc.id, !enabled)}
        className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-200 ease-in-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${trackClass}`}
      >
        <span
          className={`pointer-events-none block h-2.5 w-2.5 rounded-full bg-background shadow-sm transition-transform duration-200 ease-in-out motion-reduce:transition-none ${knobClass}`}
        />
      </button>
    </div>
  );
};

const DocCardHeader: React.FC<{
  doc: LocalDocument;
  showLore: boolean;
  toggleDoc: (id: string, checked: boolean) => void;
  onDocumentClick: (id: string) => void;
}> = ({ doc, showLore, toggleDoc, onDocumentClick }) => (
  <div className="flex items-center gap-2.5 min-w-0">
    {doc.favicon ? (
      <img className="w-5 h-5 object-contain rounded shrink-0 bg-background p-0.5 shadow-sm" src={doc.favicon} alt="" />
    ) : (
      <div className="w-5 h-5 flex items-center justify-center rounded bg-muted text-muted-foreground shrink-0 shadow-sm">
        <FileText size={11} />
      </div>
    )}
    <div className="flex-1 min-w-0">
      <button
        type="button"
        className="group/btn text-left hover:text-primary transition-colors w-full min-w-0"
        onClick={() => onDocumentClick(doc.id)}
        title="Read Document"
      >
        <span className="block font-semibold text-xs text-foreground leading-tight group-hover/btn:underline break-words">
          {doc.title}
        </span>
      </button>
    </div>
    {!showLore && <DocActiveSwitch doc={doc} toggleDoc={toggleDoc} />}
  </div>
);

const DocLinkAction: React.FC<{
  showLore: boolean;
  isLinked: boolean;
  onLink: () => void;
  onUnlink: () => void;
}> = ({ showLore, isLinked, onLink, onUnlink }) => {
  if (showLore && !isLinked) {
    return (
      <button
        type="button"
        className="h-5 px-1.5 text-[9px] font-semibold text-primary hover:bg-primary hover:text-primary-foreground border border-primary/20 rounded transition-colors flex items-center gap-0.5"
        onClick={onLink}
        title="Add to Workspace"
      >
        <Plus size={9} /> Add
      </button>
    );
  }
  return (
    <button
      type="button"
      className="h-5 px-1.5 text-[9px] font-semibold text-muted-foreground hover:bg-muted hover:text-foreground border border-border rounded transition-colors flex items-center gap-0.5"
      onClick={onUnlink}
      title="Remove from Workspace"
    >
      <Minus size={9} /> Unlink
    </button>
  );
};

const DocDeleteButton: React.FC<{
  docTitle: string;
  armed: boolean;
  onDeleteClick: () => void;
}> = ({ docTitle, armed, onDeleteClick }) => {
  const toneClass = armed
    ? 'px-1.5 text-[10px] font-semibold bg-destructive text-destructive-foreground'
    : 'w-6 text-destructive hover:bg-destructive/10';
  return (
    <button
      type="button"
      className={`h-6 flex items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${toneClass}`}
      onClick={onDeleteClick}
      title={armed ? 'Click again to permanently delete' : 'Permanently delete from library'}
      aria-label={armed ? `Confirm delete ${docTitle}` : `Delete ${docTitle}`}
    >
      {armed ? 'Delete?' : <Trash2 size={11} />}
    </button>
  );
};

const DocActionRow: React.FC<{
  doc: LocalDocument;
  showLore: boolean;
  isLinked: boolean;
  deleteArmed: boolean;
  onLink: () => void;
  onUnlink: () => void;
  onRead: () => void;
  onDownload: () => void;
  onDeleteClick: () => void;
}> = ({
  doc,
  showLore,
  isLinked,
  deleteArmed,
  onLink,
  onUnlink,
  onRead,
  onDownload,
  onDeleteClick,
}) => {
  const visibility = deleteArmed
    ? 'opacity-100'
    : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100';
  const safeUrl = safeHttpUrl(doc.url);
  return (
    <div className={`flex items-center gap-1 transition-opacity duration-200 shrink-0 ${visibility}`}>
      <DocLinkAction showLore={showLore} isLinked={isLinked} onLink={onLink} onUnlink={onUnlink} />
      <button
        type="button"
        className="h-5 w-5 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted rounded transition-colors"
        onClick={onRead}
        title="Read full document text"
        aria-label={`Read ${doc.title}`}
      >
        <BookOpen size={10} />
      </button>
      <button
        type="button"
        className="h-5 w-5 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted rounded transition-colors"
        onClick={onDownload}
        title="Export as Markdown"
        aria-label={`Export ${doc.title} as Markdown`}
      >
        <Download size={10} />
      </button>
      {safeUrl && (
        <button
          type="button"
          className="h-5 w-5 flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted rounded transition-colors"
          onClick={() => window.open(safeUrl, '_blank', 'noopener,noreferrer')}
          title="Open original source"
          aria-label={`Open original source for ${doc.title}`}
        >
          <ExternalLink size={10} />
        </button>
      )}
      {showLore && (
        <DocDeleteButton docTitle={doc.title} armed={deleteArmed} onDeleteClick={onDeleteClick} />
      )}
    </div>
  );
};

export interface LoreDocumentCardProps {
  doc: LocalDocument;
  showLore: boolean;
  isLinked: boolean;
  deleteArmed: boolean;
  timeAgo: (iso: string) => string;
  toggleDoc: (id: string, checked: boolean) => void;
  downloadDoc: (doc: LocalDocument) => void;
  linkDocument: (id: string) => void;
  unlinkDocument: (id: string) => void;
  onDocumentClick: (id: string) => void;
  onDeleteClick: (id: string) => void;
}

export const LoreDocumentCard: React.FC<LoreDocumentCardProps> = ({
  doc,
  showLore,
  isLinked,
  deleteArmed,
  timeAgo,
  toggleDoc,
  downloadDoc,
  linkDocument,
  unlinkDocument,
  onDocumentClick,
  onDeleteClick,
}) => {
  const cardTone = doc.enabled !== false
    ? 'border-primary/20 bg-primary/[0.01] shadow-sm'
    : 'border-border bg-card/40 opacity-80 hover:opacity-100';
  return (
    <div className={`group relative flex flex-col gap-1.5 p-2.5 rounded-lg border transition-all duration-200 ${cardTone} hover:border-primary/35 hover:shadow-sm`}>
      <DocCardHeader doc={doc} showLore={showLore} toggleDoc={toggleDoc} onDocumentClick={onDocumentClick} />
      <div className="flex items-center justify-between min-h-[22px] text-[10px] text-muted-foreground font-mono">
        <div className="flex items-center gap-1.5 truncate mr-2">
          <span className="bg-muted px-1.5 py-0.5 rounded text-[10px] font-semibold text-foreground/80">
            {doc.wordCount.toLocaleString()}w
          </span>
          <span>•</span>
          <span>{timeAgo(doc.capturedAt)}</span>
          {doc.url && (
            <>
              <span>•</span>
              <span className="truncate max-w-[120px]" title={doc.url}>
                {doc.url.replace(/^https?:\/\/(www\.)?/, '')}
              </span>
            </>
          )}
        </div>
        <DocActionRow
          doc={doc}
          showLore={showLore}
          isLinked={isLinked}
          deleteArmed={deleteArmed}
          onLink={() => linkDocument(doc.id)}
          onUnlink={() => unlinkDocument(doc.id)}
          onRead={() => onDocumentClick(doc.id)}
          onDownload={() => downloadDoc(doc)}
          onDeleteClick={() => onDeleteClick(doc.id)}
        />
      </div>
    </div>
  );
};

export interface LoreDocumentListProps {
  isEmpty: boolean;
  curatedDocs: LocalDocument[];
  researchSourceDocs: LocalDocument[];
  projectDocIds: Set<string>;
  showLore: boolean;
  searchQuery: string;
  confirmDeleteDocId: string | null;
  timeAgo: (iso: string) => string;
  toggleDoc: (id: string, checked: boolean) => void;
  downloadDoc: (doc: LocalDocument) => void;
  linkDocument: (id: string) => void;
  unlinkDocument: (id: string) => void;
  onDocumentClick: (id: string) => void;
  onDeleteClick: (id: string) => void;
  onClearSearch: () => void;
}

export const LoreDocumentList: React.FC<LoreDocumentListProps> = (props) => (
  <div className="flex-1 overflow-y-auto no-scrollbar p-4">
    {props.isEmpty ? (
      <LoreEmptyState
        searchQuery={props.searchQuery}
        showLore={props.showLore}
        onClearSearch={props.onClearSearch}
      />
    ) : (
      <div className="space-y-3">
        {props.curatedDocs.map(doc => (
          <LoreDocumentCard
            key={doc.id}
            doc={doc}
            showLore={props.showLore}
            isLinked={props.projectDocIds.has(doc.id)}
            deleteArmed={props.confirmDeleteDocId === doc.id}
            timeAgo={props.timeAgo}
            toggleDoc={props.toggleDoc}
            downloadDoc={props.downloadDoc}
            linkDocument={props.linkDocument}
            unlinkDocument={props.unlinkDocument}
            onDocumentClick={props.onDocumentClick}
            onDeleteClick={props.onDeleteClick}
          />
        ))}
        {props.researchSourceDocs.length > 0 && (
          <ResearchSourcesGroup docs={props.researchSourceDocs} onDocumentClick={props.onDocumentClick} />
        )}
      </div>
    )}
  </div>
);
