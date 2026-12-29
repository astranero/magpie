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
  const trackClass = enabled ? 'bg-primary border-primary/80' : 'bg-muted border-border';
  const knobClass = enabled ? 'translate-x-3.5' : 'translate-x-0.5';
  return (
    <div className="flex items-center shrink-0 self-center" title={enabled ? 'Active in Chat' : 'Muted in Chat'}>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={`${enabled ? 'Mute' : 'Activate'} ${doc.title} in chat`}
        onClick={() => toggleDoc(doc.id, !enabled)}
        className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-150 ease-in-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${trackClass}`}
      >
        <span
          className={`pointer-events-none block h-2.5 w-2.5 rounded-full bg-background shadow-sm transition-transform duration-150 ease-in-out motion-reduce:transition-none ${knobClass}`}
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
  <div className="flex items-start gap-2.5 min-w-0">
    {doc.favicon ? (
      <img className="w-4 h-4 mt-0.5 object-contain rounded shrink-0 bg-muted/60 p-0.5" src={doc.favicon} alt="" />
    ) : (
      <div className="w-4 h-4 mt-0.5 flex items-center justify-center rounded bg-muted/80 text-muted-foreground shrink-0">
        <FileText size={10} />
      </div>
    )}
    <div className="flex-1 min-w-0">
      <button
        type="button"
        className="group/btn text-left hover:text-primary transition-colors w-full min-w-0"
        onClick={() => onDocumentClick(doc.id)}
        title="Read Document"
      >
        <span className="block font-medium text-[12.5px] text-foreground leading-snug group-hover/btn:text-primary break-words line-clamp-2">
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
    ? 'border-border/75 bg-card/80 hover:bg-card hover:border-primary/35'
    : 'border-border/50 bg-card/35 opacity-70 hover:opacity-100 hover:border-border';
  return (
    <div className={`group relative flex flex-col gap-1.5 px-3 py-2.5 rounded-xl border transition-all duration-150 ${cardTone}`}>
      <DocCardHeader doc={doc} showLore={showLore} toggleDoc={toggleDoc} onDocumentClick={onDocumentClick} />
      <div className="flex items-center justify-between min-h-[20px] pl-[26px] text-[10.5px] text-muted-foreground font-mono tabular-nums">
        <div className="flex items-center gap-1.5 truncate mr-2">
          <span className="text-foreground/75 font-medium">
            {doc.wordCount.toLocaleString()}w
          </span>
          <span className="opacity-45">·</span>
          <span>{timeAgo(doc.capturedAt)}</span>
          {doc.url && (
            <>
              <span className="opacity-45">·</span>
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
  <div className="flex-1 overflow-y-auto no-scrollbar p-3">
    {props.isEmpty ? (
      <LoreEmptyState
        searchQuery={props.searchQuery}
        showLore={props.showLore}
        onClearSearch={props.onClearSearch}
      />
    ) : (
      <div className="space-y-2">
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
