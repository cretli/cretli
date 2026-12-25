/**
 * Answers waiting in the undo window, shared by every decision card view of this page. The same card
 * can be on the screen twice (inline in the chat and in the dialog, or in the Decisions panel): the
 * view that took the answer owns its timer, the others show the same countdown and can undo it.
 */

/** @typedef {{ undo: (id: string) => boolean, sendNow: (id: string) => boolean }} AnswerQueue */

/** @typedef {{ id: string, phase: 'queued' | 'undone' | 'sending' }} QueuedAnswerEvent */

/** @type {Map<string, { entry: any, queue: AnswerQueue }>} */
const queued = new Map();
/** @type {Set<(event: QueuedAnswerEvent) => void>} */
const listeners = new Set();

/** @param {QueuedAnswerEvent} event */
function emit(event) {
  for (const listener of [...listeners]) listener(event);
}

/** @param {any} entry @param {AnswerQueue} queue queue that owns the timer of this entry */
export function addQueuedAnswer(entry, queue) {
  queued.set(entry.card.id, { entry, queue });
  emit({ id: entry.card.id, phase: 'queued' });
}

/** The undo window ended. @param {string} id @param {'undone' | 'sending'} phase */
export function removeQueuedAnswer(id, phase) {
  if (queued.delete(id)) emit({ id, phase });
}

/** @param {string} id @returns {AnswerQueue | undefined} */
export function answerQueueOf(id) {
  return queued.get(id)?.queue;
}

/** @returns {Map<string, any>} queue entries by card id, oldest first */
export function queuedAnswerEntries() {
  return new Map([...queued].map(([id, row]) => [id, row.entry]));
}

/** @param {(event: QueuedAnswerEvent) => void} listener @returns {() => void} unsubscribe */
export function onQueuedAnswersChange(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
