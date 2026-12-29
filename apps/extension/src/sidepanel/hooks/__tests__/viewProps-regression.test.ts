import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QuizQuestion } from '../../types';
import type { SidepanelController } from '../useSidepanelController';
import { buildChatViewProps, gradeQuizAnswer } from '../viewProps';

const originalChrome = globalThis.chrome;

const SAMPLE_QUESTION: QuizQuestion = {
  type: 'open',
  prompt: 'Explain why surface codes use stabilizer measurements.',
  modelAnswer: 'To detect errors without collapsing the logical qubit state.',
};

afterEach(() => {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: originalChrome,
  });
  vi.restoreAllMocks();
});

describe('gradeQuizAnswer failure handling (FILE-69-FILE-69-2)', () => {
  it('throws when GRADE_ANSWER resolves with success: false instead of returning false partial', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb({ success: false, error: 'Model endpoint unreachable' });
          },
          lastError: undefined,
        },
      },
    });

    await expect(gradeQuizAnswer(SAMPLE_QUESTION, 'My answer')).rejects.toThrow(
      'Model endpoint unreachable'
    );
  });

  it('throws default error when Chrome runtime reports lastError', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb(undefined);
          },
          lastError: { message: 'The message port closed' },
        },
      },
    });

    await expect(gradeQuizAnswer(SAMPLE_QUESTION, 'My answer')).rejects.toThrow(
      'The message port closed'
    );
  });

  it('returns verdict and feedback when GRADE_ANSWER succeeds', async () => {
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: {
        runtime: {
          sendMessage: (_payload: unknown, cb: (res: unknown) => void) => {
            cb({ success: true, verdict: 'correct', feedback: 'Spot on!' });
          },
          lastError: undefined,
        },
      },
    });

    const result = await gradeQuizAnswer(SAMPLE_QUESTION, 'Stabilizers detect syndromes.');
    expect(result).toEqual({ verdict: 'correct', feedback: 'Spot on!' });
  });
});

function makeControllerForChatProps(overrides: {
  setActiveDeck?: (...args: never[]) => unknown;
  setView?: (...args: never[]) => unknown;
  showToast?: (...args: never[]) => unknown;
  setPendingImage?: (...args: never[]) => unknown;
  executeDeepResearch?: (...args: never[]) => unknown;
  openDocById?: (...args: never[]) => unknown;
  messages?: Record<string, Array<{ id: string; role: 'user' | 'assistant'; text: string }>>;
} = {}): SidepanelController {
  const noop = vi.fn();
  const noopAsync = vi.fn(async () => {});
  return {
    panel: {
      view: 'chat',
      setView: overrides.setView ?? noop,
      tabInfo: null,
      toast: null,
      showToast: overrides.showToast ?? noop,
      dismissToast: noop,
      activeDeck: null,
      setActiveDeck: overrides.setActiveDeck ?? noop,
      docReturnViewRef: { current: 'chat' },
      chatScrollTopRef: { current: null },
      chatScrollToBottomRef: { current: null },
    },
    settings: {
      sourceMode: 'auto',
      setSourceModePersisted: noop,
      imageOutput: false,
      setImageOutputPersisted: noop,
      customUrl: 'https://openrouter.ai/api/v1',
      includePageContext: false,
      togglePageContext: noop,
      customCommands: [],
      customModel: 'gpt-4o',
      selectChatModel: noop,
    },
    workspace: {
      activeChatId: 'chat-1',
      activeProjectId: 'proj-1',
      documents: [],
      openDocById: overrides.openDocById ?? noopAsync,
      toggleDoc: noopAsync,
    },
    preview: { openLinkInTab: noop },
    io: { importMarkdownFiles: noopAsync, importPdfFiles: noopAsync },
    research: {
      researching: {},
      researchLogs: {},
      executeDeepResearch: overrides.executeDeepResearch ?? noopAsync,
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
      regenerateAnswer: noopAsync,
      editAndRerun: noopAsync,
      cancelAndEdit: noopAsync,
      retryLast: noopAsync,
      unqueueMessage: noop,
      pendingImage: null,
      setPendingImage: overrides.setPendingImage ?? noop,
    },
    sendFlow: { send: noopAsync, runCommand: noop },
    messages: overrides.messages ?? {},
  } as unknown as SidepanelController;
}

describe('buildChatViewProps callback stability (XC-16-06)', () => {
  it('returns referentially stable closures and empty messages array across streaming frames', () => {
    const setActiveDeck = vi.fn();
    const setView = vi.fn();
    const showToast = vi.fn();
    const setPendingImage = vi.fn();
    const executeDeepResearch = vi.fn(async () => {});
    const openDocById = vi.fn(async () => {});

    const shared = { setActiveDeck, setView, showToast, setPendingImage, executeDeepResearch, openDocById };
    const first = buildChatViewProps(makeControllerForChatProps(shared));
    const second = buildChatViewProps(makeControllerForChatProps(shared));

    expect(second.onOpenDeck).toBe(first.onOpenDeck);
    expect(second.onOpenSettings).toBe(first.onOpenSettings);
    expect(second.onAttachImage).toBe(first.onAttachImage);
    expect(second.onClearImage).toBe(first.onClearImage);
    expect(second.onStartPlan).toBe(first.onStartPlan);
    expect(second.onStartPlan).toBe(executeDeepResearch);
    expect(second.onOpenDocument).toBe(first.onOpenDocument);
    expect(second.messages).toBe(first.messages);

    // Invoking cached closures delegates to the underlying controller functions
    first.onOpenSettings?.();
    expect(setView).toHaveBeenCalledWith('settings');

    first.onOpenDeck?.('Deck', [{ front: 'Q', back: 'A' }]);
    expect(setActiveDeck).toHaveBeenCalledWith({ title: 'Deck', cards: [{ front: 'Q', back: 'A' }] });
    expect(setView).toHaveBeenCalledWith('flashcards');

    first.onClearImage?.();
    expect(setPendingImage).toHaveBeenCalledWith(null);

    first.onOpenDocument?.('doc-9', 'anchor-1');
    expect(openDocById).toHaveBeenCalledWith('doc-9', 'anchor-1', 'chat');

    // Fresh controller callbacks invalidate cache cleanly (no stale closures)
    const nextSetView = vi.fn();
    const third = buildChatViewProps(makeControllerForChatProps({ ...shared, setView: nextSetView }));
    expect(third.onOpenSettings).not.toBe(first.onOpenSettings);
    third.onOpenSettings?.();
    expect(nextSetView).toHaveBeenCalledWith('settings');
  });
});
