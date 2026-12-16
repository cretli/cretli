/**
 * Worktree switch of the new-chat modal when it starts a todo. The default comes
 * from the server (the todo's own mode, else the workspace execution settings);
 * only a choice that differs from it is sent with the start.
 */
import { t } from '../../../i18n/index.js';
import { getTodoExecutionTarget } from '../../../core/api/index.js';
import { chatRuntime } from '../state/chatRuntimeState.js';
import { newChatModalState } from '../state/newChatModalState.js';

function paint() {
  const row = document.getElementById('chat-new-todo-worktree-row');
  const toggle = document.getElementById('chat-new-todo-worktree-toggle');
  const hint = document.getElementById('chat-new-todo-worktree-hint');
  const target = newChatModalState.todoWorktreeTarget;
  if (!row || !(toggle instanceof HTMLButtonElement)) return;
  row.hidden = !target;
  if (!target) return;
  const checked = target.frozen || (newChatModalState.todoWorktreeChoice ?? target.worktree);
  toggle.setAttribute('aria-checked', checked ? 'true' : 'false');
  toggle.disabled = target.frozen;
  if (hint) {
    hint.textContent = target.plan
      ? t('chat.newTodoWorktreePlanHint')
      : target.frozen
      ? t('chat.newTodoWorktreeFrozen')
      : t(target.worktree ? 'chat.newTodoWorktreeDefaultOn' : 'chat.newTodoWorktreeDefaultOff');
  }
}

function wire() {
  const toggle = document.getElementById('chat-new-todo-worktree-toggle');
  if (!toggle || toggle.dataset.wired) return;
  toggle.dataset.wired = '1';
  toggle.addEventListener('click', () => {
    newChatModalState.todoWorktreeChoice = toggle.getAttribute('aria-checked') !== 'true';
    paint();
  });
  // The visible text is part of the switch hit area (larger touch target on mobile).
  document.getElementById('chat-new-todo-worktree-label')?.addEventListener('click', () => toggle.click());
}

/** Re-read the default for the folder the modal targets now. */
export async function syncNewChatTodoWorktreeRow() {
  const seq = ++newChatModalState.todoWorktreeLoadSeq;
  const todoId = newChatModalState.todoAgentModalSubmit ? newChatModalState.todoWorktreeTodoId : '';
  const folder = String(chatRuntime.selectedWorkspaceFolder || '').trim();
  newChatModalState.todoWorktreeTarget = null;
  wire();
  paint();
  if (!todoId || !folder) return;
  let data = null;
  try {
    data = await getTodoExecutionTarget(todoId, folder);
  } catch {
    return;
  }
  if (seq !== newChatModalState.todoWorktreeLoadSeq || !data?.ok || !data.available) return;
  newChatModalState.todoWorktreeTarget = newChatModalState.todoWorktreePlanStart
    ? { worktree: false, frozen: false, plan: true }
    : { worktree: data.mode === 'worktree', frozen: data.frozen === true };
  paint();
}

/** @returns {'worktree' | 'project' | ''} the explicit choice, or '' to keep the default */
export function readNewChatTodoExecutionMode() {
  const target = newChatModalState.todoWorktreeTarget;
  const choice = newChatModalState.todoWorktreeChoice;
  if (!target || target.frozen || choice === null || choice === target.worktree) return '';
  return choice ? 'worktree' : 'project';
}
