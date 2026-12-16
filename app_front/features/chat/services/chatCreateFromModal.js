/** Chat creation from the new-chat modal (plain, fork, build-plan). */
import { normalizeNewChatHarness, getSelectedNewChatHarness, syncNewChatHarnessUi, setNewChatCreateBusy, isEmbedWidgetMode } from './newChatHarnessState.js';
import { normalizeSdkMode } from '../../../../lib/sdk/sdk-mode.ts';
import { normalizeSdkUiMode } from '../../../../lib/sdk/sdk-ui-mode.ts';
import { t } from '../../../i18n/index.js';
import { closeNewChatModal, readTodoPlanReviewerCooperationModeFromModal } from '../views/newChatModal.js';
import { flushPendingPush } from '../../../lib/sdk-chat-history-store.js';
import { readChatTranscriptForHandoff, sendPromptWhenChatReady } from './harnessSwitch.js';
import * as api from '../../../core/api/index.js';
import { startDelegationFromParent, getDelegationApprovedPlanRevision, readDelegationPreviewExtra, readDelegationExecutionMode } from '../chatDelegations.js';
import { newChatModalState } from '../state/newChatModalState.js';
import { readNewChatTodoExecutionMode } from '../views/newChatTodoWorktreeRow.js';
import { normalizeModelValue, saveLastSelectedModel, saveLastSelectedHarness } from '../chatSettingsPrefs.js';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { resolveNewChatWorktreeTodoId } from './newChatLocation.js';
import { adoptCreatedChat, attachWidgetHostPinToCreatePayload, openCreatedForkChat, pinCreatedChatToHostIfWidget } from './chatCreation.js';
import { notifyWidgetParentPagePinChanged, syncWidgetPinUrlUi } from './chatWidgetPin.js';
import { notifySidebar } from './chatSidebarHooks.js';
import { resolveChatCreationWorkspaceContext } from './chatWorkspaceContext.js';
import { chatHost } from './chatHost.js';
import { crAlert } from '../../../lib/crDialogs.js';
import { readNewChatAccountFields } from '../../accounts/newChatAccount.js';
import { accountErrorMessage } from '../../accounts/accountsModel.js';
import { renderChatList } from './chatSidebarState.js';
import {
  clearNewChatFirstMessage,
  hasFailedNewChatAttachments,
  hasUploadingNewChatAttachments,
  readNewChatFirstMessage,
  readNewChatOpenAfterCreate,
} from '../views/newChatFirstMessage.js';

/**
 * Fields of the source chat read when forking or delegating from it.
 * @typedef {{
 *   id: string,
 *   cursorSessionId?: string,
 *   workspaceFile?: string,
 *   workspaceFolder?: string,
 *   agentTransport?: string,
 *   sdkMode?: string,
 *   sdkUiMode?: string,
 * }} ParentChatRef
 */

/**
 * Create a conversation fork or an agent-analysis sub-chat from the new-chat modal.
 *
 * @param {ParentChatRef} parentChat
 * @param {{
 *   title: string,
 *   harness: string,
 *   model: string,
 *   workspaceFile: string,
 *   workspaceFolder: string,
 *   message?: string,
 *   displayText?: string,
 *   analyze?: boolean,
 *   upToCreatedAt?: string,
 * }} values
 * @returns {Promise<void>}
 */
export async function createForkChatFromModal(parentChat, values) {
  const analyze = values.analyze === true;
  const cutPoint = typeof values.upToCreatedAt === 'string' ? values.upToCreatedAt.trim() : '';
  if (!analyze) {
    const historySynced = await flushPendingPush(
      parentChat.id,
      parentChat.cursorSessionId || ''
    );
    if (!historySynced) {
      void crAlert(t('sendBar.forkSyncFailed'));
      return;
    }
  }
  const workspaceFile = values.workspaceFile || parentChat.workspaceFile;
  const workspaceFolder = values.workspaceFolder || parentChat.workspaceFolder;
  /** @type {Record<string, any>} */
  const payload = {
    agentTransport: values.harness,
    model: values.model,
    workspaceFile,
    workspaceFolder,
    // Explicit account change only (empty when the selection equals the source chat's account).
    ...readNewChatAccountFields(values.harness, parentChat),
  };
  if (!analyze && cutPoint) payload.upToCreatedAt = cutPoint;
  if (!analyze && !cutPoint) {
    payload.sourceText = await readChatTranscriptForHandoff(parentChat);
  }
  if (values.title) payload.title = values.title;
  if (values.message) payload.message = values.message;
  if (analyze) payload.analyze = true;
  let data;
  try {
    data = await api.postChatFork(parentChat.id, payload);
  } catch (_) {
    void crAlert(t('chat.serverConnectionError'));
    return;
  }
  if (!data?.ok || !data.chat) {
    void crAlert(workspaceMismatchMessage(data)
      || accountErrorMessage(data)
      || data?.error || t('chat.createFailed', { detail: t('chat.unknownError') }));
    return;
  }
  const created = data.chat;
  created.agentTransport = normalizeNewChatHarness(created.agentTransport || values.harness);
  created.sdkMode = normalizeSdkMode(created.sdkMode);
  created.sdkUiMode = normalizeSdkUiMode(created.sdkUiMode);
  created.workspaceFile ||= workspaceFile;
  created.workspaceFolder ||= workspaceFolder;
  await pinCreatedChatToHostIfWidget(created);
  const sameHarness =
    normalizeNewChatHarness(parentChat.agentTransport || 'sdk') === created.agentTransport;
  const displayText =
    values.displayText ||
    (sameHarness ? t('chat.forkContinueDisplayText') : t('chat.harnessHandoffDisplayText'));
  const initialPrompt = data.initialPrompt || values.message || '';
  // Analysis sub-chats start empty. Keep only the parent reference as an
  // inherited instruction and send it together with the user's first message.
  const live = openCreatedForkChat(created, initialPrompt, analyze ? '' : displayText);
  syncWidgetPinUrlUi(live || created);
  notifyWidgetParentPagePinChanged();
  notifySidebar();
  closeNewChatModal({ focusChat: live });
}

/**
 * The server refuses a folder outside the chosen project (or an unknown project); say so
 * instead of the generic create error that hints at an API key.
 *
 * @param {{ code?: string } | null | undefined} data
 * @returns {string} '' for any other failure
 */
function workspaceMismatchMessage(data) {
  const code = data?.code;
  return code === 'workspace-scope-conflict' || code === 'workspace-unknown'
    ? t('chat.createWorkspaceMismatch') : '';
}

/**
 * Create a fresh Agent chat that implements the approved plan from the source chat.
 *
 * @param {ParentChatRef} parentChat
 * @param {import('../chatDelegations.js').DelegationStartValues & {
 *   workspaceFile: string,
 *   workspaceFolder: string,
 * }} values
 * @returns {Promise<void>}
 */
export async function createBuildPlanChatFromModal(parentChat, values) {
  if (!parentChat?.id) return;
  const result = await startDelegationFromParent(parentChat, {
    title: values.title,
    harness: values.harness,
    model: values.model,
    planRevision: getDelegationApprovedPlanRevision(),
    extraInstructions: readDelegationPreviewExtra(),
    sourceKind: values.sourceKind,
    historySeq: values.historySeq,
    createdAt: values.createdAt,
    textSnapshot: values.textSnapshot,
    contentHash: values.contentHash,
    executionMode: values.executionMode || readDelegationExecutionMode(parentChat),
  });
  if (!result?.ok) {
    if (result?.code === 'plan_revision_conflict') {
      void crAlert(result.error || t('chat.delegationPlanConflict'));
      return;
    }
    void crAlert(result?.error || t('chat.createFailed', { detail: t('chat.unknownError') }));
    return;
  }
  const created = result.chat;
  if (created?.id) {
    created.agentTransport = normalizeNewChatHarness(created.agentTransport || values.harness);
    created.sdkMode = created.sdkMode || values.executionMode || 'agent';
    created.sdkUiMode = normalizeSdkUiMode(created.sdkUiMode || parentChat.sdkUiMode);
    adoptCreatedChat(created);
  }
  notifySidebar();
  closeNewChatModal();
}

/**
 * Create a new chat from the modal values (folder and model; workspace from context).
 */
export function createChatFromModal() {
  if (newChatModalState.chatCreateInFlight) return;
  showNewChatCreateError('');
  // A workspace swipe settles into its change event after a short delay; a quick tap on
  // Create must not submit the previous workspace that the chips no longer show.
  /** @type {any} */ (document.getElementById('chat-new-workspace-picker'))?.flush?.();
  const modelSel = /** @type {HTMLSelectElement | null} */ (document.getElementById('chat-new-model-select'));
  const titleInput = /** @type {HTMLInputElement | null} */ (document.getElementById('chat-new-title-input'));
  const title = (titleInput?.value || '').trim();
  const chosenModel = normalizeModelValue(modelSel?.value);
  const harness = getSelectedNewChatHarness();
  syncNewChatHarnessUi(harness);
  const createBtn = /** @type {HTMLButtonElement | null} */ (document.getElementById('chat-new-create'));
  if (createBtn?.disabled) {
    const hint = document.getElementById('chat-new-sdk-hint');
    showNewChatCreateError(hint?.textContent?.trim() || t('chat.createUnavailable'));
    hint?.scrollIntoView({ block: 'nearest' });
    return;
  }
  chatRuntime.selectedModel = chosenModel;
  chatRuntime.selectedHarness = normalizeNewChatHarness(harness);
  saveLastSelectedModel(chosenModel);
  saveLastSelectedHarness(chatRuntime.selectedHarness);
  if (newChatModalState.todoAgentModalSubmit) {
    const submit = newChatModalState.todoAgentModalSubmit;
    const cooperationMode = newChatModalState.todoAgentModalPlanReviewerMode
      ? readTodoPlanReviewerCooperationModeFromModal()
      : undefined;
    // Read the switch and the picked workspace before closing resets the modal.
    const background = newChatModalState.todoAgentModalBackground && !readNewChatOpenAfterCreate();
    const workspaceFile = String(chatRuntime.selectedWorkspaceFile || '');
    const workspaceFolder = String(chatRuntime.selectedWorkspaceFolder || '');
    const executionMode = readNewChatTodoExecutionMode();
    newChatModalState.todoAgentModalSubmit = null;
    newChatModalState.todoAgentModalPlanReviewerMode = false;
    closeNewChatModal();
    void submit({
      harness: chatRuntime.selectedHarness,
      model: chosenModel,
      workspaceFile,
      workspaceFolder,
      background,
      ...(executionMode ? { executionMode } : {}),
      ...(cooperationMode ? { planReviewerCooperationMode: cooperationMode } : {}),
    });
    return;
  }
  chatHost.ensureEmbedNewChatFolderSelect();
  const createCtx = resolveChatCreationWorkspaceContext();
  if (!createCtx.workspaceFile) {
    void crAlert(t('chat.noWorkspaceSelected'));
    return;
  }
  if (!createCtx.workspaceFolder) {
    if (isEmbedWidgetMode()) {
      void crAlert(t('chat.widgetMissingWorkspaceFolder'));
    } else {
      void crAlert(t('chat.selectFolderInNewChatForm'));
    }
    return;
  }
  const monitorParent = newChatModalState.monitorSourceChatId
    ? chats.find((entry) => entry.id === newChatModalState.monitorSourceChatId)
    : null;
  const forkParent = newChatModalState.forkSourceChatId
    ? chats.find((entry) => entry.id === newChatModalState.forkSourceChatId)
    : null;
  const sourceParent = monitorParent || forkParent;
  if (sourceParent?.id) {
    newChatModalState.chatCreateInFlight = true;
    setNewChatCreateBusy(true);
    // The workspace picker is hidden for a fork, so the modal's workspace is only
    // a guess: for a folder-only parent (or a folder missing from the catalog) it
    // is the header workspace with its first folder, which silently moved the
    // fork elsewhere. Without an explicit location choice the server inherits
    // the parent's own workspace and folder.
    const inheritParentWorkspace = !newChatModalState.newChatLocationUserTouched;
    const values = {
      title,
      harness,
      model: chosenModel,
      workspaceFile: inheritParentWorkspace ? '' : createCtx.workspaceFile,
      workspaceFolder: inheritParentWorkspace ? '' : createCtx.workspaceFolder,
    };
    if (forkParent?.id && newChatModalState.forkUpToCreatedAt) values.upToCreatedAt = newChatModalState.forkUpToCreatedAt;
    if (monitorParent?.id) {
      values.analyze = true;
      if (!values.title) {
        values.title = t('chat.monitorDefaultTitle', { title: monitorParent.title || 'Chat' });
      }
    }
    void createForkChatFromModal(sourceParent, values).finally(() => {
      newChatModalState.chatCreateInFlight = false;
      setNewChatCreateBusy(false);
    });
    return;
  }
  const passMessageParent = newChatModalState.passMessageSourceChatId
    ? chats.find((entry) => entry.id === newChatModalState.passMessageSourceChatId)
    : null;
  if (passMessageParent?.id) {
    newChatModalState.chatCreateInFlight = true;
    setNewChatCreateBusy(true);
    const values = {
      title,
      harness,
      model: chosenModel,
      workspaceFile: createCtx.workspaceFile,
      workspaceFolder: createCtx.workspaceFolder,
      sourceKind: 'message',
      historySeq: newChatModalState.passMessageMeta.historySeq,
      createdAt: newChatModalState.passMessageMeta.createdAt,
      textSnapshot: newChatModalState.passMessageMeta.text,
      executionMode: readDelegationExecutionMode(passMessageParent),
    };
    if (!values.title) {
      values.title = t('chat.passMessageDefaultTitle', { title: passMessageParent.title || 'Chat' });
    }
    void createBuildPlanChatFromModal(passMessageParent, values).finally(() => {
      newChatModalState.chatCreateInFlight = false;
      setNewChatCreateBusy(false);
    });
    return;
  }
  const buildPlanParent = newChatModalState.buildPlanSourceChatId
    ? chats.find((entry) => entry.id === newChatModalState.buildPlanSourceChatId)
    : null;
  if (buildPlanParent?.id) {
    newChatModalState.chatCreateInFlight = true;
    setNewChatCreateBusy(true);
    const values = {
      title,
      harness,
      model: chosenModel,
      workspaceFile: createCtx.workspaceFile,
      workspaceFolder: createCtx.workspaceFolder,
    };
    if (!values.title) {
      values.title = t('chat.buildPlanDefaultTitle', { title: buildPlanParent.title || 'Chat' });
    }
    void createBuildPlanChatFromModal(buildPlanParent, values).finally(() => {
      newChatModalState.chatCreateInFlight = false;
      setNewChatCreateBusy(false);
    });
    return;
  }
  if (hasUploadingNewChatAttachments()) {
    void crAlert(t('chat.newAttachStillUploading'));
    return;
  }
  if (hasFailedNewChatAttachments()) {
    void crAlert(t('chat.newAttachNotSent'));
    return;
  }
  const firstMessage = readNewChatFirstMessage();
  const openAfterCreate = readNewChatOpenAfterCreate();
  newChatModalState.chatCreateInFlight = true;
  setNewChatCreateBusy(true);
  const payload = {
    workspaceFile: createCtx.workspaceFile,
    workspaceFolder: createCtx.workspaceFolder,
    model: chosenModel,
    agentTransport: harness,
    sdkMode: 'agent',
    sdkUiMode: 'compact',
  };
  if (title) payload.title = title;
  Object.assign(payload, readNewChatAccountFields(harness));
  // Opened chats send the first message through their own pane (same path as the send bar);
  // a background chat has no pane, so the server starts the first run itself.
  if (firstMessage.prompt && !openAfterCreate) {
    payload.initialMessage = firstMessage.prompt;
    payload.initialDisplayText = firstMessage.displayText;
  }
  const worktreeTodoId = resolveNewChatWorktreeTodoId();
  if (worktreeTodoId) payload.worktreeTodoId = worktreeTodoId;
  showNewChatCreateError('');
  void attachWidgetHostPinToCreatePayload(payload)
    .then(() => api.postChat(payload))
    .then((data) => {
      if (!data.ok) {
        showNewChatCreateError(workspaceMismatchMessage(data)
          || accountErrorMessage(data)
          || t('chat.createFailed', { detail: data.error || t('chat.unknownError') }));
        return;
      }
      const chat = data.chat;
      chat.agentTransport = normalizeNewChatHarness(chat.agentTransport);
      chat.sdkMode = normalizeSdkMode(chat.sdkMode);
      chat.sdkUiMode = normalizeSdkUiMode(chat.sdkUiMode);
      if (typeof data.chat?.widgetPinnedUrl === 'string' && data.chat.widgetPinnedUrl.trim()) {
        chat.widgetPinnedUrl = data.chat.widgetPinnedUrl.trim();
      }
      // A background chat whose first run did not start never got the message: keep it.
      const messageLost = !openAfterCreate && firstMessage.prompt && data.initialRun?.started === false;
      if (!messageLost) clearNewChatFirstMessage();
      if (!openAfterCreate) {
        adoptBackgroundChat(chat, firstMessage.prompt, data.initialRun);
        closeNewChatModal();
        return;
      }
      const live = adoptCreatedChat(chat);
      if (firstMessage.prompt) sendPromptWhenChatReady(live, firstMessage.prompt, firstMessage.displayText);
      syncWidgetPinUrlUi(live);
      notifyWidgetParentPagePinChanged();
      closeNewChatModal({ focusChat: live });
    })
    .catch((err) => {
      // The modal stays open with the typed message; the error is shown inline so a dead
      // server never looks like an ignored click.
      showNewChatCreateError(err?.name === 'AbortError' ? t('chat.createTimeout') : t('chat.serverConnectionError'));
    })
    .finally(() => {
      newChatModalState.chatCreateInFlight = false;
      setNewChatCreateBusy(false);
    });
}

/**
 * Show (or clear, with an empty string) the persistent error line above the modal buttons.
 * @param {string} message
 */
function showNewChatCreateError(message) {
  const node = document.getElementById('chat-new-create-error');
  if (!node) {
    if (message) void crAlert(message);
    return;
  }
  node.textContent = message;
  node.hidden = !message;
  if (message) node.scrollIntoView({ block: 'nearest' });
}

/**
 * Add a chat created "in background" to the sidebar without opening or selecting it.
 *
 * @param {{ id?: string }} chat
 * @param {string} prompt first message (may be empty)
 * @param {{ started?: boolean, error?: string } | undefined} initialRun server start result
 */
function adoptBackgroundChat(chat, prompt, initialRun) {
  if (!chat?.id) return;
  const existing = chats.find((entry) => entry.id === chat.id);
  const live = existing || chat;
  if (!existing) chats.push(chat);
  renderChatList();
  notifySidebar();
  if (prompt) chatHost.maybeAutoNameNewChat?.(live, prompt);
  if (prompt && initialRun && initialRun.started === false) {
    void crAlert(t('chat.newBackgroundStartFailed', { detail: initialRun.error || t('chat.unknownError') }));
  }
}
