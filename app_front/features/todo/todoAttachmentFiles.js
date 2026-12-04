/**
 * DOM-free helpers for todo image uploads (kept apart from the Lit element so
 * they can be unit-tested in Node).
 */

/** Mirrors TODO_ATTACHMENTS_MAX_PER_TODO / TODO_ATTACHMENT_MAX_BYTES in lib/todo-attachments.js. */
export const TODO_ATTACHMENTS_UI_MAX = 10;
export const TODO_ATTACHMENT_UI_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Image files carried by a paste or drop. The server still sniffs the real
 * format; this only skips text and non-image files early.
 *
 * @param {DataTransfer | null | undefined} transfer
 * @returns {File[]}
 */
export function imageFilesFrom(transfer) {
  if (!transfer) return [];
  const files = Array.from(transfer.files || []);
  // Some browsers expose a pasted screenshot only through `items`.
  if (!files.length && transfer.items) {
    for (const entry of Array.from(transfer.items)) {
      if (entry.kind !== 'file') continue;
      const file = entry.getAsFile();
      if (file) files.push(file);
    }
  }
  return files.filter((file) => String(file?.type || '').startsWith('image/'));
}

/**
 * Which files of one upload batch go to the server: the batch is cut to the
 * free slots, and an oversized file refuses the batch before any request.
 *
 * @param {Array<{ name?: string, size: number }>} files
 * @param {number} existingCount attachments the todo already has
 * @returns {{ accepted: any[], truncated: boolean, error: '' | 'limit' | 'size', file?: any }}
 */
export function planAttachmentUpload(files, existingCount) {
  const free = TODO_ATTACHMENTS_UI_MAX - Math.max(0, Number(existingCount) || 0);
  if (free <= 0) return { accepted: [], truncated: files.length > 0, error: 'limit' };
  const accepted = files.slice(0, free);
  const tooBig = accepted.find((file) => Number(file?.size) > TODO_ATTACHMENT_UI_MAX_BYTES);
  if (tooBig) return { accepted: [], truncated: false, error: 'size', file: tooBig };
  return { accepted, truncated: files.length > free, error: '' };
}
