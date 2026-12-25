/** Pure tasks runnable both inside the background worker and in-process. */
import { listReadyTodoLeaves, filterBlockedTodoBranches } from './todo-tree.js';

const TASKS = {
  /** Ready leaf ids and blocked (non-done) branch ids of a todo list. */
  'todo-readiness': ({ items }) => ({
    readyIds: listReadyTodoLeaves(items).map((row) => String(row?.id ?? '').trim()).filter(Boolean),
    blockedIds: filterBlockedTodoBranches(items, (row) => row.status !== 'done').map((row) => String(row.id)),
  }),
  /** Echo task used by tests. */
  echo: (payload) => payload,
};

export function runBackgroundTask(task, payload) {
  const fn = TASKS[task];
  if (!fn) throw new Error(`Unknown background task: ${task}`);
  return fn(payload);
}

// postMessage enumerates getters synchronously on the server thread. In particular,
// reading leafMaterial can load a separate file for every completed leaf.
const skippedReadinessFields = new Set(['leafMaterial', 'activity', 'changelog', 'operationReceipts', 'creationOperation']);

/** @param {Record<string, any>[]} items */
export function readinessWorkerRows(items) {
  return items.map((item) => {
    if (!item) return item;
    /** @type {Record<string, any>} */
    const row = {};
    for (const key of Object.keys(item)) {
      if (!skippedReadinessFields.has(key) && key !== '__proto__') row[key] = item[key];
    }
    return row;
  });
}
