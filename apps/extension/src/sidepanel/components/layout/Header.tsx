import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Edit2,
  Library,
  MessageSquare,
  PanelRightClose,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '../../../components/ui/select';
import { Project, View } from '../../types';
import { isImeComposing } from '../../../lib/ime';
import { requestCollapsePanel } from '../../../lib/browser-compat';
import { VesperMark } from '../BrandMark';

export interface HeaderProps {
  view: View;
  setView?: (view: View) => void;
  editingProjectId: string;
  activeProjectId: string;
  projects: Project[];
  confirmDeleteProjectId: string | null;
  activeSourceCount?: number;
  researching?: Record<string, boolean>;
  chatScrollTopRef?: React.MutableRefObject<number | null>;
  chatScrollToBottomRef?: React.MutableRefObject<(() => void) | null>;
  setEditingProjectId: (val: string) => void;
  setActiveProjectId: (val: string) => void;
  handleProjectRenameSubmit: (val: string) => void;
  createNewProject: () => void;
  deleteProject: () => void;
}

const CollapsePanelButton: React.FC = () => (
  <button
    type="button"
    onClick={() => requestCollapsePanel()}
    className="h-7 w-7 inline-flex items-center justify-center text-muted-foreground/80 hover:text-foreground hover:bg-accent/80 rounded-md transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    title="Collapse side panel"
    aria-label="Collapse side panel"
  >
    <PanelRightClose size={14} />
  </button>
);

function navIconClass(active: boolean): string {
  const tone = active
    ? 'bg-card text-foreground shadow-sm border border-border/70'
    : 'text-muted-foreground hover:text-foreground border border-transparent';
  return `relative h-6 inline-flex items-center justify-center gap-1 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${tone}`;
}

const ResearchPulseDot: React.FC = () => (
  <span className="absolute top-0.5 right-0.5 flex h-1.5 w-1.5" aria-label="Research running">
    <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-full w-full rounded-full bg-primary opacity-75" />
    <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-primary" />
  </span>
);

const SourcesNavButton: React.FC<{
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
}> = ({ active, label, count, onClick }) => {
  const aria = count > 0 ? `${label} (${count})` : label;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      aria-label={aria}
      title={aria}
      className={`${navIconClass(active)} ${count > 0 ? 'px-2' : 'w-7'}`}
    >
      <Library size={12} aria-hidden="true" />
      {count > 0 && (
        <span className="text-[10.5px] font-mono font-medium tabular-nums leading-none">
          {count}
        </span>
      )}
    </button>
  );
};

const TopNavSwitch: React.FC<{
  view: View;
  setView?: (view: View) => void;
  activeProjectId: string;
  activeSourceCount: number;
  researching?: Record<string, boolean>;
  chatScrollTopRef?: React.MutableRefObject<number | null>;
  chatScrollToBottomRef?: React.MutableRefObject<(() => void) | null>;
}> = (p) => {
  const { t } = useTranslation();
  if (!p.setView) return null;

  const isResearching = Boolean(p.activeProjectId && p.researching?.[p.activeProjectId]);
  const isChat = p.view === 'chat' || p.view === 'flashcards';
  const isSources = p.view === 'lore' || p.view === 'document';
  const isSettings = p.view === 'settings';

  const openChat = () => {
    if (p.chatScrollTopRef) p.chatScrollTopRef.current = null;
    p.setView?.('chat');
    p.chatScrollToBottomRef?.current?.();
  };

  return (
    <nav
      aria-label="Primary navigation"
      className="inline-flex items-center gap-0.5 p-0.5 rounded-lg bg-muted/75 border border-border/60 shrink-0"
    >
      <button
        type="button"
        onClick={openChat}
        aria-current={isChat ? 'page' : undefined}
        aria-label={t('nav.chat')}
        title={t('nav.chat')}
        className={`${navIconClass(isChat)} w-7`}
      >
        <MessageSquare size={12} aria-hidden="true" />
        {isResearching && <ResearchPulseDot />}
      </button>

      <SourcesNavButton
        active={isSources}
        label={t('nav.lore')}
        count={p.activeSourceCount}
        onClick={() => p.setView?.('lore')}
      />

      <button
        type="button"
        onClick={() => p.setView?.('settings')}
        aria-current={isSettings ? 'page' : undefined}
        aria-label={t('nav.config')}
        title={t('nav.config')}
        className={`${navIconClass(isSettings)} w-7`}
      >
        <SlidersHorizontal size={12} aria-hidden="true" />
      </button>
    </nav>
  );
};

const ProjectRenameInput: React.FC<{
  defaultValue: string;
  onSubmit: (val: string, restoreFocus: boolean) => void;
  onCancel: () => void;
}> = ({ defaultValue, onSubmit, onCancel }) => {
  const settledRef = useRef(false);
  return (
    <input
      autoFocus
      type="text"
      aria-label="Workspace name"
      className="flex h-7 w-full rounded-md border border-primary/50 bg-card px-2 text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
      defaultValue={defaultValue}
      onBlur={e => {
        if (settledRef.current) return;
        onSubmit(e.target.value, false);
      }}
      dir="auto"
      onKeyDown={e => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          settledRef.current = true;
          onSubmit(e.currentTarget.value, true);
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          settledRef.current = true;
          onCancel();
        }
      }}
    />
  );
};

const DeleteWorkspaceButton: React.FC<{
  confirming: boolean;
  onDelete: () => void;
}> = ({ confirming, onDelete }) => {
  const toneClass = confirming
    ? 'px-1.5 text-[10px] font-medium text-destructive bg-destructive/12 hover:bg-destructive hover:text-destructive-foreground'
    : 'w-6 text-muted-foreground/65 hover:text-destructive hover:bg-destructive/10';
  return (
    <button
      type="button"
      className={`h-6 inline-flex items-center justify-center shrink-0 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${toneClass}`}
      onClick={onDelete}
      title={confirming ? 'Click again to confirm delete' : 'Delete workspace'}
      aria-label={confirming ? 'Confirm workspace deletion' : 'Delete workspace'}
    >
      {confirming ? 'Delete?' : <Trash2 size={12} />}
    </button>
  );
};

const WorkspacePickerBar: React.FC<{
  activeProjectId: string;
  activeTitle?: string;
  projects: Project[];
  confirmDelete: boolean;
  renameBtnRef: React.RefObject<HTMLButtonElement>;
  onSelectProject: (val: string) => void;
  onCreateProject: () => void;
  onStartRename: () => void;
  onDeleteProject: () => void;
}> = ({
  activeProjectId,
  activeTitle,
  projects,
  confirmDelete,
  renameBtnRef,
  onSelectProject,
  onCreateProject,
  onStartRename,
  onDeleteProject,
}) => (
  <div className="group/ws flex items-center flex-1 min-w-0 gap-0.5">
    <Select
      value={activeProjectId || ''}
      onValueChange={(val) => {
        if (!val) return;
        if (val === 'new') onCreateProject();
        else onSelectProject(val as string);
      }}
    >
      <SelectTrigger className="h-7 border-none shadow-none bg-transparent hover:bg-accent/70 focus:ring-0 px-1.5 min-w-0 max-w-full text-[13px] font-medium tracking-[-0.01em] rounded-md gap-1">
        <SelectValue placeholder="Workspace…" className="min-w-0 truncate block">
          {activeTitle || 'Workspace…'}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className="border border-border rounded-lg shadow-card">
        {projects.map(p => (
          <SelectItem key={p.id} value={p.id} className="rounded-md text-xs">{p.title}</SelectItem>
        ))}
        <SelectSeparator className="bg-border" />
        <SelectItem value="new" className="text-primary font-medium rounded-md text-xs">+ New workspace</SelectItem>
      </SelectContent>
    </Select>
    {activeProjectId && (
      <div
        className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
          confirmDelete
            ? 'opacity-100'
            : 'opacity-0 w-0 overflow-hidden group-hover/ws:opacity-100 group-hover/ws:w-auto group-hover/ws:overflow-visible group-focus-within/ws:opacity-100 group-focus-within/ws:w-auto group-focus-within/ws:overflow-visible'
        }`}
      >
        <button
          ref={renameBtnRef}
          type="button"
          className="h-6 w-6 inline-flex items-center justify-center text-muted-foreground/75 hover:text-foreground hover:bg-accent/80 shrink-0 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onStartRename}
          title="Rename workspace"
          aria-label="Rename workspace"
        >
          <Edit2 size={11} />
        </button>
        {projects.length > 1 && (
          <DeleteWorkspaceButton confirming={confirmDelete} onDelete={onDeleteProject} />
        )}
      </div>
    )}
  </div>
);

const HeaderLeftSlot: React.FC<{
  props: HeaderProps;
  activeTitle?: string;
  renameBtnRef: React.RefObject<HTMLButtonElement>;
  restoreFocusRef: React.MutableRefObject<boolean>;
}> = ({ props, activeTitle, renameBtnRef, restoreFocusRef }) => {
  if (props.view === 'settings') {
    return (
      <span className="text-[13px] font-semibold tracking-[-0.01em] text-foreground truncate px-1">
        Settings
      </span>
    );
  }
  if (props.editingProjectId) {
    return (
      <ProjectRenameInput
        defaultValue={activeTitle || ''}
        onSubmit={(val, restoreFocus) => {
          restoreFocusRef.current = restoreFocus;
          props.handleProjectRenameSubmit(val);
        }}
        onCancel={() => {
          restoreFocusRef.current = true;
          props.setEditingProjectId('');
        }}
      />
    );
  }
  return (
    <WorkspacePickerBar
      activeProjectId={props.activeProjectId}
      activeTitle={activeTitle}
      projects={props.projects}
      confirmDelete={props.confirmDeleteProjectId === props.activeProjectId}
      renameBtnRef={renameBtnRef}
      onSelectProject={props.setActiveProjectId}
      onCreateProject={props.createNewProject}
      onStartRename={() => props.setEditingProjectId(props.activeProjectId)}
      onDeleteProject={props.deleteProject}
    />
  );
};

export const Header: React.FC<HeaderProps> = (props) => {
  const renameBtnRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (!props.editingProjectId && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      renameBtnRef.current?.focus();
    }
  }, [props.editingProjectId]);

  const activeTitle = props.projects.find(p => p.id === props.activeProjectId)?.title;

  return (
    <header className="h-[42px] flex items-center justify-between px-2.5 bg-background/90 backdrop-blur-md border-b border-border/70 gap-1.5 shrink-0 z-20">
      <div className="flex items-center gap-1.5 flex-1 min-w-0">
        <VesperMark size={16} className="shrink-0 text-primary" />
        <HeaderLeftSlot
          props={props}
          activeTitle={activeTitle}
          renameBtnRef={renameBtnRef}
          restoreFocusRef={restoreFocusRef}
        />
      </div>

      {!props.editingProjectId && (
        <div className="flex items-center gap-1 shrink-0">
          <TopNavSwitch
            view={props.view}
            setView={props.setView}
            activeProjectId={props.activeProjectId}
            activeSourceCount={props.activeSourceCount ?? 0}
            researching={props.researching}
            chatScrollTopRef={props.chatScrollTopRef}
            chatScrollToBottomRef={props.chatScrollToBottomRef}
          />
          <CollapsePanelButton />
        </div>
      )}
    </header>
  );
};
