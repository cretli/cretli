/**
 * `secret_request` chat widget: the human types a secret (token, password, return URL) into a
 * masked chat card and the value goes through a side channel straight to `data/secrets/<name>`.
 *
 * Firebase login uses a reserved transient card. Only the human UI gets the login URL and
 * the submitted code is forwarded once to the CLI worker without a file or fingerprint.
 *
 * The value never reaches the model: the instance props are `{ name, label, validate? }`, the
 * stored `resolution` and the tool result carry only `{ stored, name, length, fingerprint }`
 * (SHA-256 truncated to 8 hex chars), and the history gets a `meta/chatWidget` record with the
 * widget id only. The one-time submit token is held in memory and handed out only through
 * `GET /api/chat-widgets/:id` to a UI session (`enrich`); the agent never sees it.
 *
 * Threat-model boundary: the secret lives on disk (mode 0600 inside the server data directory).
 * An agent that can read files under `data/` can read it; this widget keeps it out of the chat
 * transcript, the model context, logs and WS frames, not out of the file system.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getBuiltinMcpRuntimeDeps } from '../../mcp/builtin/runtime-deps.js';
import { writeTextAtomic } from '../../persist/atomic-write.js';
import { redactSecretValue } from '../../secret-scan.js';
import { SECRET_WIDGET_NAME, SECRET_WIDGET_VALIDATE_KINDS } from '../registry.js';

/** Allowed secret names: the file name under `data/secrets/`, never a path. */
export const SECRET_NAME_PATTERN = SECRET_WIDGET_NAME;
/** Value checks the agent may ask for; never a free regular expression (ReDoS, exfiltration by error). */
export const SECRET_VALIDATE_KINDS = SECRET_WIDGET_VALIDATE_KINDS;
export const SECRET_DEFAULT_VALIDATE = 'single_line';
export const SECRET_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
export const SECRET_MAX_VALUE_BYTES = 16 * 1024;
export const SECRET_LABEL_MAX_CHARS = 200;
export const SECRET_FILE_MODE = 0o600;
/** How long a settled request is remembered so a later tool call can still read its outcome. */
const SETTLED_RETENTION_MS = 60 * 60 * 1000;
const CHAT_ID = /^[A-Za-z0-9-]{1,128}$/;

/** @param {unknown} name */
export function isValidSecretName(name) {
  return typeof name === 'string' && SECRET_NAME_PATTERN.test(name);
}

/**
 * Normalized label, or '' when invalid (empty or too long).
 * @param {unknown} label
 */
export function normalizeSecretLabel(label) {
  if (typeof label !== 'string') return '';
  const value = label.replace(/\s+/g, ' ').trim();
  return value && value.length <= SECRET_LABEL_MAX_CHARS ? value : '';
}

/** @param {string} value */
export function secretFingerprint(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 8);
}

/**
 * Applies the requested value check. `single_line` and `url` trim surrounding whitespace (a pasted
 * token often ends with a newline); `any` stores the value as typed.
 *
 * @param {string} kind
 * @param {unknown} raw
 * @returns {{ ok: true, value: string } | { ok: false, code: string }}
 */
export function checkSecretValue(kind, raw) {
  if (typeof raw !== 'string') return { ok: false, code: 'invalid_secret_value' };
  const value = kind === 'any' ? raw : raw.trim();
  if (!value) return { ok: false, code: 'empty_secret_value' };
  if (Buffer.byteLength(value, 'utf8') > SECRET_MAX_VALUE_BYTES) return { ok: false, code: 'secret_value_too_large' };
  if (kind !== 'any' && /[\r\n]/.test(value)) return { ok: false, code: 'secret_value_multiline' };
  if (kind === 'url') {
    let url;
    try { url = new URL(value); } catch { return { ok: false, code: 'secret_value_not_url' }; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, code: 'secret_value_not_url' };
  }
  return { ok: true, value };
}

/**
 * Human-readable resolution summary; the structured fields are the tool result.
 * @param {{ name: string, length: number, fingerprint: string }} outcome
 */
export function secretResolutionSummary({ name, length, fingerprint }) {
  return `${name} · ${length} chars · sha256:${fingerprint}`;
}

/**
 * @param {string} dataDir
 * @returns {string} absolute `data/secrets` directory, created private (0700) and never a symlink
 */
export function ensureSecretsDirectory(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw Object.assign(new Error('Secrets need a data directory'), { code: 'secret_store_unavailable' });
  const dir = path.join(path.resolve(dataDir), 'secrets');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Object.assign(new Error('Secrets directory is unsafe'), { code: 'secret_store_unsafe' });
  return dir;
}

/**
 * Target file of `name`. The name pattern has no separator, so the path cannot leave the directory;
 * the containment check is a second guard.
 * @param {string} dataDir
 * @param {string} name
 */
export function secretTargetPath(dataDir, name) {
  if (!isValidSecretName(name)) throw Object.assign(new Error('Invalid secret name'), { code: 'invalid_secret_name' });
  const dir = path.join(path.resolve(dataDir), 'secrets');
  const target = path.join(dir, name);
  if (path.dirname(target) !== dir) throw Object.assign(new Error('Invalid secret name'), { code: 'invalid_secret_name' });
  return target;
}

/** @param {string} file @returns {'missing' | 'file' | 'unsafe'} */
function targetKind(file) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() ? 'file' : 'unsafe';
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return 'missing';
    return 'unsafe';
  }
}

/** @param {string} a @param {string} b */
function sameToken(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Loaded on the first card only, like the consent bridge: the history writer pulls in the chat
 * history service.
 * @param {string} chatId
 * @param {string} widgetId
 */
async function appendWidgetRecord(chatId, widgetId) {
  const { appendChatWidgetHistoryRecord } = await import('../history.js');
  return appendChatWidgetHistoryRecord(chatId, widgetId);
}

/**
 * @typedef {{ stored: true, name: string, length: number, fingerprint: string, replaced: boolean }
 *   | { stored: false, name: string, state: 'submitted' }
 *   | { stored: false, name: string, state: 'expired', reason: 'cancelled' | 'timeout' | 'unavailable' }} SecretRequestOutcome
 */

/**
 * @typedef {{ url: string, session: string, send: (code:string) => void, cancel: (reason:string) => void }} FirebasePrompt
 */

/**
 * @param {{
 *   getStore?: () => any,
 *   getDataDir?: () => string,
 *   appendHistory?: (chatId: string, widgetId: string) => Promise<unknown>,
 *   now?: () => Date,
 *   timeoutMs?: number,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} [options]
 */
export function createSecretRequestBridge(options = {}) {
  const getStore = options.getStore || (() => getBuiltinMcpRuntimeDeps().chatWidgetStore || null);
  const getDataDir = options.getDataDir || (() => getBuiltinMcpRuntimeDeps().dataDir || '');
  const appendHistory = options.appendHistory || appendWidgetRecord;
  const now = options.now || (() => new Date());
  const timeoutMs = Number.isFinite(options.timeoutMs) && Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : SECRET_REQUEST_TIMEOUT_MS;
  const baseWarn = options.warn || ((message, details) => console.warn(`[cretli] ${message}`, details || ''));
  /** Every warning passes the secret-scan net, so a stray value in error details is masked. */
  const warn = (message, details) => baseWarn(message, details ? redactSecretValue(details) : undefined);

  /**
   * @typedef {{
   *   widgetId: string, chatId: string, name: string, validate: string, token: string,
   *   expiresAt: number, timer: any, cleanup: any, outcome: SecretRequestOutcome | null,
   *   firebase?: FirebasePrompt, delivered: boolean, waiters: Set<(outcome: SecretRequestOutcome) => void>,
   * }} Entry
   */
  /** @type {Map<string, Entry>} widget id -> request */
  const entries = new Map();
  /** @type {Map<string, string>} `${chatId}\n${name}` -> latest widget id */
  const latest = new Map();

  /** @param {Entry} entry @param {SecretRequestOutcome} outcome */
  function settle(entry, outcome) {
    if (entry.outcome) return entry.outcome;
    clearTimeout(entry.timer);
    entry.timer = null;
    // The token is consumed with the first settle: a second submit is refused with 401.
    entry.token = '';
    entry.outcome = outcome;
    const store = getStore();
    const decidedAt = now().toISOString();
    try {
      if ('state' in outcome && outcome.state === 'submitted') {
        store?.resolve(entry.widgetId, 'done', { decision: 'submitted', summary: 'Firebase CLI', decidedAt });
      } else if (outcome.stored) {
        store?.resolve(entry.widgetId, 'done', { decision: 'stored', summary: secretResolutionSummary(outcome), decidedAt });
      } else {
        store?.resolve(entry.widgetId, 'expired', { decision: /** @type {any} */ (outcome).reason === 'cancelled' ? 'cancelled' : 'timeout', summary: entry.name, decidedAt });
      }
    } catch (error) {
      warn('secret widget not settled', { widgetId: entry.widgetId, code: /** @type {any} */ (error)?.code || 'settle_failed' });
    }
    if (entry.firebase) {
      if ('reason' in outcome) entry.firebase.cancel(outcome.reason);
      entry.firebase = undefined;
      entry.delivered = true;
    }
    for (const waiter of entry.waiters) waiter(outcome);
    entry.waiters.clear();
    entry.cleanup = setTimeout(() => forget(entry), SETTLED_RETENTION_MS);
    entry.cleanup.unref?.();
    return outcome;
  }

  /** @param {Entry} entry */
  function forget(entry) {
    clearTimeout(entry.timer);
    clearTimeout(entry.cleanup);
    entries.delete(entry.widgetId);
    const key = `${entry.chatId}\n${entry.name}`;
    if (latest.get(key) === entry.widgetId) latest.delete(key);
  }

  /**
   * Creates the card for `name`, or returns the request the agent asked for earlier: a live one
   * (no second card) or a settled one whose outcome the agent has not read yet.
   *
   * @param {{ chatId: string, name: string, label: string, validate?: string, firebase?: FirebasePrompt }} input
   * @returns {{ widgetId: string, created: boolean, expiresAt: string }}
   */
  function request({ chatId, name, label, validate = SECRET_DEFAULT_VALIDATE, firebase = undefined }) {
    if ((name === 'firebase-login') !== Boolean(firebase)) throw new Error('Reserved login card');
    if (!CHAT_ID.test(String(chatId || ''))) throw Object.assign(new Error('A calling chat is required'), { code: 'invalid_chat_id' });
    if (!isValidSecretName(name)) throw Object.assign(new Error('Invalid secret name'), { code: 'invalid_secret_name' });
    const cleanLabel = normalizeSecretLabel(label);
    if (!cleanLabel) throw Object.assign(new Error('Invalid secret label'), { code: 'invalid_secret_label' });
    if (!SECRET_VALIDATE_KINDS.includes(validate)) throw Object.assign(new Error('Invalid validate kind'), { code: 'invalid_secret_validate' });
    const key = `${chatId}\n${name}`;
    const previous = entries.get(latest.get(key) || '');
    if (previous && (!previous.outcome || !previous.delivered)) {
      return { widgetId: previous.widgetId, created: false, expiresAt: new Date(previous.expiresAt).toISOString() };
    }
    const store = getStore();
    if (!store) throw Object.assign(new Error('Chat widgets are unavailable'), { code: 'widget_store_unavailable' });
    if (!firebase) ensureSecretsDirectory(getDataDir());
    const props = { name, label: cleanLabel, ...(validate !== SECRET_DEFAULT_VALIDATE ? { validate } : {}) };
    const item = store.create({ chatId, type: 'secret_request', props, createdBy: 'server' });
    /** @type {Entry} */
    const entry = {
      widgetId: item.id, chatId, name, validate, firebase, token: randomBytes(32).toString('hex'),
      expiresAt: now().getTime() + timeoutMs, timer: null, cleanup: null, outcome: null, delivered: false, waiters: new Set(),
    };
    entry.timer = setTimeout(() => settle(entry, { stored: false, name, state: 'expired', reason: 'timeout' }), timeoutMs);
    entry.timer.unref?.();
    entries.set(item.id, entry);
    latest.set(key, item.id);
    void Promise.resolve()
      .then(() => appendHistory(chatId, item.id))
      .catch((error) => warn('secret widget history record failed', { chatId, code: error?.code || 'history_append_failed' }));
    return { widgetId: item.id, created: true, expiresAt: new Date(entry.expiresAt).toISOString() };
  }

  /**
   * Waits up to `waitMs` for the outcome. A returned outcome counts as read by the agent, so the
   * next `request` for the same name opens a new card.
   *
   * @param {string} widgetId
   * @param {number} waitMs
   * @returns {Promise<SecretRequestOutcome | null>}
   */
  async function wait(widgetId, waitMs) {
    const entry = entries.get(widgetId);
    if (!entry) return null;
    const outcome = entry.outcome || await new Promise((resolve) => {
      const timer = setTimeout(() => { entry.waiters.delete(done); resolve(null); }, Math.max(0, waitMs));
      const done = (/** @type {SecretRequestOutcome} */ value) => { clearTimeout(timer); resolve(value); };
      entry.waiters.add(done);
    });
    if (outcome) entry.delivered = true;
    return outcome;
  }

  /**
   * Adds the side-channel data to a live instance read by a UI session: the one-time token, the
   * expiry and whether the target file already exists. A live instance this process does not know
   * (the server restarted: tokens live in memory only) is settled `expired` / `unavailable`.
   *
   * A reader that is not a human UI caller (`withToken: false`: an agent-driven Browser page, for
   * example) gets the expiry and `exists` but no token, so it cannot submit or cancel.
   *
   * @param {Record<string, any>} item
   * @param {any} [store]
   * @param {{ withToken?: boolean }} [options]
   */
  function enrich(item, store = getStore(), { withToken = true } = {}) {
    if (item?.type !== 'secret_request' || item.state !== 'live') return item;
    const entry = entries.get(String(item.id || ''));
    if (entry && entry.chatId === item.chatId && !entry.outcome) {
      let exists = false;
      try { exists = !entry.firebase && targetKind(secretTargetPath(getDataDir(), entry.name)) !== 'missing'; } catch { exists = false; }
      const secret = { expiresAt: new Date(entry.expiresAt).toISOString(), exists };
      return { ...item, secret: withToken ? { token: entry.token, ...secret, ...(entry.firebase ? { firebaseUrl: entry.firebase.url, session: entry.firebase.session } : {}) } : secret };
    }
    if (entry && entry.chatId !== item.chatId) return item;
    if (!store) return item;
    try {
      return store.updateState(item.id, 'expired', { decision: 'unavailable', decidedAt: now().toISOString() }) || item;
    } catch {
      return item;
    }
  }

  /**
   * Side-channel submit. The caller (route) has already checked the UI session.
   *
   * @param {{ widgetId: string, chatId?: string, token: unknown, action?: unknown, value?: unknown, replace?: unknown }} input
   * @returns {{ status: number, body: Record<string, any> }}
   */
  function submit({ widgetId, chatId, token, action = 'store', value, replace }) {
    const entry = entries.get(String(widgetId || ''));
    // Unknown instance, settled instance (token consumed), another instance's token, another chat:
    // all the same 401, so the route is no oracle for which instances exist.
    if (!entry || entry.outcome || !sameToken(entry.token, String(token || ''))
      || (chatId !== undefined && chatId !== entry.chatId)) {
      return { status: 401, body: { ok: false, code: 'invalid_secret_token' } };
    }
    if (action === 'cancel') {
      settle(entry, { stored: false, name: entry.name, state: 'expired', reason: 'cancelled' });
      return { status: 200, body: { ok: true, state: 'expired', stored: false, name: entry.name } };
    }
    if (action !== 'store') return { status: 400, body: { ok: false, code: 'invalid_secret_action' } };
    if (now().getTime() >= entry.expiresAt) {
      settle(entry, { stored: false, name: entry.name, state: 'expired', reason: 'timeout' });
      return { status: 401, body: { ok: false, code: 'invalid_secret_token' } };
    }
    const checked = checkSecretValue(entry.validate, value);
    // A rejected value keeps the token: the human corrects it in the same card.
    if (!checked.ok) return { status: 422, body: { ok: false, code: /** @type {{ code: string }} */ (checked).code } };
    if (entry.firebase) {
      if (checked.value.length > 2048 || !/^[!-~]+$/.test(checked.value)) {
        return { status: 422, body: { ok: false, code: 'invalid_code' } };
      }
      entry.firebase.send(checked.value);
      settle(entry, { stored: false, name: entry.name, state: 'submitted' });
      return { status: 200, body: { ok: true, submitted: true } };
    }
    let file;
    try {
      ensureSecretsDirectory(getDataDir());
      file = secretTargetPath(getDataDir(), entry.name);
    } catch (error) {
      warn('secret store unavailable', { widgetId: entry.widgetId, code: /** @type {any} */ (error)?.code || 'secret_store_unavailable' });
      return { status: 500, body: { ok: false, code: 'secret_store_unavailable' } };
    }
    const kind = targetKind(file);
    if (kind === 'unsafe') return { status: 409, body: { ok: false, code: 'secret_target_unsafe' } };
    // An existing file is replaced only after the human ticked "Replace" in the card.
    if (kind === 'file' && replace !== true) return { status: 409, body: { ok: false, code: 'secret_exists' } };
    try {
      writeTextAtomic(file, /** @type {{ value: string }} */ (checked).value, 'utf8', { mode: SECRET_FILE_MODE });
    } catch (error) {
      warn('secret not written', { widgetId: entry.widgetId, code: /** @type {any} */ (error)?.code || 'secret_write_failed' });
      return { status: 500, body: { ok: false, code: 'secret_write_failed' } };
    }
    const outcome = /** @type {const} */ ({
      stored: true, name: entry.name, length: checked.value.length, fingerprint: secretFingerprint(checked.value), replaced: kind === 'file',
    });
    settle(entry, outcome);
    return { status: 200, body: { ok: true, stored: true, name: outcome.name, length: outcome.length, fingerprint: outcome.fingerprint } };
  }

  /** Clears every timer (tests, shutdown). */
  function dispose() {
    for (const entry of [...entries.values()]) forget(entry);
  }

  function expireFirebase(/** @type {string} */ widgetId) {
    const entry = entries.get(widgetId);
    if (entry?.firebase) settle(entry, { stored: false, name: entry.name, state: 'expired', reason: 'unavailable' });
  }

  return Object.freeze({ request, wait, enrich, submit, dispose, expireFirebase });
}

/** @type {ReturnType<typeof createSecretRequestBridge> | null} */
let shared = null;

/** Process-wide bridge used by the `secret_request` tool, the widget routes and the side channel. */
export function getSecretRequestBridge() {
  if (!shared) shared = createSecretRequestBridge();
  return shared;
}

/** Replaces the process-wide bridge (tests). */
export function setSecretRequestBridge(bridge) {
  shared = bridge || null;
}
