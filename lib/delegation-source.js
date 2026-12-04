/**
 * Resolve a delegated task body from a saved plan or a chat-history message.
 */

import { loadChatHistory } from './persist/chat-history-service.js';
import {
  mergeSdkHistoryStreamText,
  readSdkHistoryStreamKind,
  readSdkHistoryStreamText,
  readSdkHistoryStreamTextMode,
} from './sdk/sdk-history-stream-coalesce.ts';
import { hashDelegationContent } from './delegation-request.js';

/** How far past the anchor seq one streamed answer may extend. */
const ANSWER_COALESCE_WINDOW = 400;

/**
 * SDK event types that end an answer block in the chat view: the next answer
 * text after them renders as a new message.
 */
const ANSWER_BOUNDARY_SDK_TYPES = new Set([
  'user', 'thinking', 'tool_call', 'tool_result', 'tool', 'result', 'error',
]);

/**
 * @param {unknown} rec
 * @returns {boolean}
 */
function endsAnswerBlock(rec) {
  if (!rec || typeof rec !== 'object') return true;
  const row = /** @type {Record<string, unknown>} */ (rec);
  if (row.kind === 'localUser') return true;
  if (row.kind !== 'sdk') return false;
  const event = row.event && typeof row.event === 'object'
    ? /** @type {Record<string, unknown>} */ (row.event)
    : null;
  const type = typeof event?.type === 'string' ? event.type.toLowerCase() : '';
  return ANSWER_BOUNDARY_SDK_TYPES.has(type);
}

/**
 * A streamed answer is persisted as several assistant events (a partial
 * snapshot, then the full text, or token deltas), possibly interleaved with
 * mailbox cards or notices. The chat view shows them as one block stamped with
 * the first seq, so the source of "pass to child" / "reply to parent" is the
 * coalesced answer, not the first fragment alone.
 *
 * @param {Array<{ seq?: unknown, rec?: unknown }>} events
 * @param {number} anchorIndex
 * @returns {string[]} trimmed candidate texts, shortest prefix first
 */
function collectAnswerCandidates(events, anchorIndex) {
  const anchor = events[anchorIndex];
  if (readSdkHistoryStreamKind(anchor?.rec) !== 'assistant') return [];
  let merged = readSdkHistoryStreamText(anchor.rec);
  /** @type {string[]} */
  const out = [];
  const end = Math.min(events.length, anchorIndex + 1 + ANSWER_COALESCE_WINDOW);
  for (let i = anchorIndex + 1; i < end; i += 1) {
    const rec = events[i]?.rec;
    if (endsAnswerBlock(rec)) break;
    if (readSdkHistoryStreamKind(rec) !== 'assistant') continue;
    const next = readSdkHistoryStreamText(rec);
    if (!next) continue;
    merged = mergeSdkHistoryStreamText(merged, next, readSdkHistoryStreamTextMode(rec));
    const trimmed = merged.trim();
    if (trimmed && out[out.length - 1] !== trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * @param {unknown} rec
 * @returns {string}
 */
export function extractHistoryRecordText(rec) {
  if (!rec || typeof rec !== 'object') return '';
  const row = /** @type {Record<string, unknown>} */ (rec);
  if (row.kind === 'localUser') return String(row.text || '').trim();
  if (row.kind === 'sdk') return String(readSdkHistoryStreamText(row) || '').trim();
  return '';
}

/**
 * @param {{ seq: number, rec: unknown }} event
 * @returns {string}
 */
export function extractHistoryEventText(event) {
  return extractHistoryRecordText(event?.rec);
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function readHistorySeq(value) {
  const seq = Number(value);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
}

/**
 * Read only the named history seq. Never invent text from a snapshot.
 *
 * @param {string} chatId
 * @param {{ historySeq?: unknown, contentHash?: unknown }} query
 * @returns {Promise<{
 *   ok: true,
 *   seq: number,
 *   rec: unknown,
 *   text: string,
 *   contentHash: string,
 * } | {
 *   ok: false,
 *   code: 'source_unavailable' | 'source_changed' | 'source_required',
 *   error: string,
 * }>}
 */
export async function resolveHistoryMessageSource(chatId, query = {}) {
  const seq = readHistorySeq(query.historySeq);
  if (!seq) {
    return {
      ok: false,
      code: 'source_required',
      error: 'historySeq is required to delegate a chat message.',
    };
  }
  const store = await loadChatHistory(chatId);
  const events = Array.isArray(store?.events) ? store.events : [];
  const matchIndex = events.findIndex((/** @type {{ seq?: unknown }} */ row) => row.seq === seq);
  const match = matchIndex >= 0 ? events[matchIndex] : null;
  if (!match) {
    return {
      ok: false,
      code: 'source_unavailable',
      error: 'The source message is not in saved history.',
    };
  }
  const expected = String(query.contentHash || '').trim();
  const candidates = [extractHistoryEventText(match), ...collectAnswerCandidates(events, matchIndex)]
    .filter(Boolean);
  // With a hash, take the coalesced length the client actually saw; without
  // one, the whole answer (the single fragment is never the full message).
  const text = expected
    ? (candidates.find((candidate) => hashDelegationContent(candidate) === expected) || candidates[0] || '')
    : (candidates[candidates.length - 1] || '');
  if (!text) {
    return {
      ok: false,
      code: 'source_unavailable',
      error: 'The source message is empty after coalescing.',
    };
  }
  const contentHash = hashDelegationContent(text);
  if (expected && expected !== contentHash) {
    return {
      ok: false,
      code: 'source_changed',
      error: 'The source message changed. Refresh and try again.',
    };
  }
  return {
    ok: true,
    seq: match.seq,
    rec: match.rec,
    text,
    contentHash,
  };
}

/**
 * @param {string} chatId
 * @param {{ historySeq?: number, createdAt?: string, textSnapshot?: string, contentHash?: string }} query
 * @returns {Promise<{ seq: number, rec: unknown, text: string } | null>}
 */
export async function findChatHistoryMessage(chatId, query = {}) {
  const resolved = await resolveHistoryMessageSource(chatId, query);
  if (!resolved.ok) return null;
  return { seq: resolved.seq, rec: resolved.rec, text: resolved.text };
}

export { hashDelegationContent };
