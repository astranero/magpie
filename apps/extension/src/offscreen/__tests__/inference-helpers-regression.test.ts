import { describe, it, expect } from 'vitest';
import { sliceBatchEmbeddings } from '../inference-helpers';

describe('sliceBatchEmbeddings shape validation (FILE-33-9)', () => {
  it('slices valid 2D batched embeddings accurately', () => {
    const data = new Float32Array([1, 2, 3, 4, 5, 6]);
    expect(sliceBatchEmbeddings({ data, dims: [2, 3] }, 2)).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
  });

  it('slices valid embeddings when dims is omitted and dataLength is an exact multiple', () => {
    const data = new Float32Array([1, 2, 3, 4]);
    expect(sliceBatchEmbeddings({ data }, 2)).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });

  it('throws on batchSize === 1 length mismatch even though dataLength % 1 === 0', () => {
    expect(() =>
      sliceBatchEmbeddings({ data: new Float32Array(768), dims: [1, 384] }, 1)
    ).toThrow(/Data length mismatch/);

    expect(() =>
      sliceBatchEmbeddings({ data: new Float32Array(128), dims: [1, 384] }, 1)
    ).toThrow(/Data length mismatch/);
  });

  it('throws on unpooled 3D outputs even when dataLength is divisible by batchSize', () => {
    expect(() =>
      sliceBatchEmbeddings({ data: new Float32Array(2 * 16 * 384), dims: [2, 16, 384] }, 2)
    ).toThrow(/Unexpected unpooled embedding rank|Data length mismatch/);
  });

  it('throws on 2D length mismatch even when dataLength is divisible by batchSize', () => {
    expect(() =>
      sliceBatchEmbeddings({ data: new Float32Array(384), dims: [2, 384] }, 2)
    ).toThrow(/Data length mismatch/);

    expect(() =>
      sliceBatchEmbeddings({ data: new Float32Array(1536), dims: [2, 384] }, 2)
    ).toThrow(/Data length mismatch/);
  });

  it('throws on non-positive batchSize or non-integer inferred dimension', () => {
    expect(() =>
      sliceBatchEmbeddings({ data: new Float32Array(4), dims: [0, 4] }, 0)
    ).toThrow(/Invalid batch size/);

    expect(() =>
      sliceBatchEmbeddings({ data: new Float32Array(5) }, 2)
    ).toThrow(/Invalid embedding dimension/);
  });
});
