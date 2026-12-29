import { memo, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { FileText } from 'lucide-react';
import type { ChatViewProps } from './components/ChatView';
import { CHAT_STREAM_PORT, RUNTIME_ACTION } from '../lib/messages';
import { Header } from './components/layout/Header';
import { Button } from '../components/ui/button';
import { timeAgo } from '../lib/format';
import type { TabInfo, View } from './types';
import { resolveCitations, type ActiveDeckState, type ToastState } from './hooks/sidepanelUtils';
import { buildModelEntries } from './hooks/useSettingsState';
import { useSidepanelController, type SidepanelController } from './hooks/useSidepanelController';
import {
  buildChatViewProps,
  buildHeaderProps,
  buildLoreViewProps,
  buildSettingsViewProps,
} from './hooks/viewProps';

import { reloadableImport } from './App-chunk-reload';
import { SubviewFocusTarget, useSubviewReturnFocus } from './App-focus';

// Lazy-load view components — they're heavy (markdown renderer, KaTeX, icons)
// and only one view is visible at a time. Code-splitting shaves ~600 KB from
// the initial sidepanel bundle.
//
// `reloadableImport` self-heals stale chunk hashes after a rebuild by reloading
// the panel ONCE per chunk per build stamp (see App-chunk-reload.ts).
const LoreView = lazy(() => reloadableImport('LoreView', () => import('./components/LoreView').then((m) => ({ default: m.LoreView }))));
const LinkPreview = lazy(() => reloadableImport('LinkPreview', () => import('./components/LinkPreview').then((m) => ({ default: m.LinkPreview }))));
const DriveImportDialog = lazy(() => reloadableImport('DriveImportDialog', () => import('./components/DriveImportDialog').then((m) => ({ default: m.DriveImportDialog }))));
const ChatView = lazy(() => reloadableImport('ChatView', () => import('./components/ChatView').then((m) => ({ default: m.ChatView }))));
const SettingsView = lazy(() => reloadableImport('SettingsView', () => import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))));
const DocumentView = lazy(() => reloadableImport('DocumentView', () => import('./components/DocumentView').then((m) => ({ default: m.DocumentView }))));
const DeckView = lazy(() => reloadableImport('DeckView', () => import('./components/DeckView').then((m) => ({ default: m.DeckView }))));

function ToastBanner({ toast, onDismiss }: { toast: ToastState | null; onDismiss: () => void }) {
  if (!toast) return null;
  const toneClass = toast.type === 'error'
    ? 'bg-destructive text-destructive-foreground'
    : toast.type === 'info'
      ? 'ink-panel'
      : 'bg-primary text-primary-foreground';
  return (
    <div
      role="status"
      aria-live="polite"
      className={`absolute top-3 left-1/2 -translate-x-1/2 z-50 w-max max-w-[calc(100%-1.5rem)] flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg animate-in slide-in-from-top-2 motion-reduce:animate-none shadow-card ${toneClass}`}
    >
      <span className="leading-snug">{toast.text}</span>
      <button
        type="button"
        aria-label="Dismiss notification"
        className="shrink-0 opacity-75 hover:opacity-100 rounded p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onDismiss}
      >✕</button>
    </div>
  );
}

function LoreTabContextBar({ view, tabInfo, capturing, onCapture, t }: {
  view: View;
  tabInfo: TabInfo | null;
  capturing: boolean;
  onCapture: () => void;
  t: TFunction;
}) {
  if (view !== 'lore' || !tabInfo) return null;
  return (
    <div className="flex items-center gap-2.5 px-3 py-2 border-b border-border/70 bg-card/60 shrink-0">
      {tabInfo.favIconUrl ? (
        <img src={tabInfo.favIconUrl} className="w-3.5 h-3.5 object-contain rounded-sm opacity-85 shrink-0" alt="" />
      ) : (
        <div className="w-3.5 h-3.5 flex items-center justify-center text-muted-foreground shrink-0">
          <FileText size={13} />
        </div>
      )}
      <div className="text-xs truncate font-medium flex-1 text-foreground/90">{tabInfo.title}</div>
      <Button size="xs" onClick={onCapture} disabled={capturing} variant="default" className="shrink-0 h-6 px-2.5 text-[11px] rounded-md font-medium">
        {capturing ? t('lore.capturing') : t('lore.capture')}
      </Button>
    </div>
  );
}

const MemoizedLoreView = memo(
  function MemoizedLoreView({ ctrl }: { ctrl: SidepanelController }) {
    return (
      <Suspense fallback={null}>
        <LoreView {...buildLoreViewProps(ctrl)} />
      </Suspense>
    );
  },
  (_prev, next) => next.ctrl.panel.view !== 'lore',
);

function DocumentPanel({ ctrl }: { ctrl: SidepanelController }) {
  const hostRef = useRef<HTMLDivElement>(null);
  if (ctrl.panel.view !== 'document') return null;
  const activeDoc =
    ctrl.workspace.documents.find((d) => d.id === ctrl.workspace.activeDocumentId) ||
    ctrl.workspace.globalDocuments.find((d) => d.id === ctrl.workspace.activeDocumentId) ||
    null;
  const focusKey = `${ctrl.workspace.activeDocumentId ?? 'missing'}:${activeDoc ? 'loaded' : 'empty'}`;
  return (
    <div ref={hostRef} tabIndex={-1} className="flex-1 min-h-0 flex flex-col overflow-hidden outline-none">
      <Suspense fallback={null}>
        <DocumentView
          document={activeDoc}
          highlightAnchorId={ctrl.workspace.highlightAnchorId}
          onBack={() => {
            ctrl.workspace.setActiveDocumentId(null);
            ctrl.workspace.setHighlightAnchorId(null);
            ctrl.panel.setView(ctrl.panel.docReturnViewRef.current);
          }}
          timeAgo={timeAgo}
          onOpenExternalLink={ctrl.preview.openLinkInTab}
          resolveCitations={resolveCitations}
          onOpenDocument={(docId, anchorId) => ctrl.workspace.openDocById(docId, anchorId)}
          onTagClick={(tag) => {
            ctrl.workspace.setLoreSearchQuery('tag:' + tag);
            ctrl.panel.setView('lore');
          }}
          onDownloadDoc={ctrl.workspace.downloadDoc}
          onAskAboutDocument={(doc) => {
            const inWorkspace = ctrl.workspace.documents.find((d) => d.id === doc.id);
            if (inWorkspace && inWorkspace.enabled === false) {
              void ctrl.workspace.toggleDoc(doc.id, true);
            }
            ctrl.workspace.setActiveDocumentId(null);
            ctrl.workspace.setHighlightAnchorId(null);
            ctrl.panel.setView('chat');
            const seed = `Regarding "${doc.title.slice(0, 72)}": `;
            ctrl.chat.setInput(seed);
            requestAnimationFrame(() => {
              const el = document.getElementById('chat-input') as HTMLTextAreaElement | null;
              if (!el) return;
              el.focus();
              el.setSelectionRange?.(seed.length, seed.length);
            });
          }}
        />
        <SubviewFocusTarget containerRef={hostRef} focusKey={focusKey} />
      </Suspense>
    </div>
  );
}

function DeckPanel({ view, activeDeck, onBack }: { view: View; activeDeck: ActiveDeckState | null; onBack: () => void }) {
  const hostRef = useRef<HTMLDivElement>(null);
  if (view !== 'flashcards' || !activeDeck) return null;
  return (
    <div ref={hostRef} tabIndex={-1} className="flex-1 min-h-0 flex flex-col overflow-hidden outline-none">
      <Suspense fallback={null}>
        <DeckView title={activeDeck.title} cards={activeDeck.cards} onBack={onBack} />
        <SubviewFocusTarget containerRef={hostRef} focusKey={`${activeDeck.title}:${activeDeck.cards.length}`} />
      </Suspense>
    </div>
  );
}

function SidepanelOverlays({ ctrl }: { ctrl: SidepanelController }) {
  return (
    <>
      {ctrl.drive.driveFiles && (
        <Suspense fallback={null}>
          <DriveImportDialog
            files={ctrl.drive.driveFiles}
            onCancel={() => ctrl.drive.setDriveFiles(null)}
            onImport={ctrl.drive.runDriveImport}
          />
        </Suspense>
      )}
      {ctrl.preview.linkPreview && (
        <Suspense fallback={null}>
          <LinkPreview
            preview={ctrl.preview.linkPreview}
            onClose={() => ctrl.preview.setLinkPreview(null)}
            onCapture={ctrl.preview.captureLinkPreview}
            onFollow={ctrl.preview.openLinkPreview}
          />
        </Suspense>
      )}
    </>
  );
}

function SidepanelViews({
  ctrl,
  modelEntries,
  refreshChatModels,
  chatViewProps,
}: {
  ctrl: SidepanelController;
  modelEntries: ReturnType<typeof buildModelEntries>;
  refreshChatModels: () => Promise<void>;
  chatViewProps: Omit<ChatViewProps, 'modelEntries' | 'onRefreshModels'>;
}) {
  const loreHostRef = useRef<HTMLDivElement>(null);
  const chatHostRef = useRef<HTMLDivElement>(null);
  const settingsHostRef = useRef<HTMLDivElement>(null);
  const hasVisitedLoreRef = useRef(false);
  if (ctrl.panel.view === 'lore') hasVisitedLoreRef.current = true;

  const getViewContainer = useCallback((v: View) => {
    if (v === 'lore') return loreHostRef.current;
    if (v === 'chat') return chatHostRef.current;
    if (v === 'settings') return settingsHostRef.current;
    return null;
  }, []);
  useSubviewReturnFocus(ctrl.panel.view, getViewContainer);

  // Keep LoreView strictly unmounted on startup and during chat/settings/deck
  // so lazy code-splitting works and 60fps chat streams never re-render it.
  // Keep it hidden (and memo-frozen) only while reading a doc opened from Lore
  // so returning via Back restores exact focus and scroll state.
  const showLoreHost =
    ctrl.panel.view === 'lore' ||
    (hasVisitedLoreRef.current && ctrl.panel.view === 'document' && ctrl.panel.docReturnViewRef.current === 'lore');

  return (
    <div className="flex-1 overflow-hidden flex flex-col relative">
      {showLoreHost && (
        <div
          ref={loreHostRef}
          tabIndex={-1}
          className={`flex-1 min-h-0 flex-col overflow-hidden outline-none ${ctrl.panel.view === 'lore' ? 'flex' : 'hidden'}`}
        >
          <MemoizedLoreView ctrl={ctrl} />
        </div>
      )}
      <DocumentPanel ctrl={ctrl} />
      <DeckPanel view={ctrl.panel.view} activeDeck={ctrl.panel.activeDeck} onBack={() => ctrl.panel.setView('chat')} />
      <div
        ref={chatHostRef}
        tabIndex={-1}
        className={`flex-1 min-h-0 flex-col overflow-hidden outline-none ${ctrl.panel.view === 'chat' ? 'flex' : 'hidden'}`}
      >
        <Suspense fallback={<div className="p-4 text-xs text-muted-foreground">Loading…</div>}>
          <ChatView {...chatViewProps} modelEntries={modelEntries} onRefreshModels={refreshChatModels} />
        </Suspense>
      </div>
      {ctrl.panel.view === 'settings' && (
        <div ref={settingsHostRef} tabIndex={-1} className="flex-1 min-h-0 flex flex-col overflow-hidden outline-none">
          <Suspense fallback={null}>
            <SettingsView {...buildSettingsViewProps(ctrl)} />
          </Suspense>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const { t } = useTranslation();
  const ctrl = useSidepanelController(t, { streamPortName: CHAT_STREAM_PORT, runtimeAction: RUNTIME_ACTION });

  const { activeProvider, byokModels, byokUrl, copilotModels, customModels, customUrl, refreshProviderModels } = ctrl.settings;
  const modelEntries = useMemo(
    () => buildModelEntries({ activeProvider, byokModels, byokUrl, copilotModels, customModels, customUrl }),
    [activeProvider, byokModels, byokUrl, copilotModels, customModels, customUrl]
  );
  const refreshChatModels = useCallback(
    () => refreshProviderModels(),
    [refreshProviderModels]
  );

  const chatViewProps: Omit<ChatViewProps, 'modelEntries' | 'onRefreshModels'> = buildChatViewProps(ctrl);

  return (
    <div className="h-screen w-full flex flex-col bg-transparent text-foreground overflow-hidden">
      <Header {...buildHeaderProps(ctrl)} />
      <main className="flex-1 flex flex-col overflow-hidden relative bg-transparent">
        <ToastBanner toast={ctrl.panel.toast} onDismiss={ctrl.panel.dismissToast} />
        <LoreTabContextBar
          view={ctrl.panel.view}
          tabInfo={ctrl.panel.tabInfo}
          capturing={ctrl.workspace.capturing}
          onCapture={ctrl.workspace.capture}
          t={t}
        />
        <SidepanelViews
          ctrl={ctrl}
          modelEntries={modelEntries}
          refreshChatModels={refreshChatModels}
          chatViewProps={chatViewProps}
        />
      </main>
      <SidepanelOverlays ctrl={ctrl} />
    </div>
  );
}
