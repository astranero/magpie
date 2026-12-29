// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../components/ui/button', () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) =>
    React.createElement('button', { type: rest.type ?? 'button', ...rest }, children),
}));

vi.mock('../../../../components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));

import type { CustomSkill } from '../../../../lib/commands';
import {
  CustomCommandsSection,
  mutateStoredCustomSkills,
} from '../CustomCommandsSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type StorageListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  area: string,
) => void;

interface MockStorageEnv {
  store: Record<string, unknown>;
  listeners: Set<StorageListener>;
  getMock: ReturnType<typeof vi.fn>;
  setMock: ReturnType<typeof vi.fn>;
  addListenerMock: ReturnType<typeof vi.fn>;
  removeListenerMock: ReturnType<typeof vi.fn>;
  emitChange: (key: string, newValue: unknown, oldValue?: unknown) => void;
}

function installMockChrome(initialSkills: CustomSkill[] = []): MockStorageEnv {
  const store: Record<string, unknown> = { customSkills: initialSkills };
  const listeners = new Set<StorageListener>();
  const getMock = vi.fn().mockImplementation(async (keys: string[]) => {
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = store[k];
    return out;
  });
  const setMock = vi.fn().mockImplementation(async (patch: Record<string, unknown>) => {
    const changes: Record<string, chrome.storage.StorageChange> = {};
    for (const [k, v] of Object.entries(patch)) {
      changes[k] = { oldValue: store[k], newValue: v };
      store[k] = v;
    }
    listeners.forEach((fn) => fn(changes, 'local'));
  });
  const addListenerMock = vi.fn().mockImplementation((fn: StorageListener) => {
    listeners.add(fn);
  });
  const removeListenerMock = vi.fn().mockImplementation((fn: StorageListener) => {
    listeners.delete(fn);
  });

  (globalThis as unknown as { chrome: unknown }).chrome = {
    storage: {
      local: { get: getMock, set: setMock },
      onChanged: { addListener: addListenerMock, removeListener: removeListenerMock },
    },
  };

  return {
    store,
    listeners,
    getMock,
    setMock,
    addListenerMock,
    removeListenerMock,
    emitChange: (key, newValue, oldValue) => {
      store[key] = newValue;
      listeners.forEach((fn) => fn({ [key]: { oldValue, newValue } }, 'local'));
    },
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function openSection(container: HTMLElement): void {
  const toggle = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
  if (toggle) {
    act(() => {
      toggle.click();
    });
  }
}

describe('CustomCommandsSection accessibility and storage sync regressions', () => {
  let env: MockStorageEnv;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    env = installMockChrome([]);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete (globalThis as unknown as { chrome?: unknown }).chrome;
  });

  it('associates Trigger, Description, and Prompt labels with inputs and gives Prompt visible border/focus styles (FILE-60-5, FILE-60-4)', async () => {
    await act(async () => {
      root.render(React.createElement(CustomCommandsSection));
    });
    openSection(container);

    const labels = Array.from(container.querySelectorAll('label'));
    const byText = (txt: string) => labels.find((l) => l.textContent?.trim() === txt);

    const triggerLabel = byText('Trigger');
    const descLabel = byText('Description');
    const promptLabel = byText('Prompt');

    expect(triggerLabel?.htmlFor).toBeTruthy();
    expect(descLabel?.htmlFor).toBeTruthy();
    expect(promptLabel?.htmlFor).toBeTruthy();

    const triggerInput = document.getElementById(triggerLabel!.htmlFor);
    const descInput = document.getElementById(descLabel!.htmlFor);
    const promptArea = document.getElementById(promptLabel!.htmlFor);

    expect(triggerInput?.tagName).toBe('INPUT');
    expect(descInput?.tagName).toBe('INPUT');
    expect(promptArea?.tagName).toBe('TEXTAREA');

    const classes = (promptArea?.className || '').split(/\s+/);
    expect(classes).toContain('border');
    expect(classes).toContain('border-input');
    expect(classes).toContain('focus-visible:border-primary');
    expect(classes).toContain('focus-visible:ring-2');
    expect(classes).toContain('focus-visible:ring-ring');
  });

  it('gives Remove buttons per-command aria-label and focus-visible ring (FILE-60-9)', async () => {
    env.store.customSkills = [
      { cmd: '/audit', desc: 'Audit risks', systemPrompt: 'Audit everything carefully.' },
    ];

    await act(async () => {
      root.render(React.createElement(CustomCommandsSection));
    });
    await flushMicrotasks();
    openSection(container);

    const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Remove /audit"]');
    expect(removeBtn).not.toBeNull();
    expect(removeBtn?.textContent?.trim()).toBe('Remove');
    const classes = (removeBtn?.className || '').split(/\s+/);
    expect(classes).toContain('focus-visible:ring-2');
    expect(classes).toContain('focus-visible:ring-ring');
  });

  it('syncs external chrome.storage.onChanged updates and cleans up listener on unmount (FILE-60-6)', async () => {
    await act(async () => {
      root.render(React.createElement(CustomCommandsSection));
    });
    await flushMicrotasks();
    openSection(container);

    expect(env.addListenerMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('/external');

    const externalSkill: CustomSkill = {
      cmd: '/external',
      desc: 'Added by /create-skill',
      systemPrompt: 'External prompt body.',
    };
    act(() => {
      env.emitChange('customSkills', [externalSkill], []);
    });

    expect(container.textContent).toContain('/external');
    expect(container.querySelector('button[aria-label="Remove /external"]')).not.toBeNull();

    act(() => {
      root.unmount();
    });
    expect(env.removeListenerMock).toHaveBeenCalledTimes(1);
    expect(env.listeners.size).toBe(0);
  });

  it('does not overwrite externally added skills when adding or removing from stale UI state (FILE-60-6)', async () => {
    const existing: CustomSkill = {
      cmd: '/first',
      desc: 'First skill',
      systemPrompt: 'First prompt.',
    };
    env.store.customSkills = [existing];

    await act(async () => {
      root.render(React.createElement(CustomCommandsSection));
    });
    await flushMicrotasks();
    openSection(container);

    // Simulate external /create-skill writing directly to storage without yet firing onChanged.
    const externalSkill: CustomSkill = {
      cmd: '/from-create-skill',
      desc: 'Minted externally',
      systemPrompt: 'Distilled research prompt.',
    };
    env.store.customSkills = [existing, externalSkill];

    // User adds a new skill in Settings while UI state still only knows about /first.
    const triggerInput = container.querySelector<HTMLInputElement>('input[placeholder="/competitors"]')!;
    const descInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="Research the competitive landscape"]',
    )!;
    const promptArea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    const addBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Add command',
    )!;

    act(() => {
      setInputValue(triggerInput, '/second');
      setInputValue(descInput, 'Second skill');
      setInputValue(promptArea, 'Second prompt body.');
    });
    await act(async () => {
      addBtn.click();
    });
    await flushMicrotasks();

    const storedAfterAdd = env.store.customSkills as CustomSkill[];
    expect(storedAfterAdd.map((s) => s.cmd)).toEqual([
      '/first',
      '/from-create-skill',
      '/second',
    ]);

    // Now simulate another external write before removing /first.
    const externalSkill2: CustomSkill = {
      cmd: '/another-ext',
      desc: 'Another external skill',
      systemPrompt: 'Another prompt.',
    };
    env.store.customSkills = [...storedAfterAdd, externalSkill2];

    const removeFirstBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove /first"]',
    )!;
    await act(async () => {
      removeFirstBtn.click();
    });
    await flushMicrotasks();

    const storedAfterRemove = env.store.customSkills as CustomSkill[];
    expect(storedAfterRemove.map((s) => s.cmd)).toEqual([
      '/from-create-skill',
      '/second',
      '/another-ext',
    ]);
  });

  it('ignores stale initial storage read when a mutation runs before initial get resolves (FILE-60-6)', async () => {
    let resolveInitialGet!: (val: Record<string, unknown>) => void;
    let getCalls = 0;
    env.getMock.mockImplementation(() => {
      getCalls += 1;
      if (getCalls === 1) {
        return new Promise<Record<string, unknown>>((resolve) => {
          resolveInitialGet = resolve;
        });
      }
      return Promise.resolve({ customSkills: env.store.customSkills });
    });

    await act(async () => {
      root.render(React.createElement(CustomCommandsSection));
    });
    openSection(container);

    // Mutate while initial get is still pending.
    const triggerInput = container.querySelector<HTMLInputElement>('input[placeholder="/competitors"]')!;
    const promptArea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    const addBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Add command',
    )!;
    act(() => {
      setInputValue(triggerInput, '/fast');
      setInputValue(promptArea, 'Fast prompt.');
    });
    await act(async () => {
      addBtn.click();
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('/fast');

    // Now the stale initial get resolves with an empty list — must NOT overwrite /fast.
    await act(async () => {
      resolveInitialGet({ customSkills: [] });
      await Promise.resolve();
    });
    expect(container.textContent).toContain('/fast');
  });

  it('mutateStoredCustomSkills reads latest storage and persists transformed list', async () => {
    env.store.customSkills = [
      { cmd: '/existing', desc: 'Existing', systemPrompt: 'Prompt 1' },
    ];
    const next = await mutateStoredCustomSkills((latest) => [
      ...latest,
      { cmd: '/added', desc: 'Added', systemPrompt: 'Prompt 2' },
    ]);
    expect(next?.map((s) => s.cmd)).toEqual(['/existing', '/added']);
    expect((env.store.customSkills as CustomSkill[]).map((s) => s.cmd)).toEqual([
      '/existing',
      '/added',
    ]);
  });
});
