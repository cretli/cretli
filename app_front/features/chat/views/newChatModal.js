/** New-chat modal: open/close, focus handling and keyboard capture. */
import { loadPickerUsage } from '../services/pickerUsage.js';
import { getAccountListingSnapshot, loadAccountListing, resetNewChatAccountChoice, syncNewChatAccountRow } from '../../accounts/newChatAccount.js';
import { chatWorktreeTodoId } from '../../sidebar/sidebarOnlyActiveFilter.js';
import { ensureHarnessDefaultsLoaded, applyDefaultNewChatHarnessToModal } from '../../settings/models/harnessSettings.js';
import { initModal } from '../../../lib/modal.js';
import {
  readLastDelegationExecutor,
  prepareMessageDelegationModal,
  prepareBuildPlanModal,
  clearDelegationPlanPreview,
} from '../chatDelegations.js';
import { t } from '../../../i18n/index.js';
import { workspaceIconImageUrl } from '../../sidebar/sidebarWorkspaceMarker.js';
import { readNewChatLocationFavorites } from '../newChatLocationOptions.js';
import { buildNewChatRecency, sortWorkspacesByRecency } from '../newChatRecency.js';
import { resolveWorkspaceDefaultFolder } from '../newChatDefaultFolder.js';
import {
  newChatWorkspaceRowValue,
  selectedNewChatWorkspaceValue,
  withNewChatClones,
  listNewChatWorkspaces,
} from '../newChatWorkspaceRows.js';
import { readLastNewChatExecutor } from '../services/newChatLastSelection.js';
import {
  getSelectedNewChatHarness,
  localChatHarnessIds,
  newChatHarnessStatusTracker,
  newChatModelCatalogChecked,
  normalizeNewChatHarness,
  refreshLocalChatHarnessOptions,
  refreshNewChatUsageLimits,
  selectNewChatHarness,
  syncNewChatAgentModelPicker,
  syncNewChatHarnessUi,
  hydrateNewChatHarnessCache,
  restoreNewChatProfileModels,
  isEmbedWidgetMode,
} from '../services/newChatHarnessState.js';
import {
  applyLateDefaultNewChatHarness,
  applyNewChatModalForkLabels,
  getNewChatModalSourceChat,
  refreshNewChatHarnessStatus,
} from '../services/newChatHarnessStatus.js';
import {
  findActiveWorktreeChat,
  newChatLocationRequests,
  newChatLocationWorktrees,
  normalizeFolderForCompare,
} from '../services/newChatLocation.js';
import { newChatModalState } from '../state/newChatModalState.js';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { chatHost } from '../services/chatHost.js';
import { crAlert } from '../../../lib/crDialogs.js';
import {
  resetNewChatFirstMessage,
  saveNewChatDraft,
  stopNewChatDictation,
  syncNewChatOptionalFields,
  syncNewChatWorkspaceHeading,
} from './newChatFirstMessage.js';

const WORKSPACE_RECENT_FIRST_KEY = 'cretli.newChat.workspaceRecentFirst';

/** Workspace chooser order: most recently used first (default) or the configured order. */
function workspaceRecentFirst() {
  try {
    return localStorage.getItem(WORKSPACE_RECENT_FIRST_KEY) !== '0';
  } catch {
    return true;
  }
}

/**
 * The "Recent first" switch beside the Workspace heading; flipping it re-renders the chooser.
 *
 * @param {boolean} hidden true when the chooser itself is hidden
 */
function syncWorkspaceSortToggle(hidden) {
  const wrap = document.getElementById('chat-new-workspace-sort');
  const toggle = document.getElementById('chat-new-workspace-sort-toggle');
  if (!(wrap instanceof HTMLElement) || !(toggle instanceof HTMLElement)) return;
  wrap.hidden = hidden;
  toggle.setAttribute('aria-checked', workspaceRecentFirst() ? 'true' : 'false');
  if (toggle.dataset.wired === '1') return;
  toggle.dataset.wired = '1';
  const flip = () => {
    try {
      localStorage.setItem(WORKSPACE_RECENT_FIRST_KEY, workspaceRecentFirst() ? '0' : '1');
    } catch {
      /* storage unavailable: the order stays as is */
    }
    syncNewChatWorkspacePicker(false);
  };
  toggle.addEventListener('click', flip);
  document.getElementById('chat-new-workspace-sort-label')?.addEventListener('click', flip);
}

/** True when the modal's workspace/project cannot be changed (anchored to a source chat or fixed-target todo flow). */
function isNewChatWorkspaceAnchored() {
  return Boolean(getNewChatModalSourceChat())
    || Boolean(newChatModalState.todoAgentModalSubmit && !newChatModalState.todoAgentModalAllowWorkspacePick);
}

/**
 * Todo starts never use the manual location picker when the target workspace is fixed or
 * holds at most one folder (worktrees are controlled by the dedicated todo worktree switch).
 */
function shouldHideTodoLocationField() {
  if (!newChatModalState.todoAgentModalSubmit) return false;
  if (!newChatModalState.todoAgentModalAllowWorkspacePick) return true;
  const folderSel = document.getElementById('chat-new-folder-select');
  const folderCount = folderSel instanceof HTMLSelectElement
    ? Array.from(folderSel.options).filter((opt) => opt.value).length
    : 0;
  return folderCount <= 1;
}

/**
 * Quick workspace chooser (swipe / tap) at the top of the Workspace section. Hidden when the
 * chat is anchored to a source chat (fork, monitor, delegation), a fixed-target todo action,
 * or only one workspace exists.
 *
 * @param {boolean} anchored true when the workspace must stay fixed
 */
function syncNewChatWorkspacePicker(anchored) {
  const row = document.getElementById('chat-new-workspace-row');
  const picker = /** @type {any} */ (document.getElementById('chat-new-workspace-picker'));
  if (!(row instanceof HTMLElement) || !picker) return;
  const configured = listNewChatWorkspaces(chatRuntime.workspaces);
  const workspaces = withNewChatClones(workspaceRecentFirst()
    ? sortWorkspacesByRecency(configured, buildNewChatRecency(chats, configured))
    : configured);
  row.hidden = anchored || workspaces.length < 2;
  syncWorkspaceSortToggle(row.hidden);
  syncNewChatWorkspaceHeading();
  if (row.hidden) return;
  picker.items = workspaces.map((w) => ({
    value: newChatWorkspaceRowValue(w),
    label: w.name || w.workspaceFile,
    color: w.color || '',
    icon: workspaceIconImageUrl(w.icon) ? '' : (w.icon || ''),
    iconSrc: workspaceIconImageUrl(w.icon) || undefined,
  }));
  picker.value = selectedNewChatWorkspaceValue(
    workspaces,
    chatRuntime.selectedWorkspaceFile || '',
    chatRuntime.selectedWorkspaceFolder || '',
  );
  if (picker.dataset.wired === '1') return;
  picker.dataset.wired = '1';
  picker.addEventListener('cr-change', (event) => {
    const value = String(event.detail?.value || '');
    const workspace = withNewChatClones(listNewChatWorkspaces(chatRuntime.workspaces))
      .find((w) => newChatWorkspaceRowValue(w) === value);
    if (!workspace) return;
    newChatModalState.newChatWorkspaceUserTouched = true;
    chatRuntime.selectedWorkspaceFile = workspace.workspaceFile;
    chatRuntime.selectedWorkspaceFolder = workspace.cloneFolder || resolveWorkspaceDefaultFolder(workspace);
    // A worktree target belongs to the previous workspace.
    newChatModalState.newChatWorktreeTarget = null;
    newChatModalState.newChatLocationUserTouched = false;
    chatHost.chatController.renderWorkspacesSelects();
    chatHost.ensureEmbedNewChatFolderSelect();
    void chatHost.syncNewChatWorktreeRow();
    newChatModalState.chatNewFolderDropdownApi?.refresh?.();
    if (newChatModalState.todoAgentModalSubmit) {
      syncNewChatOptionalFields({
        collapsible: false,
        hideName: true,
        hideLocation: shouldHideTodoLocationField(),
      });
    }
  });
}

export function openNewChatModal(options = {}) {
  // Restore the last known models/readiness (also after a reload) before anything renders.
  hydrateNewChatHarnessCache();
  ++newChatModalState.newChatLocationGeneration;
  const locationGeneration = newChatModalState.newChatLocationGeneration;
  newChatLocationWorktrees.clear();
  newChatLocationRequests.clear();
  newChatModalState.newChatLocationUserTouched = false;
  newChatModalState.newChatWorkspaceUserTouched = false;
  const locationPicker = document.getElementById('chat-new-location');
  if (locationPicker) locationPicker.favoritesOnly = readNewChatLocationFavorites().size > 0;
  const combinedPicker = document.getElementById('chat-new-agent-model');
  if (combinedPicker) combinedPicker.favoritesOnly = chatHost.chatPresets.getPresets().length > 0
  if (combinedPicker) combinedPicker.availableOnly = true;
  newChatModelCatalogChecked.clear();
  newChatModalState.newChatHarnessUserTouched = false;
  newChatModalState.newChatModelUserTouched = false;
  resetNewChatAccountChoice();
  const knownAccounts = getAccountListingSnapshot();
  const accounts = loadAccountListing();
  newChatModalState.newChatHarnessExplicitChoice = false;
  // Refresh settings defaults in the background; never let the late result override a
  // harness the user picked (or that was resolved from a source chat) after opening.
  void ensureHarnessDefaultsLoaded().then(() => {
    applyLateDefaultNewChatHarness();
  });
  if (!newChatModalState.chatNewModalApi) return;
  const requestedForkId =
    options && typeof options.forkFromChatId === 'string' ? options.forkFromChatId.trim() : '';
  const requestedMonitorId =
    options && typeof options.monitorFromChatId === 'string'
      ? options.monitorFromChatId.trim()
      : '';
  const requestedBuildPlanId =
    options && typeof options.buildPlanFromChatId === 'string'
      ? options.buildPlanFromChatId.trim()
      : '';
  const requestedPassMessageId =
    options && typeof options.passMessageFromChatId === 'string'
      ? options.passMessageFromChatId.trim()
      : '';
  const forkChat = requestedForkId ? chats.find((entry) => entry.id === requestedForkId) : null;
  const monitorChat = requestedMonitorId
    ? chats.find((entry) => entry.id === requestedMonitorId)
    : null;
  const buildPlanChat = requestedBuildPlanId
    ? chats.find((entry) => entry.id === requestedBuildPlanId)
    : null;
  const passMessageChat = requestedPassMessageId
    ? chats.find((entry) => entry.id === requestedPassMessageId)
    : null;
  if (
    (requestedForkId && !forkChat) ||
    (requestedMonitorId && !monitorChat) ||
    (requestedBuildPlanId && !buildPlanChat) ||
    (requestedPassMessageId && !passMessageChat)
  ) {
    newChatModalState.forkSourceChatId = null;
    newChatModalState.forkUpToCreatedAt = null;
    newChatModalState.monitorSourceChatId = null;
    newChatModalState.buildPlanSourceChatId = null;
    newChatModalState.passMessageSourceChatId = null;
    void crAlert(t('chat.noActiveChat'));
    return;
  }
  const requestedCut =
    options && typeof options.upToCreatedAt === 'string' ? options.upToCreatedAt.trim() : '';
  if (monitorChat) {
    newChatModalState.monitorSourceChatId = monitorChat.id;
    newChatModalState.forkSourceChatId = null;
    newChatModalState.forkUpToCreatedAt = null;
    newChatModalState.buildPlanSourceChatId = null;
    newChatModalState.passMessageSourceChatId = null;
  } else if (passMessageChat) {
    newChatModalState.passMessageSourceChatId = passMessageChat.id;
    newChatModalState.passMessageMeta = {
      historySeq: Number(options.historySeq) > 0 ? Number(options.historySeq) : 0,
      createdAt: typeof options.createdAt === 'string' ? options.createdAt.trim() : '',
      text: typeof options.text === 'string' ? options.text : '',
    };
    newChatModalState.forkSourceChatId = null;
    newChatModalState.forkUpToCreatedAt = null;
    newChatModalState.monitorSourceChatId = null;
    newChatModalState.buildPlanSourceChatId = null;
  } else if (buildPlanChat) {
    newChatModalState.buildPlanSourceChatId = buildPlanChat.id;
    newChatModalState.forkSourceChatId = null;
    newChatModalState.forkUpToCreatedAt = null;
    newChatModalState.monitorSourceChatId = null;
    newChatModalState.passMessageSourceChatId = null;
  } else {
    newChatModalState.forkSourceChatId = forkChat?.id || null;
    newChatModalState.forkUpToCreatedAt = forkChat && requestedCut ? requestedCut : null;
    newChatModalState.monitorSourceChatId = null;
    newChatModalState.buildPlanSourceChatId = null;
    newChatModalState.passMessageSourceChatId = null;
  }
  const sourceChat = monitorChat || passMessageChat || buildPlanChat || forkChat;
  applyDefaultNewChatHarnessToModal();
  const harnessSel = document.getElementById('chat-new-harness-select');
  const lastExecutor = (buildPlanChat || passMessageChat)
    ? readLastDelegationExecutor()
    : sourceChat || (typeof options?.harness === 'string' && options.harness.trim())
      ? { harness: '', model: '' }
      : readLastNewChatExecutor();
  if (harnessSel instanceof HTMLSelectElement && typeof options?.harness === 'string' && options.harness.trim()) {
    selectNewChatHarness(harnessSel, normalizeNewChatHarness(options.harness));
  } else if (harnessSel instanceof HTMLSelectElement && sourceChat) {
    selectNewChatHarness(harnessSel, normalizeNewChatHarness(sourceChat.agentTransport || 'sdk'));
  } else if (harnessSel instanceof HTMLSelectElement && lastExecutor.harness) {
    selectNewChatHarness(harnessSel, normalizeNewChatHarness(lastExecutor.harness));
  }
  // Remember that the modal resolved a harness explicitly so a late settings default cannot replace it.
  newChatModalState.newChatHarnessExplicitChoice = !!(
    sourceChat ||
    lastExecutor.harness ||
    (typeof options?.harness === 'string' && options.harness.trim())
  );
  const requestedRawHarness = (
    (typeof options?.harness === 'string' && options.harness.trim())
    || (sourceChat && typeof sourceChat.agentTransport === 'string' ? sourceChat.agentTransport.trim() : '')
  ).toLowerCase();
  void refreshLocalChatHarnessOptions().then(() => {
    // A local id can only be preserved once the enabled-local allowlist loaded.
    // If the modal was opened directly on a local source chat, correct the select
    // after the async refresh instead of letting it collapse to sdk.
    if (newChatModalState.newChatHarnessUserTouched || !requestedRawHarness || !localChatHarnessIds.has(requestedRawHarness)) return;
    const select = document.getElementById('chat-new-harness-select');
    if (select instanceof HTMLSelectElement && select.value !== requestedRawHarness) {
      select.value = requestedRawHarness;
      syncNewChatHarnessUi(requestedRawHarness);
    }
  });
  const preferredWorkspaceFile =
    options && typeof options.workspaceFile === 'string' ? options.workspaceFile.trim() : '';
  const preferredWorkspaceFolder =
    options && typeof options.workspaceFolder === 'string' ? options.workspaceFolder.trim() : '';
  const ctx = chatHost.getWorkspaceContextForChat();
  // The active chat's worktree is the default target; it only applies when no
  // explicit workspace points elsewhere.
  // A todo start picks its folder through the todo's worktree switch instead.
  const worktreeChat = sourceChat || newChatModalState.todoAgentModalSubmit ? null : findActiveWorktreeChat();
  const worktreeMatches = Boolean(worktreeChat) && (
    !preferredWorkspaceFolder ||
    normalizeFolderForCompare(preferredWorkspaceFolder) ===
      normalizeFolderForCompare(worktreeChat.workspaceFolder)
  );
  newChatModalState.newChatWorktreeTarget = worktreeMatches
    ? {
      todoId: chatWorktreeTodoId(worktreeChat),
      workspaceFile: String(worktreeChat.workspaceFile || ''),
      workspaceFolder: String(worktreeChat.workspaceFolder || ''),
    }
    : null;
  chatRuntime.selectedWorkspaceFile =
    preferredWorkspaceFile ||
    sourceChat?.workspaceFile ||
    (worktreeMatches ? worktreeChat.workspaceFile : '') ||
    ctx?.workspaceFile ||
    (chatRuntime.workspaces[0] && chatRuntime.workspaces[0].workspaceFile) ||
    null;
  // Without an explicit target (fork source, caller folder, active worktree) the folder is
  // always the workspace's configured default, never the last one picked.
  chatRuntime.selectedWorkspaceFolder =
    preferredWorkspaceFolder ||
    sourceChat?.workspaceFolder ||
    (worktreeMatches ? worktreeChat.workspaceFolder : '') ||
    resolveWorkspaceDefaultFolder(
      (chatRuntime.workspaces || []).find((w) => w.workspaceFile === chatRuntime.selectedWorkspaceFile),
    ) ||
    ctx?.workspaceFolder ||
    null;
  void chatHost.syncNewChatWorktreeRow();
  chatHost.chatController.renderWorkspacesSelects();
  chatHost.ensureEmbedNewChatFolderSelect();
  const model = document.getElementById('chat-new-model-select');
  const initialHarness = getSelectedNewChatHarness();
  const preferredModel = lastExecutor.model || sourceChat?.model || chatRuntime.selectedModel || 'auto';
  syncNewChatAccountRow(initialHarness);
  restoreNewChatProfileModels(initialHarness);
  chatRuntime.chatModelSelectApi.refreshNewChatModelPicker(initialHarness, { preferredModel });
  const applyAccounts = () => {
    if (locationGeneration !== newChatModalState.newChatLocationGeneration) return;
    const selected = getSelectedNewChatHarness();
    syncNewChatAccountRow(selected);
    if (selected !== initialHarness || newChatModalState.newChatModelUserTouched) return;
    if (restoreNewChatProfileModels(selected)) {
      chatRuntime.chatModelSelectApi.refreshNewChatModelPicker(selected, { preferredModel });
      syncNewChatHarnessUi(selected);
    }
    syncNewChatAgentModelPicker();
  };
  void accounts.then((listing) => { if (listing !== knownAccounts) applyAccounts(); });
  // Fresh usage can move the preselection to a less used account.
  if (!isEmbedWidgetMode()) void loadPickerUsage().then((changed) => { if (changed) applyAccounts(); });
  if (model) {
    newChatModalState.chatNewModelDropdownApi?.refresh?.();
  }
  syncNewChatAgentModelPicker();
  newChatModalState.chatNewFolderDropdownApi?.refresh?.();
  syncNewChatWorkspacePicker(isNewChatWorkspaceAnchored());
  const titleInput = document.getElementById('chat-new-title-input');
  if (titleInput) {
    titleInput.value = monitorChat
      ? t('chat.monitorDefaultTitle', { title: monitorChat.title || 'Chat' })
      : passMessageChat
        ? t('chat.passMessageDefaultTitle', { title: passMessageChat.title || 'Chat' })
        : buildPlanChat
        ? t('chat.buildPlanDefaultTitle', { title: buildPlanChat.title || 'Chat' })
        : '';
    titleInput.placeholder = t('chat.optionalNamePlaceholder');
  }
  const harness = getSelectedNewChatHarness();
  if (!localChatHarnessIds.has(harness)) newChatHarnessStatusTracker.selectHarness(harness);
  // Mirror readiness immediately; background checks keep the selected status current.
  syncNewChatHarnessUi(harness);
  applyNewChatModalForkLabels();
  // The first message / background switch only applies to a plain new chat.
  const plainNewChat = !sourceChat && !newChatModalState.todoAgentModalSubmit;
  resetNewChatFirstMessage(
    plainNewChat,
    Boolean(newChatModalState.todoAgentModalSubmit && newChatModalState.todoAgentModalBackground),
  );
  // A caller-chosen folder other than the workspace default stays visible, like a worktree target.
  const defaultFolder = resolveWorkspaceDefaultFolder(
    (chatRuntime.workspaces || []).find((w) => w.workspaceFile === chatRuntime.selectedWorkspaceFile),
  );
  const todoStart = Boolean(newChatModalState.todoAgentModalSubmit);
  const hideLocation = shouldHideTodoLocationField();
  syncNewChatOptionalFields({
    collapsible: plainNewChat,
    hideName: todoStart,
    hideLocation,
    showName: Boolean(titleInput instanceof HTMLInputElement && titleInput.value.trim()),
    showLocation: Boolean(newChatModalState.newChatWorktreeTarget) || Boolean(
      preferredWorkspaceFolder && defaultFolder &&
      normalizeFolderForCompare(preferredWorkspaceFolder) !== normalizeFolderForCompare(defaultFolder),
    ),
  });
  const activeBeforeOpen = document.activeElement;
  newChatModalState.newChatModalReturnFocus = activeBeforeOpen instanceof HTMLElement ? activeBeforeOpen : null;
  newChatModalState.chatNewModalApi.open();
  void refreshNewChatUsageLimits();
  void chatHost.loadWorkspaces().then(() => {
    if (locationGeneration !== newChatModalState.newChatLocationGeneration) return;
    // A workspace the user picked while the list loaded wins over the caller's preferred one.
    const workspaceTouched = newChatModalState.newChatWorkspaceUserTouched;
    chatRuntime.selectedWorkspaceFile =
      (!workspaceTouched ? preferredWorkspaceFile : '') ||
      chatRuntime.selectedWorkspaceFile ||
      chatHost.getWorkspaceContextForChat()?.workspaceFile ||
      chatRuntime.selectedWorkspaceFile;
    chatRuntime.selectedWorkspaceFolder =
      (!workspaceTouched && !newChatModalState.newChatLocationUserTouched ? preferredWorkspaceFolder : '') ||
      chatRuntime.selectedWorkspaceFolder ||
      chatHost.getWorkspaceContextForChat()?.workspaceFolder ||
      chatRuntime.selectedWorkspaceFolder;
    chatHost.chatController.renderWorkspacesSelects();
    chatHost.ensureEmbedNewChatFolderSelect();
    syncNewChatWorkspacePicker(isNewChatWorkspaceAnchored());
    if (newChatModalState.todoAgentModalSubmit) {
      syncNewChatOptionalFields({
        collapsible: false,
        hideName: true,
        hideLocation: shouldHideTodoLocationField(),
      });
    }
    void chatHost.syncNewChatWorktreeRow({ keepSelection: true });
    if (!newChatModalState.newChatModelUserTouched) {
      const m = document.getElementById('chat-new-model-select');
      const source = getNewChatModalSourceChat();
      // Keep the delegation executor model; a late workspace load must not reset it to the
      // generic last-used model.
      if (m) m.value = lastExecutor.model || source?.model || chatRuntime.selectedModel || 'auto';
    }
    chatRuntime.chatModelSelectApi.refreshNewChatModelPicker(getSelectedNewChatHarness());
    newChatModalState.chatNewModelDropdownApi?.refresh?.();
    syncNewChatAgentModelPicker();
  });
  void refreshNewChatHarnessStatus();
  if (passMessageChat) {
    void prepareMessageDelegationModal(passMessageChat, newChatModalState.passMessageMeta).then(() => {
      const modelSel = document.getElementById('chat-new-model-select');
      chatRuntime.chatModelSelectApi.refreshNewChatModelPicker(getSelectedNewChatHarness());
      if (modelSel instanceof HTMLSelectElement && lastExecutor.model && !newChatModalState.newChatModelUserTouched) {
        modelSel.value = lastExecutor.model;
      }
      newChatModalState.chatNewModelDropdownApi?.refresh?.();
      syncNewChatAgentModelPicker();
      void refreshNewChatHarnessStatus();
      document.getElementById('chat-new-plan-preview-child-agent')?.addEventListener('change', applyNewChatModalForkLabels);
      applyNewChatModalForkLabels();
    });
  } else if (buildPlanChat) {
    void prepareBuildPlanModal(buildPlanChat).then(() => {
      const modelSel = document.getElementById('chat-new-model-select');
      chatRuntime.chatModelSelectApi.refreshNewChatModelPicker(getSelectedNewChatHarness());
      if (modelSel instanceof HTMLSelectElement && lastExecutor.model && !newChatModalState.newChatModelUserTouched) {
        modelSel.value = lastExecutor.model;
      }
      newChatModalState.chatNewModelDropdownApi?.refresh?.();
      syncNewChatAgentModelPicker();
      void refreshNewChatHarnessStatus();
      document.getElementById('chat-new-plan-preview-child-agent')?.addEventListener('change', applyNewChatModalForkLabels);
      applyNewChatModalForkLabels();
    });
  } else {
    clearDelegationPlanPreview();
  }
}

/**
 * @param {boolean} visible
 */
function setTodoPlanReviewerModeRowVisible(visible) {
  const row = document.getElementById('chat-new-plan-reviewer-row');
  if (row instanceof HTMLElement) row.hidden = !visible;
  const select = /** @type {any} */ (document.getElementById('chat-new-plan-reviewer-mode'));
  if (select) {
    select.options = [
      { value: 'independent', label: t('todo.planReviewerModeIndependent') },
      { value: 'exchange', label: t('todo.planReviewerModeExchange') },
      { value: 'collaborative', label: t('todo.planReviewerModeCollaborative') },
    ];
    if (!select.value) select.value = 'independent';
  }
}

/**
 * @returns {'independent' | 'exchange' | 'collaborative'}
 */
export function readTodoPlanReviewerCooperationModeFromModal() {
  const select = /** @type {any} */ (document.getElementById('chat-new-plan-reviewer-mode'));
  const raw = select && typeof select.value === 'string' ? String(select.value).trim().toLowerCase() : '';
  if (raw === 'exchange' || raw === 'collaborative') return raw;
  return 'independent';
}

/**
 * Open the shared harness/model picker for starting a TODO agent.
 *
 * @param {{
 *   harness?: string,
 *   onStart?: (values: {
 *     harness: string,
 *     model: string,
 *     workspaceFile: string,
 *     workspaceFolder: string,
 *     background: boolean,
 *     planReviewerCooperationMode?: string,
 *     executionMode?: 'worktree' | 'project',
 *   }) => unknown,
 *   planReviewerCooperationMode?: boolean,
 *   workspaceFile?: string,
 *   workspaceFolder?: string,
 *   allowBackground?: boolean,
 *   allowWorkspacePick?: boolean,
 *   executionTodoId?: string,
 *   executionPlanStart?: boolean,
 *   heading?: string,
 *   submitLabel?: string,
 * }} [options] `allowWorkspacePick` shows the project and folder/worktree pickers (callers
 *   that run in a fixed workspace omit it so those unused fields stay hidden);
 *   `executionTodoId` shows the worktree switch for a start of that todo;
 *   `executionPlanStart` keeps that switch off by default (a plan runs in the project folder).
 */
export function openTodoAgentStartModal({
  harness = '',
  onStart,
  planReviewerCooperationMode = false,
  workspaceFile = '',
  workspaceFolder = '',
  allowBackground = false,
  allowWorkspacePick = false,
  executionTodoId = '',
  executionPlanStart = false,
  heading = '',
  submitLabel = '',
} = {}) {
  if (typeof onStart !== 'function') return;
  if (!newChatModalState.chatNewModalApi) {
    const modal = document.getElementById('chat-new-modal');
    if (!(modal instanceof HTMLElement)) return;
    newChatModalState.chatNewModalApi = initModal(modal, { backdropSelector: '.chat-settings-backdrop' });
  }
  newChatModalState.todoAgentModalPlanReviewerMode = planReviewerCooperationMode === true;
  setTodoPlanReviewerModeRowVisible(newChatModalState.todoAgentModalPlanReviewerMode);
  newChatModalState.todoAgentModalSubmit = onStart;
  newChatModalState.todoAgentModalBackground = allowBackground === true;
  newChatModalState.todoAgentModalAllowWorkspacePick = allowWorkspacePick === true;
  newChatModalState.todoAgentModalHeading = String(heading || '').trim();
  newChatModalState.todoAgentModalSubmitLabel = String(submitLabel || '').trim();
  newChatModalState.todoWorktreeTodoId = String(executionTodoId || '');
  newChatModalState.todoWorktreeChoice = null;
  newChatModalState.todoWorktreePlanStart = executionPlanStart === true;
  openNewChatModal({ harness, workspaceFile, workspaceFolder });
}

/**
 * @param {{ focusChat?: { pane?: any } | null }} [options] `focusChat` moves focus to that chat's
 *   send field instead of the control that opened the modal.
 */
export function closeNewChatModal({ focusChat = null } = {}) {
  ++newChatModalState.newChatLocationGeneration;
  ++newChatModalState.newChatWorktreeLoadSeq;
  stopNewChatDictation();
  saveNewChatDraft();
  const createError = document.getElementById('chat-new-create-error');
  if (createError) {
    createError.textContent = '';
    createError.hidden = true;
  }
  for (const host of document.querySelectorAll('#chat-new-modal cr-searchable-select, #chat-new-modal cr-bar-select')) host.closeDropdown?.();
  ++newChatModalState.newChatModelCatalogLoadSequence;
  ++newChatModalState.newChatUsageCheckSequence;
  newChatModalState.newChatUsageCheckPending = false;
  clearTimeout(newChatModalState.newChatLimitExpiryTimer);
  newChatModalState.todoAgentModalSubmit = null;
  newChatModalState.todoAgentModalBackground = false;
  newChatModalState.todoAgentModalAllowWorkspacePick = false;
  newChatModalState.todoAgentModalHeading = '';
  newChatModalState.todoAgentModalSubmitLabel = '';
  newChatModalState.todoAgentModalPlanReviewerMode = false;
  newChatModalState.todoWorktreeTodoId = '';
  newChatModalState.todoWorktreeTarget = null;
  newChatModalState.todoWorktreeChoice = null;
  newChatModalState.todoWorktreePlanStart = false;
  setTodoPlanReviewerModeRowVisible(false);
  newChatModalState.chatNewFolderDropdownApi?.close?.();
  newChatModalState.chatNewModelDropdownApi?.close?.();
  newChatModalState.forkSourceChatId = null;
  resetNewChatAccountChoice();
  newChatModalState.forkUpToCreatedAt = null;
  newChatModalState.monitorSourceChatId = null;
  newChatModalState.buildPlanSourceChatId = null;
  newChatModalState.passMessageSourceChatId = null;
  newChatModalState.passMessageMeta = { historySeq: 0, createdAt: '', text: '' };
  clearDelegationPlanPreview();
  applyNewChatModalForkLabels();
  newChatModalState.chatNewModalApi?.close();
  if (focusChat) {
    newChatModalState.newChatModalReturnFocus = null;
    // The next frame lets the selected pane lay out; a hidden input cannot take focus.
    requestAnimationFrame(() => focusChat.pane?._sendBar?.focusInput());
    return;
  }
  restoreNewChatModalFocus();
}

/**
 * Restore focus to the control that opened the new-chat modal.
 */
function restoreNewChatModalFocus() {
  const target = newChatModalState.newChatModalReturnFocus;
  newChatModalState.newChatModalReturnFocus = null;
  if (!(target instanceof HTMLElement)) return;
  if (!target.isConnected) return;
  target.focus();
}

/**
 * @returns {boolean}
 */
export function isNewChatModalOpen() {
  const modal = document.getElementById('chat-new-modal');
  return !!modal && !modal.hidden;
}

/**
 * Whether one of the new-chat portaled dropdowns is currently open.
 * @returns {boolean}
 */
export function isNewChatDropdownOpen() {
  return (
    Array.from(document.querySelectorAll('#chat-new-modal cr-searchable-select, #chat-new-modal cr-bar-select'))
      .some((host) => host.isDropdownOpen?.() === true) ||
    newChatModalState.chatNewModelDropdownApi?.isOpen?.() === true ||
    newChatModalState.chatNewFolderDropdownApi?.isOpen?.() === true
  );
}

/**
 * Close the open new-chat dropdown (at most one is open at a time) and return the
 * trigger that should regain focus.
 * @returns {HTMLElement|null}
 */
function closeOpenNewChatDropdown() {
  for (const host of document.querySelectorAll('#chat-new-modal cr-searchable-select, #chat-new-modal cr-bar-select')) {
    if (host.isDropdownOpen?.() !== true) continue;
    const trigger = host.shadowRoot?.querySelector('.trigger') || null;
    host.closeDropdown?.();
    return trigger instanceof HTMLElement ? trigger : null;
  }
  return null;
}

/**
 * @param {HTMLElement} el
 * @returns {boolean}
 */
function isNewChatFocusableVisible(el) {
  if (!(el instanceof HTMLElement)) return false;
  if (el.hidden) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return el.getClientRects().length > 0 || el === document.activeElement;
}

/**
 * Ordered focus targets of the new-chat dialog plus its open portaled dropdowns.
 * Custom controls live in shadow DOM and are represented by their host.
 * @returns {Array<{ id: HTMLElement, focus: () => void }>}
 */
function collectNewChatFocusTargets() {
  const modal = document.getElementById('chat-new-modal');
  if (!modal || modal.hidden) return [];
  const targets = [];
  const nativeSelector =
    'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const pushNative = (el, { allowRovingOption = false } = {}) => {
    if (!(el instanceof HTMLElement)) return;
    if (el.getAttribute('aria-disabled') === 'true') return;
    if (el.classList.contains('chat-settings-select-hidden')) return;
    // Searchable-select options use roving tabindex: -1 options can still receive
    // programmatic focus from arrow-key navigation and must remain in the trap.
    if (el.getAttribute('tabindex') === '-1' && !(allowRovingOption && el.getAttribute('role') === 'option')) return;
    if (!isNewChatFocusableVisible(el)) return;
    targets.push({ id: el, focus: () => el.focus() });
  };
  const pushPanel = (panel) => {
    if (!(panel instanceof HTMLElement)) return;
    for (const el of panel.querySelectorAll(`${nativeSelector}, [role="option"]`)) {
      pushNative(el, { allowRovingOption: true });
    }
  };
  for (const el of modal.querySelectorAll('*')) {
    if (el.tagName === 'CR-ICON-BUTTON' || el.tagName === 'CR-BAR-BUTTON') {
      const control = el.shadowRoot?.querySelector('button');
      if (control && !control.disabled && isNewChatFocusableVisible(control)) {
        targets.push({ id: el, focus: () => control.focus() });
      }
      continue;
    }
    if (el.tagName === 'CR-SEARCHABLE-SELECT' || el.tagName === 'CR-BAR-SELECT') {
      const trigger = el.shadowRoot?.querySelector('.trigger');
      if (trigger instanceof HTMLElement && !trigger.disabled && isNewChatFocusableVisible(trigger)) {
        targets.push({ id: el, focus: () => trigger.focus() });
      }
      const panel = el._panelEl || el._panel;
      if (el.isDropdownOpen?.() === true && panel instanceof HTMLElement) {
        pushPanel(panel);
      }
      continue;
    }
    if (el.matches(nativeSelector)) pushNative(el);

  }
  return targets;
}

/**
 * Capture-phase keyboard handling for the new-chat dialog.
 *
 * Escape first closes an open portaled dropdown (without also closing the modal);
 * Tab/Shift+Tab cycle focus inside the dialog plus any open dropdown, so focus can
 * never escape the modal. Registered on document capture because the portaled panels
 * live outside the dialog.
 *
 * @param {KeyboardEvent} event
 */
export function handleNewChatModalCaptureKeydown(event) {
  if (!isNewChatModalOpen()) return;
  if (event.key === 'Escape') {
    const trigger = closeOpenNewChatDropdown();
    if (trigger) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (trigger.isConnected) trigger.focus();
    }
    return;
  }
  if (event.key !== 'Tab') return;
  const targets = collectNewChatFocusTargets();
  if (targets.length === 0) return;
  const active = document.activeElement;
  const index = targets.findIndex((t) => t.id === active);
  event.preventDefault();
  event.stopImmediatePropagation();
  if (index === -1) {
    const fallback = event.shiftKey ? targets[targets.length - 1] : targets[0];
    fallback.focus();
    return;
  }
  const offset = event.shiftKey ? -1 : 1;
  targets[(index + offset + targets.length) % targets.length].focus();
}
