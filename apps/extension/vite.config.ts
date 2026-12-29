import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { viteStaticCopy } from 'vite-plugin-static-copy';

// Main build: HTML entries (sidepanel, offscreen) + module service worker.
// Content scripts (content.js, inject.js, net-observer.js) are built by
// vite.content.config.ts as self-contained bundles.
const BUILD_STAMP = new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';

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

export default defineConfig({
  define: {
    __BUILD_STAMP__: JSON.stringify(BUILD_STAMP),
  },
  plugins: [
    react(),
    dropDuplicateOnnxWasm(),
    viteStaticCopy({
      targets: [
        {
          src: 'src/manifest.json',
          dest: '.',
        },
        {
          src: 'src/icons/**/*',
          dest: 'icons',
        },
        // Copy only the WASM/MJS runtime variants actually used by WASM inference
        // (excludes unused ~39 MB .jsep WebGPU and .jspi experimental builds).
        {
          src: '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.{mjs,wasm}',
          dest: 'transformers',
        },
        {
          src: '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.{mjs,wasm}',
          dest: 'transformers',
        },
      ],
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, './src'),
    },
  },
  build: {
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        sidepanel: resolve(__dirname, 'sidepanel.html'),
        offscreen: resolve(__dirname, 'offscreen.html'),
        background: resolve(__dirname, 'src/background/service-worker.ts'),
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'background') {
            return 'background.js';
          }
          return 'assets/[name]-[hash].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash].[ext]',
        manualChunks(id) {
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
        },
      },
    },
  },
});
