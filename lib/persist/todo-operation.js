import { createHash } from 'node:crypto';

export const operationConflict = (message) => Object.assign(new Error(message), { code: 'CONFLICT' });

/** Canonical JSON identity, independent of object key insertion order. */
export function operationDigest(value) {
  const canonical = (input) => Array.isArray(input) ? input.map(canonical)
    : input && typeof input === 'object'
      ? Object.fromEntries(Object.keys(input).sort().filter((key) => input[key] !== undefined).map((key) => [key, canonical(input[key])]))
      : input;
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

/** Internal mutation identity. The receipt is persisted in the SAME document/transaction as the todo. */
export function validateTodoOperation(operation, expectedRevision) {
  if (!operation || typeof operation.operationId !== 'string' || !operation.operationId
    || operation.operationId.length > 200 || !/^[a-f0-9]{64}$/.test(operation.requestDigest || '')
    || !expectedRevision) {
    throw Object.assign(new Error('Operation identity, digest and expected revision are required'), { code: 'VALIDATION' });
  }
  return { operationId: operation.operationId, requestDigest: operation.requestDigest, expectedRevision };
}

/** A receipt proves a specific revision, never merely that a token once appeared in the todo. */
export function readTodoOperation(todo, operation, expectedRevision) {
  if (!operation) return null;
  const identity = validateTodoOperation(operation, expectedRevision);
  const receipts = todo?.operationReceipts || {};
  const receipt = Object.hasOwn(receipts, identity.operationId) ? receipts[identity.operationId] : null;
  if (!receipt) return null;
  if (receipt.requestDigest !== identity.requestDigest || receipt.expectedRevision !== identity.expectedRevision) {
    throw operationConflict('Operation identity was reused with a different request');
  }
  return receipt;
}

export function requireCurrentOperation(todo, receipt) {
  if (!receipt || todo?.updatedAt !== receipt.resultRevision) throw operationConflict('Todo changed after the operation');
  return receipt;
}

/** Fingerprint the whole committed document without self-referential receipt fingerprints. */
export function todoOperationDocumentDigest(doc) {
  const copy = structuredClone(doc);
  for (const row of copy.items || []) {
    if (row.creationOperation) delete row.creationOperation.documentDigest;
    for (const receipt of Object.values(row.operationReceipts || {})) delete receipt.documentDigest;
  }
  return operationDigest(copy);
}
