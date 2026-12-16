/** Durable, one-shot context notes for server-authored todo-card actions. */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { normalizeTodoWidgetActionPayload } from './todo-action-record.js';

export const TODO_WIDGET_ACTION_CONTEXT_MAX_LINES = 5;

const ACTION_LABELS = Object.freeze({
  approve: 'approved plan',
  approveAndRun: 'approved and started',
  approveAnyway: 'approved anyway',
  run: 'started',
  buildPlan: 'requested a plan',
  reviewPlan: 'requested plan review',
  moreRound: 'requested another review round',
  track: 'changed tracking',
  confirmIntegration: 'confirmed integration',
});

function formatTodoWidgetActionLine(action) {
  const payload = normalizeTodoWidgetActionPayload(action);
  if (!payload) return '';
  const label = ACTION_LABELS[payload.action];
  if (!label) return '';
  const suffix = payload.action === 'track' ? ` (${payload.track})` : '';
  return `[widget-action] User ${label} on todo ${payload.todoId.slice(0, 8)}${suffix}`;
}

function seqFromAppended(appended) {
  const rows = Array.isArray(appended) ? appended : [];
  return Number(rows[rows.length - 1]?.seq) || 0;
}

const isNoteLine = (line) => typeof line === 'string' && line.startsWith('[widget-action] ');

/**
 * Pending note lines per chat. Every method is synchronous (single server
 * process), so a take cannot interleave with another take or a queue.
 *
 * @param {{ file?: string }} [options]
 */
export function createTodoWidgetActionContextStore({ file } = {}) {
  let cache = null;
  const target = () => file || resolveDataPath('todo-widget-action-context.json');
  function load() {
    if (cache) return cache;
    cache = new Map();
    try {
      const parsed = JSON.parse(fs.readFileSync(target(), 'utf8'));
      if (parsed?.version === 1 && parsed.chats && typeof parsed.chats === 'object') {
        for (const [chatId, rows] of Object.entries(parsed.chats)) {
          const lines = Array.isArray(rows) ? rows.filter(isNoteLine) : [];
          if (lines.length) cache.set(chatId, lines.slice(-TODO_WIDGET_ACTION_CONTEXT_MAX_LINES));
        }
      }
    } catch {
      // An unavailable hint store must never prevent a chat turn.
    }
    return cache;
  }
  function persist() {
    try {
      const out = target();
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const temp = `${out}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ version: 1, chats: Object.fromEntries(load()) }), { mode: 0o600 });
      fs.renameSync(temp, out);
    } catch (error) {
      console.warn('[chat-widgets] failed to persist todo action context:', error?.message || error);
    }
  }
  return Object.freeze({
    add(chatId, line) {
      const map = load();
      map.set(chatId, [...(map.get(chatId) || []), line].slice(-TODO_WIDGET_ACTION_CONTEXT_MAX_LINES));
      persist();
    },
    take(chatId) {
      const lines = load().get(chatId);
      if (!lines) return [];
      load().delete(chatId);
      persist();
      return lines;
    },
  });
}

const defaultStore = createTodoWidgetActionContextStore();

/**
 * Queue the note of one action whose history record was just appended.
 *
 * @returns {boolean} false for an invalid action or an append that wrote nothing
 */
export function queueTodoWidgetActionContext(chatId, action, appended, { store = defaultStore } = {}) {
  const line = formatTodoWidgetActionLine(action);
  if (!line || !seqFromAppended(appended)) return false;
  store.add(String(chatId), line);
  return true;
}

/** @returns {string} pending lines joined by newlines; they are consumed */
export function takeTodoWidgetActionContext(chatId, { store = defaultStore } = {}) {
  return store.take(String(chatId)).join('\n');
}

/**
 * Prefix a model-bound prompt with the chat's pending notes. Call only where the
 * prompt is really being sent; the display text is never involved.
 *
 * A slash command must stay the first text, so it leaves the notes pending.
 * A harness may build the prompt again within one run (retry on a fresh
 * session): the same run gets the same block, no other run does.
 *
 * @param {string} prompt decorated prompt
 * @param {{ room?: any, chatId?: string, userText?: unknown, store?: ReturnType<typeof createTodoWidgetActionContextStore> }} context
 * @returns {string}
 */
export function prefixTodoWidgetActionNotes(prompt, { room, chatId, userText, store = defaultStore } = {}) {
  const text = String(userText ?? '').trim();
  const id = String(chatId || '').trim();
  if (!id || !text || text.startsWith('/')) return prompt;
  const runId = String(room?.currentRun?.id || '');
  let block;
  if (runId && room._todoActionNotes?.runId === runId) {
    block = room._todoActionNotes.block;
  } else {
    block = takeTodoWidgetActionContext(id, { store });
    if (runId) room._todoActionNotes = { runId, block };
  }
  return block ? `${block}\n\n${prompt}` : prompt;
}

export { formatTodoWidgetActionLine };
