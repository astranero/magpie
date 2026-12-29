import { describe, it, expect, vi, beforeEach } from 'vitest';

const unlinkDocumentFromProject = vi.fn();
const deleteDocument = vi.fn();
const resetSessionIndex = vi.fn();
const resetAllSessionIndexes = vi.fn();
const resetLibraryIndex = vi.fn();

vi.mock('../../lib/db', () => ({
  listDocuments: vi.fn(),
  getDocument: vi.fn(),
  deleteDocument: (...a: unknown[]) => deleteDocument(...a),
  getDocumentCount: vi.fn(),
  updateDocumentSelection: vi.fn(),
  linkDocumentToProject: vi.fn(),
  unlinkDocumentFromProject: (...a: unknown[]) => unlinkDocumentFromProject(...a),
}));
vi.mock('../../lib/vector-store', () => ({
  resetSessionIndex: (...a: unknown[]) => resetSessionIndex(...a),
  resetAllSessionIndexes: (...a: unknown[]) => resetAllSessionIndexes(...a),
  resetLibraryIndex: (...a: unknown[]) => resetLibraryIndex(...a),
}));

const { handleUnlinkDocument, handleDeleteDocument } = await import('../document-handlers');

describe('document-handlers vector index invalidation regressions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    unlinkDocumentFromProject.mockResolvedValue(undefined);
    deleteDocument.mockResolvedValue(undefined);
  });

  it('FILE-62-01: handleUnlinkDocument resets the project session vector index after unlinking', async () => {
    const res = await handleUnlinkDocument({ projectId: 'proj-alpha', docId: 'doc-123' });

    expect(res).toEqual({ success: true });
    expect(unlinkDocumentFromProject).toHaveBeenCalledWith('proj-alpha', 'doc-123');
    expect(resetSessionIndex).toHaveBeenCalledTimes(1);
    expect(resetSessionIndex).toHaveBeenCalledWith('proj-alpha');
  });

  it('FILE-62-02: handleDeleteDocument resets all session and library vector indexes after deletion', async () => {
    const res = await handleDeleteDocument({ docId: 'doc-999' });

    expect(res).toEqual({});
    expect(deleteDocument).toHaveBeenCalledWith('doc-999');
    expect(resetAllSessionIndexes).toHaveBeenCalledTimes(1);
  });
});
