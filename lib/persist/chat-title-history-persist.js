/**
 * Chat title history storage (kept beside chats.json so the chat list stays small).
 * data/chat-title-history.json: { v, chats: { [chatId]: [ { title, source, at, reason?, seq? } ] } }
 * Newest entry last; capped at MAX_TITLE_HISTORY entries per chat.
 */

import fs from 'fs';
import path from 'path';
import { writeJsonCoalesced } from './atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';

const HISTORY_FILE = resolveDataPath('chat-title-history.json');
const STORE_VERSION = 1;
export const MAX_TITLE_HISTORY = 40;
export const TITLE_HISTORY_SUMMARY_MAX_LENGTH = 240;
/** Upper bound on how long a title-history change may stay in memory before it reaches disk. */
export const TITLE_HISTORY_MAX_DELAY_MS = 2000;

/**
 * Document handed to the write coalescer and not flushed yet. Reads go through it so a
 * delayed write is never invisible to the next read-modify-write (which would drop the entry).
 * @type {{ v: number, chats: Record<string, Array<Record<string, any>>> } | null}
 */
let pendingDoc = null;

/**
 * Title history is advisory (an audit trail next to chats.json), and one rename writes it twice
 * (entry, then the history `seq`), so the whole-file rewrite is delayed and merged. Process exit
 * and graceful shutdown flush it through `flushCoalescedWrites`.
 * @param {Record<string, Array<Record<string, any>>>} all
 */
function persistAll(all) {
  const doc = { v: STORE_VERSION, chats: all };
  pendingDoc = doc;
  writeJsonCoalesced(HISTORY_FILE, doc, 'utf8', {
    maxDelayMs: TITLE_HISTORY_MAX_DELAY_MS,
    onFlushed: () => { if (pendingDoc === doc) pendingDoc = null; },
  });
}

function ensureDir() {
  const dir = path.dirname(HISTORY_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/** @returns {Record<string, Array<Record<string, any>>>} */
function loadAll() {
  if (pendingDoc) return pendingDoc.chats;
  ensureDir();
  if (!fs.existsSync(HISTORY_FILE)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return data && typeof data.chats === 'object' && data.chats ? data.chats : {};
  } catch {
    return {};
  }
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeHistorySummary(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, TITLE_HISTORY_SUMMARY_MAX_LENGTH);
}

/**
 * @param {string} chatId
 * @returns {Array<{ title: string, source: string, at: string, reason?: string, seq?: number, summary?: string, kind?: 'title' | 'summary' }>}
 */
export function getChatTitleHistory(chatId) {
  const list = loadAll()[chatId];
  return Array.isArray(list) ? list : [];
}

/**
 * Appends a title or turn-summary entry.
 * Title entries deduplicate against the newest title entry; summary-only entries (`kind: 'summary'`)
 * require a non-empty summary (title may be empty) and deduplicate by `seq` or identical summary.
 *
 * @param {string} chatId
 * @param {{ title?: string, source: string, reason?: string, seq?: number, summary?: string, kind?: 'title' | 'summary' }} entry
 * @returns {boolean} whether an entry was written
 */
export function appendChatTitleHistory(chatId, entry) {
  if (!chatId) return false;
  const kind = entry?.kind === 'summary' ? 'summary' : 'title';
  const title = String(entry?.title || '').trim();
  const summary = sanitizeHistorySummary(entry?.summary);
  if (kind === 'summary') {
    if (!summary) return false;
  } else if (!title) {
    return false;
  }
  const all = loadAll();
  const list = Array.isArray(all[chatId]) ? all[chatId] : [];
  const last = list[list.length - 1];
  if (kind === 'summary') {
    if (Number.isFinite(entry?.seq) && list.some((row) => row?.kind === 'summary' && row.seq === entry.seq)) {
      return false;
    }
    if (last && last.kind === 'summary' && last.summary === summary) return false;
  } else {
    const lastTitle = [...list].reverse().find((row) => row?.kind !== 'summary');
    if (lastTitle && lastTitle.title === title) return false;
  }
  /** @type {Record<string, any>} */
  const row = { title, source: String(entry?.source || ''), at: new Date().toISOString() };
  if (kind === 'summary') row.kind = 'summary';
  if (summary) row.summary = summary;
  if (entry?.reason) row.reason = String(entry.reason);
  if (Number.isFinite(entry?.seq)) row.seq = entry.seq;
  list.push(row);
  all[chatId] = list.slice(-MAX_TITLE_HISTORY);
  ensureDir();
  persistAll(all);
  return true;
}

/**
 * Attach the history head `seq` to the newest title entry with this title when it has none yet
 * (summary-only entries are skipped so they never shadow a title entry).
 *
 * @param {string} chatId
 * @param {string} title
 * @param {number} seq
 * @returns {boolean} whether an entry was updated
 */
export function setChatTitleHistorySeq(chatId, title, seq) {
  if (!chatId || !Number.isFinite(seq)) return false;
  const all = loadAll();
  const list = Array.isArray(all[chatId]) ? all[chatId] : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index].kind === 'summary') continue;
    if (list[index].title !== title) continue;
    if (Number.isFinite(list[index].seq)) return false;
    list[index].seq = seq;
    ensureDir();
    persistAll(all);
    return true;
  }
  return false;
}

/** @param {string} chatId */
export function deleteChatTitleHistory(chatId) {
  const all = loadAll();
  if (!Object.prototype.hasOwnProperty.call(all, chatId)) return;
  delete all[chatId];
  persistAll(all);
}
