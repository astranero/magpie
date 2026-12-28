// ─────────────────────────────────────────────
// Shared Storage / Chunker Types
// ─────────────────────────────────────────────
// Extracted to break the circular dependency between db.ts and chunker.ts.

export interface Chunk {
  id: string;
  docId: string;
  chunkIndex: number;
  text: string;
  heading: string;        // nearest heading
  sectionPath: string;    // e.g. "Introduction > Background"
  paragraphIndex: number;
  anchorId: string;       // e.g. "d3.s2.p4"
  charStart: number;
  charEnd: number;
  embedding?: number[];
}
