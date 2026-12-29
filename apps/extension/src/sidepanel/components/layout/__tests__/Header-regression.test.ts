// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  SelectTrigger: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => React.createElement('button', { type: 'button', 'data-slot': 'select-trigger', className }, children),
  SelectValue: ({
    children,
    className,
  }: {
    children: React.ReactNode;
    className?: string;
  }) => React.createElement('span', { 'data-slot': 'select-value', className }, children),
  SelectContent: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  SelectItem: ({ children }: { children: React.ReactNode }) => React.createElement('div', null, children),
  SelectSeparator: () => React.createElement('hr'),
}));

import type { Project } from '../../../types';
import { Header } from '../Header';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECTS: Project[] = [
  {
    id: 'proj-1',
    title: 'A Very Long Workspace Title That Should Ellipsize Rather Than Clip The Chevron',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const HeaderHarness: React.FC<{ onRename: (val: string) => void }> = ({ onRename }) => {
  const [editingId, setEditingId] = useState('');
  return React.createElement(Header, {
    view: 'chat',
    editingProjectId: editingId,
    activeProjectId: 'proj-1',
    projects: PROJECTS,
    confirmDeleteProjectId: null,
    setEditingProjectId: setEditingId,
    setActiveProjectId: vi.fn(),
    handleProjectRenameSubmit: (val: string) => {
      onRename(val);
      setEditingId('');
    },
    createNewProject: vi.fn(),
    deleteProject: vi.fn(),
  });
};

describe('Header workspace rename accessibility and trigger truncation (FILE-68-5, FILE-68-4)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('gives ProjectRenameInput an accessible name and restores focus to Rename button on Escape and Enter (FILE-68-5)', () => {
    const onRename = vi.fn();
    act(() => {
      root.render(React.createElement(HeaderHarness, { onRename }));
    });

    const renameBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Rename workspace"]')!;
    act(() => {
      renameBtn.click();
    });

    const input = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    expect(input).not.toBeNull();
    expect(input.getAttribute('aria-label')).toBe('Workspace name');

    // Escape cancels rename and restores focus to the rename button.
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onRename).not.toHaveBeenCalled();
    const restoredAfterEsc = container.querySelector<HTMLButtonElement>('button[aria-label="Rename workspace"]')!;
    expect(document.activeElement).toBe(restoredAfterEsc);

    // Enter submits rename once and restores focus to the rename button.
    act(() => {
      restoredAfterEsc.click();
    });
    const input2 = container.querySelector<HTMLInputElement>('input[type="text"]')!;
    input2.value = 'Renamed Workspace';
    act(() => {
      input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onRename).toHaveBeenCalledTimes(1);
    expect(onRename).toHaveBeenCalledWith('Renamed Workspace');
    const restoredAfterEnter = container.querySelector<HTMLButtonElement>('button[aria-label="Rename workspace"]')!;
    expect(document.activeElement).toBe(restoredAfterEnter);
  });

  it('applies min-w-0 on SelectTrigger and min-w-0 truncate block on SelectValue so long titles ellipsize (FILE-68-4)', () => {
    act(() => {
      root.render(React.createElement(HeaderHarness, { onRename: vi.fn() }));
    });

    const trigger = container.querySelector('[data-slot="select-trigger"]') as HTMLElement;
    const value = container.querySelector('[data-slot="select-value"]') as HTMLElement;
    expect(trigger.className).toContain('min-w-0');
    expect(value.className).toContain('min-w-0');
    expect(value.className).toContain('truncate');
    expect(value.className).toContain('block');
  });

  it('renders unified top-bar navigation (Chat, Sources with count badge, Settings) and research pulse', () => {
    const setView = vi.fn();
    act(() => {
      root.render(
        React.createElement(Header, {
          view: 'chat',
          setView,
          editingProjectId: '',
          activeProjectId: 'proj-1',
          projects: PROJECTS,
          confirmDeleteProjectId: null,
          activeSourceCount: 4,
          researching: { 'proj-1': true },
          setEditingProjectId: vi.fn(),
          setActiveProjectId: vi.fn(),
          handleProjectRenameSubmit: vi.fn(),
          createNewProject: vi.fn(),
          deleteProject: vi.fn(),
        }),
      );
    });

    const nav = container.querySelector('nav[aria-label="Primary navigation"]');
    expect(nav).not.toBeNull();
    const buttons = Array.from(nav!.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons).toHaveLength(3);
    expect(buttons[0].getAttribute('aria-current')).toBe('page');
    expect(buttons[0].querySelector('[aria-label="Research running"]')).not.toBeNull();
    expect(buttons[1].textContent).toContain('4');

    act(() => { buttons[1].click(); });
    expect(setView).toHaveBeenCalledWith('lore');
    act(() => { buttons[2].click(); });
    expect(setView).toHaveBeenCalledWith('settings');
  });
});
