import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import {
  buildBrowserManifest,
  getOutDirForBrowser,
  normalizeBrowserTarget,
  type BuildBrowserTarget,
} from './src/lib/manifest-builder';

// Main build: HTML entries (sidepanel + offscreen/background) for Chrome/Chromium,
// Firefox (`TARGET_BROWSER=firefox`), and Safari (`TARGET_BROWSER=safari`).
// Content scripts (content.js, inject.js, net-observer.js) are built by
// vite.content.config.ts into the same target outDir.
const BUILD_STAMP = new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';
const CONFIG_DIR = dirname(fileURLToPath(import.meta.url));
const TARGET_BROWSER: BuildBrowserTarget = normalizeBrowserTarget(process.env.TARGET_BROWSER);
const OUT_DIR = getOutDirForBrowser(TARGET_BROWSER);

/**
 * Dynamically resolve the ONNX WASM asyncify runtime files via
 * `@huggingface/transformers` -> `onnxruntime-web` so builds work regardless
 * of whether dependencies are hoisted at the monorepo root or nested locally.
 *
 * Only the asyncify variant (`ort-wasm-simd-threaded.asyncify.{mjs,wasm}`) is
 * copied: `onnxruntime-web/webgpu` only loads the asyncify build when
 * `wasmPaths` is configured (as in `inference.worker.ts`), avoiding packaging
 * the unused ~12 MB non-asyncify WASM binary.
 */
export function resolveOnnxAsyncifyTargets(
  rootDir: string = CONFIG_DIR
): Array<{ src: string; dest: string }> {
  const localRequire = createRequire(import.meta.url);
  const transformersEntry = localRequire.resolve('@huggingface/transformers');
  const ortRequire = createRequire(transformersEntry);
  const runtimeFiles = [
    ortRequire.resolve('onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs'),
    ortRequire.resolve('onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm'),
  ];
  return runtimeFiles.map((filePath) => ({
    src: normalizePath(relative(rootDir, filePath)),
    dest: 'transformers',
  }));
}

// inference.worker.ts explicitly sets `env.backends.onnx.wasm.wasmPaths` to
// `chrome.runtime.getURL('transformers/')`, where viteStaticCopy places the
// ONNX WASM runtimes. Rollup also emits a duplicate ~23 MB asyncify WASM into
// `dist/assets/` from onnxruntime-web's static asset URL reference; stripping
// that duplicate keeps the extension bundle ~22 MB smaller.
function dropDuplicateOnnxWasm(): Plugin {
  return {
    name: 'drop-duplicate-onnx-wasm',
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (/^assets\/ort-wasm-simd-threaded.*\.wasm$/.test(fileName)) {
          delete bundle[fileName];
        }
      }
    },
  };
}

function emitTargetManifest(target: BuildBrowserTarget): Plugin {
  return {
    name: 'emit-target-manifest',
    generateBundle() {
      const base = JSON.parse(
        readFileSync(resolve(CONFIG_DIR, 'src/manifest.json'), 'utf8')
      ) as Record<string, unknown>;
      const transformed = buildBrowserManifest(base, target);
      this.emitFile({
        type: 'asset',
        fileName: 'manifest.json',
        source: JSON.stringify(transformed, null, 2) + '\n',
      });
    },
  };
}

function buildRollupInputs(target: BuildBrowserTarget): Record<string, string> {
  if (target === 'chrome') {
    return {
      sidepanel: resolve(CONFIG_DIR, 'sidepanel.html'),
      offscreen: resolve(CONFIG_DIR, 'offscreen.html'),
      background: resolve(CONFIG_DIR, 'src/background/service-worker.ts'),
    };
  }
  return {
    sidepanel: resolve(CONFIG_DIR, 'sidepanel.html'),
    background: resolve(CONFIG_DIR, 'background.html'),
  };
}

export default defineConfig({
  define: {
    __BUILD_STAMP__: JSON.stringify(BUILD_STAMP),
  },
  plugins: [
    react(),
    dropDuplicateOnnxWasm(),
    emitTargetManifest(TARGET_BROWSER),
    viteStaticCopy({
      targets: [
        {
          src: 'src/icons/**/*',
          dest: 'icons',
        },
        ...resolveOnnxAsyncifyTargets(),
      ],
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(CONFIG_DIR, './src'),
    },
  },
  build: {
    outDir: OUT_DIR,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: buildRollupInputs(TARGET_BROWSER),
      output: {
        entryFileNames: (chunkInfo) => {
          if (TARGET_BROWSER === 'chrome' && chunkInfo.name === 'background') {
            return 'background.js';
          }
          return 'assets/[name]-[hash].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
        manualChunks(id) {
          if (id.includes('node_modules/pdfjs-dist')) {
            return 'vendor-pdfjs';
          }
          if (id.includes('node_modules/katex') || id.includes('node_modules/rehype-katex')) {
            return 'vendor-katex';
          }
          if (
            id.includes('node_modules/react-markdown') ||
            id.includes('node_modules/remark-') ||
            id.includes('node_modules/rehype-') ||
            id.includes('node_modules/unified') ||
            id.includes('node_modules/mdast-') ||
            id.includes('node_modules/micromark')
          ) {
            return 'vendor-markdown';
          }
          if (id.includes('node_modules/react-dom') || id.includes('node_modules/react/')) {
            return 'vendor-react';
          }
          return undefined;
        },
      },
    },
  },
});
