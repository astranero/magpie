import type { MutableRefObject } from 'react';
import type { GroundingSource } from '../../lib/messages';
import type { ChatMessage } from '../types';

export type SetMessagesFn = React.Dispatch<React.SetStateAction<Record<string, ChatMessage[]>>>;
export type SetBoolMapFn = React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
export type SetStringMapFn = React.Dispatch<React.SetStateAction<Record<string, string>>>;
export type SetStringsMapFn = React.Dispatch<React.SetStateAction<Record<string, string[]>>>;

export interface BufferedDelta {
  chatId: string;
  assistantId: string;
  text: string;
}

export interface DeltaBufferState {
  deltaBufferRef: MutableRefObject<Map<string, BufferedDelta>>;
  pendingSourcesRef: MutableRefObject<Map<string, GroundingSource[]>>;
  rafPendingRef: MutableRefObject<number | null>;
  finalizedIdsRef: MutableRefObject<Set<string>>;
  setMessages: SetMessagesFn;
}

const PAGE_PREFIX_RE = /^\[📄 Current Page\]\s*/;

export function streamKey(chatId: string, assistantId: string): string {
  return `${chatId}::${assistantId}`;
}

export function patchMessageInList(
  list: ChatMessage[],
  targetId: string,
  patch: (m: ChatMessage) => ChatMessage
): ChatMessage[] | null {
  const idx = list.findIndex((x) => x.id === targetId);
  if (idx === -1) return null;
  const copy = [...list];
  copy[idx] = patch(copy[idx]);
  return copy;
}

export function updateAssistantField(
  setMessages: SetMessagesFn,
  chatId: string,
  assistantId: string,
  patch: Partial<ChatMessage>
): void {
  setMessages((prev) => {
    const list = prev[chatId] || [];
    const idx = list.findIndex((x) => x.id === assistantId);
    if (idx === -1) return prev;
    const cur = list[idx];
    const unchanged = (Object.keys(patch) as Array<keyof ChatMessage>).every((k) => cur[k] === patch[k]);
    if (unchanged) return prev;
    const copy = [...list];
    copy[idx] = { ...cur, ...patch };
    return { ...prev, [chatId]: copy };
  });
}

function takePendingSources(bufState: DeltaBufferState, key: string): GroundingSource[] | undefined {
  const sources = bufState.pendingSourcesRef.current.get(key);
  if (sources) bufState.pendingSourcesRef.current.delete(key);
  return sources;
}

function applySingleDeltaEntry(
  list: ChatMessage[],
  entry: BufferedDelta,
  stillStreaming: boolean,
  sources: GroundingSource[] | undefined
): ChatMessage[] {
  const patched = patchMessageInList(list, entry.assistantId, (m) => ({
    ...m,
    text: m.text + entry.text,
    streaming: stillStreaming,
    ...(sources ? { sources } : {}),
  }));
  if (patched) return patched;
  return [
    ...list,
    {
      id: entry.assistantId,
      role: 'assistant',
      text: entry.text,
      streaming: stillStreaming,
      ...(sources ? { sources } : {}),
    },
  ];
}

export function flushBufferedDeltas(bufState: DeltaBufferState): void {
  bufState.rafPendingRef.current = null;
  const pending = bufState.deltaBufferRef.current;
  if (pending.size === 0) return;
  const entries = Array.from(pending.values()).filter((e) => e.text.length > 0);
  pending.clear();
  if (entries.length === 0) return;

  const sourcesByKey = new Map<string, GroundingSource[]>();
  for (const entry of entries) {
    const key = streamKey(entry.chatId, entry.assistantId);
    const sources = takePendingSources(bufState, key);
    if (sources) sourcesByKey.set(key, sources);
  }

  bufState.setMessages((prev) => {
    let next = prev;
    for (const entry of entries) {
      const key = streamKey(entry.chatId, entry.assistantId);
      const stillStreaming = !bufState.finalizedIdsRef.current.has(key);
      const list = next[entry.chatId] || [];
      const updated = applySingleDeltaEntry(list, entry, stillStreaming, sourcesByKey.get(key));
      next = { ...next, [entry.chatId]: updated };
    }
    return next;
  });
}

export function pushBufferedDelta(
  bufState: DeltaBufferState,
  chatId: string,
  assistantId: string,
  text: string
): void {
  if (!text) return;
  const key = streamKey(chatId, assistantId);
  const cur = bufState.deltaBufferRef.current.get(key);
  if (cur) {
    cur.text += text;
  } else {
    bufState.deltaBufferRef.current.set(key, { chatId, assistantId, text });
  }
  if (bufState.rafPendingRef.current == null) {
    bufState.rafPendingRef.current = requestAnimationFrame(() => flushBufferedDeltas(bufState));
  }
}

export function clearPendingBufferFor(bufState: DeltaBufferState, chatId: string, assistantId: string): void {
  bufState.deltaBufferRef.current.delete(streamKey(chatId, assistantId));
}

export function clearPendingSourcesFor(bufState: DeltaBufferState, chatId: string, assistantId: string): void {
  bufState.pendingSourcesRef.current.delete(streamKey(chatId, assistantId));
}

export function applyStreamSources(
  bufState: DeltaBufferState,
  chatId: string,
  assistantId: string,
  sources: GroundingSource[]
): void {
  if (!Array.isArray(sources) || sources.length === 0) return;
  const key = streamKey(chatId, assistantId);
  bufState.pendingSourcesRef.current.set(key, sources);
  bufState.setMessages((prev) => {
    const patched = patchMessageInList(prev[chatId] || [], assistantId, (m) => ({ ...m, sources }));
    return patched ? { ...prev, [chatId]: patched } : prev;
  });
}

export function attachStreamImages(
  bufState: DeltaBufferState,
  chatId: string,
  assistantId: string,
  images: string[]
): void {
  if (images.length === 0) return;
  const key = streamKey(chatId, assistantId);
  const sources = takePendingSources(bufState, key);
  bufState.setMessages((prev) => {
    const list = prev[chatId] || [];
    const patched = patchMessageInList(list, assistantId, (m) => ({
      ...m,
      images,
      ...(sources ? { sources } : {}),
    }));
    return {
      ...prev,
      [chatId]: patched ?? [
        ...list,
        { id: assistantId, role: 'assistant', text: '', streaming: false, images, ...(sources ? { sources } : {}) },
      ],
    };
  });
}

export function replaceBufferedMessage(
  bufState: DeltaBufferState,
  chatId: string,
  assistantId: string,
  nextText: string
): void {
  clearPendingBufferFor(bufState, chatId, assistantId);
  const key = streamKey(chatId, assistantId);
  const stillStreaming = !bufState.finalizedIdsRef.current.has(key);
  const sources = takePendingSources(bufState, key);
  bufState.setMessages((prev) => {
    const list = prev[chatId] || [];
    const patched = patchMessageInList(list, assistantId, (m) => ({
      ...m,
      text: nextText,
      streaming: stillStreaming,
      ...(sources ? { sources } : {}),
    }));
    return {
      ...prev,
      [chatId]: patched ?? [
        ...list,
        { id: assistantId, role: 'assistant', text: nextText, streaming: stillStreaming, ...(sources ? { sources } : {}) },
      ],
    };
  });
}

export function finalizeBufferedMessage(bufState: DeltaBufferState, chatId: string, assistantId: string): void {
  if (bufState.finalizedIdsRef.current.size > 200) bufState.finalizedIdsRef.current.clear();
  bufState.finalizedIdsRef.current.add(streamKey(chatId, assistantId));
  if (bufState.rafPendingRef.current != null) {
    cancelAnimationFrame(bufState.rafPendingRef.current);
    bufState.rafPendingRef.current = null;
  }
  flushBufferedDeltas(bufState);
  updateAssistantField(bufState.setMessages, chatId, assistantId, { streaming: false });
}

export function appendMirrorMessageDelta(
  setMessages: SetMessagesFn,
  chatId: string,
  aId: string,
  text: string
): void {
  if (!text) return;
  setMessages((prev) => {
    const list = prev[chatId] || [];
    const patched = patchMessageInList(list, aId, (m) => ({ ...m, text: m.text + text, streaming: true }));
    return { ...prev, [chatId]: patched ?? [...list, { id: aId, role: 'assistant' as const, text, streaming: true }] };
  });
}

function normalizeMatchText(text: string): string {
  return (text || '').replace(PAGE_PREFIX_RE, '');
}

function matchKey(role: ChatMessage['role'], text: string): string {
  return `${role}\u0000${normalizeMatchText(text)}`;
}

function buildUnmatchedPersistedQueues(
  localList: ChatMessage[],
  persistedList: ChatMessage[]
): Map<string, string[]> {
  const persistedIds = new Set(persistedList.map((m) => m.id));
  const claimedIds = new Set(localList.map((m) => m.id).filter((id) => persistedIds.has(id)));
  const queues = new Map<string, string[]>();
  for (const pm of persistedList) {
    if (claimedIds.has(pm.id)) continue;
    const key = matchKey(pm.role, pm.text);
    const list = queues.get(key);
    if (list) list.push(pm.id);
    else queues.set(key, [pm.id]);
  }
  return queues;
}

export function findPersistedMessageId(
  localList: ChatMessage[],
  localId: string,
  persistedList: ChatMessage[]
): string | null {
  if (persistedList.some((m) => m.id === localId)) return localId;
  const persistedIds = new Set(persistedList.map((m) => m.id));
  const queues = buildUnmatchedPersistedQueues(localList, persistedList);
  for (const lm of localList) {
    if (lm.queued || persistedIds.has(lm.id)) continue;
    const matchedId = queues.get(matchKey(lm.role, lm.text))?.shift() ?? null;
    if (lm.id === localId) return matchedId;
  }
  return null;
}

export function reconcileUserMessageIds(
  localList: ChatMessage[],
  persistedList: ChatMessage[]
): ChatMessage[] | null {
  if (localList.length === 0 || persistedList.length === 0) return null;
  const persistedIds = new Set(persistedList.map((m) => m.id));
  const queues = buildUnmatchedPersistedQueues(localList, persistedList);
  let changed = false;
  const next = localList.map((lm) => {
    if (lm.role !== 'user' || lm.queued || persistedIds.has(lm.id)) return lm;
    const matchedId = queues.get(matchKey(lm.role, lm.text))?.shift();
    if (!matchedId || matchedId === lm.id) return lm;
    changed = true;
    return { ...lm, id: matchedId };
  });
  return changed ? next : null;
}
