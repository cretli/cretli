/**
 * Native subagent contract (harness-agnostic).
 *
 * A native subagent is an agent spawned and controlled by a harness itself (for
 * example the Claude Agent/Task tool). It is NOT a Cretli Chat and NOT a
 * delegation: it has its own entity, identity, storage and read-only projection.
 * Adapters feed normalized events in; nothing here starts, stops or messages an
 * agent, and nothing here touches the usage ledger (the parent's cost already
 * contains its children).
 */
import crypto from 'node:crypto';

export const NATIVE_SUBAGENT_STATUSES = Object.freeze(['unknown', 'running', 'waiting', 'completed', 'failed', 'stopped']);
export const NATIVE_SUBAGENT_TERMINAL = Object.freeze(['completed', 'failed', 'stopped']);
export const NATIVE_SUBAGENT_EVENT_TYPES = Object.freeze(['discovered', 'status', 'message', 'tool_call', 'tool_result', 'history_completeness']);
export const NATIVE_SUBAGENT_MESSAGE_ROLES = Object.freeze(['assistant', 'user', 'thinking']);
/** Completeness of the stored transcript. `unknown` until an adapter says otherwise. */
export const NATIVE_SUBAGENT_COMPLETENESS = Object.freeze(['unknown', 'complete', 'partial', 'unavailable']);
export const ADAPTER_CAPABILITY_KEYS = Object.freeze(['discovery', 'live', 'history', 'status']);

/** Per-entry text cap (same class as the chat history record cap). */
export const MAX_ENTRY_TEXT_BYTES = 3 * 1024 * 1024 - 16 * 1024;
export const MAX_ENTRIES_PER_SUBAGENT = 2000;
export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 200;
/** A page stops growing once its serialized text passes this budget (at least one entry is always returned). */
export const PAGE_BYTE_BUDGET = 1024 * 1024;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:\-/]{0,199}$/;

/** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
export function nativeSubagentError(code, message, details) {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

/** @param {unknown} value @returns {boolean} */
export function isValidNativeId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

/**
 * Stable public id: workspace + parent + harness + native session + native agent.
 * A new native session never merges with earlier identifiers.
 *
 * @param {{ workspaceId: string, parentChatId: string, harness: string, nativeSessionId: string, nativeAgentId: string }} identity
 * @returns {string}
 */
export function nativeSubagentId(identity) {
  const parts = [identity.workspaceId, identity.parentChatId, identity.harness, identity.nativeSessionId, identity.nativeAgentId].map((p) => String(p ?? ''));
  const digest = crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
  return `nsa_${digest}`;
}

/**
 * Validate and freeze an adapter declaration. The common model only depends on
 * this shape, never on a harness-specific detail.
 *
 * @param {{ harness: string, capabilities?: Record<string, boolean>, readHistory?: Function, readOnAccess?: boolean, readOnAccessOnce?: boolean, freshnessKey?: (parent: any) => Promise<string> }} adapter
 */
export function defineNativeSubagentAdapter(adapter) {
  if (!adapter || !isValidNativeId(adapter.harness)) throw nativeSubagentError('invalid_adapter', 'Adapter needs a harness id');
  const caps = {};
  for (const key of ADAPTER_CAPABILITY_KEYS) caps[key] = adapter.capabilities?.[key] === true;
  for (const key of Object.keys(adapter.capabilities || {})) {
    if (!ADAPTER_CAPABILITY_KEYS.includes(key)) throw nativeSubagentError('invalid_adapter', `Unknown capability ${key}`);
  }
  if (caps.history && typeof adapter.readHistory !== 'function') throw nativeSubagentError('invalid_adapter', 'history capability needs readHistory(chat)');
  return Object.freeze({ ...adapter, capabilities: Object.freeze(caps) });
}

/** @param {unknown} value @param {number} max */
function clipText(value, max = MAX_ENTRY_TEXT_BYTES) {
  const text = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= max) return { text, truncated: false, originalBytes: bytes };
  let cut = text.slice(0, max);
  while (Buffer.byteLength(cut, 'utf8') > max) cut = cut.slice(0, -1024);
  return { text: cut, truncated: true, originalBytes: bytes };
}

/**
 * Validate one adapter event and return its normalized form. Throws a coded
 * error; never guesses an identity.
 *
 * @param {Record<string, any>} event
 * @returns {Record<string, any>}
 */
export function normalizeNativeSubagentEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw nativeSubagentError('invalid_event', 'Event must be an object');
  const type = String(event.type || '');
  if (!NATIVE_SUBAGENT_EVENT_TYPES.includes(type)) throw nativeSubagentError('invalid_event', `Unknown event type ${type}`);
  for (const key of ['harness', 'nativeSessionId', 'nativeAgentId']) {
    if (!isValidNativeId(event[key])) throw nativeSubagentError('identity_required', `${key} is required and must be a native id`);
  }
  /** @type {Record<string, any>} */
  const base = {
    type,
    ...(event.harness === 'claude' && event.nativeIdentityScope === 'agent' ? { nativeIdentityScope: 'agent', historyImport: event.historyImport === true, ...(Number.isSafeInteger(event.nativeOrder) && event.nativeOrder >= 0 ? { nativeOrder: event.nativeOrder } : {}) } : {}),
    harness: event.harness,
    nativeSessionId: event.nativeSessionId,
    nativeAgentId: event.nativeAgentId,
    invocationId: isValidNativeId(event.invocationId) ? event.invocationId : '',
  };
  if (event.invocationId != null && event.invocationId !== '' && !base.invocationId) throw nativeSubagentError('invalid_event', 'invocationId is malformed');
  if (event.invocationSeq != null) {
    if (!Number.isInteger(event.invocationSeq) || event.invocationSeq < 0) throw nativeSubagentError('invalid_event', 'invocationSeq must be a non-negative integer');
    base.invocationSeq = event.invocationSeq;
  }
  if (type === 'discovered') {
    const parentNativeAgentId = event.parentNativeAgentId == null ? '' : String(event.parentNativeAgentId);
    if (parentNativeAgentId && !isValidNativeId(parentNativeAgentId)) throw nativeSubagentError('invalid_event', 'parentNativeAgentId is malformed');
    return {
      ...base,
      task: clipText(event.task, 2000).text,
      title: clipText(event.title, 200).text,
      model: clipText(event.model, 200).text,
      agentType: clipText(event.agentType, 100).text,
      parentNativeAgentId,
      toolCallAlias: isValidNativeId(event.toolCallAlias) ? event.toolCallAlias : '',
    };
  }
  if (type === 'status') {
    if (!NATIVE_SUBAGENT_STATUSES.includes(event.status)) throw nativeSubagentError('invalid_event', 'Unsupported status');
    const evidence = typeof event.evidence === 'string' ? event.evidence.trim().slice(0, 200) : '';
    if (NATIVE_SUBAGENT_TERMINAL.includes(event.status) && !evidence) throw nativeSubagentError('evidence_required', 'A terminal status needs harness evidence');
    return { ...base, status: event.status, evidence };
  }
  if (type === 'history_completeness') {
    if (!NATIVE_SUBAGENT_COMPLETENESS.includes(event.completeness) || event.completeness === 'unknown') throw nativeSubagentError('invalid_event', 'Unsupported completeness');
    return { ...base, completeness: event.completeness, reason: clipText(event.reason, 300).text };
  }
  if (type === 'message') {
    if (!NATIVE_SUBAGENT_MESSAGE_ROLES.includes(event.role)) throw nativeSubagentError('invalid_event', 'Unsupported role');
    const blockIndex = event.blockIndex == null ? 0 : event.blockIndex;
    if (!Number.isInteger(blockIndex) || blockIndex < 0) throw nativeSubagentError('invalid_event', 'blockIndex must be a non-negative integer');
    let key; let idConfidence = 'native';
    if (event.append === true && !isValidNativeId(event.eventId)) throw nativeSubagentError('event_id_required', 'A delta needs a stable adapter eventId');
    if (isValidNativeId(event.nativeMessageId)) key = JSON.stringify(['message', base.nativeIdentityScope === 'agent' ? '' : base.invocationId, event.nativeMessageId, blockIndex]);
    else if (isValidNativeId(event.eventId)) { key = JSON.stringify(['event', base.invocationId, event.eventId]); idConfidence = 'derived'; }
    else throw nativeSubagentError('native_id_required', 'A message needs nativeMessageId or an adapter eventId');
    const clipped = clipText(event.text);
    return { ...base, role: event.role, key, eventId: isValidNativeId(event.eventId) ? event.eventId : '', idConfidence, text: clipped.text, truncated: clipped.truncated, originalBytes: clipped.originalBytes, final: event.final === true, append: event.append === true };
  }
  if (!isValidNativeId(event.nativeToolId)) throw nativeSubagentError('native_id_required', 'nativeToolId is required');
  if (type === 'tool_call') {
    const input = clipText(event.input);
    return { ...base, key: JSON.stringify(['tool', base.nativeIdentityScope === 'agent' ? '' : base.invocationId, event.nativeToolId]), nativeToolId: event.nativeToolId, name: clipText(event.name, 200).text, input: input.text, inputTruncated: input.truncated };
  }
  const output = clipText(event.output);
  return { ...base, key: JSON.stringify(['tool', base.nativeIdentityScope === 'agent' ? '' : base.invocationId, event.nativeToolId]), nativeToolId: event.nativeToolId, output: output.text, outputTruncated: output.truncated, outputBytes: output.originalBytes, isError: event.isError === true };
}
