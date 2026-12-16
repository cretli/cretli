import { buildTodoChildrenIndex, buildTodoIndex } from '../../../lib/todo-tree.js';
import { passMemo } from './todoPassCache.js';
import { isTodoAwaitingIntegration } from '../../../lib/todo-integration-state.js';

const WAITING_TONES = new Set(['awaiting', 'approval', 'question', 'textarea', 'choice']);
const STATUS_ICONS = {
  idea: 'mdi-lightbulb-outline',
  ready: 'mdi-clock-outline',
  doing: 'mdi-cog-outline',
  done: 'mdi-check-circle-outline',
  deferred: 'mdi-calendar-clock-outline',
};

const OPEN_STATUSES = new Set(['idea', 'ready', 'doing']);
const CLOSABLE_REVIEW_STATES = new Set(['passed', 'manual']);

/**
 * A leaf whose code review passed but whose status was never set to `done`
 * (typically work driven from an ad-hoc chat instead of the todo orchestrator).
 * The row offers a one-click close instead of looking unstarted.
 *
 * @param {object | null | undefined} item
 * @param {object[]} [items]
 * @returns {boolean}
 */
export function isTodoReviewedButOpen(item, items = []) {
  if (!item?.id || !OPEN_STATUSES.has(String(item.status || 'idea'))) return false;
  if (!CLOSABLE_REVIEW_STATES.has(String(item?.review?.code?.state || ''))) return false;
  if (isTodoAwaitingIntegration(item)) return false;
  return !readParentIds(items).has(String(item.id));
}

/** @param {object[]} items */
function readParentIds(items) {
  return passMemo(items, 'rawParentIds', () => new Set((Array.isArray(items) ? items : []).map((row) => String(row?.parentId || ''))));
}

/**
 * The item and its unfinished descendants in list order.
 *
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} item
 */
function collectOpenBranch(items, item) {
  const index = passMemo(items, 'index', () => buildTodoIndex(items));
  const children = passMemo(items, 'children', () => buildTodoChildrenIndex(items));
  const positions = passMemo(items, 'positions', () => new Map((Array.isArray(items) ? items : []).map((row, i) => [row, i])));
  const rootId = String(item?.id || '').trim();
  const rows = [];
  const seen = new Set([rootId]);
  const queue = index.has(rootId) ? [index.get(rootId)] : [];
  for (let next = 0; next < queue.length; next += 1) {
    const row = queue[next];
    if (row.status !== 'done') rows.push(row);
    for (const child of children.get(String(row.id)) || []) {
      const childId = String(child.id);
      if (seen.has(childId)) continue;
      seen.add(childId);
      queue.push(child);
    }
  }
  rows.sort((a, b) => positions.get(a) - positions.get(b));
  if (!rows.some((row) => row.id === item?.id)) rows.push(item);
  return rows;
}

/**
 * Chats whose state can change a row icon, with that state.
 *
 * @param {Record<string, any>[]} chats
 * @param {(chat: any) => any} getState
 */
function collectLiveChats(chats, getState) {
  return passMemo(chats, getState, () => {
    const live = [];
    for (const chat of chats) {
      const tone = getState(chat)?.tone;
      if (tone === 'active' || WAITING_TONES.has(tone)) live.push({ chat, tone });
    }
    return live;
  });
}

/** Resolve activity from live chat state, including collapsed descendants. */
export function resolveTodoStatusIcon(item, items = [], chats = [], getState = () => null) {
  const status = String(item?.status || 'idea');
  const base = { icon: STATUS_ICONS[status] || STATUS_ICONS.idea, tone: STATUS_ICONS[status] ? status : 'idea', spinning: false, labelKey: `todo.status${status[0]?.toUpperCase()}${status.slice(1)}`, title: '' };
  // A worktree PASS waits for a human, not for an agent: show the integration
  // marker instead of the generic `doing` spinner.
  if (isTodoAwaitingIntegration(item)) {
    return { icon: 'mdi-source-branch-check', tone: 'integration', spinning: false, labelKey: 'todo.statusIntegrationReady', title: String(item?.title || '') };
  }
  if (status === 'done' || status === 'deferred') return base;
  let waiting = null;
  // Without a live chat there is nothing to find, so the subtree is not walked.
  const liveChats = collectLiveChats(chats, getState);
  const branch = liveChats.length ? collectOpenBranch(items, item) : [];
  for (const row of branch) {
    const linked = new Set(Array.isArray(row?.agentChatIds) ? row.agentChatIds : (row?.chats || []).filter((chat) => !chat.deleted && chat.roles?.some((role) => ['executor', 'delegate', 'orchestrator'].includes(role))).map((chat) => chat.id));
    for (const id of [row?.chatId, row?.orchestratorChatId]) if (id) linked.add(id);
    for (const { chat, tone } of liveChats) {
      if (chat.todoId ? chat.todoId !== row?.id : !linked.has(chat.id)) continue;
      if (tone === 'active') return { icon: 'mdi-cog-outline', tone: 'active', spinning: true, labelKey: 'todo.agentWorking', title: String(row?.title || '') };
      waiting = { icon: 'mdi-pause-circle-outline', tone: 'waiting', spinning: false, labelKey: 'todo.agentWaiting', title: String(row?.title || '') };
    }
  }
  if (waiting) return waiting;
  if (isTodoReviewedButOpen(item, items)) {
    return { icon: 'mdi-check-decagram-outline', tone: 'reviewed', spinning: false, labelKey: 'todo.statusReviewedOpen', title: String(item?.title || '') };
  }
  return base;
}
