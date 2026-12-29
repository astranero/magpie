// ─────────────────────────────────────────────
// Unified Background Page Entry Point (Firefox & Safari MV3)
// ─────────────────────────────────────────────
// Firefox and Safari do not implement Chromium's `chrome.offscreen` API, but
// their MV3 `background.page` natively provides DOM + Web Worker access.
// Loading the offscreen compute handlers alongside the service worker in one
// page lets ONNX embeddings, reranking, PDF.js, and HTML parsing run identically
// without duplicating any worker code.

import {
  setEnsureOffscreen,
  setLocalOffscreenHandler,
  setRecreateOffscreen,
} from '../lib/offscreen-client';
import {
  dispatchOffscreenMessage,
  markHostedInBackgroundPage,
} from '../offscreen/offscreen';
import './service-worker';

markHostedInBackgroundPage();
setLocalOffscreenHandler(dispatchOffscreenMessage);
setEnsureOffscreen(async () => {});
setRecreateOffscreen(async () => {
  await dispatchOffscreenMessage({ action: 'OFFSCREEN_RECYCLE_WORKER' }).catch(() => {});
});
