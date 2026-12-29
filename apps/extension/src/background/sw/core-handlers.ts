// ─────────────────────────────────────────────
// Core Domain Message Handlers Registry
// ─────────────────────────────────────────────

import { handleFetchCustomModels } from '../llm-client';
import { handleSearchLibrary, handleRecallDocs } from '../library-handlers';
import {
  handleLinkDocument, handleUnlinkDocument, handleListDocuments,
  handleGetDocument, handleDeleteDocument, handleGetDocumentCount, handleUpdateDocumentSelection
} from '../document-handlers';
import {
  handleCreateProject, handleListProjects, handleGetProject, handleUpdateProject, handleDeleteProject,
  handleCreateChat, handleListChats, handleDeleteChat, handleUpdateChat
} from '../project-handlers';
import {
  getToken, clearToken, handleSyncToDrive, handleImportFromDrive,
  handleReconcileFromDrive, handleEnsureProjectSubfolder, handleListDriveFiles,
  handleResetSyncStatus, handleSyncStatus
} from './drive-sync';
import { handleReindexLibrary } from './reindex';
import {
  handleCopilotStartDeviceFlow, handleCopilotPollToken, handleCopilotStatus,
  handleCopilotSignOut, handleCopilotCancelDeviceFlow, handleCopilotFetchModels
} from './copilot-handlers';
import {
  handleFetchUrlPreview, handleCaptureUrl, handleCapture,
  handleImportLocalMd, handleImportLocalPdf, handleImportLocalImages
} from './capture-import';
import {
  handleDeepResearch, handlePreviewDeepResearch, handleRefineResearchPlan, handleCancelTask
} from './research-runner';
import { handleCreateSkill } from './skill-handler';
import type { MessageHandler } from './chat-handlers';

export const coreMessageHandlers: Record<string, MessageHandler> = {
  // ── GitHub Copilot SSO ──
  COPILOT_START_DEVICE_FLOW: handleCopilotStartDeviceFlow,
  COPILOT_POLL_TOKEN: handleCopilotPollToken,
  COPILOT_STATUS: handleCopilotStatus,
  COPILOT_SIGN_OUT: handleCopilotSignOut,
  COPILOT_CANCEL_DEVICE_FLOW: handleCopilotCancelDeviceFlow,
  COPILOT_FETCH_MODELS: handleCopilotFetchModels,

  // ── Projects & Chats ──
  CREATE_PROJECT: handleCreateProject,
  LIST_PROJECTS: handleListProjects,
  GET_PROJECT: handleGetProject,
  UPDATE_PROJECT: handleUpdateProject,
  DELETE_PROJECT: handleDeleteProject,
  CREATE_CHAT: handleCreateChat,
  LIST_CHATS: handleListChats,
  UPDATE_CHAT: handleUpdateChat,
  DELETE_CHAT: handleDeleteChat,

  // ── Documents & Library ──
  CAPTURE_PAGE: handleCapture,
  LIST_DOCUMENTS: handleListDocuments,
  GET_DOCUMENT: handleGetDocument,
  DELETE_DOCUMENT: handleDeleteDocument,
  GET_DOCUMENT_COUNT: handleGetDocumentCount,
  UPDATE_DOCUMENT_SELECTION: handleUpdateDocumentSelection,
  LINK_DOCUMENT: handleLinkDocument,
  UNLINK_DOCUMENT: handleUnlinkDocument,
  SEARCH_LIBRARY: handleSearchLibrary,
  REINDEX_LIBRARY: handleReindexLibrary,
  RECALL_DOCS: handleRecallDocs,

  // ── Deep Research & Skills ──
  START_DEEP_RESEARCH: handleDeepResearch,
  PREVIEW_DEEP_RESEARCH: handlePreviewDeepResearch,
  REFINE_RESEARCH_PLAN: handleRefineResearchPlan,
  CREATE_SKILL: handleCreateSkill,
  CANCEL_TASK: handleCancelTask,

  // ── Link Following & Local Imports ──
  FETCH_URL_PREVIEW: handleFetchUrlPreview,
  CAPTURE_URL: handleCaptureUrl,
  IMPORT_LOCAL_MD: handleImportLocalMd,
  IMPORT_LOCAL_PDF: handleImportLocalPdf,
  IMPORT_LOCAL_IMAGES: handleImportLocalImages,

  // ── Models ──
  FETCH_CUSTOM_MODELS: handleFetchCustomModels,

  // ── Drive Sync (optional) ──
  GET_OAUTH_TOKEN_INTERACTIVE: () => getToken(true).then(token => ({ token })),
  GET_OAUTH_TOKEN_SILENT: () => getToken(false).then(token => ({ token })),
  CLEAR_OAUTH_TOKEN: () => clearToken().then(() => ({})),
  SYNC_TO_DRIVE: handleSyncToDrive,
  RESET_SYNC_STATUS: handleResetSyncStatus,
  IMPORT_FROM_DRIVE: handleImportFromDrive,
  RECONCILE_FROM_DRIVE: handleReconcileFromDrive,
  ENSURE_PROJECT_SUBFOLDER: handleEnsureProjectSubfolder,
  LIST_DRIVE_FILES: handleListDriveFiles,
  SYNC_STATUS: handleSyncStatus,
};
