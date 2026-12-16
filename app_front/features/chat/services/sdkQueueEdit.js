/**
 * Recall a queued prompt back into the chat composer so the user can edit it
 * (e.g. attach an image from the clipboard) and send it again.
 */
import { sendQueueControl } from './sdkHistoryQueue.js';

/**
 * Merge a recalled queued message with any draft already in the composer
 * without silently discarding unsent text.
 *
 * @param {string} existingDraft
 * @param {string} queuedText
 * @returns {string}
 */
export function composeRecalledQueueDraft(existingDraft, queuedText) {
  const recalled = queuedText == null ? '' : String(queuedText);
  const existing = existingDraft == null ? '' : String(existingDraft);
  if (!recalled.trim()) return existing;
  if (!existing.trim()) return recalled;
  if (existing.trim() === recalled.trim()) return existing;
  return `${recalled}\n\n${existing}`;
}

/**
 * Remove a queued prompt from the server queue and move its text back into
 * the chat's send bar, focusing the field ready for edits or pasting an image.
 *
 * @param {any} chat
 * @param {string} text
 * @param {{ removeFromQueue?: (chat: any, text: string) => boolean }} [deps]
 * @returns {boolean}
 */
export function recallQueuedMessageToComposer(chat, text, deps = {}) {
  const recalled = text == null ? '' : String(text);
  if (!recalled.trim()) return false;
  const sendBar = chat?.pane?._sendBar;
  const input = sendBar?.input;
  if (!input || input.disabled || input.readOnly) return false;

  const removeFromQueue = typeof deps.removeFromQueue === 'function'
    ? deps.removeFromQueue
    : (targetChat, targetText) => sendQueueControl(targetChat, 'queueRemove', targetText);

  if (!removeFromQueue(chat, recalled)) return false;

  const nextDraft = composeRecalledQueueDraft(input.value ?? '', recalled);
  if (typeof sendBar.setValue === 'function') {
    return sendBar.setValue(nextDraft, { focus: true });
  }

  input.value = nextDraft;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (typeof sendBar.focusInput === 'function') sendBar.focusInput();
  else input.focus?.();
  if (typeof input.setSelectionRange === 'function') {
    input.setSelectionRange(nextDraft.length, nextDraft.length);
  }
  return true;
}
