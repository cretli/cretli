/**
 * Shared trust-consent registry of sandboxed chat widgets (`mcp-app`, `app` embed, `custom:<id>`).
 *
 * A consent is keyed `{ kind, subject, hash }`:
 * - `kind`: widget family (`mcp-app`, `app`, `custom`);
 * - `subject`: what is trusted (for `mcp-app`: `<server id> <ui:// resource URI>`);
 * - `hash`: SHA-256 over the resource content AND the capabilities asked for (declared CSP
 *   domains, permissions). A new resource version or a wider CSP is a new hash, so a decision
 *   recorded for the old hash no longer applies and the user is asked again.
 *
 * Decisions:
 * - `allow`: persisted under data/ (`chat-widget-consents.json`) for that exact hash;
 * - `once`: in memory only, for that chat and hash (gone after a server restart);
 * - `deny`: persisted, so a refused View does not ask again until the user revokes it in Settings.
 * One record is kept per `(kind, subject)`: a decision for a new hash replaces the old one.
 * Exception, kinds in `MULTI_HASH_CONSENT_KINDS` (`custom`): a package version is served from its
 * own approved snapshot, so an older approved version keeps working while ITS consent exists.
 * Those kinds keep one record per `(kind, subject, hash)` (newest `MAX_HASHES_PER_SUBJECT`),
 * and revoking a record ends only that version; a changed hash for a NEW display still needs a
 * new consent. `mcp-app` and `app` keep the single-record behaviour.
 *
 * Pending prompts are the in-chat cards: `request()` creates one per `(chat, key)` and notifies
 * observers (`{ type: 'create' | 'settle', id, chatId, outcome?, entry }`); the shared consent
 * widget bridge (lib/chat-widgets/types/consent.js, kind `widget_trust`) turns them into a
 * server-only `consent` widget with a `meta/chatWidget` history record and settles it with a
 * `resolution`. The human answer arrives through lib/chat-widgets/security/consent-routes.js.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeJsonAtomic } from '../../persist/atomic-write.js';

export const WIDGET_CONSENT_FILE = 'chat-widget-consents.json';
export const WIDGET_CONSENT_KINDS = Object.freeze(['mcp-app', 'app', 'custom']);
export const WIDGET_CONSENT_DECISIONS = Object.freeze(['once', 'allow', 'deny']);
/**
 * Warnings a trust card can carry: `custom_package` (repository code runs in the sandbox),
 * `mutating_tools` (a package asks to change Cretli state), `app_backend` (the app's own backend
 * can carry the data it reads out of Cretli).
 */
export const WIDGET_CONSENT_NOTICES = Object.freeze(['custom_package', 'mutating_tools', 'app_backend']);
/** A card nobody answers expires; a later render of the View asks again. */
export const WIDGET_CONSENT_TIMEOUT_MS = 30 * 60_000;
export const MAX_PENDING_WIDGET_CONSENTS_PER_CHAT = 10;
export const MAX_WIDGET_CONSENT_RECORDS = 500;
/** Kinds that keep one decision per hash (see the file header). */
export const MULTI_HASH_CONSENT_KINDS = Object.freeze(['custom']);
/** Approved versions kept per subject of a multi-hash kind (the oldest is dropped first). */
export const MAX_HASHES_PER_SUBJECT = 8;
const HASH_RE = /^[a-f0-9]{64}$/;
const CHAT_ID_RE = /^[A-Za-z0-9-]{1,128}$/;
const MAX_SUBJECT = 2400;

/**
 * @typedef {{ kind: string, subject: string, hash: string }} WidgetConsentKey
 * @typedef {{
 *   serverId?: string,
 *   resourceUri?: string,
 *   label?: string,
 *   domains?: Record<string, string[]>,
 *   permissions?: string[],
 *   tools?: string[],
 *   notice?: string,
 * }} WidgetConsentDetails display data of the card and of the Settings list (never secrets)
 */

/**
 * Canonical JSON (sorted object keys) so the same capabilities always hash the same.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value);
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Hash of a consent: the resource hash plus the capabilities the View asks for.
 * @param {{ resourceHash: string, csp?: unknown, permissions?: unknown }} input
 */
export function widgetConsentHash({ resourceHash, csp, permissions }) {
  return createHash('sha256').update(canonicalJson({ resource: String(resourceHash || ''), csp: csp ?? null, permissions: permissions ?? [] })).digest('hex');
}

/**
 * @param {unknown} key
 * @returns {WidgetConsentKey | null}
 */
export function normalizeWidgetConsentKey(key) {
  const record = /** @type {Record<string, unknown>} */ (key || {});
  const kind = typeof record.kind === 'string' ? record.kind : '';
  const subject = typeof record.subject === 'string' ? record.subject.trim() : '';
  const hash = typeof record.hash === 'string' ? record.hash.toLowerCase() : '';
  if (!WIDGET_CONSENT_KINDS.includes(kind) || !subject || subject.length > MAX_SUBJECT || !HASH_RE.test(hash)) return null;
  return { kind, subject, hash };
}

/** @param {unknown} details @returns {WidgetConsentDetails} */
function cleanDetails(details) {
  const record = details && typeof details === 'object' ? /** @type {Record<string, any>} */ (details) : {};
  const text = (/** @type {unknown} */ value, /** @type {number} */ max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  /** @type {Record<string, string[]>} */
  const domains = {};
  if (record.domains && typeof record.domains === 'object') {
    for (const [name, list] of Object.entries(record.domains)) {
      if (!Array.isArray(list)) continue;
      const values = list.filter((entry) => typeof entry === 'string').map((entry) => entry.slice(0, 300)).slice(0, 32);
      if (values.length) domains[name.slice(0, 40)] = values;
    }
  }
  const permissions = Array.isArray(record.permissions)
    ? record.permissions.filter((entry) => typeof entry === 'string').map((entry) => entry.slice(0, 40)).slice(0, 8)
    : [];
  // Builtin tools a widget asks to call (custom packages, app widgets) and the kind of warning shown.
  const tools = Array.isArray(record.tools)
    ? record.tools.filter((entry) => typeof entry === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(entry)).slice(0, 50)
    : [];
  const notice = WIDGET_CONSENT_NOTICES.includes(record.notice) ? record.notice : '';
  return {
    ...(text(record.serverId, 128) ? { serverId: text(record.serverId, 128) } : {}),
    ...(text(record.resourceUri, 2048) ? { resourceUri: text(record.resourceUri, 2048) } : {}),
    ...(text(record.label, 200) ? { label: text(record.label, 200) } : {}),
    domains,
    permissions,
    ...(tools.length ? { tools } : {}),
    ...(notice ? { notice } : {}),
  };
}

/**
 * @param {{
 *   dataDir: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 * }} options
 */
export function createWidgetConsentRegistry(options) {
  if (typeof options?.dataDir !== 'string' || !options.dataDir.trim()) throw new TypeError('Widget consent registry needs dataDir');
  const file = path.join(path.resolve(options.dataDir), WIDGET_CONSENT_FILE);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : WIDGET_CONSENT_TIMEOUT_MS;
  const now = options.now || (() => Date.now());
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;

  /** @type {Map<string, any>} pending prompts by id */
  const pending = new Map();
  /** @type {Set<string>} `${chatId}\n${kind}\n${subject}\n${hash}` one-time (this chat, this run) grants */
  const onceGrants = new Set();
  /** @type {Set<(event: Record<string, any>) => void>} */
  const observers = new Set();

  const subjectKey = (/** @type {WidgetConsentKey} */ key) => `${key.kind}\n${key.subject}`;
  const onceKey = (/** @type {string} */ chatId, /** @type {WidgetConsentKey} */ key) => `${chatId}\n${subjectKey(key)}\n${key.hash}`;

  /** @param {Record<string, any>} event */
  function emit(event) {
    for (const observer of observers) {
      try { observer(event); } catch { /* An observer never breaks the registry. */ }
    }
  }

  /** @returns {any[]} */
  function readRecords() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) return [];
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(parsed?.records) ? parsed.records.filter((row) => row && normalizeWidgetConsentKey(row) && (row.decision === 'allow' || row.decision === 'deny')) : [];
    } catch {
      return [];
    }
  }

  /** @param {any[]} records */
  function writeRecords(records) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, { version: 1, records: records.slice(-MAX_WIDGET_CONSENT_RECORDS) });
  }

  /** @param {WidgetConsentKey} key */
  const isMultiHash = (key) => MULTI_HASH_CONSENT_KINDS.includes(key.kind);

  /**
   * Persists a decision for `key`, replacing any record of the same `(kind, subject)`
   * (`(kind, subject, hash)` for multi-hash kinds).
   * @param {WidgetConsentKey} key
   * @param {'allow' | 'deny'} decision
   * @param {WidgetConsentDetails} [details]
   */
  function record(key, decision, details) {
    const multi = isMultiHash(key);
    let records = readRecords().filter((row) => subjectKey(row) !== subjectKey(key) || (multi && row.hash !== key.hash));
    const row = { id: randomUUID(), ...key, decision, ...cleanDetails(details), decidedAt: new Date(now()).toISOString() };
    records.push(row);
    if (multi) {
      // Keep only the newest versions of this subject.
      const mine = records.filter((entry) => subjectKey(entry) === subjectKey(key));
      const drop = new Set(mine.slice(0, Math.max(0, mine.length - MAX_HASHES_PER_SUBJECT)));
      records = records.filter((entry) => !drop.has(entry));
    }
    writeRecords(records);
    return row;
  }

  /** @param {any} entry @param {string} outcome */
  function settle(entry, outcome) {
    if (!pending.has(entry.id)) return;
    pending.delete(entry.id);
    if (entry.timer) clearTimeoutFn(entry.timer);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome, entry: describe(entry) });
  }

  /** @param {any} entry public view of a pending prompt (no timers) */
  function describe(entry) {
    return {
      id: entry.id,
      chatId: entry.chatId,
      widgetId: entry.widgetId,
      kind: entry.key.kind,
      subject: entry.key.subject,
      hash: entry.key.hash,
      stale: entry.stale === true,
      ...entry.details,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  return Object.freeze({
    file,

    /**
     * Decision that applies to `key` in `chatId`.
     * `stale` = a decision exists for this subject but for another hash (the resource or its
     * capabilities changed), which counts as no decision.
     *
     * @param {WidgetConsentKey} rawKey
     * @param {string} [chatId]
     * @returns {{ status: 'granted' | 'denied' | 'none', stale: boolean, record: any | null }}
     */
    check(rawKey, chatId = '') {
      const key = normalizeWidgetConsentKey(rawKey);
      if (!key) return { status: 'none', stale: false, record: null };
      const mine = readRecords().filter((entry) => subjectKey(entry) === subjectKey(key));
      // Multi-hash kinds: the record of this exact hash; otherwise the newest one marks `stale`.
      const row = (isMultiHash(key) ? mine.find((entry) => entry.hash === key.hash) : null) || mine[0] || null;
      if (row && row.hash === key.hash) return { status: row.decision === 'allow' ? 'granted' : 'denied', stale: false, record: row };
      if (chatId && onceGrants.has(onceKey(chatId, key))) return { status: 'granted', stale: false, record: null };
      return { status: 'none', stale: Boolean(row), record: null };
    },

    /** @param {WidgetConsentKey} key @param {WidgetConsentDetails} [details] */
    grant(key, details) {
      const normalized = normalizeWidgetConsentKey(key);
      if (!normalized) throw Object.assign(new Error('Invalid consent key'), { code: 'invalid_consent_key' });
      return record(normalized, 'allow', details);
    },

    /** @param {WidgetConsentKey} key @param {WidgetConsentDetails} [details] */
    deny(key, details) {
      const normalized = normalizeWidgetConsentKey(key);
      if (!normalized) throw Object.assign(new Error('Invalid consent key'), { code: 'invalid_consent_key' });
      return record(normalized, 'deny', details);
    },

    /**
     * Removes a persisted decision (Settings → revoke) and the one-time grants of its subject.
     * @param {string} id
     * @returns {any | null} the removed record
     */
    revoke(id) {
      const records = readRecords();
      const row = records.find((entry) => entry.id === id);
      if (!row) return null;
      writeRecords(records.filter((entry) => entry.id !== id));
      const prefix = `\n${subjectKey(row)}\n`;
      for (const grant of [...onceGrants]) if (grant.includes(prefix) && (!isMultiHash(row) || grant.endsWith(`\n${row.hash}`))) onceGrants.delete(grant);
      return row;
    },

    /** Persisted decisions, newest first (Settings list). */
    list() {
      return readRecords().slice().reverse();
    },

    /**
     * Opens (or returns the already open) card for `key` in `chatId`.
     * @param {{ chatId: string, widgetId?: string, key: WidgetConsentKey, details?: WidgetConsentDetails, stale?: boolean }} input
     * @returns {{ ok: true, id: string, created: boolean } | { ok: false, code: string }}
     */
    request({ chatId, widgetId = '', key: rawKey, details, stale = false }) {
      const key = normalizeWidgetConsentKey(rawKey);
      if (!key) return { ok: false, code: 'invalid_consent_key' };
      if (!CHAT_ID_RE.test(String(chatId || ''))) return { ok: false, code: 'invalid_chat_id' };
      for (const entry of pending.values()) {
        if (entry.chatId === chatId && onceKey(chatId, entry.key) === onceKey(chatId, key)) return { ok: true, id: entry.id, created: false };
      }
      const open = [...pending.values()].filter((entry) => entry.chatId === chatId).length;
      if (open >= MAX_PENDING_WIDGET_CONSENTS_PER_CHAT) return { ok: false, code: 'too_many_pending_consents' };
      const createdAt = now();
      const entry = {
        id: `wt-${randomUUID()}`,
        chatId,
        widgetId: String(widgetId || '').slice(0, 128),
        key,
        details: cleanDetails(details),
        stale: stale === true,
        createdAt,
        expiresAt: createdAt + timeoutMs,
        timer: null,
      };
      pending.set(entry.id, entry);
      const timer = setTimeoutFn(() => settle(entry, 'timeout'), timeoutMs);
      /** @type {any} */ (timer)?.unref?.();
      entry.timer = timer;
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return { ok: true, id: entry.id, created: true };
    },

    /**
     * The human answer to a card. The caller must be the chat that owns it.
     * @param {string} id
     * @param {string} decision once | allow | deny
     * @param {{ chatId: string }} owner
     * @returns {{ ok: true, decision: string, key: WidgetConsentKey } | { ok: false, code: string }}
     */
    answer(id, decision, { chatId }) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, code: 'not-found' };
      if (entry.chatId !== chatId) return { ok: false, code: 'forbidden-chat' };
      if (!WIDGET_CONSENT_DECISIONS.includes(decision)) return { ok: false, code: 'invalid-decision' };
      if (decision === 'allow') record(entry.key, 'allow', entry.details);
      else if (decision === 'deny') record(entry.key, 'deny', entry.details);
      else onceGrants.add(onceKey(entry.chatId, entry.key));
      settle(entry, decision);
      return { ok: true, decision, key: entry.key };
    },

    /** Pending prompt by id (presentation lookup of the consent widget bridge). */
    get(id) {
      const entry = pending.get(String(id || ''));
      return entry ? describe(entry) : null;
    },

    /** @param {(event: Record<string, any>) => void} fn */
    observe(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },

    /** Clears timers (tests, shutdown). */
    dispose() {
      for (const entry of pending.values()) if (entry.timer) clearTimeoutFn(entry.timer);
      pending.clear();
    },
  });
}
