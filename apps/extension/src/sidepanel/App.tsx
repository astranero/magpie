import { useCallback, useMemo, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { FileText } from 'lucide-react';
import type { ChatViewProps } from './components/ChatView';
import { CHAT_STREAM_PORT, RUNTIME_ACTION } from '../lib/messages';
import { Header } from './components/layout/Header';
import { Navbar } from './components/layout/Navbar';
import { Button } from '@/components/ui/button';
import { timeAgo } from '../lib/format';
import type { TabInfo, View } from './types';
import { resolveCitations, type ActiveDeckState, type ToastState } from './hooks/sidepanelUtils';
import { buildModelEntries } from './hooks/useSettingsState';
import { useSidepanelController, type SidepanelController } from './hooks/useSidepanelController';
import {
  buildChatViewProps,
  buildHeaderProps,
  buildLoreViewProps,
  buildNavbarProps,
  buildSettingsViewProps,
} from './hooks/viewProps';

// Lazy-load view components — they're heavy (markdown renderer, KaTeX, icons)
// and only one view is visible at a time. Code-splitting shaves ~600 KB from
// the initial sidepanel bundle.
//
// `reloadableImport` self-heals stale chunk hashes after a rebuild by reloading
// the panel ONCE (guarded via sessionStorage to avoid reload loops).
const CHUNK_RELOAD_KEY = 'magpie-chunk-reload';
function reloadableImport<T>(factory: () => Promise<T>): Promise<T> {
  return factory().then((mod) => {
    try { sessionStorage.removeItem(CHUNK_RELOAD_KEY); } catch { /* ignore */ }
    return mod;
  }).catch((err) => {
    let already = false;
    try { already = sessionStorage.getItem(CHUNK_RELOAD_KEY) === '1'; } catch { /* private mode */ }
    if (!already && typeof location !== 'undefined') {
      try { sessionStorage.setItem(CHUNK_RELOAD_KEY, '1'); } catch { /* ignore */ }
      location.reload();
      return new Promise<T>(() => {});
    }
    throw err;
  });
}

const LoreView = lazy(() => reloadableImport(() => import('./components/LoreView').then((m) => ({ default: m.LoreView }))));
const LinkPreview = lazy(() => reloadableImport(() => import('./components/LinkPreview').then((m) => ({ default: m.LinkPreview }))));
const DriveImportDialog = lazy(() => reloadableImport(() => import('./components/DriveImportDialog').then((m) => ({ default: m.DriveImportDialog }))));
const ChatView = lazy(() => reloadableImport(() => import('./components/ChatView').then((m) => ({ default: m.ChatView }))));
const SettingsView = lazy(() => reloadableImport(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))));
const DocumentView = lazy(() => reloadableImport(() => import('./components/DocumentView').then((m) => ({ default: m.DocumentView }))));
const DeckView = lazy(() => reloadableImport(() => import('./components/DeckView').then((m) => ({ default: m.DeckView }))));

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
    <div className="flex items-center gap-3 p-3 border-b border-border bg-muted/40 shrink-0">
      {tabInfo.favIconUrl ? (
        <img src={tabInfo.favIconUrl} className="w-4 h-4 object-contain grayscale opacity-80" alt="" />
      ) : (
        <div className="w-4 h-4 flex items-center justify-center text-muted-foreground">
          <FileText size={14} />
        </div>
      )}
      <div className="text-sm truncate font-medium flex-1 text-foreground">{tabInfo.title}</div>
      <Button size="sm" onClick={onCapture} disabled={capturing} variant="default" className="shrink-0 h-8 text-xs rounded-lg font-semibold">
        {capturing ? t('lore.capturing') : t('lore.capture')}
      </Button>
    </div>
  );
}

function DocumentPanel({ ctrl }: { ctrl: SidepanelController }) {
  if (ctrl.panel.view !== 'document') return null;
  const activeDoc =
    ctrl.workspace.documents.find((d) => d.id === ctrl.workspace.activeDocumentId) ||
    ctrl.workspace.globalDocuments.find((d) => d.id === ctrl.workspace.activeDocumentId) ||
    null;
  return (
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
      />
    </Suspense>
  );
}

function DeckPanel({ view, activeDeck, onBack }: { view: View; activeDeck: ActiveDeckState | null; onBack: () => void }) {
  if (view !== 'flashcards' || !activeDeck) return null;
  return (
    <Suspense fallback={null}>
      <DeckView title={activeDeck.title} cards={activeDeck.cards} onBack={onBack} />
    </Suspense>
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
        <div className="flex-1 overflow-hidden flex flex-col relative">
          <div className={`flex-1 min-h-0 flex-col overflow-hidden ${ctrl.panel.view === 'lore' ? 'flex' : 'hidden'}`}>
            <Suspense fallback={null}>
              <LoreView {...buildLoreViewProps(ctrl)} />
            </Suspense>
          </div>
          <DocumentPanel ctrl={ctrl} />
          <DeckPanel view={ctrl.panel.view} activeDeck={ctrl.panel.activeDeck} onBack={() => ctrl.panel.setView('chat')} />
          <div className={`flex-1 min-h-0 flex-col overflow-hidden ${ctrl.panel.view === 'chat' ? 'flex' : 'hidden'}`}>
            <Suspense fallback={<div className="p-4 text-xs text-muted-foreground">Loading…</div>}>
              <ChatView {...chatViewProps} modelEntries={modelEntries} onRefreshModels={refreshChatModels} />
            </Suspense>
          </div>
          {ctrl.panel.view === 'settings' && (
            <Suspense fallback={null}>
              <SettingsView {...buildSettingsViewProps(ctrl)} />
            </Suspense>
          )}
        </div>
      </main>
      <SidepanelOverlays ctrl={ctrl} />
      <Navbar {...buildNavbarProps(ctrl)} />
    </div>
  );
}
