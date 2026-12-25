/** Durable per-chat widget instances, stored as an atomic JSON replacement under data/. */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { isServerOnlyChatWidgetType, validateChatWidget } from './registry.js';

const STATES = new Set(['live', 'done', 'expired']);
const CHAT_ID = /^[A-Za-z0-9-]{1,128}$/;
const CREATED_BY = Object.freeze(['tool', 'marker', 'server']);
const DECISION = /^[a-z][a-z_-]{0,31}$/;
const MAX_SUMMARY_CHARS = 300;
const RESULTS = new Set(['running', 'done', 'failed']);
const STAGES = new Set(['signing-key', 'tests', 'lint', 'bundle', 'build', 'manifest', 'signature']);

/**
 * Validates the small, non-secret outcome the server records when an instance leaves `live`.
 * @param {unknown} input
 * @param {string} now
 * @returns {{ decision: string, summary?: string, decidedAt: string }}
 */
function normalizeResolution(input, now) {
  const value = /** @type {Record<string, unknown>} */ (input);
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.decision !== 'string' || !DECISION.test(value.decision)) {
    throw Object.assign(new Error('Invalid widget resolution'), { code: 'invalid_widget_resolution' });
  }
  const decidedAt = typeof value.decidedAt === 'string' && Number.isFinite(Date.parse(value.decidedAt)) ? value.decidedAt : now;
  const summary = typeof value.summary === 'string' ? value.summary.trim().slice(0, MAX_SUMMARY_CHARS) : '';
  return { decision: value.decision, ...(summary ? { summary } : {}), decidedAt };
}

function ensurePrivateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Widget store directory is unsafe');
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Writers atomically replace the file, including writers in other processes.
// Only read-only callers share parsed rows. Mutations always use a private document.
function readAll(file, cache = null) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) throw new Error('Widget store file is unsafe');
    const signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    if (cache?.signature === signature) return cache.items;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.items)) throw new Error('Widget store file is invalid');
    if (cache) Object.assign(cache, { signature, items: parsed.items });
    return parsed.items;
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function persist(file, items) {
  const dir = path.dirname(file);
  ensurePrivateDirectory(dir);
  const temp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify({ version: 1, items }));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, file);
    syncDirectory(dir);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

/**
 * @param {{ dataDir?: string }} [options]
 */
export function createChatWidgetStore({ dataDir } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('Chat widget store needs dataDir');
  const file = path.join(path.resolve(dataDir), 'chat-widgets.json');
  /** @type {(change: { chatId: string, widgetId: string }) => void} */
  let onChanged = () => {};

  const cache = {};
  function list(chatId) {
    if (!CHAT_ID.test(String(chatId || ''))) return [];
    return readAll(file, cache).filter((item) => item.chatId === chatId).map((item) => structuredClone(item));
  }

  function get(id, chatId) {
    if (typeof id !== 'string') return null;
    const row = readAll(file, cache).find((item) => item.id === id && (!chatId || item.chatId === chatId));
    return row ? structuredClone(row) : null;
  }

  /**
   * @param {{ chatId?: string, type?: string, props?: unknown, createdBy?: string, now?: string }} [input]
   */
  function create({ chatId, type, props, createdBy = 'tool', now = new Date().toISOString() } = {}) {
    if (!CHAT_ID.test(String(chatId || ''))) throw Object.assign(new Error('A valid chat id is required'), { code: 'invalid_chat_id' });
    if (!CREATED_BY.includes(createdBy)) throw Object.assign(new Error('Invalid widget creation source'), { code: 'invalid_created_by' });
    if (isServerOnlyChatWidgetType(type) && createdBy !== 'server') {
      throw Object.assign(new Error('Only the server creates this widget type'), { code: 'server_only_widget_type' });
    }
    const validation = validateChatWidget(type, props);
    if (!validation.ok) throw Object.assign(new Error(validation.code), { code: validation.code });
    const items = readAll(file);
    const item = { id: randomUUID(), chatId, type, props: validation.props, state: 'live', createdAt: now, createdBy };
    items.push(item);
    persist(file, items);
    onChanged({ chatId, widgetId: item.id });
    return structuredClone(item);
  }

  /**
   * Moves an instance to `state`. A `resolution` is only recorded on a `live -> done | expired`
   * transition; a settled instance keeps its first resolution (the outcome never changes).
   *
   * @param {string} id
   * @param {string} state
   * @param {{ decision: string, summary?: string, decidedAt?: string }} [resolution]
   */
  function updateState(id, state, resolution) {
    if (!STATES.has(state)) throw Object.assign(new Error('Invalid widget state'), { code: 'invalid_widget_state' });
    const normalized = resolution === undefined ? null : normalizeResolution(resolution, new Date().toISOString());
    if (normalized && state === 'live') throw Object.assign(new Error('A live widget has no resolution'), { code: 'invalid_widget_resolution' });
    const items = readAll(file);
    const item = items.find((row) => row.id === id);
    if (!item) return null;
    if (normalized && item.state !== 'live') return structuredClone(item);
    item.state = state;
    if (normalized) item.resolution = normalized;
    persist(file, items);
    onChanged({ chatId: item.chatId, widgetId: item.id });
    return structuredClone(item);
  }

  /**
   * Records how the approved action went on an already settled instance. The human decision stays as
   * it is; only the progress of what it started is added.
   *
   * @param {string} id
   * @param {{ result: string, error?: string, stage?: string }} progress
   */
  function setResult(id, { result, error = '', stage = '' }) {
    if (!RESULTS.has(result) || (error && !/^[a-z0-9-]{1,64}$/.test(error))) {
      throw Object.assign(new Error('Invalid widget result'), { code: 'invalid_widget_resolution' });
    }
    const items = readAll(file);
    const item = items.find((row) => row.id === id);
    if (!item?.resolution) return item ? structuredClone(item) : null;
    const { error: _previous, stage: _previousStage, ...resolution } = item.resolution;
    item.resolution = { ...resolution, result, ...(error ? { error } : {}), ...(STAGES.has(stage) ? { stage } : {}) };
    persist(file, items);
    onChanged({ chatId: item.chatId, widgetId: item.id });
    return structuredClone(item);
  }

  /**
   * Records how the access given by an already settled instance ended. The human decision stays as it is.
   * @param {string} id
   * @param {{ reason: string, locked?: boolean }} end `locked`: whether the screen is confirmed locked again
   */
  function setEnd(id, { reason, locked }) {
    if (!/^[a-z0-9-]{1,64}$/.test(reason)) throw Object.assign(new Error('Invalid widget end'), { code: 'invalid_widget_resolution' });
    const items = readAll(file);
    const item = items.find((row) => row.id === id);
    if (!item?.resolution) return item ? structuredClone(item) : null;
    item.resolution = { ...item.resolution, end: { reason, ...(typeof locked === 'boolean' ? { locked } : {}) } };
    persist(file, items);
    onChanged({ chatId: item.chatId, widgetId: item.id });
    return structuredClone(item);
  }

  /** Settles a live instance with its outcome; same as `updateState(id, state, resolution)`. */
  function resolve(id, state, resolution) {
    if (state !== 'done' && state !== 'expired') throw Object.assign(new Error('Invalid widget state'), { code: 'invalid_widget_state' });
    return updateState(id, state, resolution);
  }

  return Object.freeze({ create, get, list, updateState, setResult, setEnd, resolve, setOnChanged(fn) { onChanged = typeof fn === 'function' ? fn : () => {}; } });
}
