/**
 * Link between a chat operation and the run request / history record it produced.
 * Pure (no Node APIs): the server writes it, the browser reads it.
 */

const REQUEST_ID_RE = /^chatop:[^:]{1,64}:([A-Za-z0-9_-]{8,128})$/;

/** @param {unknown} requestId @returns {string} operationId, or '' for other run requests */
export function operationIdFromRequestId(requestId) {
  return REQUEST_ID_RE.exec(typeof requestId === 'string' ? requestId : '')?.[1] || '';
}

/**
 * Adds `operationId` and `messageId` to the user record of an outbox message.
 *
 * @template T
 * @param {T} item history input `{ rec, clientSeq? }`
 * @returns {T}
 */
export function withOperationIds(item) {
  const rec = /** @type {any} */ (item)?.rec;
  if (rec?.kind !== 'localUser') return item;
  const operationId = operationIdFromRequestId(rec.requestId);
  if (!operationId) return item;
  return { ...item, rec: { ...rec, operationId, messageId: rec.requestId } };
}
