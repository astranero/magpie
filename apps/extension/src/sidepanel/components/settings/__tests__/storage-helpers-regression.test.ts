// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readChromeSettings,
  saveChromeSetting,
  useChromeStorageState,
} from '../storage-helpers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface SampleState {
  flag: boolean;
  location: string;
}

const INITIAL_STATE: SampleState = {
  flag: true,
  location: '',
};

function parseSample(prev: SampleState, raw: Record<string, unknown>): SampleState {
  return {
    flag: raw.flag !== false,
    location: typeof raw.location === 'string' ? raw.location : prev.location,
  };
}

describe('storage-helpers reliability and hydration race safety (FILE-29-4, FILE-29-5)', () => {
  let container: HTMLDivElement;
  let root: Root;
  const origChrome = (globalThis as { chrome?: unknown }).chrome;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    (globalThis as { chrome?: unknown }).chrome = origChrome;
    vi.restoreAllMocks();
  });

  it('catches storage rejection in saveChromeSetting and readChromeSettings without unhandled rejection', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          set: vi.fn().mockRejectedValue(new Error('QUOTA_BYTES exceeded')),
          get: vi.fn().mockRejectedValue(new Error('storage read failed')),
        },
      },
    };

    try {
      const onResult = vi.fn();
      saveChromeSetting({ foo: 'bar' });
      readChromeSettings(['foo'], onResult);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(onResult).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('does not overwrite user edits made before initial storage hydration resolves', async () => {
    let resolveStorage!: (data: Record<string, unknown>) => void;
    const getMock = vi.fn(
      () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveStorage = resolve;
        }),
    );
    const setMock = vi.fn().mockResolvedValue(undefined);

    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: getMock,
          set: setMock,
        },
      },
    };

    let latestState: SampleState = INITIAL_STATE;
    let updateFieldRef!: <K extends keyof SampleState>(
      key: K,
      value: SampleState[K],
      persistKey?: string,
    ) => void;

    const Harness: React.FC<{ renderCount: number }> = () => {
      // Intentionally pass inline array + inline parser to verify stability.
      const { state, updateField } = useChromeStorageState(
        INITIAL_STATE,
        ['flag', 'location'],
        (prev, raw) => parseSample(prev, raw),
      );
      latestState = state;
      updateFieldRef = updateField;
      return React.createElement('div', null, `${state.flag}:${state.location}`);
    };

    act(() => {
      root.render(React.createElement(Harness, { renderCount: 1 }));
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    // Re-rendering with inline keys & parser must NOT re-trigger storage reads.
    act(() => {
      root.render(React.createElement(Harness, { renderCount: 2 }));
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    // User edits `location` before chrome.storage.local.get resolves.
    act(() => {
      updateFieldRef('location', 'Helsinki');
    });
    expect(latestState.location).toBe('Helsinki');

    // Now stale storage resolves with older location and persisted flag=false.
    await act(async () => {
      resolveStorage({ flag: false, location: 'Old City' });
      await Promise.resolve();
    });

    // Non-dirty key (`flag`) hydrates from storage, while dirty `location` is preserved!
    expect(latestState).toEqual({ flag: false, location: 'Helsinki' });
  });

  it('ignores stale storage resolution after unmount', async () => {
    let resolveStorage!: (data: Record<string, unknown>) => void;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const parseSpy = vi.fn(parseSample);

    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(
            () =>
              new Promise<Record<string, unknown>>((resolve) => {
                resolveStorage = resolve;
              }),
          ),
          set: vi.fn().mockResolvedValue(undefined),
        },
      },
    };

    const Harness: React.FC = () => {
      const { state } = useChromeStorageState(INITIAL_STATE, ['flag', 'location'], parseSpy);
      return React.createElement('div', null, state.location);
    };

    act(() => {
      root.render(React.createElement(Harness));
    });
    act(() => {
      root.unmount();
    });

    await act(async () => {
      resolveStorage({ flag: false, location: 'Late' });
      await Promise.resolve();
    });

    expect(parseSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
