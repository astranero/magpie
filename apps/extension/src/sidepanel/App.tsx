import { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { get, set } from 'idb-keyval';

// Collision-free message ids. `Date.now()` and `Date.now()+1` for a paired
// user+assistant bubble collide whenever the clock ticks between the two reads,
// so the assistant's streamed deltas land in the USER bubble (answer shows up
// inside the question). A monotonic per-mint counter guarantees distinctness
// while staying sortable/ordered.
let _uidSeq = 0;
const uid = (): string => `m${Date.now().toString(36)}${(_uidSeq++).toString(36)}`;

// Keep one path segment (folder or filename stem) safe across OSes.
const sanitizeSegment = (name: string): string =>
  (name || '')
    .normalize('NFC')
    .replace(/[\u200E\u200F\u200B\u200C\u200D\uFEFF]/gu, '')
    .replace(/[^\w\s\-().,'!&+#@\[\]{}]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '').replace(/\.+$/, '')
    .trim()
    .slice(0, 100);
import { FileText } from 'lucide-react';
import { LocalDocument, Project, Chat, ChatMessage, ResearchPlan, ResolvedCitation, TabInfo, View, Flashcard } from './types';
import type { ChatViewProps } from './components/ChatView';
import type { LinkPreviewState } from './components/LinkPreview';
import { CHAT_STREAM_PORT, RUNTIME_ACTION, type ChatStreamPortMessage } from '../lib/messages';
import { Header } from './components/layout/Header';
import { Navbar } from './components/layout/Navbar';
import { Button } from '@/components/ui/button';
import type { DriveFile } from '@/sidepanel/components/DriveImportDialog';

// Lazy-load view components — they're heavy (markdown renderer, KaTeX, icons)
// and only one view is visible at a time. Code-splitting shaves ~600 KB from
// the initial sidepanel bundle.
//
// A panel left open across a rebuild references chunk hashes that no longer
// exist, so the next lazy import throws "Failed to fetch dynamically imported
// module: …SettingsView-<oldhash>.js" and the view hard-crashes. That is the
// recurring stale-chunk error. `reloadableImport` self-heals it: on a
// dynamic-import failure it reloads the panel ONCE (a sessionStorage guard
// prevents a reload loop if the failure is something other than a stale chunk),
// which fetches the current index that references the current hashes.
const CHUNK_RELOAD_KEY = 'magpie-chunk-reload';
function reloadableImport<T>(factory: () => Promise<T>): Promise<T> {
  return factory().then((mod) => {
    // A clean import means the guard did its job (or was never needed): clear
    // it so a LATER stale build can heal too — one reload per stale build, not
    // one per session.
    try { sessionStorage.removeItem(CHUNK_RELOAD_KEY); } catch { /* ignore */ }
    return mod;
  }).catch((err) => {
    let already = false;
    try { already = sessionStorage.getItem(CHUNK_RELOAD_KEY) === '1'; } catch { /* private mode */ }
    if (!already && typeof location !== 'undefined') {
      try { sessionStorage.setItem(CHUNK_RELOAD_KEY, '1'); } catch { /* ignore */ }
      location.reload();
      // Never resolve — the reload replaces this document before React renders.
      return new Promise<T>(() => {});
    }
    // Second failure without a successful load in between → genuinely broken,
    // not a stale chunk. Let the ErrorBoundary show it instead of looping.
    throw err;
  });
}

const LoreView = lazy(() => reloadableImport(() => import('./components/LoreView').then(m => ({ default: m.LoreView }))));
const LinkPreview = lazy(() => reloadableImport(() => import('./components/LinkPreview').then(m => ({ default: m.LinkPreview }))));
const DriveImportDialog = lazy(() => reloadableImport(() => import('./components/DriveImportDialog').then(m => ({ default: m.DriveImportDialog }))));
const ChatView = lazy(() => reloadableImport(() => import('./components/ChatView').then(m => ({ default: m.ChatView }))));
const SettingsView = lazy(() => reloadableImport(() => import('./components/SettingsView').then(m => ({ default: m.SettingsView }))));
const DocumentView = lazy(() => reloadableImport(() => import('./components/DocumentView').then(m => ({ default: m.DocumentView }))));
const DeckView = lazy(() => reloadableImport(() => import('./components/DeckView').then(m => ({ default: m.DeckView }))));

import { findPromptCommand, buildHelpText, loadCustomSkills, SlashCommand } from '../lib/commands';
import { contentHasTag } from '../lib/frontmatter';
import { timeAgo } from '../lib/format';
import { collectDirectoryFiles, inlineRelativeImages } from '../lib/import-helpers';

// ── Helpers ──

function msg(action: string, data?: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    if (typeof chrome !== 'undefined' && chrome.runtime) {
      chrome.runtime.sendMessage({ action, ...data }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message || 'Service Worker connection error' });
        } else {
          resolve(res || { success: false, error: 'No response' });
        }
      });
    } else {
      resolve({ success: false, error: 'Chrome API not available' });
    }
  });
}

/** Resolve citation markers in AI text against the chunk store (via the service worker) */
async function resolveCitations(text: string): Promise<ResolvedCitation[]> {
  const res = await msg('RESOLVE_CITATIONS', { text });
  if (res.success && Array.isArray(res.citations)) {
    return res.citations as ResolvedCitation[];
  }
  return [];
}

// ══════════════════════════════════════════════
// App Component
// ══════════════════════════════════════════════

/** Short, human label for a BYOK endpoint — "openrouter.ai" beats a full URL. */
function byokHostLabel(url: string): string {
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return url ? 'Custom Provider' : 'Custom Provider'; }
}

function sameStrings(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Downscale an image file to a JPEG data URL, longest edge capped.
 *
 * Vision models are billed by image tokens and the result is stored in an
 * IndexedDB row, so a 12-megapixel phone photo is downscaled before either.
 * 1024px is enough to read a screenshot; the constant is the one knob to raise
 * if fine text matters more than size. Falls back to the original data URL if
 * the canvas path fails (e.g. a format the browser won't decode).
 */
const MAX_IMAGE_EDGE = 1024;
function downscaleImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the image file.'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => resolve(dataUrl);   // undecodable → send as-is, let the model decide
      img.onload = () => {
        const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(img.width, img.height));
        if (scale >= 1) { resolve(dataUrl); return; }   // already small enough
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) { resolve(dataUrl); return; }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export default function App() {
  // Chat is the first-run default; after that the panel reopens on whatever
  // view it was closed in (restored below — 'document' is transient, so its
  // return view is what gets remembered instead).
  const [view, setView] = useState<View>('chat');
  const { t } = useTranslation();

  // Restore the last view once on mount, then persist every stable change.
  useEffect(() => {
    get('ara-last-view').then((v) => {
      if (v === 'lore' || v === 'chat' || v === 'settings') setView(v);
    }).catch(() => {});
  }, []);
  useEffect(() => {
    if (view === 'lore' || view === 'chat' || view === 'settings') {
      set('ara-last-view', view).catch(() => {});
    }
  }, [view]);

  // Listen for close_sidepanel from the service worker toggle; tab open state is
  // owned by the sidepanel-lifecycle port (single source of truth).
  useEffect(() => {
    const handleMessage = (message: any) => {
      if (message.action === 'close_sidepanel') {
        window.close();
      }
    };
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener(handleMessage);
    }

    return () => {
      if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.removeListener(handleMessage);
      }
    };
  }, []);

  const [tabInfo, setTabInfo] = useState<TabInfo | null>(null);

  // Capture
  const [capturing, setCapturing] = useState(false);
  const [toast, setToast] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Projects & Chats
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>('');
  const [activeChatId, setActiveChatId] = useState<string>('');

  // Inline editing state
  const [editingProjectId, setEditingProjectId] = useState<string>('');
  // Two-step inline confirm for workspace delete (avoids window.confirm)
  const [confirmDeleteProjectId, setConfirmDeleteProjectId] = useState<string>('');

  // Documents
  const [documents, setDocuments] = useState<LocalDocument[]>([]);
  const [globalDocuments, setGlobalDocuments] = useState<LocalDocument[]>([]);
  const [docCount, setDocCount] = useState(0);
  const [activeDocumentId, setActiveDocumentId] = useState<string | null>(null);
  const [highlightAnchorId, setHighlightAnchorId] = useState<string | null>(null);
  const [loreSearchQuery, setLoreSearchQuery] = useState('');

  // Settings
  const [customUrl, setCustomUrl] = useState('https://openrouter.ai/api/v1');
  const [customKey, setCustomKey] = useState('');
  const [customModel, setCustomModel] = useState('');
  const [visionModel, setVisionModel] = useState('');
  const [customModels, setCustomModels] = useState<string[]>([]);
  // Which provider `customModels`/`customModel` currently belong to — set by
  // Copilot sign-in (activeProvider: 'copilot', copilot-auth.ts:saveCopilotAuth)
  // or by BYOK config. Drives labeling in the model picker + which refresh
  // endpoint onRefreshModels calls.
  const [activeProvider, setActiveProvider] = useState<'byok' | 'copilot'>('byok');
  // Both provider catalogs are kept SIMULTANEOUSLY so the picker can offer
  // "GitHub Copilot" and your own endpoint side by side. `customModels` alone
  // could not do this: Copilot sign-in overwrites it, so whichever provider was
  // configured last was the only one you could pick from.
  const [copilotModels, setCopilotModels] = useState<string[]>([]);
  const [byokModels, setByokModels] = useState<string[]>([]);
  const [byokUrl, setByokUrl] = useState('');
  const [byokKey, setByokKey] = useState('');
  const [copilotApiBase, setCopilotApiBase] = useState('');
  const [classificationModel, setClassificationModel] = useState('');
  const [folderName, setFolderName] = useState('Magpie');
  const [syncResearchSources, setSyncResearchSources] = useState(false);
  const [routeChatThroughCli, setRouteChatThroughCli] = useState<string>('disabled');
  const [cliCommandTemplate, setCliCommandTemplate] = useState('auto');
  const [localMcpCompanionUrl, setLocalMcpCompanionUrl] = useState('http://localhost:3920/mcp');
const [enterpriseGitHubUrl, setEnterpriseGitHubUrl] = useState('');

// Brand import moved to top level removed here due to top-level import restriction
  const [autoLinkCaptures, setAutoLinkCaptures] = useState(true);
  // Ephemeral page context: include the current tab's content in chat
  // without capturing it (persisted preference)
  const [includePageContext, setIncludePageContext] = useState(true); // default ON — most users chat about the page they're on
  // Where to return when leaving DocumentView (citation chips open docs from
  // chat; source list opens them from sources), + chat reading position so
  // "back" lands on the message the user was reading, not the bottom.
  const docReturnViewRef = useRef<'lore' | 'chat'>('lore');
  const chatScrollTopRef = useRef<number | null>(null);
  const chatScrollToBottomRef = useRef<(() => void) | null>(null);
  const logBufferRef = useRef<Record<string, string[]>>({});
  const logFlushTimerRef = useRef<number | null>(null);
  // Stop fires DONE from BOTH the force-clear and the live run's finally;
  // dedupe the pair so the user sees one toast, not two.
  const doneGuardRef = useRef<Record<string, number>>({});
  // Live research synthesis: report tokens stream in during [SYNTHESIZING] and
  // render as markdown live. Which chat the report belongs to (projectId→chatId,
  // set at start), a per-project text buffer, and one throttle timer.
  // Chat questions queued behind an active research run (per chat), drained in
  // order when the run finishes. A ref so the once-registered DONE listener
  // always calls the freshest drain closure.
  const queuedRef = useRef<Record<string, Array<{ id: string; text: string; forcePageContext: boolean; projectId: string; imageDataUrl?: string; allowImageOutput?: boolean }>>>({});
  const drainQueueRef = useRef<(projectId: string) => void>(() => {});


  // User-defined slash commands (Settings → Custom Commands)
  const [customCommands, setCustomCommands] = useState<SlashCommand[]>([]);
  // Storage durability: the real guarantee for extensions is the
  // `unlimitedStorage` manifest permission (exempts our IndexedDB from
  // quota eviction). navigator.storage.persist() is a website API driven by
  // site-engagement heuristics — it routinely returns false for extension
  // pages, which is expected and NOT a problem, so no warning on false.
  useEffect(() => {
    navigator.storage?.persist?.().catch(() => {});
  }, []);
  useEffect(() => {
    if (typeof chrome === 'undefined' || !chrome.storage) return;
    loadCustomSkills().then(setCustomCommands);
    // Capture the timezone HERE (a real document reliably reports it) so the
    // service worker — which can report "UTC" — has a trustworthy location hint
    // for weather / "near me" answers.
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) chrome.storage.local.set({ araTimezone: tz });
    } catch { /* ignore */ }
    // Adopt the active session — but ONLY this tab's own remembered session
    // (or, for a brand-new tab with no session yet, the last-used session as
    // a convenience starting point). Previously this was a single global
    // key any panel's write would overwrite, and EVERY open panel — on
    // whatever tab, whatever project — would adopt it via storage.onChanged,
    // so switching to/using another tab's panel silently hijacked this
    // tab's active project/chat (and could clobber it mid in-flight
    // generation from this panel's point of view, since the UI swapped out
    // from under it). Scoping the record to this tab's own id fixes that:
    // other tabs' writes go to a different map entry entirely.
    let sessionOnChange: ((changes: Record<string, any>, area: string) => void) | null = null;
    let cancelledSessionSetup = false;

    const setupSessionSync = (tabId: number | null) => {
      if (cancelledSessionSetup) return;
      myTabIdRef.current = tabId;
      const sessionKey = tabId != null ? String(tabId) : null;

      const adopt = (s: any) => {
        if (!s || typeof s !== 'object') return;
        // Record what we're adopting so the resulting state change doesn't echo a
        // redundant write back to storage.
        if (typeof s.projectId === 'string' && s.projectId && typeof s.chatId === 'string' && s.chatId) {
          lastSessionJsonRef.current = JSON.stringify({ projectId: s.projectId, chatId: s.chatId });
        }
        if (typeof s.projectId === 'string' && s.projectId) setActiveProjectId(prev => (prev === s.projectId ? prev : s.projectId));
        if (typeof s.chatId === 'string' && s.chatId) setActiveChatId(prev => (prev === s.chatId ? prev : s.chatId));
      };

      chrome.storage.local.get(['araActiveSessions', 'araLastActiveSession']).then((r: any) => {
        if (cancelledSessionSetup) return;
        const perTab = sessionKey ? r.araActiveSessions?.[sessionKey] : null;
        adopt(perTab || r.araLastActiveSession);
      });

      sessionOnChange = (changes: Record<string, any>, area: string) => {
        if (area !== 'local') return;
        if ('customSkills' in changes) loadCustomSkills().then(setCustomCommands);
        // Only react to a change in THIS tab's own map entry — a different
        // tab updating its own entry must not touch this panel at all.
        if (sessionKey && 'araActiveSessions' in changes) {
          const newEntry = changes.araActiveSessions?.newValue?.[sessionKey];
          const oldEntry = changes.araActiveSessions?.oldValue?.[sessionKey];
          if (JSON.stringify(newEntry) !== JSON.stringify(oldEntry)) adopt(newEntry);
        }
        // A Copilot sign-in completing in the background (or in another panel)
        // writes these directly to storage — mirror them here so THIS panel's
        // model picker updates without a manual reload.
        if ('copilotModels' in changes && Array.isArray(changes.copilotModels?.newValue)) {
          setCopilotModels(changes.copilotModels.newValue);
        }
        if ('copilotApiBase' in changes && typeof changes.copilotApiBase?.newValue === 'string') {
          setCopilotApiBase(changes.copilotApiBase.newValue);
        }
        if ('customModels' in changes && Array.isArray(changes.customModels?.newValue)) {
          setCustomModels(changes.customModels.newValue);
        }
        if ('activeProvider' in changes) {
          const v = changes.activeProvider?.newValue;
          if (v === 'copilot' || v === 'byok') setActiveProvider(v);
        }
        if ('customModel' in changes && typeof changes.customModel?.newValue === 'string') {
          setCustomModel(changes.customModel.newValue);
        }
      };
      chrome.storage.onChanged.addListener(sessionOnChange);
    };

    if (chrome.tabs?.query) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        setupSessionSync(typeof tabs?.[0]?.id === 'number' ? tabs[0].id : null);
      });
    } else {
      setupSessionSync(null);
    }

    return () => {
      cancelledSessionSetup = true;
      if (sessionOnChange) chrome.storage.onChanged.removeListener(sessionOnChange);
    };
  }, []);

  // When this instance becomes visible again, re-pull the current session's
  // content/status from the shared source (DB + worker) — another instance may
  // have advanced the chat or a research run while we were hidden.
  useEffect(() => {
    const onVis = () => {
      if (document.hidden) return;
      // Don't reload a chat we're mid-answer on — it would drop the streaming
      // message / the optimistic question.
      if (activeChatId && !streamingChatsRef.current.has(activeChatId) && !mirrorStreamRef.current[activeChatId]) {
loadChatHistory(activeChatId).then(() => {
        // Clear stale mirror entry: loadChatHistory reset messages from DB (which
        // has no in-progress assistant message), but CHAT_DELTA broadcasts may have
        // already set mirrorStreamRef[chatId]. Without clearing it, resumeMirror
        // sees the stale ref and exits early — the running stream never re-attaches.
        delete mirrorStreamRef.current[activeChatId];
        resumeMirror(activeChatId);
      });
      }
      if (activeProjectId) loadDocuments(activeProjectId);
      msg('GET_RESEARCH_STATUS').then((res: any) => {
        const job = res?.job;
        if (res?.success && job) {
          if (Array.isArray(job.logs) && job.logs.length) setResearchLogs(prev => ({ ...prev, [job.projectId]: job.logs }));
          if (res.running) setResearching(prev => ({ ...prev, [job.projectId]: true }));
        }
      }).catch(() => {});
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [activeProjectId, activeChatId]);

  // Drive
  const [authed, setAuthed] = useState(false);
  const [syncing, setSyncing] = useState(false);
  // What the sync/import is doing right now. These loop over every document
  // and used to run in complete silence, which reads as nothing happening.
  const [syncStatus, setSyncStatus] = useState('');
  // Non-null while the Drive import picker is open; holds what Drive listed.
  const [driveFiles, setDriveFiles] = useState<DriveFile[] | null>(null);
  const [profile, setProfile] = useState<{ name: string; email: string; picture: string } | null>(null);

  // Chat
  const [messages, setMessages] = useState<Record<string, ChatMessage[]>>({});
  const [input, setInput] = useState('');
  const inputRef = useRef(input);
  inputRef.current = input;
  const [generating, setGenerating] = useState<Record<string, boolean>>({});
  // Live phase line for the thinking indicator ("Reading the page…")
  const [thinkingStatus, setThinkingStatus] = useState<Record<string, string>>({});
  // Reasoning-model chain of thought for the CURRENT turn, per chat. Ephemeral
  // by design: never saved, cleared when the next turn starts. It exists so a
  // model that thinks for a minute before its first answer token shows signs
  // of life instead of a frozen 'Thinking…'.
  const [reasoning, setReasoning] = useState<Record<string, string>>({});
  // Suggested next questions for the last answer, per chat. Ephemeral like
  // reasoning: never saved, cleared when the next turn starts.
  const [followUps, setFollowUps] = useState<Record<string, string[]>>({});
  // Where answers may come from. 'auto' is the router deciding, as before.
  const [sourceMode, setSourceMode] = useState<NonNullable<ChatViewProps['sourceMode']>>('auto');
  // An image attached to the NEXT send (data URL, already downscaled), and
  // whether the user opted into image output. Read via refs in `send` for the
  // same stale-closure reason inputRef exists.
  const [pendingImage, setPendingImage] = useState<string | null>(null);
  const pendingImageRef = useRef<string | null>(null);
  // Active flashcard deck for the full-panel player (view === 'flashcards').
  const [activeDeck, setActiveDeck] = useState<{ title: string; cards: Flashcard[] } | null>(null);
  useEffect(() => { pendingImageRef.current = pendingImage; }, [pendingImage]);
  const [imageOutput, setImageOutput] = useState(false);
  const imageOutputRef = useRef(false);
  useEffect(() => { imageOutputRef.current = imageOutput; }, [imageOutput]);
  const [researching, setResearching] = useState<Record<string, boolean>>({});
  const [researchLogs, setResearchLogs] = useState<Record<string, string[]>>({});
  const msgEnd = useRef<HTMLDivElement>(null);
  const chatPortRef = useRef<chrome.runtime.Port | null>(null);
  // Chats THIS instance is actively streaming — so a CHAT_STATE broadcast from
  // the background (which echoes to us too) doesn't fight our own live stream.
  const streamingChatsRef = useRef<Set<string>>(new Set());
  // Last active-session pair we wrote/adopted, so an adopt→setState→effect cycle
  // doesn't re-publish the same value (chrome.storage.set fires onChanged even
  // when the value is unchanged).
  const lastSessionJsonRef = useRef<string>('');
  // This panel's own tab id (resolved once at mount). Scopes the active
  // project/chat session to THIS tab, so switching focus to another tab's
  // panel — which has its own project/chat — can never silently overwrite
  // this one's selection. See the session-sync effect below.
  const myTabIdRef = useRef<number | null>(null);
  // When another instance is answering, this maps chatId → the local assistant
  // message id we're streaming its broadcast tokens into (live mirror).
  const mirrorStreamRef = useRef<Record<string, string>>({});

  // F3: buffer streamed deltas + flush once per animation frame.
  // Prevents per-token setMessages storms during long responses.
  const deltaBufferRef = useRef<{ chatId: string; assistantId: string; text: string } | null>(null);
  const rafPendingRef = useRef<number | null>(null);
  // Assistant messages that have been finalized. A delta flush scheduled via
  // requestAnimationFrame can fire AFTER a DONE handler already cleared the
  // streaming flag (rAF is throttled when the panel is occluded, so the flush
  // lands late) — and would re-set streaming:true, leaving the blinking caret
  // and the raw-markdown fast-path stuck forever. Any flush for an id in this
  // set forces streaming:false, so finalization can never be undone.
  const finalizedIdsRef = useRef<Set<string>>(new Set());
  const flushDeltaBuffer = useCallback(() => {
    rafPendingRef.current = null;
    const buf = deltaBufferRef.current;
    if (!buf || !buf.text) return;
    const { chatId, assistantId, text } = buf;
    deltaBufferRef.current = { chatId, assistantId, text: '' };
    // Never re-open a message the DONE handler already finalized (late rAF).
    const stillStreaming = !finalizedIdsRef.current.has(`${chatId}::${assistantId}`);
    setMessages(prev => {
      const list = prev[chatId] || [];
      const idx = list.findIndex(x => x.id === assistantId);
      if (idx === -1) {
        return { ...prev, [chatId]: [...list, { id: assistantId, role: 'assistant', text, streaming: stillStreaming }] };
      }
      const copy = [...list];
      copy[idx] = { ...copy[idx], text: copy[idx].text + text, streaming: stillStreaming };
      return { ...prev, [chatId]: copy };
    });
  }, []);
  const pushDelta = useCallback((chatId: string, assistantId: string, text: string) => {
    if (!deltaBufferRef.current || deltaBufferRef.current.chatId !== chatId || deltaBufferRef.current.assistantId !== assistantId) {
      deltaBufferRef.current = { chatId, assistantId, text };
    } else {
      deltaBufferRef.current.text += text;
    }
    if (rafPendingRef.current == null) {
      rafPendingRef.current = requestAnimationFrame(flushDeltaBuffer);
    }
  }, [flushDeltaBuffer]);
  const flushDeltasNow = useCallback(() => {
    if (rafPendingRef.current != null) {
      cancelAnimationFrame(rafPendingRef.current);
      rafPendingRef.current = null;
    }
    flushDeltaBuffer();
  }, [flushDeltaBuffer]);
  /** Clear a streaming message's text mid-flight (worker sent RESET — e.g. a
   *  refusal is being replaced by a web-sourced answer). Drops any buffered
   *  deltas for it so the replacement starts clean. */
  const resetStreamingMessage = useCallback((chatId: string, assistantId: string) => {
    if (deltaBufferRef.current && deltaBufferRef.current.chatId === chatId && deltaBufferRef.current.assistantId === assistantId) {
      deltaBufferRef.current.text = '';
    }
    setMessages(prev => {
      const list = prev[chatId] || [];
      const idx = list.findIndex(x => x.id === assistantId);
      if (idx === -1) return prev;
      const copy = [...list];
      copy[idx] = { ...copy[idx], text: '', streaming: true };
      return { ...prev, [chatId]: copy };
    });
  }, []);
  /** Replace a streaming message's text cleanly (worker sent REPLACE / CHAT_REPLACE,
   *  e.g. after post-stream citation linkification or footer cleanup). */
  const replaceStreamingMessage = useCallback((chatId: string, assistantId: string, nextText: string) => {
    if (deltaBufferRef.current && deltaBufferRef.current.chatId === chatId && deltaBufferRef.current.assistantId === assistantId) {
      deltaBufferRef.current.text = '';
    }
    const stillStreaming = !finalizedIdsRef.current.has(`${chatId}::${assistantId}`);
    setMessages(prev => {
      const list = prev[chatId] || [];
      const idx = list.findIndex(x => x.id === assistantId);
      if (idx === -1) {
        return { ...prev, [chatId]: [...list, { id: assistantId, role: 'assistant', text: nextText, streaming: stillStreaming }] };
      }
      const copy = [...list];
      copy[idx] = { ...copy[idx], text: nextText, streaming: stillStreaming };
      return { ...prev, [chatId]: copy };
    });
  }, []);

  /** Mark the streaming assistant message as done — flush + swap render mode. */
  const finalizeStreamingMessage = useCallback((chatId: string, assistantId: string) => {
    // Record BEFORE flushing so the flush itself (which may create or extend
    // the message) already writes streaming:false, and any later stray flush
    // stays false too. Bounded cleanup — ids accrete one per turn.
    if (finalizedIdsRef.current.size > 200) finalizedIdsRef.current.clear();
    finalizedIdsRef.current.add(`${chatId}::${assistantId}`);
    flushDeltasNow();
    setMessages(prev => {
      const list = prev[chatId] || [];
      const idx = list.findIndex(x => x.id === assistantId);
      if (idx === -1) return prev;
      const copy = [...list];
      copy[idx] = { ...copy[idx], streaming: false };
      return { ...prev, [chatId]: copy };
    });
  }, [flushDeltasNow]);

  // ──────── Tab Tracking ────────
  const refreshTabInfo = useCallback(() => {
    if (typeof chrome !== 'undefined' && chrome.tabs) {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
        const t = tabs?.[0];
        const next: TabInfo | null =
          t && t.url && (t.url.startsWith('http://') || t.url.startsWith('https://'))
            ? { title: t.title || 'Untitled', url: t.url, favIconUrl: t.favIconUrl }
            : null;
        // Bail when nothing changed. onUpdated fires many times per page load
        // (one per sub-resource), and a fresh object each time would re-render
        // the whole App on every tick — needless churn that shows as a flash /
        // jank when switching pages. Only setState on a real change.
        setTabInfo(prev => {
          if (prev === next) return prev;
          if (prev && next && prev.url === next.url && prev.title === next.title && prev.favIconUrl === next.favIconUrl) return prev;
          return next;
        });
      });
    }
  }, []);

  // ── Link preview: follow links without leaving the panel ──
  const [linkPreview, setLinkPreview] = useState<LinkPreviewState | null>(null);

  const openLinkPreview = useCallback(async (url: string) => {
    setLinkPreview({ url, loading: true });
    const res = await msg('FETCH_URL_PREVIEW', { url });
    setLinkPreview(prev => {
      // A newer preview request replaced this one — don't clobber it
      if (!prev || prev.url !== url) return prev;
      return res.success !== false && res.markdown
        ? { url, title: res.title as string, markdown: res.markdown as string, loading: false }
        : { url, loading: false, error: (res.error as string) || 'Fetch failed' };
    });
  }, []);

  // Auto-name placeholder workspaces from the first meaningful signal (a
  // research topic or the first chat message). Only ever renames titles
  // that are still defaults — a name the user chose is never touched.
  const DEFAULT_TITLE_RE = /^(default session|session \d|new workspace|untitled)/i;
  const maybeAutoNameProject = useCallback(async (candidate: string) => {
    const project = projects.find(p => p.id === activeProjectId);
    if (!project || !DEFAULT_TITLE_RE.test(project.title.trim())) return;
    const title = candidate.replace(/\s+/g, ' ').trim().replace(/[.?!]+$/, '').slice(0, 60);
    if (title.length < 4) return;
    await msg('UPDATE_PROJECT', { id: activeProjectId, title });
    await loadProjects();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projects, activeProjectId]);

  // Clicking a link in chat/documents forwards the CURRENT tab there — the
  // page opens beside the panel, ready for the page-context toggle. The
  // in-panel preview stays available via /follow (and link-chaining inside
  // a preview); Cmd/Ctrl-click opens a fresh browser tab.
  const openLinkInTab = useCallback((url: string) => {
    if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }, (tabs) => {
        const t = tabs?.[0];
        if (t?.id != null) chrome.tabs.update(t.id, { url });
        else window.open(url, '_blank');
      });
    } else {
      window.open(url, '_blank');
    }
  }, []);

  const captureLinkPreview = useCallback(async () => {
    if (!linkPreview?.url || linkPreview.capturing) return;
    setLinkPreview(prev => prev ? { ...prev, capturing: true } : prev);
    const res = await msg('CAPTURE_URL', { url: linkPreview.url, projectId: activeProjectId });
    if (res.success !== false && res.docId) {
      setLinkPreview(prev => prev ? { ...prev, capturing: false, captured: true } : prev);
      showToast('success', res.isDuplicate
        ? 'Already in your library — linked to this workspace'
        : `✓ Captured: "${String(res.title || '').slice(0, 40)}"`);
      if (activeProjectId) loadDocuments(activeProjectId);
    } else {
      setLinkPreview(prev => prev ? { ...prev, capturing: false } : prev);
      showToast('error', (res.error as string) || 'Capture failed');
    }
  }, [linkPreview, activeProjectId]);

  // Update one message in a chat in place (used by the in-chat plan card)
  const updateMessage = useCallback((chatId: string, msgId: string, updater: (m: ChatMessage) => ChatMessage) => {
    setMessages(prev => {
      const list = prev[chatId] || [];
      const idx = list.findIndex(x => x.id === msgId);
      if (idx === -1) return prev;
      const copy = [...list];
      copy[idx] = updater(copy[idx]);
      return { ...prev, [chatId]: copy };
    });
  }, []);

  useEffect(() => {
    refreshTabInfo();
    if (typeof chrome !== 'undefined' && chrome.tabs) {
      // Debounce: a live page (Gmail's unread counter, an SPA, a playing video)
      // fires onUpdated many times a second — each changes the title, so a raw
      // refresh would re-render the whole panel on every tick and, on a busy
      // mail tab, churn it into a freeze. Collapse bursts into one trailing
      // refresh, and ignore updates that aren't for the ACTIVE tab.
      let timer: ReturnType<typeof setTimeout> | null = null;
      const schedule = () => {
        if (timer) return;
        timer = setTimeout(() => { timer = null; refreshTabInfo(); }, 300);
      };
      const onActivated = () => schedule();
      const onUpdated = (_tabId: number, info: chrome.tabs.TabChangeInfo, tab?: chrome.tabs.Tab) => {
        if (!tab?.active) return; // background-tab noise — not our current page
        if (info.status === 'complete' || info.title || info.url) schedule();
      };
      chrome.tabs.onActivated.addListener(onActivated);
      chrome.tabs.onUpdated.addListener(onUpdated);
      return () => {
        if (timer) clearTimeout(timer);
        chrome.tabs.onActivated.removeListener(onActivated);
        chrome.tabs.onUpdated.removeListener(onUpdated);
      };
    }
    return undefined;
  }, [refreshTabInfo]);

  // ──────── Init ────────
  useEffect(() => {
    loadProjects();
    loadSettings();
    trySilentAuth();

    const messageListener = (m: any) => {
      if (m.action === RUNTIME_ACTION.CHAT_STATE) {
        // Another instance is (or just finished) answering in this chat — mirror
        // it LIVE. Ignore our own stream (we render it via the port).
        if (streamingChatsRef.current.has(m.chatId)) return;
        if (m.generating) {
          // Show the question now and open a local assistant message that the
          // CHAT_DELTA broadcasts will stream into.
          mirrorStreamRef.current[m.chatId] = uid();
          setMessages(prev => ({
            ...prev,
            [m.chatId]: [...(prev[m.chatId] || []), { id: uid(), role: 'user' as const, text: (m.prompt as string) || '' }],
          }));
          setGenerating(prev => ({ ...prev, [m.chatId]: true }));
        } else {
          const aId = mirrorStreamRef.current[m.chatId];
          if (aId) finalizeStreamingMessage(m.chatId, aId);
          delete mirrorStreamRef.current[m.chatId];
          setGenerating(prev => ({ ...prev, [m.chatId]: false }));
          loadChatHistory(m.chatId); // reconcile the mirrored answer with the saved one
        }
        return;
      }
      if (m.action === RUNTIME_ACTION.CHAT_DELTA) {
        if (streamingChatsRef.current.has(m.chatId)) return; // our own stream renders via the port
        // A delta can arrive before this panel processed CHAT_STATE:true (or it
        // mounted mid-stream) — open a mirror on the fly so nothing is dropped.
        let aId = mirrorStreamRef.current[m.chatId];
        if (!aId) { aId = uid(); mirrorStreamRef.current[m.chatId] = aId; setGenerating(prev => ({ ...prev, [m.chatId]: true })); }
        appendMirrorDelta(m.chatId, aId, (m.text as string) || '');
        return;
      }
      if (m.action === RUNTIME_ACTION.SYNC_PROGRESS) {
        setSyncStatus((m.text as string) || '');
        return;
      }
      if (m.action === RUNTIME_ACTION.CHAT_FOLLOWUPS) {
        if (streamingChatsRef.current.has(m.chatId)) return;
        setFollowUps(prev => ({ ...prev, [m.chatId]: (m.items as string[]) || [] }));
        return;
      }
      if (m.action === RUNTIME_ACTION.CHAT_REASONING) {
        if (streamingChatsRef.current.has(m.chatId)) return; // our own port already delivered it
        setReasoning(prev => ({ ...prev, [m.chatId]: (prev[m.chatId] || '') + ((m.text as string) || '') }));
        return;
      }
      if (m.action === RUNTIME_ACTION.CHAT_RESET) {
        if (streamingChatsRef.current.has(m.chatId)) return;
        const aId = mirrorStreamRef.current[m.chatId];
        if (aId) resetStreamingMessage(m.chatId, aId);
        return;
      }
      if (m.action === RUNTIME_ACTION.CHAT_REPLACE) {
        if (streamingChatsRef.current.has(m.chatId)) return;
        let aId = mirrorStreamRef.current[m.chatId];
        if (!aId) { aId = uid(); mirrorStreamRef.current[m.chatId] = aId; }
        replaceStreamingMessage(m.chatId, aId, (m.text as string) || '');
        return;
      }
      if (m.action === RUNTIME_ACTION.DEEP_RESEARCH_DELTA) {
        // Report tokens are intentionally NOT rendered live. Re-parsing the
        // whole growing markdown report every flush saturated the main thread
        // (frozen caret / unresponsive panel, worst while a second session was
        // open). The field log shows synthesis progress; the fully-rendered
        // report lands via loadChatHistory on DONE. Deltas are dropped here.
        return;
      }
      if (m.action === RUNTIME_ACTION.DEEP_RESEARCH_LOG) {
        // Batch log lines: buffer in a ref, flush every 300ms. A setState per
        // line re-rendered the entire panel for every scraped page.
        const buf = logBufferRef.current;
        (buf[m.projectId] ||= []).push(m.status);
        if (!logFlushTimerRef.current) {
          logFlushTimerRef.current = window.setTimeout(() => {
            logFlushTimerRef.current = null;
            const pending = logBufferRef.current;
            logBufferRef.current = {};
            setResearchLogs(prev => {
              const next = { ...prev };
              for (const [pid, lines] of Object.entries(pending)) {
                next[pid] = [...(next[pid] || []), ...lines].slice(-300);
              }
              return next;
            });
            setResearching(prev => {
              let changed = false;
              const next = { ...prev };
              for (const pid of Object.keys(pending)) {
                if (!next[pid]) { next[pid] = true; changed = true; }
              }
              return changed ? next : prev;
            });
          }, 300);
        }
      }

      if (m.action === RUNTIME_ACTION.DEEP_RESEARCH_DONE) {
        // Clearing the flag is idempotent — always do it, even for a duplicate.
        setResearching(prev => ({ ...prev, [m.projectId]: false }));
        // But show the toast / log line only once per finish (Stop double-fires).
        const now = Date.now();
        if (now - (doneGuardRef.current[m.projectId] || 0) < 4000) return;
        doneGuardRef.current[m.projectId] = now;

        // On failure or cancel, flip the started plan card to a retryable 'failed'
        // state (the plan — topic + sub-questions — is preserved on the card, so
        // Retry just re-runs it). On success the report/history load handles it.
        if (m.chatId && (m.error || m.cancelled)) {
          const errText = m.error || 'Cancelled';
          setMessages(prev => {
            const list = prev[m.chatId] || [];
            const idx = [...list].reverse().findIndex(x => x.plan && x.plan.status === 'started');
            if (idx === -1) return prev;
            const realIdx = list.length - 1 - idx;
            const copy = [...list];
            copy[realIdx] = { ...copy[realIdx], plan: { ...copy[realIdx].plan!, status: 'failed', error: String(errText) } };
            return { ...prev, [m.chatId]: copy };
          });
        }

        // The persisted, fully-rendered report lands here (not streamed live).
        if (m.chatId) loadChatHistory(m.chatId);
        loadDocuments(m.projectId);
        const line = m.cancelled
          ? '[STOPPED] Research cancelled.'
          : m.error
            ? `[ERROR] Research failed: ${m.error}`
            : '[SUCCESS] Deep research complete — results added to chat.';
        setResearchLogs(prev => ({ ...prev, [m.projectId]: [...(prev[m.projectId] || []), line] }));
        if (m.cancelled) showToast('info', 'Research cancelled');
        else showToast(m.error ? 'error' : 'success', m.error ? `Research failed: ${m.error}` : 'Deep research complete!');

        // Run anything the user queued during the run, in order.
        drainQueueRef.current(m.projectId);
      }
    };

    // Restore research state persisted by the worker — the run survives the
    // panel closing, the worker dying, and even the browser restarting.
    msg('GET_RESEARCH_STATUS').then((res: any) => {
      const job = res?.job;
      if (res?.success && job) {
        if (Array.isArray(job.logs) && job.logs.length > 0) {
          setResearchLogs(prev => ({ ...prev, [job.projectId]: job.logs }));
        }
        if (res.running) {
          setResearching(prev => ({ ...prev, [job.projectId]: true }));
        }
      }
    }).catch(() => {});

    // Lifecycle port: tells the worker this TAB's panel is open, so the
    // toolbar icon can toggle open/close reliably. The panel is tab-scoped,
    // and at mount its own tab is the active one — query it for the id.
    let lifecyclePort: chrome.runtime.Port | null = null;
    if (typeof chrome !== 'undefined' && chrome.runtime?.connect && chrome.tabs?.query) {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const tabId = tabs?.[0]?.id;
        if (typeof tabId !== 'number') return;
        try {
          lifecyclePort = chrome.runtime.connect({ name: 'sidepanel-lifecycle' });
          lifecyclePort.postMessage({ type: 'OPEN', tabId });
        } catch { /* worker asleep — toggle degrades gracefully */ }
      });
    }

    if (typeof chrome !== 'undefined' && chrome.runtime) {
      chrome.runtime.onMessage.addListener(messageListener);
      return () => {
        chrome.runtime.onMessage.removeListener(messageListener);
        try { lifecyclePort?.disconnect(); } catch { /* already gone */ }
      };
    }
    return undefined;
  }, []);

  // ──────── Sync Across Windows ────────
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('ai_research_assistant_sync');
    channel.onmessage = (event) => {
      if (event.data === 'SYNC_STATE') {
        loadProjects();
        if (activeProjectId) {
          loadDocuments(activeProjectId);
          loadChats(activeProjectId);
        }
      }
    };
    return () => channel.close();
  }, [activeProjectId, activeChatId]);

  // ──────── Export the active workspace to a folder (on demand) ────────
  // Documents already live in the browser (IndexedDB) — the source of truth.
  // This is the ONLY disk write, and only when the user clicks Export: a
  // one-shot File System Access grant used inside the click, so there is no
  // stored handle to expire and no download. Research-source scrapes are
  // excluded (the report + consolidated list are kept).

  /** Resolve magpie-img:// refs to real image files for export. */
  const materializeDocImages = async (docId: string, content: string): Promise<{ content: string; images: Array<{ name: string; dataUrl: string }> }> => {
    if (!content.includes('magpie-img://')) return { content, images: [] };
    const res = await msg('LIST_DOC_IMAGES', { docId }).catch(() => null);
    const imgs = ((res as any)?.images || []) as Array<{ imgId: string; dataUrl: string }>;
    let out = content;
    const images: Array<{ name: string; dataUrl: string }> = [];
    for (const im of imgs) {
      const ext = im.dataUrl.startsWith('data:image/jpeg') ? 'jpg' : 'png';
      const name = `${docId.slice(0, 8)}-${im.imgId.replace(/[^\w.-]/g, '_')}.${ext}`;
      out = out.split(`magpie-img://${im.imgId}`).join(`images/${name}`);
      images.push({ name, dataUrl: im.dataUrl });
    }
    return { content: out, images };
  };

  const exportWorkspaceToFolder = async () => {
    if (typeof window.showDirectoryPicker !== 'function') {
      showToast('error', 'This browser can\'t open a folder picker — use a Chromium browser.');
      return;
    }
    const project = projects.find(p => p.id === activeProjectId);
    const files = documents
      .filter(doc => doc.content && !contentHasTag(doc.content, 'research-source'))
      .map(doc => ({ id: doc.id, name: doc.title, content: doc.content }));
    if (files.length === 0) { showToast('error', 'Nothing to export in this workspace yet.'); return; }
    try {
      // requestPermission is implicit in showDirectoryPicker; keep it the FIRST
      // await so Chrome still sees the click's user activation.
      const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
      const wsName = sanitizeSegment(project?.title || 'workspace');
      const wsDir = await dir.getDirectoryHandle(wsName, { create: true });
      let written = 0;
      let imagesWritten = 0;
      for (const f of files) {
        const fileName = `${sanitizeSegment(f.name) || 'untitled'}.md`;
        try {
          const { content, images } = await materializeDocImages(f.id, f.content || '');
          const fh = await wsDir.getFileHandle(fileName, { create: true });
          const w = await fh.createWritable();
          await w.write(content);
          await w.close();
          written++;
          if (images.length) {
            const imgDir = await wsDir.getDirectoryHandle('images', { create: true });
            for (const im of images) {
              try {
                const ifh = await imgDir.getFileHandle(im.name, { create: true });
                const iw = await ifh.createWritable();
                iw.write(await (await fetch(im.dataUrl)).blob());
                await iw.close();
                imagesWritten++;
              } catch (e) { console.warn(`[export] image failed ${im.name}:`, e); }
            }
          }
        } catch (e) {
          console.warn(`[export] failed ${fileName}:`, e);
        }
      }
      showToast('success', `Exported ${written} file(s)${imagesWritten ? ` + ${imagesWritten} image(s)` : ''} to ${dir.name}/${wsName}/`);
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.error('[export] failed:', err);
        showToast('error', `Export failed — ${err?.message || 'check the folder permissions'}`);
      }
    }
  };

  // ──────── Async Import Progress (PDF + Images) ────────
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const importChannel = new BroadcastChannel('ai_research_assistant_import');
    importChannel.onmessage = (event) => {
      const data = event.data;
      if (data.type === 'pdf-page') {
        // Live per-page progress for big PDFs — proves the parse is alive.
        showToast('info', `📄 Parsing page ${data.page}/${data.totalPages}…`);
      } else if (data.type === 'pdf-progress') {
        if (data.status === 'parsing') {
          showToast('success', `📄 Parsing: ${data.file}...`);
        } else if (data.status === 'done') {
          showToast('success', `✓ ${data.file} imported (${data.imported}/${data.total})`);
          if (activeProjectId) loadDocuments(activeProjectId);
        } else if (data.status === 'error') {
          showToast('error', `✗ ${data.file}: ${data.error}`);
        }
      } else if (data.type === 'pdf-complete') {
        showToast('success', `📄 PDF import complete: ${data.imported}/${data.total} imported`);
        if (activeProjectId) loadDocuments(activeProjectId);
      } else if (data.type === 'reindex-progress') {
        if (data.done % 5 === 0 || data.error) {
          showToast(data.error ? 'error' : 'success', data.error ? `✗ Re-index: ${data.title}: ${data.error}` : `♻️ Re-indexed ${data.done}/${data.total}`);
        }
      } else if (data.type === 'reindex-complete') {
        showToast('success', `♻️ Library re-indexed: ${data.done}/${data.total} documents`);
        if (activeProjectId) loadDocuments(activeProjectId);
      } else if (data.type === 'image-progress') {
        if (data.status === 'processing') {
          showToast('success', `🖼️ Analyzing: ${data.file}...`);
        } else if (data.status === 'done') {
          showToast('success', `✓ ${data.file} analyzed (${data.imported}/${data.total})`);
          if (activeProjectId) loadDocuments(activeProjectId);
        } else if (data.status === 'error') {
          showToast('error', `✗ ${data.file}: ${data.error}`);
        }
      } else if (data.type === 'image-complete') {
        showToast('success', `🖼️ Image import complete: ${data.imported}/${data.total} analyzed`);
        if (activeProjectId) loadDocuments(activeProjectId);
      }
    };
    return () => importChannel.close();
  }, [activeProjectId]);

  useEffect(() => {
    if (activeProjectId) {
      set('ara-active-project-id', activeProjectId).catch(console.error);
      loadDocuments(activeProjectId);
      loadChats(activeProjectId);
    }
  }, [activeProjectId]);

  // Load chat history whenever the active chat changes, and publish the active
  // session pair so other windows follow. Writing here (not in the project
  // effect) means the chat id is always one that belongs to activeProjectId —
  // loadChats has already reconciled it — so the stored pair is never
  // inconsistent.
  // Append a mirrored token DIRECTLY to state (create the assistant message on
  // first token). Deliberately NOT via pushDelta: that batches through
  // requestAnimationFrame, which the browser pauses in a non-focused/hidden
  // panel — so the mirror would buffer but never paint until refocused. The
  // background already coalesces tokens, so per-message setState is fine.
  const appendMirrorDelta = useCallback((chatId: string, aId: string, text: string) => {
    if (!text) return;
    setMessages(prev => {
      const list = prev[chatId] || [];
      const idx = list.findIndex(x => x.id === aId);
      if (idx === -1) return { ...prev, [chatId]: [...list, { id: aId, role: 'assistant' as const, text, streaming: true }] };
      const copy = [...list];
      copy[idx] = { ...copy[idx], text: copy[idx].text + text, streaming: true };
      return { ...prev, [chatId]: copy };
    });
  }, []);

  // If another instance is mid-answer in this chat, seed a live mirror from the
  // in-flight text so a panel that just mounted / switched to this chat keeps
  // streaming instead of missing the answer. No-op if we're the initiator.
  const resumeMirror = useCallback((chatId: string) => {
    if (!chatId || streamingChatsRef.current.has(chatId) || mirrorStreamRef.current[chatId]) return;
    if (typeof chrome === 'undefined' || !chrome.runtime) return;
    msg('GET_CHAT_STREAM', { chatId }).then((r: any) => {
      if (!r?.generating || streamingChatsRef.current.has(chatId) || mirrorStreamRef.current[chatId]) return;
      const aId = uid();
      mirrorStreamRef.current[chatId] = aId;
      setGenerating(prev => ({ ...prev, [chatId]: true }));
      if (r.full) appendMirrorDelta(chatId, aId, r.full as string);
    }).catch(() => {});
  }, [appendMirrorDelta]);

  useEffect(() => {
    if (activeChatId) {
      if (typeof chrome !== 'undefined' && chrome.storage && activeProjectId) {
        const json = JSON.stringify({ projectId: activeProjectId, chatId: activeChatId });
        if (json !== lastSessionJsonRef.current) {
          lastSessionJsonRef.current = json;
          const session = { projectId: activeProjectId, chatId: activeChatId };
          // Global convenience default — read ONLY by a brand-new tab's panel
          // at its own first mount (see the session-sync effect above), never
          // re-adopted afterwards. This tab's own session lives in the
          // per-tab map below, which other tabs can never overwrite.
          chrome.storage.local.set({ araLastActiveSession: session });
          const tabId = myTabIdRef.current;
          if (tabId != null) {
            chrome.storage.local.get(['araActiveSessions']).then((r: any) => {
              const existing = (r.araActiveSessions && typeof r.araActiveSessions === 'object') ? r.araActiveSessions : {};
              const write = (liveIds: Set<string> | null) => {
                const pruned: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(existing)) {
                  // Drop entries for tabs that no longer exist so this map
                  // doesn't grow unbounded over a long browsing session.
                  if (!liveIds || liveIds.has(k)) pruned[k] = v;
                }
                pruned[String(tabId)] = session;
                chrome.storage.local.set({ araActiveSessions: pruned });
              };
              if (chrome.tabs?.query) {
                chrome.tabs.query({}, (allTabs) => write(new Set((allTabs || []).map(t => String(t.id)))));
              } else {
                write(null);
              }
            });
          }
        }
      }
      loadChatHistory(activeChatId).then(() => resumeMirror(activeChatId));
    }
  }, [activeChatId, activeProjectId]);

  // Self-healing "researching" flag: DEEP_RESEARCH_DONE broadcasts can be
  // missed (panel closed, other window asleep), which left the field-log
  // card up forever. While ANY project shows researching, poll the worker
  // every 5s and clear flags for projects with no live run. Startup grace:
  // the worker spends seconds on topic resolution BEFORE the run is
  // registered — clearing during that window flickers the field-log card
  // (mount/unmount loop) and eats the logs, so young flags are left alone.
  const researchStartedAtRef = useRef<Record<string, number>>({});
  useEffect(() => {
    const anyResearching = Object.values(researching).some(Boolean);
    if (!anyResearching) return;
    const GRACE_MS = 90_000;
    const check = () => {
      msg('GET_RESEARCH_STATUS').then((res: any) => {
        if (!res?.success) return;
        const liveProject = res.running ? res.job?.projectId : null;
        let died = false;
        setResearching(prev => {
          let changed = false;
          const next = { ...prev };
          for (const pid of Object.keys(next)) {
            if (!next[pid] || pid === liveProject) continue;
            const startedAt = researchStartedAtRef.current[pid] ?? 0;
            if (Date.now() - startedAt < GRACE_MS) continue; // still starting up
            next[pid] = false;
            changed = true;
            died = true;
          }
          return changed ? next : prev;
        });
        // A run that vanished without a DEEP_RESEARCH_DONE (the worker/offscreen
        // crashed, or the panel outlived the run) leaves its plan card stuck on
        // "Running". Flip it to a retryable 'failed' state so it doesn't hang and
        // the user can re-run. Only one research runs at a time, so this targets
        // the single started card.
        if (died) {
          setMessages(prev => {
            let changed = false;
            const next = { ...prev };
            for (const cid of Object.keys(next)) {
              const idx = next[cid].findIndex(x => x.plan && x.plan.status === 'started');
              if (idx === -1) continue;
              const copy = [...next[cid]];
              copy[idx] = { ...copy[idx], plan: { ...copy[idx].plan!, status: 'failed', error: 'Research was interrupted — the worker crashed or the run was lost.' } };
              next[cid] = copy;
              changed = true;
            }
            return changed ? next : prev;
          });
        }
      }).catch(() => {});
    };
    const interval = window.setInterval(check, 5000);
    return () => window.clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Object.values(researching).some(Boolean)]);

  useEffect(() => {
    if (msgEnd.current) {
      // F4: instant scroll while generating; smooth when idle.
      msgEnd.current.scrollIntoView({ behavior: generating[activeChatId] ? 'auto' : 'smooth' });
    }
  }, [messages[activeChatId], generating[activeChatId]]);

  const loadProjects = async () => {
    const res = await msg('LIST_PROJECTS');
    if (res.success && Array.isArray(res.projects)) {
      const proj = res.projects as Project[];
      setProjects(proj);
      if (proj.length > 0) {
        if (!activeProjectId) setActiveProjectId(proj[0].id);
      } else {
        const createRes = await msg('CREATE_PROJECT', { title: 'Default Session' });
        if (createRes.success) {
          const newId = createRes.id as string;
          setProjects([{ id: newId, title: 'Default Session', createdAt: '', updatedAt: '' }]);
          setActiveProjectId(newId);
        }
      }
    }
  };

  const loadChats = async (projectId: string) => {
    const res = await msg('LIST_CHATS', { projectId });
    if (res.success && Array.isArray(res.chats)) {
      const ch = res.chats as Chat[];
      if (ch.length > 0) {
        if (!activeChatId || !ch.find(c => c.id === activeChatId)) setActiveChatId(ch[0].id);
      } else {
        setActiveChatId('');
      }
    }
  };

  const createNewProject = async () => {
    let title = tabInfo?.title;
    if (!title || title.trim() === '') {
      title = 'Session ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    const res = await msg('CREATE_PROJECT', { title });
    if (res.success) {
      const newId = res.id as string;
      await loadProjects();
      setActiveProjectId(newId);
      // Create this workspace's Drive subfolder eagerly so Magpie/<name>/ shows
      // up right away (no-op if Drive isn't connected). Fire-and-forget.
      msg('ENSURE_PROJECT_SUBFOLDER', { projectId: newId }).catch(() => {});
    }
  };



  const handleProjectRenameSubmit = async (newTitle: string) => {
    setEditingProjectId('');
    if (!activeProjectId || !newTitle || newTitle.trim() === '') return;
    const currentProject = projects.find(p => p.id === activeProjectId);
    if (!currentProject || newTitle.trim() === currentProject.title) return;
    
    await msg('UPDATE_PROJECT', { id: activeProjectId, title: newTitle.trim() });
    await loadProjects();
  };

  const deleteProject = async () => {
    if (!activeProjectId) return;

    // Two-step inline confirm: first click arms the confirm state,
    // second click within 3s executes. No window.confirm().
    if (confirmDeleteProjectId !== activeProjectId) {
      setConfirmDeleteProjectId(activeProjectId);
      setTimeout(() => setConfirmDeleteProjectId(''), 3000);
      return;
    }

    setConfirmDeleteProjectId('');
    await msg('DELETE_PROJECT', { id: activeProjectId });
    // Clear local state before reloading so the deleted project isn't selected
    setActiveProjectId('');
    setActiveChatId('');
    setDocuments([]);
    setMessages({});
    await loadProjects();
  };



  const loadDocuments = async (projectId: string) => {
    const res = await msg('LIST_DOCUMENTS', { projectId });
    if (res.success && Array.isArray(res.documents)) {
      setDocuments(res.documents as LocalDocument[]);
      setDocCount((res.documents as LocalDocument[]).length);
    }
    const globalRes = await msg('LIST_DOCUMENTS'); // Omitting projectId gets global list
    if (globalRes.success && Array.isArray(globalRes.documents)) {
      setGlobalDocuments(globalRes.documents as LocalDocument[]);
    }
  };

  // Open a document (optionally at a chunk anchor). The GLOBAL doc list ships
  // WITHOUT its markdown body (that unbounded payload was OOMing the panel), so
  // hydrate the full doc via GET_DOCUMENT unless the bounded project list already
  // carries it. Upsert the hydrated copy into globalDocuments so DocumentView —
  // which reads from that state — shows the full body.
  const openDocById = async (docId: string, anchorId?: string | null, returnView?: 'lore' | 'chat') => {
    const inProject = documents.find(d => d.id === docId);
    if (!inProject?.content) {
      const res = await msg('GET_DOCUMENT', { docId });
      if (res.success && res.document) {
        const full = res.document as LocalDocument;
        // LRU cache: keep only the 5 most recently viewed hydrated docs.
        // Evicted docs are re-fetched on demand from GET_DOCUMENT.
        setGlobalDocuments(prev => {
          const filtered = prev.filter(d => d.id !== docId);
          const next = [...filtered, full];
          return next.length > 5 ? next.slice(next.length - 5) : next;
        });
      }
    }
    if (returnView) docReturnViewRef.current = returnView;
    setActiveDocumentId(docId);
    setHighlightAnchorId(anchorId || null);
    setView('document');
  };

  const linkDocument = async (docId: string) => {
    if (!activeProjectId) return;
    await msg('LINK_DOCUMENT', { projectId: activeProjectId, docId });
    loadDocuments(activeProjectId);
  };

  const unlinkDocument = async (docId: string) => {
    if (!activeProjectId) return;
    await msg('UNLINK_DOCUMENT', { projectId: activeProjectId, docId });
    loadDocuments(activeProjectId);
  };

  const loadChatHistory = async (chatId: string) => {
    const res = await msg('GET_CHAT_HISTORY', { chatId });
    if (res.success && Array.isArray(res.messages)) {
      setMessages(prev => {
        // Plan cards live only in UI state — re-append pending ones so a
        // history reload (chat switch, research completion) doesn't eat a
        // draft the user is still negotiating.
        const pendingPlans = (prev[chatId] || []).filter(
          m => m.plan && (m.plan.status === 'draft' || m.plan.status === 'refining' || m.plan.status === 'loading' || m.plan.status === 'failed')
        );
        // Empty history → keep the array empty and let ChatView show its
        // onboarding card. (A synthetic "welcome" system message used to live
        // here, but it lingered above real messages after the first send —
        // optimistic sends append onto whatever's already in the array.)
        // The worker persists a failed turn as a system message prefixed with
        // "⚠️ " (so the CHAT_STATE reconcile doesn't wipe it — see the comment
        // at its saveChatMessage). Re-tag those on load so the recovery block
        // renders from history too, not just in the brief window before the
        // reconcile replaced the in-memory error-marked message.
        const hist = (res.messages as any[]).length > 0
          ? (res.messages as ChatMessage[]).map(m =>
              m.role === 'system' && typeof m.text === 'string' && m.text.startsWith('⚠️ ') && !m.error
                ? { ...m, error: m.text.slice(2).trim() }
                : m)
          : [];
        return { ...prev, [chatId]: [...hist, ...pendingPlans] };
      });
    }
  };

  const loadSettings = () => {
    if (typeof chrome !== 'undefined' && chrome.storage) {
      chrome.storage.local.get(
        ['driveFolderName', 'customUrl', 'customKey', 'customModel', 'customModels', 'visionModel', 'classificationModel', 'autoLinkCaptures', 'includePageContext', 'syncResearchSources', 'routeChatThroughCli', 'cliCommandTemplate', 'localMcpCompanionUrl', 'enterpriseGitHubUrl', 'activeProvider', 'copilotModels', 'copilotApiBase', 'byokModels', 'byokUrl', 'byokKey'],
        (r) => {
          if (r.driveFolderName) setFolderName(r.driveFolderName);
          if (r.customUrl) setCustomUrl(r.customUrl);
          if (r.customKey) setCustomKey(r.customKey);
          if (r.customModel) setCustomModel(r.customModel);
          // Persisted model list: the dropdown survives a panel reload without
          // a refetch round-trip.
          if (Array.isArray(r.customModels)) setCustomModels(r.customModels);
          if (Array.isArray(r.copilotModels)) setCopilotModels(r.copilotModels);
          if (Array.isArray(r.byokModels)) setByokModels(r.byokModels);
          if (typeof r.copilotApiBase === 'string') setCopilotApiBase(r.copilotApiBase);
          // Seed the BYOK bucket from the active config the first time, so a
          // user who set up OpenRouter before this change keeps their catalog
          // when they later sign into Copilot.
          if (typeof r.byokUrl === 'string' && r.byokUrl) setByokUrl(r.byokUrl);
          else if (r.customKey !== '__copilot_sso__' && typeof r.customUrl === 'string') setByokUrl(r.customUrl);
          if (typeof r.byokKey === 'string' && r.byokKey) setByokKey(r.byokKey);
          else if (r.customKey !== '__copilot_sso__' && typeof r.customKey === 'string') setByokKey(r.customKey);
          if (!Array.isArray(r.byokModels) && r.customKey !== '__copilot_sso__' && Array.isArray(r.customModels)) setByokModels(r.customModels);
          if (r.activeProvider === 'copilot' || r.activeProvider === 'byok') setActiveProvider(r.activeProvider);
          if (r.visionModel) setVisionModel(r.visionModel);
          if (r.classificationModel) setClassificationModel(r.classificationModel);
          setAutoLinkCaptures(r.autoLinkCaptures !== false); // default ON
          setIncludePageContext(r.includePageContext !== false); // default ON
          if (r.chatSourceMode) setSourceMode(r.chatSourceMode as any);
          if (typeof r.chatImageOutput === 'boolean') setImageOutput(r.chatImageOutput);
          setSyncResearchSources(r.syncResearchSources === true); // default OFF
          if (typeof r.routeChatThroughCli === 'boolean') {
            setRouteChatThroughCli(r.routeChatThroughCli ? 'enabled' : 'disabled');
          } else if (r.routeChatThroughCli) {
            setRouteChatThroughCli(r.routeChatThroughCli);
          }
          if (r.cliCommandTemplate) setCliCommandTemplate(r.cliCommandTemplate);
          if (r.localMcpCompanionUrl) setLocalMcpCompanionUrl(r.localMcpCompanionUrl);
          if (r.enterpriseGitHubUrl) setEnterpriseGitHubUrl(r.enterpriseGitHubUrl);
        }
      );
    }
  };

  const trySilentAuth = async () => {
    const res = await msg('GET_OAUTH_TOKEN_SILENT');
    if (res.success && res.token) {
      setAuthed(true);
      loadProfile(res.token as string);
    }
  };

  const loadProfile = (token: string) => {
    fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${token}` }
    })
      .then(r => r.json())
      .then(d => {
        if (d.email) setProfile({ name: d.name || 'User', email: d.email, picture: d.picture || '' });
      })
      .catch(() => {});
  };

  // ──────── Actions ────────
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = (type: 'success' | 'error' | 'info', text: string) => {
    // Clear the PREVIOUS toast's timer — otherwise a second toast within 4s
    // gets dismissed early by the first toast's countdown.
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ type, text });
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
  };

  const capture = async () => {
    if (!tabInfo) { showToast('error', 'Navigate to a web page first'); return; }
    setCapturing(true);
    // No projectId: the worker saves to the global library and links to the
    // active workspace only when the auto-link setting is on.
    const res = await msg('CAPTURE_PAGE', {});
    setCapturing(false);
    if (res.success) {
      const where = res.linkedTo ? 'workspace' : 'library';
      showToast('success', `✓ Captured to ${where}: "${(res.title as string || '').slice(0, 40)}…" (${res.chunkCount} chunks)`);
      if (activeProjectId) loadDocuments(activeProjectId);
    } else {
      showToast('error', (res.error as string) || 'Capture failed');
    }
  };

  // ── Local .md import ──
  const [importing, setImporting] = useState(false);

  /** Import individual .md files (no folder context — remote images still render). */
  const importMarkdownFiles = async () => {
    if (typeof window.showOpenFilePicker !== 'function') {
      showToast('error', 'This browser can\'t open a file picker — use a Chromium browser.');
      return;
    }
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'] } }]
      });
      setImporting(true);
      const files: Array<{ name: string; content: string }> = [];
      for (const handle of handles) {
        const file: File = await handle.getFile();
        files.push({ name: file.name, content: await file.text() });
      }
      await sendImportedFiles(files);
    } catch (err: any) {
      if (err?.name !== 'AbortError') showToast('error', 'Import failed');
    } finally {
      setImporting(false);
    }
  };

  /** Import a folder: picks up all .md files and inlines their relative images. */
  const importMarkdownFolder = async () => {
    if (typeof window.showDirectoryPicker !== 'function') {
      showToast('error', 'This browser can\'t open a folder picker — use a Chromium browser.');
      return;
    }
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: 'read' });
      setImporting(true);
      const filesByPath = await collectDirectoryFiles(dirHandle);
      const files: Array<{ name: string; content: string }> = [];
      for (const [path, handle] of filesByPath) {
        if (!/\.(md|markdown)$/i.test(path)) continue;
        const file: File = await handle.getFile();
        const raw = await file.text();
        const content = await inlineRelativeImages(raw, path, filesByPath);
        files.push({ name: file.name, content });
      }
      if (files.length === 0) {
        showToast('error', 'No .md files found in that folder');
        return;
      }
      await sendImportedFiles(files);
    } catch (err: any) {
      if (err?.name !== 'AbortError') showToast('error', 'Import failed');
    } finally {
      setImporting(false);
    }
  };

  const sendImportedFiles = async (files: Array<{ name: string; content: string }>) => {
    if (!activeProjectId) { showToast('error', 'No active session'); return; }
    let imported = 0;
    const total = files.length;
    for (let i = 0; i < total; i++) {
      const file = files[i];
      showToast('success', `Importing Markdown ${i + 1}/${total}: ${file.name}...`);
      const res = await msg('IMPORT_LOCAL_MD', { projectId: activeProjectId, files: [file] }) as any;
      if (res.success && res.imported > 0) {
        imported++;
      }
    }
    showToast('success', `✓ Imported ${imported}/${total} markdown file(s)`);
    loadDocuments(activeProjectId);
  };


  /** Import local PDFs — parsed by code first, vision model only for scanned pages. */
  const importPdfFiles = async () => {
    if (typeof window.showOpenFilePicker !== 'function') {
      showToast('error', 'This browser can\'t open a file picker — use a Chromium browser.');
      return;
    }
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }]
      });
      if (!activeProjectId) { showToast('error', 'No active session'); return; }

      // STREAM each PDF into OPFS instead of reading it to base64. Reading a
      // 10 MB file to base64 held several 14 MB string copies in the small
      // panel renderer and OOM-crashed it the moment a big PDF was selected.
      // OPFS write() streams the bytes to disk (no full in-memory copy) and the
      // offscreen doc reads them back directly — nothing large crosses a
      // message. Works for large books.
      const root = await navigator.storage.getDirectory();
      const files: Array<{ name: string; opfsName: string; size: number }> = [];
      for (const h of handles) {
        const file: File = await h.getFile();
        const opfsName = `import-${crypto.randomUUID?.() ?? Date.now()}.pdf`;
        const fh = await root.getFileHandle(opfsName, { create: true });
        const w = await fh.createWritable();
        await w.write(file);        // streamed, not buffered as base64
        await w.close();
        files.push({ name: file.name, opfsName, size: file.size });
      }
      if (files.length === 0) return;

      showToast('success', `📄 Sending ${files.length} PDF(s) for background parsing...`);

      // Send only the OPFS names — the bytes never cross this message.
      msg('IMPORT_LOCAL_PDF', {
        projectId: activeProjectId,
        files
      });

      // Don't setImporting(true) — the UI stays responsive
    } catch (err: any) {
      if (err?.name !== 'AbortError') showToast('error', 'PDF import failed');
    }
  };

// Removed importImageFiles due to deprecation of local image analysis to save memory footprint.

  const deleteDoc = async (id: string) => {
    // Optimistically remove from UI
    const removed = documents.find(d => d.id === id);
    setDocuments(prev => prev.filter(d => d.id !== id));
    setDocCount(prev => Math.max(0, prev - 1));

    await msg('DELETE_DOCUMENT', { docId: id });

    // Honest copy: deletion is permanent — no undo exists.
    if (removed) {
      showToast('success', t('toast.deletedPermanently', { title: removed.title.slice(0, 30) }));
    }

    loadDocuments(activeProjectId);
  };

  const toggleDoc = async (id: string, enabled: boolean) => {
    setDocuments(prev => prev.map(d => d.id === id ? { ...d, enabled } : d));
    await msg('UPDATE_DOCUMENT_SELECTION', { docId: id, enabled });
    loadDocuments(activeProjectId);
  };

  const downloadDoc = async (doc: LocalDocument) => {
    // The global doc list ships frontmatter-only (heap), so never trust the list
    // copy's body — always pull the full markdown from the store for download.
    let content = doc.content || '';
    const res = await msg('GET_DOCUMENT', { docId: doc.id });
    const fullContent = res.success ? (res.document as LocalDocument | undefined)?.content : undefined;
    if (fullContent) content = fullContent;
    if (!content) {
      showToast('error', 'Content not available for download.');
      return;
    }
    // Single-file download: inline any magpie-img:// refs as data URLs so the
    // .md is self-contained (a folder export writes real image files instead).
    if (content.includes('magpie-img://')) {
      const res = await msg('LIST_DOC_IMAGES', { docId: doc.id }).catch(() => null);
      for (const im of (((res as any)?.images || []) as Array<{ imgId: string; dataUrl: string }>)) {
        content = content.split(`magpie-img://${im.imgId}`).join(im.dataUrl);
      }
    }
    const blob = new Blob([content], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${doc.title.replace(/[/\\?%*:|"<>]/g, '-')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const login = async () => {
    // `identity` is an OPTIONAL permission (not granted on install, and reset by
    // a full reinstall). Request it from this user gesture BEFORE the worker
    // touches chrome.identity — otherwise the worker sees chrome.identity ===
    // undefined and rejects with "Google sign-in is not available." The side
    // panel is an extension page, so permissions.request works within the click.
    try {
      const has = await chrome.permissions.contains({ permissions: ['identity'] });
      if (!has) {
        const granted = await chrome.permissions.request({ permissions: ['identity'] });
        if (!granted) { showToast('error', 'Google sign-in needs the “identity” permission — it wasn’t granted.'); return; }
      }
    } catch { /* older Chrome without runtime optional perms: fall through and let the worker try */ }
    const res = await msg('GET_OAUTH_TOKEN_INTERACTIVE');
    if (res.success && res.token) {
      setAuthed(true);
      loadProfile(res.token as string);
      // "Login and it just works": pull EVERY workspace back from Drive
      // (recreating any that exist only in remote), then push anything local
      // that isn't there yet — no separate Sync click needed.
      reconcileFromDrive().then(() => syncToDrive()).catch(() => {});
    } else {
      const err = String(res.error || '');
      // A missing/placeholder oauth2.client_id surfaces as "bad client id" /
      // "OAuth2 not granted". Point the publisher at the one-time setup.
      const needsSetup = /client id|oauth2|not granted|invalid|configured/i.test(err);
      showToast('error', needsSetup
        ? 'Google sign-in isn’t configured yet — see docs/DRIVE-SETUP.md (one-time).'
        : `Sign-in failed — ${err || 'try again'}`);
    }
  };

  const logout = async () => {
    await msg('CLEAR_OAUTH_TOKEN');
    setAuthed(false);
    setProfile(null);
  };

  const syncToDrive = async () => {
    setSyncing(true);
    setSyncStatus('Uploading to Drive…');
    try {
      const res = await msg('SYNC_TO_DRIVE', { interactive: true });
      if (res.success) {
        const n = Number(res.synced) || 0;
        showToast(n > 0 ? 'success' : 'info',
          n > 0 ? `✓ Synced ${n}/${res.total} documents to Drive`
                : 'Nothing to sync — every document is already up to date in Drive.');
        loadDocuments(activeProjectId);
      } else {
        showToast('error', (res.error as string) || 'Sync failed — sign in to Google in Settings');
      }
    } catch (e: any) {
      showToast('error', e?.message || 'Sync failed');
    } finally {
      setSyncing(false);
      setSyncStatus('');
    }
  };

  const forceResync = async () => {
    setSyncing(true);
    try {
      // Clear cached folder ID so ensureFolder re-checks/creates the folder
      // (fixes the case where the cached ID points at a trashed/deleted folder)
      if (typeof chrome !== 'undefined' && chrome.storage) {
        await chrome.storage.local.remove('driveFolderId');
      }
      const resetRes = await msg('RESET_SYNC_STATUS');
      if (!resetRes.success) {
        showToast('error', (resetRes.error as string) || 'Reset failed');
        return;
      }
      // resetCount is what makes "force" meaningful: it is how many documents
      // were marked unsynced and will therefore be re-uploaded. Reporting it up
      // front is the difference between "nothing happened" and "re-uploading 55".
      const queued = Number(resetRes.resetCount) || 0;
      setSyncStatus(queued > 0 ? `Re-uploading ${queued} document${queued === 1 ? '' : 's'}…` : 'Checking Drive…');
      const res = await msg('SYNC_TO_DRIVE', { interactive: true });
      if (res.success) {
        const n = Number(res.synced) || 0;
        // "✓ Resynced 0/0" read as success while looking like nothing happened.
        showToast(n > 0 ? 'success' : 'info',
          n > 0 ? `✓ Resynced ${n}/${res.total} documents to Drive`
                : 'Nothing to sync — every document is already up to date in Drive.');
        loadDocuments(activeProjectId);
      } else {
        showToast('error', (res.error as string) || 'Sync failed');
      }
    } catch (e: any) {
      showToast('error', e?.message || 'Resync failed');
    } finally {
      setSyncing(false);
      setSyncStatus('');
    }
  };

  /**
   * Step 1 of import: read the Drive folder and show the picker.
   *
   * This used to import everything the listing returned, with no way to choose
   * — and the listing was capped at one page, so on a large folder it looked
   * like it imported at random.
   */
  const importFromDrive = async () => {
    // The handler requires a projectId (imported docs are linked to a
    // workspace). This call sent NO payload at all, so every import failed with
    // "projectId is required for importing" — the id was in scope the whole
    // time, two lines below in loadDocuments.
    if (!activeProjectId) { showToast('error', 'Select a workspace first — imported documents are linked to one.'); return; }
    setImporting(true);
    setSyncStatus('Reading your Drive folder…');
    try {
      const res = await msg('LIST_DRIVE_FILES', { projectId: activeProjectId });
      if (!res.success) {
        showToast('error', (res.error as string) || 'Could not read Drive — sign in to Google in Settings');
        return;
      }
      const files = ((res.files as DriveFile[]) || []).filter(f => /\.md$/i.test(f.name || ''));
      if (files.length === 0) {
        showToast('info', 'No Markdown files found in this workspace’s Drive folder.');
        return;
      }
      setDriveFiles(files);
    } catch (e: any) {
      showToast('error', e?.message || 'Could not read Drive.');
    } finally {
      // ALWAYS release — a throw here used to freeze the Lore status and lock Sync.
      setImporting(false);
      setSyncStatus('');
    }
  };

  // Full two-way pull: rebuild every workspace from its Drive subfolder,
  // creating any workspace that exists only in Drive. This is the "sync it all
  // back" path — used on login and from the Settings "Restore all from Drive".
  const reconcileFromDrive = async () => {
    setImporting(true);
    setSyncStatus('Restoring from Drive…');
    try {
      const res = await msg('RECONCILE_FROM_DRIVE', { interactive: true });
      if (res.success) {
        const n = Number(res.imported) || 0;
        const p = Number(res.projectsCreated) || 0;
        showToast(n > 0 ? 'success' : 'info',
          n > 0
            ? `✓ Restored ${n} document${n === 1 ? '' : 's'} from Drive${p ? ` into ${p} workspace${p === 1 ? '' : 's'}` : ''}`
            : 'Drive is already in sync with your local library.');
        if (activeProjectId) loadDocuments(activeProjectId);
      } else {
        showToast('error', (res.error as string) || 'Could not restore from Drive.');
      }
    } catch (e: any) {
      showToast('error', e?.message || 'Could not restore from Drive.');
    } finally {
      setImporting(false);
      setSyncStatus('');
    }
  };

  /** Step 2: import exactly what was ticked. */
  const runDriveImport = async (fileIds: string[]) => {
    setDriveFiles(null);
    if (!activeProjectId) return;
    setImporting(true);
    setSyncStatus(`Importing 0/${fileIds.length} from Drive…`);
    try {
      const res = await msg('IMPORT_FROM_DRIVE', { projectId: activeProjectId, fileIds });
      if (res.success) {
        const n = Number(res.imported) || 0;
        showToast(n > 0 ? 'success' : 'info',
          n > 0 ? `✓ Imported ${n} document${n === 1 ? '' : 's'} from Drive`
                : 'Nothing new to import — Drive matches your library.');
        if (n > 0) loadDocuments(activeProjectId);
      } else {
        showToast('error', (res.error as string) || 'Import failed');
      }
    } catch (e: any) {
      showToast('error', e?.message || 'Import failed');
    } finally {
      setImporting(false);
      setSyncStatus('');
    }
  };

  const saveSettings = () => {
    if (typeof chrome !== 'undefined' && chrome.storage) {
        chrome.storage.local.set({
          driveFolderName: folderName,
          customUrl,
          customKey,
          customModel,
          customModels,
          visionModel: visionModel.trim(),   // never persist a whitespace sentinel
          classificationModel: classificationModel.trim(),
          autoLinkCaptures,
          includePageContext,   // was missing — ensure full state is persisted
          syncResearchSources,
          routeChatThroughCli,
          cliCommandTemplate,
          localMcpCompanionUrl,
        }, () => {
          // Silently save settings without toast
        });
    }
  };

  // ──────── Chat ────────

  const togglePageContext = () => {
    const next = !includePageContext;
    setIncludePageContext(next);
    if (typeof chrome !== 'undefined' && chrome.storage) {
      chrome.storage.local.set({ includePageContext: next });
    }
  };

  /** Stream a slash-command turn: labeled user message + systemPromptOverride. */
  const sendCommandOverStream = (userQuery: string, label: string, systemPrompt: string) => {
    const currentChatId = activeChatId;
    const commandMsg: ChatMessage = { id: uid(), role: 'user', text: `[${label}] ${userQuery}` };
    setMessages(prev => ({
      ...prev,
      [currentChatId]: [...(prev[currentChatId] || []), commandMsg]
    }));
    setGenerating(prev => ({ ...prev, [currentChatId]: true }));
    // Previous turn's chain of thought belongs to the previous answer.
    setReasoning(prev => (prev[currentChatId] ? { ...prev, [currentChatId]: '' } : prev));
    setFollowUps(prev => (prev[currentChatId]?.length ? { ...prev, [currentChatId]: [] } : prev));
    streamingChatsRef.current.add(currentChatId);

    const port = chrome.runtime.connect({ name: CHAT_STREAM_PORT });
    chatPortRef.current = port;
    let finished = false;
    const assistantId = uid();

    const finish = () => {
      if (finished) return;
      finished = true;
      streamingChatsRef.current.delete(currentChatId);
      // ALWAYS clear the streaming flag here — a port that disconnects without
      // a DONE (MV3 worker evicted mid-answer, network drop) would otherwise
      // leave the message frozen with its blinking cursor forever. Idempotent:
      // DONE/ERROR already finalized, this is a no-op then.
      finalizeStreamingMessage(currentChatId, assistantId);
      setGenerating(prev => ({ ...prev, [currentChatId]: false }));
      setThinkingStatus(prev => ({ ...prev, [currentChatId]: '' }));
      if (chatPortRef.current === port) chatPortRef.current = null;
    };

    port.onMessage.addListener((m: ChatStreamPortMessage) => {
      if (m.type === 'STATUS') {
        setThinkingStatus(prev => ({ ...prev, [currentChatId]: m.text || '' }));
      } else if (m.type === 'RESET') {
        resetStreamingMessage(currentChatId, assistantId);
      } else if (m.type === 'REPLACE') {
        setThinkingStatus(prev => prev[currentChatId] ? { ...prev, [currentChatId]: '' } : prev);
        replaceStreamingMessage(currentChatId, assistantId, (m.text as string) || '');
      } else if (m.type === 'FOLLOWUPS') {
        setFollowUps(prev => ({ ...prev, [currentChatId]: (m.items as string[]) || [] }));
      } else if (m.type === 'REASONING') {
        setReasoning(prev => ({ ...prev, [currentChatId]: (prev[currentChatId] || '') + (m.text || '') }));
      } else if (m.type === 'DELTA') {
        setThinkingStatus(prev => prev[currentChatId] ? { ...prev, [currentChatId]: '' } : prev);
        pushDelta(currentChatId, assistantId, m.text);
      } else if (m.type === 'DONE' || m.type === 'ERROR') {
        finalizeStreamingMessage(currentChatId, assistantId);
        if (m.type === 'ERROR') {
          const rawErr = (m.error as string) || 'Error — check Settings.';
          setMessages(prev => ({
            ...prev,
            [currentChatId]: [...(prev[currentChatId] || []), {
              id: uid(),
              role: 'system' as const,
              text: rawErr,
              error: rawErr,
            }]
          }));
        }
        finish();
        port.disconnect();
      }
    });
    port.onDisconnect.addListener(finish);

    port.postMessage({
      type: 'START',
      chatId: currentChatId,
      projectId: activeProjectId,
      prompt: `[${label}] ${userQuery}`,
      systemPromptOverride: systemPrompt,
      includePageContext,
    });
  };

  const send = async () => {
    // Reads from inputRef to always get the latest value (avoids stale-closure
    // issues when the slash palette sets input just before dispatching).
    const text = inputRef.current.trim();
    // Research running does NOT block chat — only an in-flight generation in
    // THIS chat does. Other chats (and this one) stay usable during research.
    if (!text || generating[activeChatId]) return;

    // ── Pending research plan: chat input drives the plan ──
    const draftPlanMsg = findDraftPlan(activeChatId);
    if (draftPlanMsg?.plan && !text.startsWith('/')) {
      const plan = draftPlanMsg.plan;
      if (plan.status === 'loading' || plan.status === 'refining') {
        showToast('error', 'Plan is still updating — one moment');
        return;
      }
      setInput('');
      if (/^(start|go|run|yes|confirm|start research|looks good|lgtm)[.!]?$/i.test(text)) {
        await executeDeepResearch(draftPlanMsg.id, plan);
      } else {
        await refineResearchPlan(draftPlanMsg, text);
      }
      return;
    }

    // ── Bare arg-required commands ──
    // "/research" typed alone matched no startsWith('/research ') branch and
    // fell through as a LITERAL chat turn containing the command string.
    const bareArg = text.match(/^\/(page|recall|follow|research|deepresearch|academic)\s*$/i);
    if (bareArg) {
      const usage: Record<string, string> = {
        page: '/page <question>', recall: '/recall <topic>', follow: '/follow <url>',
        research: '/research <topic>', deepresearch: '/deepresearch <topic>', academic: '/academic <topic>',
      };
      showToast('error', t('commands.usageHint', { usage: usage[bareArg[1].toLowerCase()] }));
      return;
    }

    // /page <question> — one-shot: include the current page for this message
    // only, regardless of the toggle
    let messageText = text;
    let forcePageContext = false;
    if (text.toLowerCase().startsWith('/recall ')) {
      const topic = text.slice('/recall '.length).trim();
      if (!topic) { showToast('error', 'Please provide a topic after /recall'); return; }
      setInput('');
      // PROGRESS INDICATION: this search embeds the query (cold start can take
      // a minute while the model downloads) — a silent await read as a dead
      // command. Echo the command + show a live pending row, then replace it
      // in place with the result.
      const pendingId = uid();
      setMessages(prev => ({
        ...prev,
        [activeChatId]: [...(prev[activeChatId] || []),
          { id: uid(), role: 'user' as const, text },
          { id: pendingId, role: 'system' as const, text: `Searching your Global Lore for "${topic}"…`, streaming: true },
        ]
      }));
      const res = await msg('RECALL_DOCS', { query: topic, projectId: activeProjectId });
      const linked = (res.linked as Array<{ id: string; title: string; snippet: string }>) || [];
      const body = res.success === false
        ? `Recall failed${res.error ? `: ${res.error}` : ''}.`
        : linked.length === 0
          ? `No relevant documents found in your Global Lore for "${topic}".`
          : `Pulled ${linked.length} document${linked.length === 1 ? '' : 's'} into this workspace — now available for chat:\n\n${linked.map(d => `- **${d.title}**${d.snippet ? `\n  …${d.snippet}…` : ''}`).join('\n')}`;
      updateMessage(activeChatId, pendingId, m => ({ ...m, text: body, streaming: false }));
      if (linked.length > 0) loadDocuments(activeProjectId);
      return;
    }

    if (text.toLowerCase() === '/clear') {
      setInput('');
      clearChat();
      return;
    }

    // /follow <url> — preview a link inside the panel (capture optional)
    if (text.toLowerCase().startsWith('/follow ')) {
      let url = text.slice('/follow '.length).trim();
      if (!url) { showToast('error', 'Please provide a URL after /follow'); return; }
      if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
      setInput('');
      openLinkPreview(url);
      return;
    }

    if (text.toLowerCase().startsWith('/page ')) {
      messageText = text.slice('/page '.length).trim();
      if (!messageText) {
        showToast('error', 'Please provide a question after /page');
        return;
      }
      forcePageContext = true;
    }

    if (text.toLowerCase().startsWith('/deepresearch ')) {
      const topic = text.slice('/deepresearch '.length).trim();
      if (!topic) {
        showToast('error', 'Please provide a topic after /deepresearch');
        return;
      }
      setInput('');
      await startDeepResearchCommand(topic, 'deep');
      return;
    }

    // /academic — the deep pipeline over a papers-only corpus (no web/news)
    if (text.toLowerCase().startsWith('/academic ')) {
      const topic = text.slice('/academic '.length).trim();
      if (!topic) {
        showToast('error', 'Please provide a topic after /academic');
        return;
      }
      setInput('');
      await startDeepResearchCommand(topic, 'deep', 'academic');
      return;
    }

    if (text.toLowerCase().startsWith('/research ')) {
      const topic = text.slice(10).trim();
      if (!topic) {
        showToast('error', 'Please provide a topic after /research');
        return;
      }
      setInput('');
      await startDeepResearchCommand(topic, 'quick');
      return;
    }

    // /create-skill [focus] — distill the workspace's research into a
    // reusable custom slash command (saved to Settings → Custom Commands)
    // /flashcard — build a study deck from the workspace's research and open the
    // full-panel player. The message keeps the deck so it can be reopened later.
    if (text.toLowerCase() === '/flashcard' || text.toLowerCase().startsWith('/flashcard ')) {
      const topic = text.slice('/flashcard'.length).trim();
      setInput('');
      const currentChatId = activeChatId;
      const ts = new Date().toISOString();
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'user', text }]
      }));
      void persistMsg(currentChatId, { role: 'user', text }, ts);
      setGenerating(prev => ({ ...prev, [currentChatId]: true }));
      const res = await msg('FLASHCARDS', { projectId: activeProjectId, chatId: currentChatId, topic, includePageContext });
      setGenerating(prev => ({ ...prev, [currentChatId]: false }));
      const deckCards = res.cards as Flashcard[] | undefined;
      if (res.success !== false && Array.isArray(deckCards) && deckCards.length) {
        const deckTitle = String(res.title || 'Study deck');
        const dtext = `**${deckTitle}** — ${deckCards.length} cards, built from this workspace's research and saved to Lore. Tap **Study deck** to play; reopen it any time.`;
        setMessages(prev => ({
          ...prev,
          [currentChatId]: [...(prev[currentChatId] || []), {
            id: uid(), role: 'assistant' as const, text: dtext, deck: deckCards, deckTitle,
          }]
        }));
        void persistMsg(currentChatId, { role: 'assistant', text: dtext, deck: deckCards, deckTitle }, new Date(Date.now() + 1).toISOString());
        setActiveDeck({ title: deckTitle, cards: deckCards });
        setView('flashcards');
        if (res.docId) loadDocuments(activeProjectId);
      } else {
        const etext = `Couldn't build a deck: ${res.error || 'unknown error'}`;
        setMessages(prev => ({
          ...prev,
          [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'assistant', text: etext }]
        }));
        void persistMsg(currentChatId, { role: 'assistant', text: etext }, new Date(Date.now() + 1).toISOString());
      }
      return;
    }

    // /teach — mission on first use, then a saved lesson each time. The lesson
    // is saved to Lore AND previewed in chat so the learner reads it immediately.
    if (text.toLowerCase() === '/teach' || text.toLowerCase().startsWith('/teach ')) {
      const topic = text.slice('/teach'.length).trim();
      setInput('');
      const currentChatId = activeChatId;
      const ts = new Date().toISOString();
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'user', text }]
      }));
      void persistMsg(currentChatId, { role: 'user', text }, ts);
      setGenerating(prev => ({ ...prev, [currentChatId]: true }));
      const res = await msg('TEACH', { projectId: activeProjectId, chatId: currentChatId, topic, includePageContext });
      setGenerating(prev => ({ ...prev, [currentChatId]: false }));
      let body: string;
      let quiz: any;
      let actions: { label: string; command: string }[] | undefined;
      if (res.reset) {
        body = `**Course reset.** Cleared the mission${res.deleted ? ` and removed ${res.deleted} lesson/plan doc(s)` : ''}. Run \`/teach\` again and I'll build a fresh course from this workspace's research.`;
        actions = [{ label: 'Start course', command: '/teach' }];
      } else if (res.courseComplete) {
        body = String(res.body || 'Course complete.');
        actions = [{ label: '↻ Restart course', command: '/teach reset' }];
      } else if (res.success !== false && res.title) {
        const header = res.missionCreated
          ? `**Course started.** I've set this workspace's mission to:\n\n> ${res.mission}\n\nNot your goal? Tap **Reset course** to rebuild it from your research.\n\n---\n\n`
          : '';
        // First time a syllabus is built from the research: show the course plan.
        const plan = Array.isArray(res.syllabus) && res.syllabus.length
          ? `**Course plan** (built from this workspace's research):\n\n${res.syllabus.map((s: any) => `${s.n}. **${s.title}** — ${s.covers || s.goal}`).join('\n')}\n\n---\n\n`
          : '';
        body = `${header}${plan}## Lesson ${res.lessonNumber}: ${res.title}\n\n${res.body}\n\n---\n*Saved to Lore. Use the buttons below to continue or start over.*`;
        quiz = Array.isArray(res.quiz) && res.quiz.length ? res.quiz : undefined;
        actions = [
          { label: 'Continue → next lesson', command: '/teach' },
          { label: 'Reset course', command: '/teach reset' },
        ];
      } else {
        body = `Couldn't build the lesson: ${res.error || 'unknown error'}`;
      }
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'assistant', text: body, ...(quiz ? { quiz } : {}), ...(actions ? { actions } : {}) }]
      }));
      void persistMsg(currentChatId, { role: 'assistant', text: body, quiz, actions }, new Date(Date.now() + 1).toISOString());
      if (res.success !== false && res.title) loadDocuments(activeProjectId);
      return;
    }

    if (text.toLowerCase() === '/create-skill' || text.toLowerCase().startsWith('/create-skill ')) {
      const instruction = text.slice('/create-skill'.length).trim();
      setInput('');
      const currentChatId = activeChatId;
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'user', text }]
      }));
      setGenerating(prev => ({ ...prev, [currentChatId]: true }));
      const res = await msg('CREATE_SKILL', { projectId: activeProjectId, chatId: currentChatId, instruction });
      setGenerating(prev => ({ ...prev, [currentChatId]: false }));
      const body = res.success !== false && res.cmd
        ? `**Skill created: \`${res.cmd}\`**\n\n${res.desc}\n\nUse it right away — type \`${res.cmd} <your question>\` in any chat. It's saved under Config → Custom Commands (edit or delete there), and a copy lives in Lore as **Skill: ${res.cmd}**.\n\n<details><summary>What the skill knows</summary>\n\n${res.systemPrompt}\n\n</details>`
        : `Skill creation failed: ${res.error || 'unknown error'}`;
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'system', text: body }]
      }));
      if (res.success !== false && res.cmd) loadDocuments(activeProjectId);
      return;
    }

    // /analyze works with or without an argument — it targets the whole workspace
    if (text.toLowerCase() === '/analyze' || text.toLowerCase().startsWith('/analyze ')) {
      const focus = text.slice('/analyze'.length).trim();
      setInput('');
      sendCommandOverStream(
        focus || 'Analyze the source documents in this workspace.',
        '📊 Workspace Analysis',
        'You are a research librarian analyzing a document collection. Using the provided sources, produce: ## Collection Overview (how many distinct sources/topics are represented), ## Topic Clusters (group the material into themes), ## Key Findings Per Cluster, ## Gaps & Unanswered Questions (what is missing or thin). Cite sources.'
      );
      return;
    }

    // ── Specialized slash commands ──
    // These inject a system prompt prefix to change how the AI responds


    // Check for /help command
    if (text.toLowerCase() === '/help') {
      setInput('');
      const helpText = buildHelpText(customCommands);
      setMessages(prev => ({
        ...prev,
        [activeChatId]: [...(prev[activeChatId] || []), {
          id: uid(),
          role: 'system' as const,
          text: helpText
        }]
      }));
      return;
    }

    // Prompt-style slash commands come from the shared registry
    const matched = findPromptCommand(text, customCommands);
    if (matched) {
      if (!matched.query) {
        const history = messages[activeChatId] || [];
        if (history.length > 0) {
          setInput('');
          sendCommandOverStream('the above conversation', matched.command.label!, matched.command.systemPrompt!);
          return;
        }
        showToast('error', `Please provide a query after ${matched.command.cmd}`);
        return;
      }
      setInput('');
      sendCommandOverStream(matched.query, matched.command.label!, matched.command.systemPrompt!);
      return;
    }

    const currentChatId = activeChatId;
    const currentProjectId = activeProjectId;
    setInput('');

    // Consume the pending image + image-output preference for THIS send (queued
    // or not) so an attachment isn't dropped when the send is deferred behind a
    // research run.
    const imageDataUrl = pendingImageRef.current || undefined;
    const allowImageOutput = imageOutputRef.current;
    if (imageDataUrl) setPendingImage(null);

    // Real queue: while research runs on this project, a chat question waits
    // behind it instead of racing it. Show the message now with a "Queued"
    // badge; drainQueue runs it (and any others, in order) once research ends.
    if (researching[currentProjectId]) {
      const queuedId = uid();
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), {
          id: queuedId, role: 'user' as const,
          text: forcePageContext ? `[📄 Current Page] ${messageText}` : messageText,
          queued: true,
          ...(imageDataUrl ? { images: [imageDataUrl] } : {}),
        }]
      }));
      (queuedRef.current[currentChatId] ||= []).push({ id: queuedId, text: messageText, forcePageContext, projectId: currentProjectId, imageDataUrl, allowImageOutput });
      return;
    }

    maybeAutoNameProject(messageText).catch(() => {});
    await runChatStream(currentChatId, currentProjectId, messageText, forcePageContext, undefined, { imageDataUrl, allowImageOutput });
  };

  /**
   * Re-run a turn after discarding the transcript from `fromId` onward.
   *
   * Regenerate and edit-and-re-run are the same operation: truncate, then ask
   * again. Deliberately reuses runChatStream rather than adding a second
   * streaming path — the service worker re-saves the user turn and the new
   * answer exactly as it does for a freshly typed message.
   */
  const rerunFrom = async (fromId: string, questionText: string) => {
    if (!activeChatId || !activeProjectId || generating[activeChatId]) return;
    const chatId = activeChatId;
    const projectId = activeProjectId;

    const res = await msg('TRUNCATE_CHAT_FROM', { chatId, messageId: fromId });
    if (res?.found === false) {
      // The transcript on screen and the stored one disagree — re-running now
      // would append to history the user thinks they just discarded.
      showToast('error', 'That message is no longer in the saved history — reopen the chat and try again.');
      return;
    }

    setMessages(prev => {
      const list = prev[chatId] || [];
      const idx = list.findIndex(m => m.id === fromId);
      return idx === -1 ? prev : { ...prev, [chatId]: list.slice(0, idx) };
    });

    await runChatStream(chatId, projectId, questionText, false);
  };

  /** Ask the same question again, discarding only this answer. */
  const regenerateAnswer = async (assistantId: string) => {
    const list = messages[activeChatId] || [];
    const idx = list.findIndex(m => m.id === assistantId);
    if (idx === -1) return;
    // Walk back to the question this answer belongs to; the turn is re-sent
    // from there so the worker sees the same shape as the original run.
    let q = idx - 1;
    while (q >= 0 && list[q].role !== 'user') q--;
    if (q < 0) { showToast('error', 'No question found to regenerate from.'); return; }
    await rerunFrom(list[q].id, list[q].text);
  };

  /** Replace an earlier question and re-run from it. Everything after is lost. */
  const editAndRerun = async (userMsgId: string, newText: string) => {
    const text = newText.trim();
    if (!text) return;
    await rerunFrom(userMsgId, text);
  };

  /**
   * Retry the last question — the recovery action on a failed turn. Finds the
   * most recent user message and re-runs from it, which drops the failure
   * marker along with everything after it.
   */
  const retryLast = async () => {
    const list = messages[activeChatId] || [];
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].role === 'user') { await rerunFrom(list[i].id, list[i].text); return; }
    }
    showToast('error', 'Nothing to retry yet.');
  };

  /**
   * Stream one chat turn over a long-lived port. Resolves when the stream
   * finishes (DONE/ERROR/disconnect). `existingUserMsgId` is set when the user
   * bubble already exists (a queued message being drained) — we just clear its
   * "queued" badge instead of adding a new bubble.
   */
  const runChatStream = (
    currentChatId: string, currentProjectId: string, messageText: string,
    forcePageContext: boolean, existingUserMsgId?: string,
    opts?: { imageDataUrl?: string; allowImageOutput?: boolean }
  ): Promise<void> => new Promise<void>((resolve) => {
    const assistantId = uid();
    const imageDataUrl = opts?.imageDataUrl;
    const allowImageOutput = opts?.allowImageOutput;

    if (existingUserMsgId) {
      setMessages(prev => {
        const list = prev[currentChatId] || [];
        const idx = list.findIndex(x => x.id === existingUserMsgId);
        if (idx === -1) return prev;
        const copy = [...list];
        copy[idx] = { ...copy[idx], queued: false };
        return { ...prev, [currentChatId]: copy };
      });
    } else {
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), {
          id: uid(), role: 'user' as const,
          text: forcePageContext ? `[📄 Current Page] ${messageText}` : messageText,
          ...(imageDataUrl ? { images: [imageDataUrl] } : {}),
        }]
      }));
    }
    setGenerating(prev => ({ ...prev, [currentChatId]: true }));
    // Previous turn's chain of thought belongs to the previous answer.
    setReasoning(prev => (prev[currentChatId] ? { ...prev, [currentChatId]: '' } : prev));
    setFollowUps(prev => (prev[currentChatId]?.length ? { ...prev, [currentChatId]: [] } : prev));
    streamingChatsRef.current.add(currentChatId);

    if (typeof chrome === 'undefined' || !chrome.runtime?.connect) {
      setGenerating(prev => ({ ...prev, [currentChatId]: false }));
      streamingChatsRef.current.delete(currentChatId);
      resolve();
      return;
    }

    const port = chrome.runtime.connect({ name: CHAT_STREAM_PORT });
    chatPortRef.current = port;
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      streamingChatsRef.current.delete(currentChatId);
      // A disconnect without DONE must still clear the streaming flag or the
      // blinking cursor sticks forever.
      finalizeStreamingMessage(currentChatId, assistantId);
      setGenerating(prev => ({ ...prev, [currentChatId]: false }));
      setThinkingStatus(prev => ({ ...prev, [currentChatId]: '' }));
      if (chatPortRef.current === port) chatPortRef.current = null;
      resolve();
    };

    port.onMessage.addListener((m: ChatStreamPortMessage) => {
      if (m?.type === 'STATUS') {
        setThinkingStatus(prev => ({ ...prev, [currentChatId]: m.text || '' }));
      } else if (m?.type === 'RESET') {
        // Worker is replacing the answer (refusal → web-sourced answer).
        resetStreamingMessage(currentChatId, assistantId);
      } else if (m?.type === 'REPLACE') {
        setThinkingStatus(prev => prev[currentChatId] ? { ...prev, [currentChatId]: '' } : prev);
        replaceStreamingMessage(currentChatId, assistantId, (m.text as string) || '');
      } else if (m?.type === 'FOLLOWUPS') {
        setFollowUps(prev => ({ ...prev, [currentChatId]: (m.items as string[]) || [] }));
      } else if (m?.type === 'SOURCES') {
        setMessages(prev => {
          const list = prev[currentChatId] || [];
          const idx = list.findIndex(x => x.id === assistantId);
          if (idx === -1) return prev;
          const copy = [...list];
          copy[idx] = { ...copy[idx], sources: m.sources };
          return { ...prev, [currentChatId]: copy };
        });
      } else if (m?.type === 'REASONING') {
        setReasoning(prev => ({ ...prev, [currentChatId]: (prev[currentChatId] || '') + (m.text || '') }));
      } else if (m?.type === 'DELTA') {
        setThinkingStatus(prev => prev[currentChatId] ? { ...prev, [currentChatId]: '' } : prev);
        pushDelta(currentChatId, assistantId, m.text);
      } else if (m?.type === 'DONE') {
        // Generated images arrive whole at the end (non-streaming path) —
        // attach them to the finalized assistant message so the local panel
        // shows them without waiting for a history reload.
        const imgs = Array.isArray(m.images) ? (m.images as string[]) : [];
        if (imgs.length) {
          setMessages(prev => {
            const list = prev[currentChatId] || [];
            const idx = list.findIndex(x => x.id === assistantId);
            if (idx === -1) return prev;
            const copy = [...list];
            copy[idx] = { ...copy[idx], images: imgs };
            return { ...prev, [currentChatId]: copy };
          });
        }
        finalizeStreamingMessage(currentChatId, assistantId);
        finish();
        port.disconnect();
      } else if (m?.type === 'ERROR') {
        finalizeStreamingMessage(currentChatId, assistantId);
        const rawErr = (m.error as string) || 'Error — check Settings.';
        setMessages(prev => ({
          ...prev,
          [currentChatId]: [...(prev[currentChatId] || []), {
            // `error` carries the raw string; ChatView runs it through
            // diagnoseError to show a recovery block with the right button.
            id: uid(), role: 'system' as const, text: rawErr, error: rawErr,
          }]
        }));
        finish();
        port.disconnect();
      }
    });

    port.onDisconnect.addListener(finish);

    port.postMessage({
      type: 'START',
      prompt: messageText,
      chatId: currentChatId,
      projectId: currentProjectId,
      includePageContext: includePageContext || forcePageContext,
      sourceMode,
      ...(imageDataUrl ? { imageDataUrl } : {}),
      ...(allowImageOutput ? { allowImageOutput: true } : {}),
    });
  });

  /** Run every message queued behind a finished research run, in order. */
  const drainQueue = async (projectId: string) => {
    for (const chatId of Object.keys(queuedRef.current)) {
      const items = queuedRef.current[chatId] || [];
      const mine = items.filter(it => it.projectId === projectId);
      if (mine.length === 0) continue;
      queuedRef.current[chatId] = items.filter(it => it.projectId !== projectId);
      for (const it of mine) {
        // Sequential — each waits for the prior stream to finish (and the
        // offscreen mutex keeps embeds from colliding regardless).
        await runChatStream(chatId, projectId, it.text, it.forcePageContext, it.id,
          { imageDataUrl: it.imageDataUrl, allowImageOutput: it.allowImageOutput }).catch(() => {});
      }
    }
  };
  // Latest drainQueue for the once-registered DONE listener to call.
  drainQueueRef.current = drainQueue;

  /**
   * Pull a still-queued message back out — remove it from the queue and the
   * transcript, and drop its text back into the input so the user can edit or
   * discard it. The only escape from a queue that otherwise runs on its own
   * when research finishes.
   */
  const unqueueMessage = (msgId: string) => {
    const chatId = activeChatId;
    const item = (queuedRef.current[chatId] || []).find(it => it.id === msgId);
    queuedRef.current[chatId] = (queuedRef.current[chatId] || []).filter(it => it.id !== msgId);
    setMessages(prev => ({
      ...prev,
      [chatId]: (prev[chatId] || []).filter(m => m.id !== msgId),
    }));
    if (item) {
      setInput(item.text);
      if (item.imageDataUrl) setPendingImage(item.imageDataUrl);
    }
  };

  // Run a slash command as if the user typed it — for in-message action buttons
  // ("Continue → next lesson", "Reset course"). send() reads inputRef.current.
  const runCommand = (cmd: string) => {
    if (generating[activeChatId]) return;
    inputRef.current = cmd;
    setInput(cmd);
    void send();
  };

  // Persist a client-built message (/teach lesson, /flashcard deck) so it survives
  // a chat switch or reload — these bypass the streaming path that normally saves.
  const persistMsg = (chatId: string, m: Partial<ChatMessage> & { role: 'user' | 'assistant' | 'system'; text: string }, ts?: string) =>
    msg('SAVE_CHAT_MESSAGE', {
      message: {
        chatId, role: m.role, text: m.text, timestamp: ts || new Date().toISOString(),
        ...(m.quiz ? { quiz: m.quiz } : {}),
        ...(m.deck ? { deck: m.deck } : {}),
        ...(m.deckTitle ? { deckTitle: m.deckTitle } : {}),
        ...(m.actions ? { actions: m.actions } : {}),
      },
    }).catch(() => {});

  /**
   * "Cancel & edit" on the message being answered: an UNDO of the send. Stop the
   * in-flight reply, remove the user message (and its partial answer) from both
   * the transcript and saved history, and drop its text + image back into the
   * input — as if it was never sent. Distinct from Edit&re-run, which keeps the
   * message and re-asks; this takes it back.
   */
  const cancelAndEdit = async (msgId: string) => {
    const chatId = activeChatId;
    if (!chatId) return;
    const list = messages[chatId] || [];
    const target = list.find(m => m.id === msgId);
    if (!target) return;

    // Stop the worker first so it can't persist a trailing message after the
    // truncate below (cancelTask awaits the CANCEL_TASK ack).
    await cancelTask();

    // Remove the message + everything after it from saved history, then mirror
    // that in the transcript on screen.
    await msg('TRUNCATE_CHAT_FROM', { chatId, messageId: msgId });
    setMessages(prev => {
      const l = prev[chatId] || [];
      const idx = l.findIndex(m => m.id === msgId);
      return idx === -1 ? prev : { ...prev, [chatId]: l.slice(0, idx) };
    });

    // Restore it to the composer (strip the page-context prefix a forced-context
    // turn is stored with) so the user can edit or discard it.
    setInput(target.text.replace(/^\[📄 Current Page\]\s*/, ''));
    if (target.images?.[0]) setPendingImage(target.images[0]);
  };

  const clearChat = async () => {
    if (!activeChatId) return;
    await msg('CLEAR_CHAT_HISTORY', { chatId: activeChatId });
    // Empty the array so ChatView shows its onboarding card; also clear stale
    // follow-up chips and reasoning traces from the cleared conversation.
    setMessages(prev => ({ ...prev, [activeChatId]: [] }));
    setFollowUps(prev => (prev[activeChatId]?.length ? { ...prev, [activeChatId]: [] } : prev));
    setReasoning(prev => (prev[activeChatId] ? { ...prev, [activeChatId]: '' } : prev));
    showToast('success', 'Chat cleared');
  };

  /**
   * /research and /deepresearch: post the command + a live plan card into the
   * chat. The user refines the plan by talking to it (normal input while a
   * draft is pending), then starts it from the card.
   */
  const startDeepResearchCommand = async (topic: string, mode: 'quick' | 'deep' = 'quick', sourceMode: 'auto' | 'academic' = 'auto') => {
    if (!activeProjectId || !activeChatId) return;
    const currentChatId = activeChatId;
    const planMsgId = `plan-${Date.now()}`;
    const cmd = sourceMode === 'academic' ? '/academic' : mode === 'deep' ? '/deepresearch' : '/research';

    setMessages(prev => ({
      ...prev,
      [currentChatId]: [...(prev[currentChatId] || []),
        { id: uid(), role: 'user', text: `${cmd} ${topic}` },
        {
          id: planMsgId, role: 'assistant', text: '',
          plan: { topic, effectiveTopic: topic, subQuestions: [], mode, sourceMode, status: 'loading' }
        }
      ]
    }));

    try {
      const preview = await msg('PREVIEW_DEEP_RESEARCH', {
        projectId: activeProjectId, chatId: currentChatId, topic, mode, sourceMode
      });
      updateMessage(currentChatId, planMsgId, m => ({
        ...m,
        plan: {
          ...m.plan!,
          effectiveTopic: (preview.effectiveTopic as string) || topic,
          subQuestions: (preview.subQuestions as string[]) || [],
          stages: (preview.stages as number) || undefined,
          estMinutes: (preview.estMinutes as number) || undefined,
          status: 'draft'
        }
      }));
    } catch {
      // Preview failed — show the raw topic, still startable
      updateMessage(currentChatId, planMsgId, m => ({ ...m, plan: { ...m.plan!, status: 'draft' } }));
    }
  };

  /** Find the pending (draft/refining) plan card in a chat, newest first. */
  const findDraftPlan = (chatId: string): ChatMessage | undefined =>
    [...(messages[chatId] || [])].reverse().find(m => m.plan && (m.plan.status === 'draft' || m.plan.status === 'refining' || m.plan.status === 'loading'));

  /** Chat-driven plan refinement: user feedback → revised topic + questions. */
  const refineResearchPlan = async (planMsg: ChatMessage, feedback: string) => {
    const currentChatId = activeChatId;
    const plan = planMsg.plan!;
    setMessages(prev => ({
      ...prev,
      [currentChatId]: [...(prev[currentChatId] || []), { id: uid(), role: 'user', text: feedback }]
    }));
    updateMessage(currentChatId, planMsg.id, m => ({ ...m, plan: { ...m.plan!, status: 'refining' } }));

    const res = await msg('REFINE_RESEARCH_PLAN', {
      effectiveTopic: plan.effectiveTopic,
      subQuestions: plan.subQuestions,
      feedback
    });

    if (res.success !== false && res.effectiveTopic) {
      updateMessage(currentChatId, planMsg.id, m => ({
        ...m,
        plan: {
          ...m.plan!,
          effectiveTopic: res.effectiveTopic as string,
          subQuestions: (res.subQuestions as string[]) || m.plan!.subQuestions,
          status: 'draft'
        }
      }));
    } else {
      updateMessage(currentChatId, planMsg.id, m => ({ ...m, plan: { ...m.plan!, status: 'draft' } }));
      setMessages(prev => ({
        ...prev,
        [currentChatId]: [...(prev[currentChatId] || []), {
          id: uid(), role: 'system',
          text: `Couldn't apply that change (${res.error || 'no revision returned'}). The plan is unchanged — try rephrasing, or press Start.`
        }]
      }));
    }
  };

  const cancelResearchPlan = (planMsgId: string) => {
    updateMessage(activeChatId, planMsgId, m => ({ ...m, plan: { ...m.plan!, status: 'cancelled' } }));
  };

  const executeDeepResearch = async (planMsgId: string, plan: ResearchPlan) => {
    if (!activeProjectId || !activeChatId) return;

    updateMessage(activeChatId, planMsgId, m => ({ ...m, plan: { ...m.plan!, status: 'started' } }));
    researchStartedAtRef.current[activeProjectId] = Date.now();
    setResearching(prev => ({ ...prev, [activeProjectId]: true }));
    setResearchLogs(prev => ({ ...prev, [activeProjectId]: [] }));
    maybeAutoNameProject(plan.effectiveTopic).catch(() => {});

    // Fire-and-forget: Chrome drops sendResponse after ~5 min, which
    // would make msg() resolve with "No response" and show a false
    // "Research failed" error. Instead, we don't await the result at all.
    // Completion/failure is handled by the DEEP_RESEARCH_DONE broadcast.
    msg('START_DEEP_RESEARCH', {
      projectId: activeProjectId,
      chatId: activeChatId,
      topic: plan.effectiveTopic,
      preResolved: true,   // the plan card IS the confirmed topic — don't re-resolve
      mode: plan.mode,
      sourceMode: plan.sourceMode ?? 'auto'
    }).catch(() => {});
    // All state updates happen in the DEEP_RESEARCH_DONE and DEEP_RESEARCH_LOG handlers
  };

  const cancelTask = async () => {
    if (generating[activeChatId]) {
      // Disconnecting the stream port aborts generation in the worker
      chatPortRef.current?.disconnect();
      chatPortRef.current = null;
      await msg('CANCEL_TASK', { chatId: activeChatId });
      setGenerating(prev => ({ ...prev, [activeChatId]: false }));
    }
    if (researching[activeProjectId]) {
      await msg('CANCEL_TASK', { projectId: activeProjectId });
      setResearching(prev => ({ ...prev, [activeProjectId]: false }));
    }
  };

  // Stable model-picker props matter during streaming: App renders on every
  // animation-frame-batched delta. Inline arrays/callbacks made ChatView's
  // model-refresh effect see a "new" callback each time and could turn one
  // chat answer into a burst of /models requests + storage writes.
  const modelEntries = useMemo(() => {
    const copilotEntries = copilotModels.map(model => ({
      provider: 'copilot' as const,
      group: 'GitHub Copilot',
      model,
    }));
    const byokEntries = byokModels.map(model => ({
      provider: 'byok' as const,
      group: `${byokHostLabel(byokUrl)} · your API key`,
      model,
    }));
    const entries = activeProvider === 'copilot'
      ? [...copilotEntries, ...byokEntries]
      : [...byokEntries, ...copilotEntries];

    if (entries.length > 0) return entries;
    return customModels.map(model => ({
      provider: activeProvider,
      group: activeProvider === 'copilot' ? 'GitHub Copilot' : byokHostLabel(customUrl),
      model,
    }));
  }, [activeProvider, byokModels, byokUrl, copilotModels, customModels, customUrl]);

  const refreshChatModels = useCallback(async () => {
    if (activeProvider === 'copilot') {
      const res = await msg('COPILOT_FETCH_MODELS');
      if (!res.success) return;
      const models = res.models as string[];
      setCopilotModels(current => sameStrings(current, models) ? current : models);
      setCustomModels(current => sameStrings(current, models) ? current : models);
      const apiBase = (res.apiBase as string) || '';
      if (apiBase) setCopilotApiBase(current => current === apiBase ? current : apiBase);
      await chrome.storage.local.set({ copilotModels: models, copilotApiBase: apiBase });
      return;
    }

    if (!customUrl) return;
    const res = await msg('FETCH_CUSTOM_MODELS', { url: customUrl, apiKey: customKey });
    if (!res.success) return;
    const models = res.models as string[];
    setCustomModels(current => sameStrings(current, models) ? current : models);
    if (customKey !== '__copilot_sso__') {
      setByokModels(current => sameStrings(current, models) ? current : models);
      setByokUrl(current => current === customUrl ? current : customUrl);
      setByokKey(current => current === customKey ? current : customKey);
      await chrome.storage.local.set({ byokModels: models, byokUrl: customUrl, byokKey: customKey });
    }
  }, [activeProvider, customKey, customUrl]);

  // ══════════════════════════════════════════════
  // Render
  // ══════════════════════════════════════════════
  return (
    <div className="h-screen w-full flex flex-col bg-transparent text-foreground overflow-hidden">
      
      {/* ── Functional Header (Workspace Navigation) ── */}
      <Header
        view={view}
        editingProjectId={editingProjectId}
        activeProjectId={activeProjectId}
        projects={projects}
        confirmDeleteProjectId={confirmDeleteProjectId}
        setEditingProjectId={setEditingProjectId}
        setActiveProjectId={setActiveProjectId}
        handleProjectRenameSubmit={handleProjectRenameSubmit}
        createNewProject={createNewProject}
        deleteProject={deleteProject}
      />

      {/* ── Main Content Area ── */}
      <main className="flex-1 flex flex-col overflow-hidden relative bg-transparent">
        {toast && (
          <div
            role="status"
            aria-live="polite"
            className={`absolute top-3 left-1/2 -translate-x-1/2 z-50 w-max max-w-[calc(100%-1.5rem)] flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg animate-in slide-in-from-top-2 motion-reduce:animate-none shadow-card ${
            toast.type === 'error' ? 'bg-destructive text-destructive-foreground'
              : toast.type === 'info' ? 'ink-panel'
              : 'bg-primary text-primary-foreground'
          }`}>
            <span className="leading-snug">{toast.text}</span>
            <button
              type="button"
              aria-label="Dismiss notification"
              className="shrink-0 opacity-75 hover:opacity-100 rounded p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current); setToast(null); }}
            >✕</button>
          </div>
        )}

        {/* Tab Context for Sources View */}
        {view === 'lore' && tabInfo && (
          <div className="flex items-center gap-3 p-3 border-b border-border bg-muted/40 shrink-0">
            {tabInfo.favIconUrl ? (
              <img src={tabInfo.favIconUrl} className="w-4 h-4 object-contain grayscale opacity-80" alt="" />
            ) : (
              <div className="w-4 h-4 flex items-center justify-center text-muted-foreground">
                <FileText size={14} />
              </div>
            )}
            <div className="text-sm truncate font-medium flex-1 text-foreground">{tabInfo.title}</div>
            <Button size="sm" onClick={capture} disabled={capturing} variant="default" className="shrink-0 h-8 text-xs rounded-lg font-semibold">
              {capturing ? t('lore.capturing') : t('lore.capture')}
            </Button>
          </div>
        )}

        {/* No gutter: a side panel is a WALL of the browser, not a card floating
            inside one. Each view owns its own padding, so content runs to the
            panel edge and the vertical rules line up with the window edge. */}
        <div className="flex-1 overflow-hidden flex flex-col relative">
          <div className={`flex-1 min-h-0 flex-col overflow-hidden ${view === 'lore' ? 'flex' : 'hidden'}`}>
            <Suspense fallback={null}>
              <LoreView 
              documents={documents}
              globalDocuments={globalDocuments}
              authed={authed}
              syncing={syncing}
              syncStatus={syncStatus}
              toggleDoc={toggleDoc}
              downloadDoc={downloadDoc}
              deleteDoc={deleteDoc}
              linkDocument={linkDocument}
              unlinkDocument={unlinkDocument}
              syncToDrive={syncToDrive}
              importFromDrive={importFromDrive}
              importing={importing}
              importMarkdownFiles={importMarkdownFiles}
              importMarkdownFolder={importMarkdownFolder}
              importPdfFiles={importPdfFiles}
              timeAgo={timeAgo}
              onDocumentClick={(id, anchorId) => openDocById(id, anchorId, 'lore')}
              searchQuery={loreSearchQuery}
              setSearchQuery={setLoreSearchQuery}
            />
            </Suspense>
          </div>

          {view === 'document' && (
            <Suspense fallback={null}>
            <DocumentView 
              document={documents.find(d => d.id === activeDocumentId) || globalDocuments.find(d => d.id === activeDocumentId) || null}
              highlightAnchorId={highlightAnchorId}
              onBack={() => {
                setActiveDocumentId(null);
                setHighlightAnchorId(null);
                setView(docReturnViewRef.current);
              }}
              timeAgo={timeAgo}
              onOpenExternalLink={openLinkInTab}
              resolveCitations={resolveCitations}
              onOpenDocument={(docId, anchorId) => openDocById(docId, anchorId)}
              onTagClick={(tag) => {
                setLoreSearchQuery('tag:' + tag);
                setView('lore');
              }}
            />
            </Suspense>
          )}

          {view === 'flashcards' && activeDeck && (
            <Suspense fallback={null}>
              <DeckView
                title={activeDeck.title}
                cards={activeDeck.cards}
                onBack={() => setView('chat')}
              />
            </Suspense>
          )}

          <div className={`flex-1 min-h-0 flex-col overflow-hidden ${view === 'chat' ? 'flex' : 'hidden'}`}>
            <Suspense fallback={<div className="p-4 text-xs text-muted-foreground">Loading…</div>}>
            <ChatView
              messages={messages[activeChatId] || []}
              input={input}
              setInput={setInput}
              send={send}
              clearChat={clearChat}
              cancelTask={cancelTask}
              activeChatId={activeChatId}
              activeProjectId={activeProjectId}
              generating={generating}
              thinkingStatus={thinkingStatus}
              reasoning={reasoning}
              followUps={followUps}
              sourceMode={sourceMode}
              onSourceModeChange={(m) => {
                setSourceMode(m);
                try { chrome.storage.local.set({ chatSourceMode: m }); } catch { /* private mode */ }
              }}
              onRegenerate={regenerateAnswer}
              onEditAndRerun={editAndRerun}
              onCancelAndEdit={cancelAndEdit}
              onGradeAnswer={async (q, answer) => {
                const r = await msg('GRADE_ANSWER', { prompt: q.prompt, modelAnswer: q.modelAnswer || '', userAnswer: answer });
                return { verdict: (r?.verdict as any) || 'partial', feedback: String(r?.feedback || '') };
              }}
              onOpenDeck={(title, cards) => { setActiveDeck({ title, cards }); setView('flashcards'); }}
              onRunCommand={runCommand}
              onOpenSettings={() => setView('settings')}
              onRetryLast={retryLast}
              onUnqueue={unqueueMessage}
              pendingImage={pendingImage}
              onAttachImage={async (file) => {
                try { setPendingImage(await downscaleImage(file)); }
                catch { showToast('error', 'Could not read that image.'); }
              }}
              onClearImage={() => setPendingImage(null)}
              imageOutput={imageOutput}
              onImageOutputChange={(v) => {
                setImageOutput(v);
                try { chrome.storage.local.set({ chatImageOutput: v }); } catch { /* private mode */ }
              }}
              researching={researching}
              isActive={view === 'chat'}
              llmEndpointLocal={/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?)(:|\/|$)/i.test(customUrl.trim())}
              researchLogs={researchLogs}
              documents={documents}
              resolveCitations={resolveCitations}
              pageContextEnabled={includePageContext}
              pageContextTitle={tabInfo?.title ?? null}
              onTogglePageContext={togglePageContext}
              scrollPosRef={chatScrollTopRef}
              scrollToBottomRef={chatScrollToBottomRef}
              customCommands={customCommands}
              onStartPlan={(msgId, plan) => executeDeepResearch(msgId, plan)}
              onCancelPlan={cancelResearchPlan}
              onOpenExternalLink={openLinkInTab}
onOpenDocument={(docId, anchorId) => openDocById(docId, anchorId, 'chat')}
              // Model selector support
              customModel={customModel}
              modelEntries={modelEntries}
              onSelectModel={(entry) => {
                // The spend risk here is asymmetric: switching TO your own key
                // starts billing you personally, while switching to Copilot uses
                // the seat someone already pays for. So only the first direction
                // is worth interrupting — confirming both would tax the safe case
                // and re-add the friction this picker exists to remove. The group
                // label ("· your API key") already states the consequence, so the
                // dialog is a backstop for a misclick, not the primary signal.
                if (entry.provider === 'byok' && activeProvider !== 'byok') {
                  const host = byokHostLabel(byokUrl || customUrl);
                  if (!window.confirm(
                    `Switch to ${host}?\n\nMessages will use ${entry.model}, billed to your own API key rather than your Copilot seat.`
                  )) return;
                }
                setCustomModel(entry.model);
                if (entry.provider === 'copilot') {
                  const base = copilotApiBase || customUrl;
                  setActiveProvider('copilot'); setCustomUrl(base); setCustomKey('__copilot_sso__');
                  chrome.storage.local.set({ activeProvider: 'copilot', customUrl: base, customKey: '__copilot_sso__', customModel: entry.model, customModels: copilotModels });
                } else {
                  const url = byokUrl || customUrl;
                  setActiveProvider('byok'); setCustomUrl(url); setCustomKey(byokKey);
                  chrome.storage.local.set({ activeProvider: 'byok', customUrl: url, customKey: byokKey, customModel: entry.model, customModels: byokModels });
                }
              }}
              onRefreshModels={refreshChatModels}
              customUrl={customUrl}
              toggleDoc={toggleDoc}
              onUploadMarkdown={importMarkdownFiles}
              onUploadPdf={importPdfFiles}
            />
            </Suspense>
          </div>

          {view === 'settings' && (
            <Suspense fallback={null}>
            <SettingsView 
              customUrl={customUrl}
              setCustomUrl={setCustomUrl}
              customKey={customKey}
              setCustomKey={setCustomKey}
              customModel={customModel}
              setCustomModel={setCustomModel}
              visionModel={visionModel}
              setVisionModel={setVisionModel}
              classificationModel={classificationModel}
              setClassificationModel={setClassificationModel}
              customModels={customModels}
              copilotModels={copilotModels}
              byokModels={byokModels}
              activateProviderModel={(provider: 'copilot' | 'byok', model: string) => {
                // One writer for "make this provider+model live" — the chat
                // header's onSelectModel and both Settings sections route
                // through the same trio write so they can never disagree.
                setCustomModel(model);
                if (provider === 'copilot') {
                  const base = copilotApiBase || customUrl;
                  setActiveProvider('copilot'); setCustomUrl(base); setCustomKey('__copilot_sso__');
                  chrome.storage.local.set({ activeProvider: 'copilot', customUrl: base, customKey: '__copilot_sso__', customModel: model, customModels: copilotModels });
                } else {
                  const url = byokUrl || customUrl;
                  const key = byokKey || customKey;
                  setActiveProvider('byok'); setCustomUrl(url); setCustomKey(key);
                  chrome.storage.local.set({ activeProvider: 'byok', customUrl: url, customKey: key, customModel: model, customModels: byokModels.length ? byokModels : customModels });
                }
              }}
               fetchCustomModels={async () => {
                 const res = await msg('FETCH_CUSTOM_MODELS', { url: customUrl, apiKey: customKey });
                 if (res.success) {
                   const models = res.models as string[];
                   setCustomModels(models);
                   // Remember this catalog as the BYOK bucket so it survives a
                   // later Copilot sign-in (which overwrites customModels).
                   if (customKey !== '__copilot_sso__') {
                     setByokModels(models); setByokUrl(customUrl); setByokKey(customKey);
                     chrome.storage.local.set({ byokModels: models, byokUrl: customUrl, byokKey: customKey });
                   }
                   if (typeof chrome !== 'undefined' && chrome.storage) {
                     chrome.storage.local.set({ customModels: models });
                     chrome.storage.local.get(['customModel'], (r) => {
                       const saved = r.customModel || customModel;
                       if (saved) {
                         setCustomModel(saved);
                       } else if (models.length > 0) {
                         setCustomModel(models[0]);
                       }
                     });
                   } else if (models.length > 0 && !customModel) {
                     setCustomModel(models[0]);
                   }
                 } else showToast('error', (res.error as string) || 'Failed to fetch custom models');
               }}
               docCount={docCount}
              globalDocCount={globalDocuments.length}
              onCleanupOrphans={async () => {
                const res = await msg('CLEANUP_ORPHANS');
                if (res.success) {
                  const n = res.deleted as number;
                  showToast('success', n > 0 ? `Removed ${n} unlinked document${n === 1 ? '' : 's'} from library` : 'No unlinked documents found');
                  if (activeProjectId) loadDocuments(activeProjectId);
                } else showToast('error', (res.error as string) || 'Cleanup failed');
              }}
              authed={authed}
              profile={profile}
              login={login}
              logout={logout}
              folderName={folderName}
              setFolderName={setFolderName}
              exportWorkspace={exportWorkspaceToFolder}
              autoLinkCaptures={autoLinkCaptures}
              setAutoLinkCaptures={(v) => {
                setAutoLinkCaptures(v);
                if (typeof chrome !== 'undefined' && chrome.storage) {
                  chrome.storage.local.set({ autoLinkCaptures: v });
                }
              }}
              saveSettings={saveSettings}
              syncResearchSources={syncResearchSources}
              setSyncResearchSources={(v) => {
                setSyncResearchSources(v);
                if (typeof chrome !== 'undefined' && chrome.storage) {
                  chrome.storage.local.set({ syncResearchSources: v });
                }
              }}
              forceResync={forceResync}
              reconcileFromDrive={reconcileFromDrive}
              routeChatThroughCli={routeChatThroughCli}
              setRouteChatThroughCli={(v) => {
                setRouteChatThroughCli(v);
                if (typeof chrome !== 'undefined' && chrome.storage) {
                  chrome.storage.local.set({ routeChatThroughCli: v });
                }
              }}
              cliCommandTemplate={cliCommandTemplate}
              setCliCommandTemplate={(v) => {
                setCliCommandTemplate(v);
                if (typeof chrome !== 'undefined' && chrome.storage) {
                  chrome.storage.local.set({ cliCommandTemplate: v });
                }
              }}
              localMcpCompanionUrl={localMcpCompanionUrl}
              setLocalMcpCompanionUrl={(v) => {
                setLocalMcpCompanionUrl(v);
                if (typeof chrome !== 'undefined' && chrome.storage) {
                  chrome.storage.local.set({ localMcpCompanionUrl: v });
                }
              }}
              enterpriseGitHubUrl={enterpriseGitHubUrl}
              setEnterpriseGitHubUrl={(v) => {
                setEnterpriseGitHubUrl(v);
                if (typeof chrome !== 'undefined' && chrome.storage) {
                  chrome.storage.local.set({ enterpriseGitHubUrl: v });
                }
              }}
              workspaceName={projects.find(p => p.id === activeProjectId)?.title || 'this workspace'}
              workspaceRules={projects.find(p => p.id === activeProjectId)?.rules || ''}
              saveWorkspaceRules={async (rules: string) => {
                if (!activeProjectId) return;
                await msg('UPDATE_PROJECT', { id: activeProjectId, rules });
                loadProjects();
                showToast('success', 'Workspace instructions saved');
              }}
            />
            </Suspense>
          )}
        </div>
      </main>

      {/* ── Pick what to import from Drive ── */}
      {driveFiles && (
        <Suspense fallback={null}>
          <DriveImportDialog
            files={driveFiles}
            onCancel={() => setDriveFiles(null)}
            onImport={runDriveImport}
          />
        </Suspense>
      )}

      {/* ── Link preview overlay — follow links without leaving the panel ── */}
      {linkPreview && (
        <Suspense fallback={null}>
          <LinkPreview
            preview={linkPreview}
            onClose={() => setLinkPreview(null)}
            onCapture={captureLinkPreview}
            onFollow={openLinkPreview}
          />
        </Suspense>
      )}

      {/* ── Bottom Navigation Bar ── */}
      <Navbar
        view={view}
        setView={setView}
        activeProjectId={activeProjectId}
        researching={researching}
        chatScrollTopRef={chatScrollTopRef}
        chatScrollToBottomRef={chatScrollToBottomRef}
      />
    </div>
  );
}
