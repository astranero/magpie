// @vitest-environment jsdom
import React, { act, Suspense, useCallback, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { View } from '../types';
import { SubviewFocusTarget, useSubviewReturnFocus } from '../App-focus';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const appMocks = vi.hoisted(() => ({
  loreRenderCount: 0,
  controllerRef: { current: null as any },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
vi.mock('../../components/ui/button', () => ({
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement('button', { type: 'button', ...rest }, children),
}));
vi.mock('../components/layout/Header', () => ({ Header: () => null }));
vi.mock('../components/layout/Navbar', () => ({ Navbar: () => null }));
vi.mock('../hooks/useSidepanelController', () => ({
  useSidepanelController: () => appMocks.controllerRef.current,
}));
vi.mock('../components/LoreView', () => ({
  LoreView: ({ onDocumentClick }: { onDocumentClick: (id: string) => void }) => {
    appMocks.loreRenderCount++;
    return React.createElement(
      'div',
      { 'data-testid': 'lore-view' },
      React.createElement(
        'button',
        { type: 'button', 'data-testid': 'lore-doc-btn', onClick: () => onDocumentClick('doc-1') },
        'Doc 1',
      ),
    );
  },
}));
vi.mock('../components/ChatView', () => ({
  ChatView: () => React.createElement('div', { 'data-testid': 'chat-view' }, 'Chat'),
}));
vi.mock('../components/DocumentView', () => ({
  DocumentView: ({ onBack }: { onBack: () => void }) =>
    React.createElement(
      'div',
      { 'data-testid': 'document-view' },
      React.createElement('button', { type: 'button', 'data-testid': 'real-doc-back', onClick: onBack }, 'Back'),
    ),
}));
vi.mock('../components/DeckView', () => ({
  DeckView: ({ onBack }: { onBack: () => void }) =>
    React.createElement(
      'div',
      { 'data-testid': 'deck-view' },
      React.createElement('button', { type: 'button', 'data-testid': 'real-deck-back', onClick: onBack }, 'Back'),
    ),
}));
vi.mock('../components/SettingsView', () => ({
  SettingsView: () => React.createElement('div', { 'data-testid': 'settings-view' }, 'Settings'),
}));
vi.mock('../components/LinkPreview', () => ({ LinkPreview: () => null }));
vi.mock('../components/DriveImportDialog', () => ({ DriveImportDialog: () => null }));

import App from '../App';

function makeMockController(view: View, overrides: { docReturn?: 'lore' | 'chat'; streamTick?: number } = {}) {
  const docReturnViewRef = { current: overrides.docReturn ?? ('lore' as 'lore' | 'chat') };
  const noop = vi.fn();
  const noopAsync = vi.fn(async () => {});
  return {
    panel: {
      view,
      setView: noop,
      tabInfo: null,
      toast: null,
      showToast: noop,
      dismissToast: noop,
      activeDeck: null,
      setActiveDeck: noop,
      docReturnViewRef,
      chatScrollTopRef: { current: null },
      chatScrollToBottomRef: { current: null },
    },
    settings: {
      activeProvider: 'byok' as const,
      byokModels: [],
      byokUrl: '',
      copilotModels: [],
      customModels: [],
      customUrl: 'https://openrouter.ai/api/v1',
      customKey: '',
      customModel: '',
      visionModel: '',
      classificationModel: '',
      folderName: 'Magpie',
      autoLinkCaptures: true,
      includePageContext: true,
      sourceMode: 'auto' as const,
      imageOutput: false,
      syncResearchSources: false,
      routeChatThroughCli: 'disabled',
      cliCommandTemplate: 'auto',
      localMcpCompanionUrl: '',
      enterpriseGitHubUrl: '',
      customCommands: [],
      refreshProviderModels: noopAsync,
      setCustomUrl: noop,
      setCustomKey: noop,
      setCustomModel: noop,
      setVisionModel: noop,
      setClassificationModel: noop,
      activateProviderModel: noop,
      fetchCustomModels: noopAsync,
      setFolderName: noop,
      setAutoLinkCapturesPersisted: noop,
      saveSettings: noop,
      setSyncResearchSourcesPersisted: noop,
      setRouteChatThroughCliPersisted: noop,
      setCliCommandTemplatePersisted: noop,
      setLocalMcpCompanionUrlPersisted: noop,
      setEnterpriseGitHubUrlPersisted: noop,
      setSourceModePersisted: noop,
      setImageOutputPersisted: noop,
      togglePageContext: noop,
      selectChatModel: noop,
    },
    workspace: {
      projects: [],
      activeProjectId: 'p1',
      activeChatId: 'c1',
      editingProjectId: '',
      confirmDeleteProjectId: '',
      documents: [{ id: 'doc-1', title: 'Doc 1', url: '', capturedAt: '', wordCount: 10, syncedToDrive: false, content: 'Hi' }],
      globalDocuments: [],
      docCount: 1,
      activeDocumentId: 'doc-1',
      highlightAnchorId: null,
      loreSearchQuery: '',
      capturing: false,
      setEditingProjectId: noop,
      setActiveProjectId: noop,
      handleProjectRenameSubmit: noopAsync,
      createNewProject: noopAsync,
      deleteProject: noopAsync,
      toggleDoc: noopAsync,
      downloadDoc: noopAsync,
      deleteDoc: noopAsync,
      linkDocument: noopAsync,
      unlinkDocument: noopAsync,
      openDocById: noopAsync,
      setActiveDocumentId: noop,
      setHighlightAnchorId: noop,
      setLoreSearchQuery: noop,
      capture: noopAsync,
      cleanupOrphans: noopAsync,
      saveWorkspaceRules: noopAsync,
    },
    preview: {
      linkPreview: null,
      setLinkPreview: noop,
      openLinkPreview: noopAsync,
      openLinkInTab: noop,
      captureLinkPreview: noopAsync,
    },
    drive: {
      authed: false,
      syncing: false,
      syncStatus: '',
      profile: null,
      driveFiles: null,
      setDriveFiles: noop,
      runDriveImport: noopAsync,
      syncToDrive: noopAsync,
      importFromDrive: noopAsync,
      login: noopAsync,
      logout: noopAsync,
      forceResync: noopAsync,
      reconcileFromDrive: noopAsync,
    },
    io: {
      importMarkdownFiles: noopAsync,
      importMarkdownFolder: noopAsync,
      importPdfFiles: noopAsync,
      exportWorkspaceToFolder: noopAsync,
    },
    research: {
      researching: {},
      researchLogs: {},
      executeDeepResearch: noopAsync,
      cancelResearchPlan: noop,
    },
    chat: {
      input: '',
      setInput: noop,
      clearChat: noopAsync,
      cancelTask: noopAsync,
      generating: {},
      thinkingStatus: {},
      reasoning: {},
      followUps: {},
      pendingImage: null,
      setPendingImage: noop,
      regenerateAnswer: noopAsync,
      editAndRerun: noopAsync,
      cancelAndEdit: noopAsync,
      retryLast: noopAsync,
      unqueueMessage: noop,
    },
    sendFlow: {
      send: noopAsync,
      runCommand: noop,
    },
    messages: {
      c1: [{ id: 'm1', role: 'assistant', text: `stream tick ${overrides.streamTick ?? 0}` }],
    },
    importing: false,
  };
}

function makeDeferredComponent(label: string, onBackRef: { current: () => void }) {
  let resolveModule!: (mod: { default: React.FC }) => void;
  const promise = new Promise<{ default: React.FC }>((res) => {
    resolveModule = res;
  });
  const LazyComp = React.lazy(() => promise);
  const finish = () => {
    resolveModule({
      default: () =>
        React.createElement(
          'div',
          { 'data-testid': `${label}-view` },
          React.createElement('button', { type: 'button', 'data-testid': `${label}-back`, onClick: () => onBackRef.current() }, 'Back'),
          React.createElement('h2', null, `${label} heading`),
        ),
    });
  };
  return { LazyComp, finish };
}

describe('App-focus & App.tsx subview focus + LoreView lazy mount (XC-13-XC13-10, XC-16-XC-16-04)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    appMocks.loreRenderCount = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('XC-13-XC13-10: moves focus to Back button after lazy DocumentView/DeckView mounts and restores focus on return', async () => {
    let setViewExternal!: (v: View) => void;
    const backRef = { current: () => setViewExternal('chat') };
    const lazyDoc = makeDeferredComponent('doc', backRef);

    const Harness: React.FC = () => {
      const [view, setView] = useState<View>('chat');
      setViewExternal = setView;
      const chatHostRef = useRef<HTMLDivElement>(null);
      const loreHostRef = useRef<HTMLDivElement>(null);
      const docHostRef = useRef<HTMLDivElement>(null);
      const deckHostRef = useRef<HTMLDivElement>(null);

      const getViewContainer = useCallback((v: View) => {
        if (v === 'chat') return chatHostRef.current;
        if (v === 'lore') return loreHostRef.current;
        return null;
      }, []);

      useSubviewReturnFocus(view, getViewContainer);

      return React.createElement(
        'div',
        null,
        React.createElement(
          'div',
          { ref: chatHostRef, tabIndex: -1, style: { display: view === 'chat' ? 'flex' : 'none' } },
          React.createElement('button', { type: 'button', 'data-testid': 'cite-chip', onClick: () => setView('document') }, 'Cite [1]'),
          React.createElement('button', { type: 'button', 'data-testid': 'study-deck', onClick: () => setView('flashcards') }, 'Study deck'),
        ),
        view === 'document'
          ? React.createElement(
              'div',
              { ref: docHostRef, tabIndex: -1 },
              React.createElement(
                Suspense,
                { fallback: null },
                React.createElement(lazyDoc.LazyComp),
                React.createElement(SubviewFocusTarget, { containerRef: docHostRef, focusKey: 'doc-1' }),
              ),
            )
          : null,
        view === 'flashcards'
          ? React.createElement(
              'div',
              { ref: deckHostRef, tabIndex: -1 },
              React.createElement('button', { type: 'button', 'data-testid': 'deck-back', onClick: () => setView('chat') }, 'Back'),
              React.createElement(SubviewFocusTarget, { containerRef: deckHostRef, focusKey: 'deck-1' }),
            )
          : null,
        React.createElement('nav', null,
          React.createElement('button', { type: 'button', 'data-testid': 'nav-settings', onClick: () => setView('settings') }, 'Settings'),
        ),
      );
    };

    act(() => {
      root.render(React.createElement(Harness));
    });

    // 1. Focus citation chip in Chat -> open lazy DocumentView
    const citeChip = container.querySelector<HTMLButtonElement>('[data-testid="cite-chip"]')!;
    citeChip.focus();
    expect(document.activeElement).toBe(citeChip);

    act(() => {
      citeChip.click();
    });

    // Resolve lazy DocumentView chunk -> SubviewFocusTarget moves focus to Back button
    await act(async () => {
      lazyDoc.finish();
      await Promise.resolve();
      await Promise.resolve();
    });
    const docBack = container.querySelector<HTMLButtonElement>('[data-testid="doc-back"]')!;
    expect(document.activeElement).toBe(docBack);

    // Click Back -> DocumentView unmounts -> focus restores to citeChip (NOT document.body)
    act(() => {
      docBack.click();
    });
    expect(document.activeElement).toBe(citeChip);

    // 2. Focus "Study deck" in Chat -> open DeckView -> Back restores focus to studyDeck
    const studyDeck = container.querySelector<HTMLButtonElement>('[data-testid="study-deck"]')!;
    studyDeck.focus();
    act(() => {
      studyDeck.click();
    });
    const deckBack = container.querySelector<HTMLButtonElement>('[data-testid="deck-back"]')!;
    expect(document.activeElement).toBe(deckBack);

    act(() => {
      deckBack.click();
    });
    expect(document.activeElement).toBe(studyDeck);

    // 3. Open DeckView -> click Settings in Navbar -> do NOT steal focus from Navbar button
    act(() => {
      studyDeck.click();
    });
    const navSettings = container.querySelector<HTMLButtonElement>('[data-testid="nav-settings"]')!;
    navSettings.focus();
    act(() => {
      navSettings.click();
    });
    expect(document.activeElement).toBe(navSettings);
  });

  it('XC-16-XC-16-04 & XC-13-XC13-10: real App skips mounting LoreView on chat startup/streaming, memo-freezes it while hidden under DocumentView, and restores Lore focus on Back', async () => {
    // 1. Startup on default chat view + multiple 60fps chat stream updates -> LoreView NEVER mounts
    for (let tick = 0; tick < 5; tick++) {
      appMocks.controllerRef.current = makeMockController('chat', { streamTick: tick });
      await act(async () => {
        root.render(React.createElement(App));
        await Promise.resolve();
      });
    }
    expect(appMocks.loreRenderCount).toBe(0);
    expect(container.querySelector('[data-testid="lore-view"]')).toBeNull();

    // 2. Switch to lore -> LoreView lazy-mounts on demand
    appMocks.controllerRef.current = makeMockController('lore');
    await act(async () => {
      root.render(React.createElement(App));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(appMocks.loreRenderCount).toBe(1);
    const loreDocBtn = container.querySelector<HTMLButtonElement>('[data-testid="lore-doc-btn"]')!;
    loreDocBtn.focus();
    expect(document.activeElement).toBe(loreDocBtn);

    // 3. Open document from lore -> focus moves to DocumentView Back button, and LoreView stays memo-frozen across background stream ticks
    for (let tick = 10; tick < 13; tick++) {
      appMocks.controllerRef.current = makeMockController('document', { docReturn: 'lore', streamTick: tick });
      await act(async () => {
        root.render(React.createElement(App));
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    expect(appMocks.loreRenderCount).toBe(1);
    const docBackBtn = container.querySelector<HTMLButtonElement>('[data-testid="real-doc-back"]')!;
    expect(document.activeElement).toBe(docBackBtn);

    // 4. Return to lore -> exact triggering Lore button regains focus!
    appMocks.controllerRef.current = makeMockController('lore');
    await act(async () => {
      root.render(React.createElement(App));
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(loreDocBtn);

    // 5. Switch back to chat -> LoreView unmounts cleanly (no hidden re-renders during chat streaming)
    const countBeforeChat = appMocks.loreRenderCount;
    for (let tick = 20; tick < 23; tick++) {
      appMocks.controllerRef.current = makeMockController('chat', { streamTick: tick });
      await act(async () => {
        root.render(React.createElement(App));
        await Promise.resolve();
      });
    }
    expect(container.querySelector('[data-testid="lore-view"]')).toBeNull();
    expect(appMocks.loreRenderCount).toBe(countBeforeChat);
  });
});
