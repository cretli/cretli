import * as api from '../../../core/api/index.js';
import { getChatsList, openTodoAgentChat, openTodoAgentStartModal } from '../../chat/index.js';
import { startTodoForVoice } from '../todoVoiceStart.js';
import { t } from '../../../i18n/index.js';
import { getTodoWorkspacesList, normalizeTodoWorkspaceFolder, resolveTodoItemWorkspace } from '../todoWorkspaceScope.js';
import { navigateSpa } from '../../../app/appShell/spaNavigationBridge.js';
import { chooseDirtyWorktreePolicy, askDeferDetails, askTargetProject, chooseActiveTodoStart } from '../views/todoDialogs.js';
import { buildTodoReviewTaskText, resolveTodoReviewParentChatId } from '../todoReviewStart.js';
import { findItem } from './todoDetail.js';
import { refreshTodoList } from './todoListRefresh.js';
import { getWorkspaceContext, resolveTodoStartHarness, setStatus } from './todoPanelContext.js';
import {
  S,
  TODO_START_POLL_INTERVAL_MS,
  TODO_START_POLL_TIMEOUT_MS,
  startAgentInFlight,
} from '../state/todoPanelState.js';
import { renderList } from '../views/todoListRender.js';
import { confirmAction } from '../views/todoToolbar.js';

/** @param {any} e */
export function onOpenChat(e) {
  const chatId = String(e?.detail?.chatId || '').trim();
  if (!chatId) {
    void onStartAgent(e);
    return;
  }
  const agentTransport = String(e?.detail?.agentTransport || '').trim();
  openTodoAgentChat(
    agentTransport ? { id: chatId, agentTransport } : { id: chatId },
    { reused: true }
  );
  S.showPanelFn('chat');
  setStatus(t('todo.openedLinkedChat'));
}

/** Opens the worktree list scoped to one task via the Git route. */
export function onOpenGit(e) {
  const id = String(e?.detail?.id || '').trim();
  if (!id) return;
  void navigateSpa({
    panel: 'git',
    subview: 'worktrees',
    scope: 'todo',
    resource: { type: 'todo', id },
    query: { todo: id },
  }, { explicit: true });
}

/** @param {Event} e */
export async function onStartAgent(e) {
  const id = e?.detail?.id;
  if (!id) return;
  const forceNew = e?.detail?.forceNew === true;
  if (forceNew) {
    openTodoStartPicker(e.target instanceof Element ? e.target.closest('cr-todo-card')?.item || findItem(String(id)) : findItem(String(id)));
    return;
  }
  const agentTransport = String(e?.detail?.agentTransport || '').trim();
  const cardEl = e.target instanceof Element ? e.target.closest('cr-todo-card') : null;
  const btnEl = cardEl?.querySelector(forceNew ? '.todo-item-newchat' : '.todo-item-agent');
  const setBtnDisabled = (disabled) => {
    if (btnEl instanceof HTMLElement && 'disabled' in btnEl) btnEl.disabled = disabled;
  };
  setBtnDisabled(true);
  try {
    await startTodoAgent(String(id), {
      forceNew,
      agentTransport,
      item: cardEl?.item || null,
    });
  } finally {
    setBtnDisabled(false);
  }
}

/**
 * Workspace the picker should preselect: the one the todo itself belongs to (its own workspace, or the
 * source workspace the caller opened it from), refined by the workspace holding the repository the todo
 * points at. The active workspace is only the last resort, so a todo listed from another workspace never
 * defaults to the one that happens to be open. A failed lookup never blocks the picker.
 *
 * @param {{ id?: string }} item
 * @param {{ sourceWorkspaceFolder?: string, sourceWorkspaceFile?: string }} [options]
 * @returns {Promise<{ workspaceFile: string, workspaceFolder: string }>}
 */
async function resolvePickerWorkspace(item, options = {}) {
  const ctx = getWorkspaceContext();
  const own = resolveTodoItemWorkspace(item);
  const ownFolder = own.workspaceFolder || String(options.sourceWorkspaceFolder || '').trim();
  const ownFile = own.workspaceFile || own.workspaceId || String(options.sourceWorkspaceFile || '').trim();
  const fallback = ownFolder
    ? { workspaceFile: ownFile || ctx.workspaceFile, workspaceFolder: ownFolder }
    : { workspaceFile: ctx.workspaceFile, workspaceFolder: ctx.workspaceFolder };
  // The picker must open at once: a slow suggestion lookup only gets a short head start, after which
  // the todo's own workspace is preselected.
  const lookup = (async () => {
    try {
      const data = await api.getTodoSuggestedWorkspace(String(item.id), ownFolder || ctx.workspaceFolder);
      const suggestion = data?.ok ? data.suggestion : null;
      if (suggestion?.workspaceId && suggestion?.workspaceFolder) {
        return { workspaceFile: String(suggestion.workspaceId), workspaceFolder: String(suggestion.workspaceFolder) };
      }
    } catch {
      // Fall back to the todo's own workspace.
    }
    return fallback;
  })();
  const budget = new Promise((resolve) => { setTimeout(() => resolve(fallback), PICKER_SUGGESTION_BUDGET_MS); });
  return Promise.race([lookup, budget]);
}

const PICKER_SUGGESTION_BUDGET_MS = 250;

/** Open the shared harness and model picker before creating a fresh TODO chat. */
export async function openTodoStartPicker(item) {
  if (!item?.id) return;
  const harness = resolveTodoStartHarness(item);
  const picked = await resolvePickerWorkspace(item);
  openTodoAgentStartModal({
    harness,
    workspaceFile: picked.workspaceFile,
    workspaceFolder: picked.workspaceFolder,
    allowBackground: true,
    allowWorkspacePick: true,
    executionTodoId: String(item.id),
    onStart: ({ harness: selectedHarness, model, workspaceFile, workspaceFolder, background, executionMode }) => startTodoAgent(String(item.id), {
      forceNew: true,
      agentTransport: selectedHarness,
      model,
      item,
      targetWorkspaceFile: workspaceFile,
      targetWorkspaceFolder: workspaceFolder,
      background,
      executionMode,
    }),
  });
}

/**
 * Pick harness and model for the "do everything" orchestrator chat. The server
 * records it as the root's orchestrator chat; a human still approves the plan.
 * Stop it by cancelling that chat's run (chat WebSocket `{ type: 'cancel' }`,
 * the same path as the chat stop button) and its children through
 * `POST /api/delegations/:id/cancel` with `tree: true`.
 *
 * @param {any} item
 * @param {TodoPickerOptions} [options]
 */
export async function openTodoFullPicker(item, options = {}) {
  if (!item?.id || String(item.status || '') === 'done') return;
  if (item.activeStart?.mode === 'full') { void handleActiveTodoStart(item); return; }
  const picked = await resolvePickerWorkspace(item, options);
  openTodoAgentStartModal({
    harness: resolveTodoStartHarness(item),
    workspaceFile: picked.workspaceFile,
    workspaceFolder: picked.workspaceFolder,
    allowBackground: true,
    allowWorkspacePick: true,
    executionTodoId: String(item.id),
    onStart: ({ harness, model, workspaceFile, workspaceFolder, background, executionMode }) => notifyStarted(options, () => startTodoAgent(String(item.id), {
      mode: 'full',
      forceNew: true,
      agentTransport: harness,
      model,
      item,
      targetWorkspaceFile: workspaceFile,
      targetWorkspaceFolder: workspaceFolder,
      background,
      executionMode,
    })),
  });
}

/**
 * Pick the author of a draft without starting execution.
 *
 * @param {any} item
 * @param {TodoPickerOptions} [options]
 */
export async function openTodoPlanPicker(item, options = {}) {
  if (!item?.id || String(item.status || '') === 'done') return;
  if (item.activeStart?.mode === 'plan') { void handleActiveTodoStart(item); return; }
  const picked = await resolvePickerWorkspace(item, options);
  openTodoAgentStartModal({
    harness: resolveTodoStartHarness(item),
    workspaceFile: picked.workspaceFile,
    workspaceFolder: picked.workspaceFolder,
    allowBackground: true,
    allowWorkspacePick: true,
    executionTodoId: String(item.id),
    executionPlanStart: true,
    heading: t('todo.cardActions.buildPlan'),
    onStart: ({ harness, model, workspaceFile, workspaceFolder, background, executionMode }) => notifyStarted(options, () => startTodoAgent(String(item.id), {
      mode: 'plan',
      forceNew: true,
      agentTransport: harness,
      model,
      item,
      targetWorkspaceFile: workspaceFile,
      targetWorkspaceFolder: workspaceFolder,
      background,
      executionMode,
    })),
  });
}

/**
 * Optional callbacks of the start pickers: `onStarted` receives the started chat (the chat
 * widget shows "started in chat X" and records the action), `resumeRounds` asks the refine start
 * to lift a round-cap stop first.
 *
 * @typedef {{
 *   onStarting?: () => void,
 *   onStarted?: (result: { ok: boolean, chatId?: string, chatTitle?: string }) => void,
 *   onFailed?: () => void,
 *   resumeRounds?: boolean,
 *   sourceWorkspaceFolder?: string,
 *   sourceWorkspaceFile?: string,
 * }} TodoPickerOptions
 */

/**
 * @param {TodoPickerOptions} options
 * @param {() => Promise<{ ok: boolean, chatId?: string, chatTitle?: string } | undefined>} start
 */
async function notifyStarted(options, start) {
  // The caller marks the card as "starting" before the first request leaves, so the click is visible at once.
  try { options?.onStarting?.(); } catch { /* Feedback must not block the start. */ }
  const result = await start();
  if (result?.ok) {
    try { options?.onStarted?.(result); } catch { /* The caller's feedback must not fail the start. */ }
  } else {
    options?.onFailed?.();
  }
  return result;
}

/**
 * Pick harness and model for a chat that runs the plan review-and-refine loop
 * (`cretli-todo-refine-loop` skill). The chat is linked to the todo but does not
 * become its executor chat and does not change its status.
 *
 * @param {any} item
 * @param {TodoPickerOptions} [options]
 */
export function openTodoRefinePicker(item, options = {}) {
  if (!item?.id || String(item.status || '') === 'done') return;
  if (item.activeStart?.mode === 'refine') { void handleActiveTodoStart(item); return; }
  const own = resolveTodoItemWorkspace(item);
  openTodoAgentStartModal({
    harness: resolveTodoStartHarness(item),
    planReviewerCooperationMode: true,
    allowBackground: true,
    heading: t('todo.reviewStartPlan'),
    submitLabel: t('chat.passMessageCreate'),
    workspaceFile: options.sourceWorkspaceFile || own.workspaceFile || own.workspaceId || '',
    workspaceFolder: options.sourceWorkspaceFolder || own.workspaceFolder || '',
    onStart: ({ harness, model, background, planReviewerCooperationMode }) => notifyStarted(options, () => startTodoAgent(String(item.id), {
      mode: 'refine',
      forceNew: true,
      agentTransport: harness,
      model,
      item,
      sourceWorkspaceFolder: options.sourceWorkspaceFolder,
      sourceWorkspaceFile: options.sourceWorkspaceFile,
      background,
      planReviewerCooperationMode,
      ...(options?.resumeRounds === true ? { resumeRounds: true } : {}),
    })),
  });
}

/** Review button on the card: the shared picker chooses harness and model of the reviewer chat. */
export function onReviewStart(e) {
  const id = String(e?.detail?.id || '').trim();
  const subject = e?.detail?.subject === 'plan' ? 'plan' : 'code';
  const item = findItem(id);
  if (!item?.id) return;
  if (subject === 'plan' && item.activeStart?.mode === 'refine') { void handleActiveTodoStart(item); return; }
  if (!resolveTodoReviewParentChatId(item)) {
    setStatus(t('todo.reviewStartNoChat'), true);
    return;
  }
  openTodoAgentStartModal({
    harness: resolveTodoStartHarness(item),
    heading: t(subject === 'plan' ? 'todo.reviewStartPlan' : 'todo.reviewStartCode'),
    submitLabel: t('chat.passMessageCreate'),
    onStart: ({ harness, model }) => startTodoReview(item, subject, harness, model),
  });
}

/**
 * Starts a review delegation of one subject for the todo. The reviewer runs in its
 * own new chat; the server attaches its verdict to the todo's review block.
 *
 * @param {object} item
 * @param {'code'|'plan'} subject
 * @param {string} harness
 * @param {string} model
 */
export async function startTodoReview(item, subject, harness, model) {
  const todoId = String(item.id);
  setStatus(t('todo.reviewStarting'));
  try {
    const data = await api.postManualChatDelegation(resolveTodoReviewParentChatId(item), {
      executor: { transport: harness, model },
      idempotencyKey: `todo-review:${todoId}:${subject}:${Date.now()}:${Math.random().toString(16).slice(2)}`,
      sourceKind: 'text',
      taskText: buildTodoReviewTaskText(item, subject),
      title: `${String(item.title || '').trim()} (review ${subject})`,
      assignment: 'review',
      reviewSubject: subject,
      leafId: todoId,
    });
    if (!data?.ok) {
      setStatus(data?.error || t('todo.reviewStartFailed'), true);
      return;
    }
    setStatus(t('todo.reviewStarted'));
  } catch {
    setStatus(t('todo.networkError'), true);
  }
}

/**
 * Opens the linked chat or creates one. `forceNew` always creates a fresh chat
 * and keeps the previous one in the todo history.
 *
 * @param {string} id
 * @param {Parameters<typeof startTodoAgentOnce>[1]} [options] same options as `startTodoAgentOnce`
 */
export async function startTodoAgent(id, options = {}) {
  const todoId = String(id || '').trim();
  if (!todoId) return { ok: false };
  // The row menu and the card button can both fire; never create two chats for
  // the same todo while the first request is in flight.
  if (startAgentInFlight.has(todoId)) return { ok: false };
  startAgentInFlight.add(todoId);
  try {
    return await startTodoAgentOnce(todoId, options);
  } finally {
    startAgentInFlight.delete(todoId);
  }
}

/**
 * @param {string} todoId
 * @param {{
 *   forceNew?: boolean,
 *   force?: boolean,
 *   mode?: 'plan' | 'refine' | 'full',
 *   agentTransport?: string,
 *   model?: string,
 *   item?: object | null,
 *   planReviewerCooperationMode?: string,
 *   reuseChatId?: string,
 *   expectedUpdatedAt?: string,
 *   targetWorkspaceFile?: string,
 *   targetWorkspaceFolder?: string,
 *   sourceWorkspaceFolder?: string,
 *   sourceWorkspaceFile?: string,
 *   background?: boolean,
 *   resumeRounds?: boolean,
 *   dirtyPolicy?: string,
 *   executionMode?: 'worktree' | 'project',
 * }} [options] `target*` is the workspace the picker chose; a different one than the todo's moves the
 *   todo there first. `background` creates the chat without opening it (the server starts the run).
 * @returns {Promise<{ ok: boolean, chatId?: string, chatTitle?: string }>} the chat that was opened or created
 */
export async function startTodoAgentOnce(todoId, options = {}) {
  const forceNew = options.forceNew === true;
  const reuseChatId = String(options.reuseChatId || '').trim();
  const refine = options.mode === 'refine';
  const item = options.item || findItem(todoId) || {};
  const activeWorkspace = getWorkspaceContext();
  // A widget can refer to a todo outside the active panel. Its source is where the todo already lives.
  const ctx = options.sourceWorkspaceFolder || options.sourceWorkspaceFile
    ? { workspaceFolder: options.sourceWorkspaceFolder, workspaceFile: options.sourceWorkspaceFile }
    : activeWorkspace;
  if (!ctx.workspaceFile || !ctx.workspaceFolder) {
    setStatus(t('todo.selectWorkspace'), true);
    return { ok: false };
  }
  const harness = String(options.agentTransport || resolveTodoStartHarness(item)).trim();
  const targetFolder = String(options.targetWorkspaceFolder || '').trim();
  const crossWorkspace = Boolean(targetFolder)
    && normalizeTodoWorkspaceFolder(targetFolder) !== normalizeTodoWorkspaceFolder(ctx.workspaceFolder);
  const background = options.background === true;
  // The server only reuses `todo.chatId`; sourceChat/plan links do not count.
  const willCreate = !reuseChatId && (forceNew || !item.chatId);
  if (willCreate && harness === 'sdk' && !S.sdkReady) {
    setStatus(t('todo.sdkRequiresApiKey'), true);
    return { ok: false };
  }
  if (forceNew && !refine && String(item.status || '') === 'done' && !(await confirmAction(t('todo.confirmStartDone')))) {
    return { ok: false };
  }
  if (crossWorkspace) {
    // Todos live in their workspace's store, so running one elsewhere means moving it there first.
    if (!(await confirmAction(t('todo.confirmMoveToWorkspace')))) return { ok: false };
    setStatus(t('todo.movingToWorkspace'));
    try {
      const moved = await api.moveTodo(todoId, {
        workspaceFolder: ctx.workspaceFolder,
        targetWorkspaceFolder: targetFolder,
        expectedUpdatedAt: String(/** @type {any} */ (item).updatedAt || ''),
      });
      if (!moved?.ok) {
        setStatus(moved?.error || t('todo.moveFailed'), true);
        return { ok: false };
      }
    } catch {
      setStatus(t('todo.networkError'), true);
      return { ok: false };
    }
    refreshTodoList();
  }
  const runFile = crossWorkspace ? String(options.targetWorkspaceFile || '') : ctx.workspaceFile;
  const runFolder = crossWorkspace ? targetFolder : ctx.workspaceFolder;
  setStatus(t('todo.creatingAgent'));
  /** @type {any} */
  const payload = {
    workspaceFile: runFile,
    workspaceFolder: runFolder,
    model: String(options.model || 'auto'),
    agentTransport: harness,
    ...(options.dirtyPolicy ? { dirtyPolicy: options.dirtyPolicy } : {}),
  };
  if (forceNew) payload.forceNew = true;
  if (options.force === true) payload.force = true;
  if (background) payload.background = true;
  if (options.executionMode) {
    payload.executionMode = options.executionMode;
    payload.persistExecutionMode = true;
  }
  if (reuseChatId) {
    payload.reuseChatId = reuseChatId;
    payload.expectedUpdatedAt = String(options.expectedUpdatedAt || /** @type {any} */ (item).updatedAt || '');
  }
  // Continuing in a fresh chat runs the executor, never a plan-mode draft.
  if (forceNew && !refine) payload.sdkMode = 'agent';
  if (refine) payload.mode = 'refine';
  if (options.mode === 'full' || options.mode === 'plan') payload.mode = options.mode;
  if (refine && options.resumeRounds === true) payload.resumeRounds = true;
  if (refine && options.planReviewerCooperationMode) {
    payload.cooperationMode = options.planReviewerCooperationMode;
  }
  /** @type {any} */
  let data;
  try {
    data = await api.postTodoStartAgent(todoId, payload, { explicitWorkspace: Boolean(options.sourceWorkspaceFolder) });
    if (data?.ok && data.state === 'preparing') {
      // Worktree prepare can take minutes; the server answered 202 and the UI
      // polls until the chat exists (D4).
      setStatus(t('todo.worktreePreparing'));
      data = await pollTodoStartAgentStatus(todoId, runFolder, forceNew, reuseChatId);
    }
    if (!data?.ok || !data.chat) {
      if (data?.code === 'TODO_START_ACTIVE' && data.chatId) {
        const choice = await chooseActiveTodoStart(
          String(data.chatId),
          describeActiveTodoStartChat(String(data.chatId), item, data.mode || options.mode),
        );
        if (choice === 'force') return startTodoAgentOnce(todoId, { ...options, force: true });
        if (choice === 'open') {
          openTodoAgentChat({ id: String(data.chatId) }, { reused: true });
          S.showPanelFn('chat');
        }
        return { ok: false };
      }
      if (data?.code === 'WORKTREE_DIRTY' && Array.isArray(data.details?.dirtyPaths)) {
        const choice = await chooseDirtyWorktreePolicy(data.details.dirtyPaths);
        // A move already happened: retry in the workspace the todo now lives in.
        if (choice) return startTodoAgentOnce(todoId, { ...options, dirtyPolicy: choice, ...(crossWorkspace ? { targetWorkspaceFolder: '' } : {}) });
      }
      if (reuseChatId && String(data?.code || '').startsWith('TODO_REUSE_')) {
        setStatus(`${data.error || t('todo.startAgentFailed')} ${t('todo.reuseTryNew')}`, true);
        return { ok: false };
      }
      setStatus(data?.error || t('todo.startAgentFailed'), true,
        data?.code === 'WORKTREE_PREPARE_FAILED' ? data.details || {} : null,
        // The move has already completed. Recheck active runs and dirty files on retry.
        () => startTodoAgent(todoId, {
          ...options, item, agentTransport: harness, sourceWorkspaceFolder: runFolder,
          sourceWorkspaceFile: runFile, targetWorkspaceFolder: '', force: false, dirtyPolicy: undefined,
        }));
      return { ok: false };
    }
  } catch {
    setStatus(t('todo.networkError'), true);
    return { ok: false };
  }
  // The chat exists from here on: a rendering problem must not be reported as a network error, and the
  // caller (the widget) must still learn which chat was started.
  const chatId = String(data.chat.id || '');
  const chatTitle = String(data.chat.title || '');
  try {
    // The response lists the run workspace's todos; the panel shows the active workspace's.
    if (normalizeTodoWorkspaceFolder(runFolder) === normalizeTodoWorkspaceFolder(activeWorkspace.workspaceFolder)) renderList(data);
    openTodoAgentChat(data.chat, {
      initialPrompt: data.initialPrompt,
      initialDisplayText: data.initialDisplayText,
      continuationPrompt: data.continuationPrompt,
      reused: !!data.reused,
      ...(background ? { background: true, initialRun: data.initialRun } : {}),
    });
    if (!background) S.showPanelFn('chat');
    setStatus(refine ? t('todo.refinePlanStarted') : data.reused ? t('todo.openedLinkedChat') : t('todo.startedAgent'));
  } catch (error) {
    console.error('todo start: chat created but opening it failed', error);
  }
  return { ok: true, chatId, chatTitle };
}

/** Resolve optional chat title and start mode for the active-start dialog. */
function describeActiveTodoStartChat(chatId, item, mode = '') {
  const id = String(chatId || '').trim();
  const linked = Array.isArray(item?.chats)
    ? item.chats.find((entry) => String(entry?.id || '').trim() === id)
    : null;
  const known = typeof getChatsList === 'function'
    ? (getChatsList() || []).find((entry) => String(entry?.id || '').trim() === id)
    : null;
  return {
    mode: ['plan', 'refine', 'full'].includes(String(mode || '')) ? String(mode) : '',
    chatTitle: String(known?.title || linked?.title || '').trim(),
  };
}

/** Apply the explicit human choice when a todo already has an active start. */
async function handleActiveTodoStart(item) {
  const active = item?.activeStart;
  if (!active?.chatId) return false;
  const choice = await chooseActiveTodoStart(
    String(active.chatId),
    describeActiveTodoStartChat(String(active.chatId), item, active.mode),
  );
  if (choice === 'force') return startTodoAgentOnce(String(item.id), {
    item, mode: active.mode, forceNew: true, force: true,
    ...(active.mode === 'plan' ? { targetWorkspaceFolder: getWorkspaceContext().workspaceFolder, targetWorkspaceFile: getWorkspaceContext().workspaceFile } : {}),
  });
  if (choice === 'open') {
    openTodoAgentChat({ id: String(active.chatId) }, { reused: true });
    S.showPanelFn('chat');
  }
  return true;
}

/**
 * Voice entry point for starting a todo agent. Uses the same API call, prepare
 * polling and chat opening as `startTodoAgentOnce`, but never opens a dialog:
 * a dirty worktree or a missing SDK key is reported back as a short error.
 * `ok: true` means the chat was opened and its initial prompt was handed over.
 *
 * @param {string} todoId
 * @param {{ agentTransport?: string, workspaceFile: string, workspaceFolder: string }} options
 * @returns {Promise<{ ok: boolean, error?: string, code?: string }>}
 */
export async function startTodoAgentForVoice(todoId, options) {
  return startTodoForVoice(todoId, options, {
    findItem,
    resolveHarness: (item) => resolveTodoStartHarness(item),
    isSdkReady: () => S.sdkReady,
    startAgent: (id, body) => api.postTodoStartAgent(id, body),
    pollStatus: (id, workspaceFolder) => pollTodoStartAgentStatus(id, workspaceFolder, false),
    renderList,
    openChat: openTodoAgentChat,
    showChatPanel: () => S.showPanelFn('chat'),
    messages: {
      sdkRequiresApiKey: t('todo.sdkRequiresApiKey'),
      startFailed: t('todo.startAgentFailed'),
      networkError: t('todo.networkError'),
    },
  });
}

/** @param {{ id?: string }} item */
export async function deferTodoItem(item) {
  const id = String(item?.id || '');
  if (!id) return;
  const hasParent = !!String(/** @type {any} */ (item)?.parentId || '').trim();
  const isLeaf = !S.latestItems.some((row) => row?.parentId === id);
  const details = await askDeferDetails(hasParent && isLeaf);
  if (!details) {
    // Revert an optimistic status change made by the card's select.
    refreshTodoList();
    return;
  }
  await patchTodoLifecycle(() => api.deferTodo(id, details));
}

/**
 * Failure body of the move request -> user text. A run-history refusal gets a localized sentence plus the
 * concrete blockers the server lists (they carry todo ids and titles).
 *
 * @param {{ error?: string, code?: string, reasons?: string[] } | null | undefined} result
 * @returns {string}
 */
export function describeMoveFailure(result) {
  if (result?.code === 'HAS_HISTORY') {
    const reasons = Array.isArray(result.reasons) ? result.reasons.slice(0, 3) : [];
    const base = t('todo.moveHasHistory');
    return reasons.length ? `${base} ${reasons.join('; ')}` : base;
  }
  return result?.error || t('todo.moveFailed');
}

/**
 * Moves the todo (with its subtree) into another registered project. The server refuses trees that
 * already have run history and keeps ids, bodies, plans and changelogs.
 *
 * @param {{ id?: string, updatedAt?: string }} item
 */
export async function moveTodoToProject(item) {
  const id = String(item?.id || '');
  if (!id) return;
  // In the all-workspaces view the header workspace is not the todo's own; use the item's.
  const source = resolveTodoItemWorkspace(item);
  const sourceFolder = normalizeTodoWorkspaceFolder(source.workspaceFolder || getWorkspaceContext().workspaceFolder);
  let workspaces = getTodoWorkspacesList();
  if (!workspaces.length) {
    try {
      const data = await api.getWorkspaces();
      workspaces = data?.ok && Array.isArray(data.workspaces) ? data.workspaces : [];
    } catch {
      setStatus(t('todo.networkError'), true);
      return;
    }
  }
  const isSource = (w) => (source.workspaceId && w.id === source.workspaceId)
    || (source.workspaceFile && w.workspaceFile === source.workspaceFile)
    || (sourceFolder && normalizeTodoWorkspaceFolder(w.folder || w.cwd || '') === sourceFolder);
  const options = workspaces
    .filter((w) => w && (w.id || w.workspaceFile) && !isSource(w))
    .map((w) => ({ value: String(w.id || w.workspaceFile), label: String(w.name || w.workspaceFile) }));
  if (!options.length) {
    setStatus(t('todo.moveProjectNone'), true);
    return;
  }
  const target = await askTargetProject(options);
  if (!target) return;
  setStatus(t('todo.movingToWorkspace'), false);
  try {
    const moved = await api.moveTodo(id, {
      workspaceFolder: source.workspaceFolder || getWorkspaceContext().workspaceFolder,
      targetWorkspaceFolder: target,
      expectedUpdatedAt: String(item.updatedAt || ''),
    });
    if (!moved?.ok) {
      setStatus(describeMoveFailure(moved), true);
      refreshTodoList();
      return;
    }
  } catch {
    setStatus(t('todo.networkError'), true);
    return;
  }
  await refreshTodoList();
  setStatus(t('todo.movedToProject'), false);
}

/**
 * A parked leaf can return when its recorded origin still exists in the list.
 *
 * @param {{ id?: string, sourceTodoId?: string, parentId?: string }} item
 */
export function canRestoreToTree(item) {
  const origin = String(item?.sourceTodoId || '').trim();
  if (!origin || origin === String(item?.parentId || '')) return false;
  return S.latestItems.some((row) => row?.id === origin);
}

/** @param {{ id?: string }} item */
export async function restoreTodoItem(item) {
  const id = String(item?.id || '');
  if (!id) return;
  await patchTodoLifecycle(() => api.restoreDeferredTodo(id));
}

/** @param {() => Promise<any>} request */
export async function patchTodoLifecycle(request) {
  try {
    const data = await request();
    if (!data?.ok) {
      setStatus(data?.error || t('todo.saveError'), true);
      refreshTodoList();
      return;
    }
    setStatus(t('todo.saved'), false);
    renderList(data);
  } catch {
    setStatus(t('todo.networkError'), true);
    refreshTodoList();
  }
}

/**
 * @param {string} todoId
 * @param {string} workspaceFolder
 * @param {boolean} forceNew
 * @returns {Promise<object>}
 */
export async function pollTodoStartAgentStatus(todoId, workspaceFolder, forceNew, reuseChatId = '') {
  const deadline = Date.now() + TODO_START_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, TODO_START_POLL_INTERVAL_MS));
    let status;
    try {
      status = await api.getTodoStartAgentStatus(todoId, workspaceFolder, forceNew, reuseChatId);
    } catch {
      continue;
    }
    if (!status || status.state === 'preparing') continue;
    if (status.state === 'idle') return { ok: false, error: t('todo.startAgentFailed') };
    return status;
  }
  return { ok: false, error: t('todo.startAgentFailed') };
}
