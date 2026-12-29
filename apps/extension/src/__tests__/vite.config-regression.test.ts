import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import viteConfig, { resolveOnnxAsyncifyTargets } from '../../vite.config';

const extRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('vite.config.ts ONNX runtime packaging and resolution (XC-16-01, XC-18-02)', () => {
  it('resolves only asyncify ONNX runtime assets dynamically without hardcoded paths', () => {
    const targets = resolveOnnxAsyncifyTargets(extRoot);
    expect(targets).toHaveLength(2);
    expect(targets.every((t) => t.dest === 'transformers')).toBe(true);

    const srcs = targets.map((t) => t.src);
    expect(srcs.some((s) => s.endsWith('/ort-wasm-simd-threaded.asyncify.mjs'))).toBe(true);
    expect(srcs.some((s) => s.endsWith('/ort-wasm-simd-threaded.asyncify.wasm'))).toBe(true);
    expect(srcs.some((s) => /ort-wasm-simd-threaded\.(mjs|wasm)$/.test(s))).toBe(false);

    for (const src of srcs) {
      expect(existsSync(resolve(extRoot, src)), `Resolved asset missing on disk: ${src}`).toBe(true);
    }
  });

  it('does not hardcode ../../node_modules/onnxruntime-web or copy non-asyncify WASM in source', () => {
    const source = readFileSync(resolve(extRoot, 'vite.config.ts'), 'utf8');
    expect(source).not.toContain('../../node_modules/onnxruntime-web');
    expect(source).not.toContain('ort-wasm-simd-threaded.{mjs,wasm}');
    expect(source).toContain('createRequire');
  });

  it('returns undefined explicitly for non-vendor modules in manualChunks (noImplicitReturns)', () => {
    const output = viteConfig.build?.rollupOptions?.output;
    const manualChunks = Array.isArray(output) ? undefined : output?.manualChunks;
    expect(typeof manualChunks).toBe('function');
    if (typeof manualChunks === 'function') {
      const dummyMeta = {} as Parameters<typeof manualChunks>[1];
      expect(manualChunks('/app/node_modules/katex/dist/katex.mjs', dummyMeta)).toBe('vendor-katex');
      expect(manualChunks('/app/node_modules/react-markdown/index.js', dummyMeta)).toBe('vendor-markdown');
      expect(manualChunks('/app/node_modules/react-dom/client.js', dummyMeta)).toBe('vendor-react');
      expect(manualChunks('/app/src/sidepanel/App.tsx', dummyMeta)).toBeUndefined();
    }
  });
});
