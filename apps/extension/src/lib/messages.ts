// ─────────────────────────────────────────────
// Typed Service-Worker <-> Sidepanel Message Protocol
// ─────────────────────────────────────────────
// Single source of truth for streaming port frames and runtime broadcast
// action names shared between background/service-worker.ts and sidepanel/.

export const CHAT_STREAM_PORT = 'chat-stream' as const;

export interface GroundingSource {
  docId: string;
  docTitle: string;
  url?: string;
}

export type ChatStreamPortMessage =
  | { type: 'STATUS'; text: string }
  | { type: 'RESET' }
  | { type: 'REPLACE'; text: string }
  | { type: 'FOLLOWUPS'; items: string[] }
  | { type: 'SOURCES'; sources: GroundingSource[] }
  | { type: 'REASONING'; text: string }
  | { type: 'DELTA'; text: string }
  | { type: 'DONE'; fullText: string; images?: string[] }
  | { type: 'ERROR'; error: string };

export const RUNTIME_ACTION = {
  CHAT_DELTA: 'CHAT_DELTA',
  CHAT_RESET: 'CHAT_RESET',
  CHAT_REPLACE: 'CHAT_REPLACE',
  CHAT_REASONING: 'CHAT_REASONING',
  CHAT_STATE: 'CHAT_STATE',
  CHAT_FOLLOWUPS: 'CHAT_FOLLOWUPS',
  DEEP_RESEARCH_DELTA: 'DEEP_RESEARCH_DELTA',
  DEEP_RESEARCH_LOG: 'DEEP_RESEARCH_LOG',
  DEEP_RESEARCH_DONE: 'DEEP_RESEARCH_DONE',
  DEEP_RESEARCH_QUEUED: 'DEEP_RESEARCH_QUEUED',
  SYNC_PROGRESS: 'SYNC_PROGRESS',
  PREFILL_CHAT_INPUT: 'PREFILL_CHAT_INPUT',
} as const;

export type RuntimeAction = typeof RUNTIME_ACTION[keyof typeof RUNTIME_ACTION];

export type RuntimeBroadcastMessage =
  | { action: typeof RUNTIME_ACTION.CHAT_STATE; chatId: string; projectId: string; generating: boolean; prompt?: string }
  | { action: typeof RUNTIME_ACTION.CHAT_DELTA; chatId: string; text: string }
  | { action: typeof RUNTIME_ACTION.CHAT_RESET; chatId: string }
  | { action: typeof RUNTIME_ACTION.CHAT_REPLACE; chatId: string; text: string }
  | { action: typeof RUNTIME_ACTION.CHAT_REASONING; chatId: string; text: string }
  | { action: typeof RUNTIME_ACTION.CHAT_FOLLOWUPS; chatId: string; items: string[] }
  | { action: typeof RUNTIME_ACTION.DEEP_RESEARCH_DELTA; projectId: string; delta: string }
  | { action: typeof RUNTIME_ACTION.DEEP_RESEARCH_LOG; projectId?: string; status: string }
  | { action: typeof RUNTIME_ACTION.DEEP_RESEARCH_DONE; projectId: string; chatId?: string; error?: string; cancelled?: boolean }
  | { action: typeof RUNTIME_ACTION.DEEP_RESEARCH_QUEUED; projectId: string; position: number }
  | { action: typeof RUNTIME_ACTION.SYNC_PROGRESS; text: string }
  | { action: typeof RUNTIME_ACTION.PREFILL_CHAT_INPUT; text: string; tabId?: number };
