import React, { useEffect, useRef } from 'react';
import { Edit2, Trash2, PanelRightClose } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from '../../../components/ui/select';
import { Project, View } from '../../types';
import { isImeComposing } from '../../../lib/ime';
import { MagpieMark } from '../BrandMark';

interface HeaderProps {
  view: View;
  editingProjectId: string;
  activeProjectId: string;
  projects: Project[];
  confirmDeleteProjectId: string | null;
  setEditingProjectId: (val: string) => void;
  setActiveProjectId: (val: string) => void;
  handleProjectRenameSubmit: (val: string) => void;
  createNewProject: () => void;
  deleteProject: () => void;
}

const CollapsePanelButton: React.FC = () => (
  <button
    type="button"
    onClick={() => window.close()}
    className="p-1.5 text-muted-foreground hover:text-foreground hover:bg-accent rounded-lg transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    title="Collapse side panel"
    aria-label="Collapse side panel"
  >
    <PanelRightClose size={15} />
  </button>
);

const SettingsHeader: React.FC = () => (
  <header className="card-rule flex items-center justify-between px-3.5 py-2.5 bg-card gap-2 shrink-0">
    <div className="flex items-center gap-2 min-w-0">
      <MagpieMark size={18} className="shrink-0" />
      <span className="text-sm font-semibold text-foreground truncate">Settings</span>
    </div>
    <CollapsePanelButton />
  </header>
);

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
      className="flex h-8 w-full rounded-lg border border-primary/50 bg-background px-2.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/15"
      defaultValue={defaultValue}
      onBlur={e => {
        if (settledRef.current) return;
        onSubmit(e.target.value, false);
      }}
      dir="auto"
      onKeyDown={e => {
        // Enter while an IME is composing confirms a candidate, not the
        // rename — submitting there saves a half-typed workspace name.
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
    ? 'text-destructive bg-destructive/10 hover:bg-destructive hover:text-destructive-foreground'
    : 'text-muted-foreground hover:text-destructive';
  return (
    <button
      type="button"
      className={`shrink-0 px-2 py-1 text-xs font-medium rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${toneClass}`}
      onClick={onDelete}
      title={confirming ? 'Click again to confirm delete' : 'Delete workspace'}
      aria-label={confirming ? 'Confirm workspace deletion' : 'Delete workspace'}
    >
      {confirming ? 'Delete?' : <Trash2 size={14} />}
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
  <div className="flex items-center flex-1 min-w-0 gap-0.5 rounded-lg hover:bg-accent/70 transition-colors">
    <Select
      value={activeProjectId || ''}
      onValueChange={(val) => {
        if (!val) return;
        if (val === 'new') onCreateProject();
        else onSelectProject(val as string);
      }}
    >
      <SelectTrigger className="h-8 border-none shadow-none bg-transparent hover:bg-transparent focus:ring-0 p-0 px-2 min-w-0 w-full text-sm font-semibold">
        <SelectValue placeholder="Select a workspace…" className="min-w-0 truncate block">
          {activeTitle || 'Select a workspace…'}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className="border border-border rounded-lg shadow-card">
        {projects.map(p => (
          <SelectItem key={p.id} value={p.id} className="rounded-md text-sm">{p.title}</SelectItem>
        ))}
        <SelectSeparator className="bg-border" />
        <SelectItem value="new" className="text-primary font-medium rounded-md text-sm">+ New workspace</SelectItem>
      </SelectContent>
    </Select>
    {activeProjectId && (
      <button
        ref={renameBtnRef}
        type="button"
        className="text-muted-foreground hover:text-primary shrink-0 p-2 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onStartRename}
        title="Rename Workspace"
        aria-label="Rename workspace"
      >
        <Edit2 size={14} />
      </button>
    )}
    {activeProjectId && projects.length > 1 && (
      <DeleteWorkspaceButton confirming={confirmDelete} onDelete={onDeleteProject} />
    )}
  </div>
);

export const Header: React.FC<HeaderProps> = (props) => {
  const renameBtnRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (!props.editingProjectId && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      renameBtnRef.current?.focus();
    }
  }, [props.editingProjectId]);

  if (props.view === 'settings') return <SettingsHeader />;
  const activeTitle = props.projects.find(p => p.id === props.activeProjectId)?.title;
  return (
    <header className="card-rule flex items-center px-3.5 py-2.5 bg-card gap-2 shrink-0">
      <MagpieMark size={18} className="shrink-0" />
      {props.editingProjectId ? (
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
      ) : (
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
      )}
      {!props.editingProjectId && <CollapsePanelButton />}
    </header>
  );
};
