/**
 * UI/history text for a prompt. The agent still receives the full `text`.
 *
 * @param {unknown} text
 * @param {unknown} displayText
 * @returns {string}
 */
export function resolvePromptUiText(text, displayText) {
  const shown = typeof displayText === 'string' ? displayText.trim() : '';
  if (shown) return shown;
  return typeof text === 'string' ? text.trim() : '';
}

/**
 * @param {unknown} msg
 * @returns {string}
 */
export function readClientDisplayText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return typeof msg.displayText === 'string' ? msg.displayText.trim() : '';
}

/**
 * Match a queued prompt by agent text or UI display text.
 *
 * @param {{ text?: unknown, displayText?: unknown } | null | undefined} item
 * @param {string} target
 * @returns {boolean}
 */
export function isQueuedPromptText(item, target) {
  const needle = typeof target === 'string' ? target.trim() : '';
  if (!needle || !item) return false;
  if (typeof item.text === 'string' && item.text.trim() === needle) return true;
  return typeof item.displayText === 'string' && item.displayText.trim() === needle;
}

/**
 * @param {{ text?: unknown, displayText?: unknown } | string | null | undefined} item
 * @returns {string}
 */
export function resolveQueuedPromptUiText(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return '';
  return resolvePromptUiText(item.text, item.displayText);
}

const AUTOMATIC_RUN_LABEL_MAX = 200;

/**
 * One-line chat label for a server-started run. Automatic chats (Watcher cycle,
 * Scout, todo orchestrator, wakeup, operator starts) send a long contract to the
 * harness; the transcript only shows this label so the contract does not flood
 * the chat. Never put credentials into `details`.
 *
 * @param {string} title
 * @param {Array<unknown>} [details]
 * @returns {string}
 */
export function buildAutomaticRunLabel(title, details = []) {
  const parts = [String(title || '').trim() || 'Automatic run'];
  for (const detail of details) {
    const value = typeof detail === 'string' ? detail.replace(/\s+/g, ' ').trim() : '';
    if (value) parts.push(value);
  }
  const line = parts.join(' · ');
  return line.length <= AUTOMATIC_RUN_LABEL_MAX ? line : `${line.slice(0, AUTOMATIC_RUN_LABEL_MAX - 1)}…`;
}
