/**
 * Server proof of an outbox message seen in the live stream or in history.
 * Dependency-free so the transport and history modules can report it cheaply.
 */

import { operationIdFromRequestId } from '../../../lib/chat-operations/operation-request-id.js';

/** @type {((operationId: string) => void) | null} */
let listener = null;

/** @param {(operationId: string) => void} next */
export function onOutboxProof(next) {
  listener = next;
}

/** @param {unknown} requestId run request id of a user prompt */
export function noteOutboxProof(requestId) {
  if (!listener) return;
  const operationId = operationIdFromRequestId(requestId);
  if (operationId) listener(operationId);
}
