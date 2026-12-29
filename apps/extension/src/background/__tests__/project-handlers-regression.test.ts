import { describe, it, expect, vi, beforeEach } from 'vitest';

const deleteProjectMock = vi.fn();
const resetSessionIndexMock = vi.fn();
const resetLibraryIndexMock = vi.fn();

vi.mock('../../lib/db', () => ({
  createProject: vi.fn(),
  listProjects: vi.fn(),
  getProject: vi.fn(),
  updateProjectTitle: vi.fn(),
  updateProjectRules: vi.fn(),
  deleteProject: (...a: unknown[]) => deleteProjectMock(...a),
  createChat: vi.fn(),
  listChats: vi.fn(),
  updateChatTitle: vi.fn(),
  deleteChat: vi.fn(),
}));

vi.mock('../../lib/vector-store', () => ({
  resetSessionIndex: (...a: unknown[]) => resetSessionIndexMock(...a),
  resetLibraryIndex: (...a: unknown[]) => resetLibraryIndexMock(...a),
}));

import { handleDeleteProject } from '../project-handlers';

describe('project-handlers regressions (FILE-54-001)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deleteProjectMock.mockResolvedValue(undefined);
  });

  it('invalidates both the session index and library-wide vector index on project deletion', async () => {
    await handleDeleteProject({ id: 'proj-42' });

    expect(deleteProjectMock).toHaveBeenCalledWith('proj-42');
    expect(resetSessionIndexMock).toHaveBeenCalledWith('proj-42');
    expect(resetLibraryIndexMock).toHaveBeenCalledTimes(1);
  });

  it('does not reset vector indexes when deleteProject fails', async () => {
    deleteProjectMock.mockRejectedValueOnce(new Error('IDB failure'));

    await expect(handleDeleteProject({ id: 'proj-bad' })).rejects.toThrow('IDB failure');
    expect(resetSessionIndexMock).not.toHaveBeenCalled();
    expect(resetLibraryIndexMock).not.toHaveBeenCalled();
  });
});
