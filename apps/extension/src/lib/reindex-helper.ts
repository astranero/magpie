// ─────────────────────────────────────────────
// Idempotent Library Re-index Helper
// ─────────────────────────────────────────────
// Avoids re-embedding every document in a large library when chunks already
// match current chunking output and carry valid 384-dim embeddings.

export const EXPECTED_EMBEDDING_DIM = 384;

export interface ChunkLike {
  anchorId: string;
  text: string;
  embedding?: number[];
}

export function hasValidEmbedding(embedding: unknown): embedding is number[] {
  return Array.isArray(embedding) && embedding.length === EXPECTED_EMBEDDING_DIM;
}

/**
 * Returns true if the document needs chunk replacement and embedding.
 * Skips re-embedding when `force` is false and every existing chunk already
 * matches the freshly chunked anchors/text with a valid 384-dim embedding.
 */
export function needsReembed(
  existingChunks: ChunkLike[],
  freshChunks: Array<{ anchorId: string; text: string }>,
  force: boolean
): boolean {
  if (force) return true;
  if (existingChunks.length !== freshChunks.length) return true;
  for (let i = 0; i < freshChunks.length; i++) {
    const cur = existingChunks[i];
    const next = freshChunks[i];
    if (!cur || cur.anchorId !== next.anchorId || cur.text !== next.text) return true;
    if (!hasValidEmbedding(cur.embedding)) return true;
  }
  return false;
}
