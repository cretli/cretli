/**
 * Durable in-app notification centre store (separate from the ephemeral push inbox).
 *
 * Semantics (server-global scope):
 * - Scope: one store per Cretli data directory; all authenticated browser sessions share it.
 * - Retention: bounded by NOTIFICATION_MAX_RECORDS and NOTIFICATION_MAX_AGE_MS (oldest pruned on write).
 * - Dedupe: one `fingerprint` identifies exactly ONE occurrence. Publishing a fingerprint
 *   that the store already knows — active, read OR dismissed — is a no-op while the record
 *   (or its compact tombstone) is retained. A genuinely new occurrence must use a NEW
 *   fingerprint; see `publishNotification`.
 * - Re-emission: only a different fingerprint (a new occurrence produced by the producer)
 *   creates a new visible item. Dismissing does not by itself make the old fingerprint
 *   publishable again.
 * - First snapshot: producers for models/cli snapshots must not notify on the initial baseline observation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { writeTextAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { ensureWritableDir } from '../ensure-writable-dir.js';
import type { NotificationCenterPreferences } from './notification-preferences.ts';
import {
  NOTIFICATION_CATEGORIES,
  getNotificationCenterPreferences,
  notificationMatchesPreferences,
} from './notification-preferences.ts';
import { sanitizeNotificationText } from './notification-sanitize.ts';
import { broadcastNotificationsChanged } from './notification-live.ts';

export const NOTIFICATION_STORE_SCHEMA_VERSION = 2;
export const NOTIFICATION_STORE_FILE = 'notification-center.json';

export const NOTIFICATION_SEVERITIES: readonly string[] = Object.freeze(['info', 'important', 'warning', 'error']);

/** Max rows kept on disk (includes dismissed until pruned). */
export const NOTIFICATION_MAX_RECORDS = 500;

/** Drop rows older than this age (ms), measured from createdAt. */
export const NOTIFICATION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** Serializes read-modify-write in this process. */
let writeQueue: Promise<unknown> = Promise.resolve();

/**
 * @param fn synchronous critical section (no await inside)
 */
export function withNotificationStoreLock<T>(fn: () => T): Promise<T> {
  const run = writeQueue.then(() => fn());
  writeQueue = run.then(() => undefined, () => undefined);
  return run;
}

export function resolveNotificationStorePath(options: { storePath?: string } = {}): string {
  return options.storePath || resolveDataPath(NOTIFICATION_STORE_FILE);
}

export interface NotificationRecord {
  id: string;
  category: string;
  severity: string;
  title: string;
  body: string;
  actionUrl: string;
  createdAt: string;
  readAt: string | null;
  dismissedAt: string | null;
  fingerprint: string;
}

/**
 * A compact stand-in for a dismissed occurrence that left the record cap.
 * Retained by age only (see `pruneNotificationStore`) so a replay cannot
 * resurrect a dismissed occurrence inside the retention window.
 */
export interface NotificationTombstone {
  fingerprint: string;
  createdAt: string;
}

export interface NotificationStoreDocument {
  schemaVersion: number;
  revision: number;
  items: NotificationRecord[];
  tombstones: NotificationTombstone[];
}

function emptyDocument(): NotificationStoreDocument {
  return {
    schemaVersion: NOTIFICATION_STORE_SCHEMA_VERSION,
    revision: 0,
    items: [],
    tombstones: [],
  };
}

function normalizeTombstone(row: unknown): NotificationTombstone | null {
  if (typeof row === 'string') {
    const fingerprint = row.trim();
    return fingerprint ? { fingerprint, createdAt: '' } : null;
  }
  if (!row || typeof row !== 'object') return null;
  const rec = row as Record<string, unknown>;
  const fingerprint = String(rec.fingerprint || '').trim();
  if (!fingerprint) return null;
  return {
    fingerprint,
    createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : '',
  };
}

function normalizeDocument(parsed: unknown): NotificationStoreDocument {
  if (!parsed || typeof parsed !== 'object') return emptyDocument();
  const doc = parsed as Record<string, unknown>;
  const itemsRaw = Array.isArray(doc.items) ? doc.items : [];
  const items: NotificationRecord[] = [];
  for (const row of itemsRaw) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const id = String(rec.id || '').trim();
    const category = String(rec.category || '').trim();
    const severity = String(rec.severity || '').trim();
    const fingerprint = String(rec.fingerprint || '').trim();
    const title = String(rec.title || '').trim();
    if (!id || !category || !severity || !fingerprint || !title) continue;
    if (!NOTIFICATION_CATEGORIES.includes(category)) continue;
    if (!NOTIFICATION_SEVERITIES.includes(severity)) continue;
    items.push({
      id,
      category,
      severity,
      title,
      body: String(rec.body || ''),
      actionUrl: String(rec.actionUrl || ''),
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
      readAt: typeof rec.readAt === 'string' ? rec.readAt : null,
      dismissedAt: typeof rec.dismissedAt === 'string' ? rec.dismissedAt : null,
      fingerprint,
    });
  }
  const tombstonesRaw = Array.isArray(doc.tombstones) ? doc.tombstones : [];
  const tombstones: NotificationTombstone[] = [];
  const seenTombstones = new Set<string>();
  for (const row of tombstonesRaw) {
    const tombstone = normalizeTombstone(row);
    if (!tombstone || seenTombstones.has(tombstone.fingerprint)) continue;
    seenTombstones.add(tombstone.fingerprint);
    tombstones.push(tombstone);
  }
  const revision = Number(doc.revision);
  return {
    schemaVersion: NOTIFICATION_STORE_SCHEMA_VERSION,
    revision: Number.isFinite(revision) && revision >= 0 ? Math.floor(revision) : 0,
    items,
    tombstones,
  };
}

/**
 * Parsed document of the last file read or written, keyed by its file signature
 * (inode, size, mtime). The store is a few MB (mostly retained tombstones) and was
 * re-read and re-parsed on every list, publish (also a deduped no-op publish),
 * read and dismiss. Any change of the file on disk (another process, a deletion,
 * a test fixture) changes the signature and forces a fresh read, so the cache never
 * hides an external write. Writes stay synchronous: no durability change.
 */
let storeCache: { filePath: string; signature: string; doc: NotificationStoreDocument; index: TombstoneIndex | null } | null = null;

function storeFileSignature(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    return '';
  }
}

/**
 * What a write needs to know about the retained tombstones. There are tens of thousands of them and one change adds
 * at most a few, so they are not walked, compared and serialized again on every publish, read and dismiss.
 */
interface TombstoneIndex {
  fingerprints: Set<string>;
  /** Oldest parseable `createdAt`; Infinity when there is none. */
  oldestMs: number;
  /** JSON of all tombstones in order, comma-separated, without the brackets. */
  json: Buffer;
}

/** Tombstones past the retention age are dropped in batches: each batch walks the whole list. */
const TOMBSTONE_PRUNE_SLACK_MS = 60 * 60 * 1000;

function buildTombstoneIndex(tombstones: NotificationTombstone[]): TombstoneIndex {
  const fingerprints = new Set<string>();
  let oldestMs = Infinity;
  for (const row of tombstones) {
    fingerprints.add(row.fingerprint);
    const t = Date.parse(row.createdAt);
    if (t < oldestMs) oldestMs = t;
  }
  return { fingerprints, oldestMs, json: Buffer.from(JSON.stringify(tombstones).slice(1, -1), 'utf8') };
}

/** Fresh top-level arrays so a caller can never reorder or extend the cached ones. */
function copyDocument(doc: NotificationStoreDocument): NotificationStoreDocument {
  return { ...doc, items: doc.items.slice(), tombstones: doc.tombstones.slice() };
}

export function readNotificationStoreSync(options: { storePath?: string } = {}): NotificationStoreDocument {
  return copyDocument(readSharedDocument(options));
}

/** The cached document itself: callers in this module never change it or its arrays. */
function readSharedDocument(options: { storePath?: string }): NotificationStoreDocument {
  const filePath = resolveNotificationStorePath(options);
  const signature = storeFileSignature(filePath);
  if (!signature) return emptyDocument();
  if (storeCache && storeCache.filePath === filePath && storeCache.signature === signature) return storeCache.doc;
  let doc: NotificationStoreDocument;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    doc = normalizeDocument(JSON.parse(raw));
  } catch {
    return emptyDocument();
  }
  // Cache only when the file did not change while it was being read.
  if (storeFileSignature(filePath) === signature) storeCache = { filePath, signature, doc, index: null };
  return doc;
}

function tombstoneIndexOf(doc: NotificationStoreDocument): TombstoneIndex {
  if (storeCache?.doc !== doc) return buildTombstoneIndex(doc.tombstones);
  storeCache.index ||= buildTombstoneIndex(doc.tombstones);
  return storeCache.index;
}

/**
 * Bounds `items` like `pruneNotificationStore` and persists the result as the next revision. Callers hold
 * `withNotificationStoreLock`, so the synchronous temp file + rename is enough. Compact JSON: the store is only
 * ever read back through `JSON.parse`.
 *
 * @returns the stored document, or `doc` itself when `onlyIfPruned` is set and retention removed nothing
 */
function commitNotificationItems(
  doc: NotificationStoreDocument,
  items: NotificationRecord[],
  nowMs: number,
  options: { storePath?: string; onlyIfPruned?: boolean },
): NotificationStoreDocument {
  const cutoff = nowMs - NOTIFICATION_MAX_AGE_MS;
  let index = tombstoneIndexOf(doc);
  let next: { items: NotificationRecord[]; tombstones: NotificationTombstone[] };
  if (index.oldestMs < cutoff - TOMBSTONE_PRUNE_SLACK_MS) {
    next = pruneNotificationStore(items, doc.tombstones, nowMs);
    index = buildTombstoneIndex(next.tombstones);
  } else {
    const bounded = pruneNotificationStore(items, [], nowMs);
    const added = bounded.tombstones.filter((row) => !index.fingerprints.has(row.fingerprint));
    next = { items: bounded.items, tombstones: added.length ? doc.tombstones.concat(added) : doc.tombstones };
    if (added.length) {
      const extra = buildTombstoneIndex(added);
      const json = index.json.length ? Buffer.concat([index.json, Buffer.from(','), extra.json]) : extra.json;
      // The set grows in place: it only ever describes this process's latest document (a failed write drops the cache).
      for (const row of added) index.fingerprints.add(row.fingerprint);
      index = { fingerprints: index.fingerprints, oldestMs: Math.min(index.oldestMs, extra.oldestMs), json };
    }
  }
  if (options.onlyIfPruned && next.items.length === doc.items.length && next.tombstones.length === doc.tombstones.length) return doc;

  const filePath = resolveNotificationStorePath(options);
  const envelope = { schemaVersion: NOTIFICATION_STORE_SCHEMA_VERSION, revision: doc.revision + 1 };
  ensureWritableDir(path.dirname(filePath));
  storeCache = null;
  const head = JSON.stringify({ ...envelope, items: next.items }).slice(0, -1);
  writeTextAtomic(filePath, Buffer.concat([Buffer.from(`${head},"tombstones":[`), index.json, Buffer.from(']}')]));
  const signature = storeFileSignature(filePath);
  // Same view a re-read would produce (normalization drops non-persisted fields); tombstones are normalized already.
  const stored = { ...normalizeDocument({ ...envelope, items: next.items }), tombstones: next.tombstones };
  if (signature) storeCache = { filePath, signature, doc: stored, index };
  return stored;
}

/**
 * @returns newest first, age- and count-bounded
 */
function sortAndBoundItems(items: NotificationRecord[], nowMs: number): NotificationRecord[] {
  const cutoff = nowMs - NOTIFICATION_MAX_AGE_MS;
  return [...items]
    .sort((a, b) => {
      const ta = Date.parse(a.createdAt) || 0;
      const tb = Date.parse(b.createdAt) || 0;
      return tb - ta;
    })
    .filter((row) => {
      const t = Date.parse(row.createdAt);
      return Number.isFinite(t) && t >= cutoff;
    })
    .slice(0, NOTIFICATION_MAX_RECORDS);
}

/**
 * Age/count prune the store and carry occurrences that fall out of the record
 * cap into compact tombstones.
 *
 * Tombstones are pruned by age only (same `NOTIFICATION_MAX_AGE_MS` measured from
 * the occurrence's `createdAt`), never by the record count, so a fingerprint
 * survives count-based pruning for the whole age-based retention window. This is
 * independent of read/dismiss state: an active or read row evicted by the count
 * bound also gets a tombstone, otherwise replaying its event would recreate it.
 * Once an occurrence is older than the window a replay may create a new row —
 * that is the documented bound of the dedupe guarantee.
 *
 */
export function pruneNotificationStore(
  items: NotificationRecord[],
  tombstones: NotificationTombstone[] = [],
  nowMs: number = Date.now(),
): { items: NotificationRecord[]; tombstones: NotificationTombstone[] } {
  const cutoff = nowMs - NOTIFICATION_MAX_AGE_MS;
  const kept = sortAndBoundItems(items, nowMs);
  const nextTombstones: NotificationTombstone[] = [];
  const seen = new Set<string>();
  const addTombstone = (fingerprint: unknown, createdAt: unknown): void => {
    const key = String(fingerprint || '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    nextTombstones.push({ fingerprint: key, createdAt: typeof createdAt === 'string' ? createdAt : '' });
  };
  for (const tombstone of Array.isArray(tombstones) ? tombstones : []) {
    const key = String(tombstone?.fingerprint || '').trim();
    if (!key || seen.has(key)) continue;
    const t = Date.parse(tombstone?.createdAt);
    // Keep tombstones with an unparseable timestamp rather than resurrecting them.
    if (Number.isFinite(t) && t < cutoff) continue;
    addTombstone(key, tombstone?.createdAt);
  }
  // Every row dropped by the count cap becomes a tombstone, not only the
  // dismissed ones: the "one fingerprint = one occurrence" contract must hold
  // for an active/read row that a later publish pushes out of the cap, so a
  // replay of that old event cannot recreate it. Rows dropped by age are already
  // outside the retention window, so they need none.
  const keptIdSet = new Set(kept.map((row) => row.id));
  for (const row of items) {
    if (keptIdSet.has(row.id)) continue;
    const t = Date.parse(row.createdAt);
    if (!Number.isFinite(t) || t < cutoff) continue;
    addTombstone(row.fingerprint, row.createdAt);
  }
  return { items: kept, tombstones: nextTombstones };
}

export function pruneNotificationItems(items: NotificationRecord[], nowMs: number = Date.now()): NotificationRecord[] {
  return pruneNotificationStore(items, [], nowMs).items;
}

/**
 * One fingerprint == one occurrence. A match is a live/read/dismissed record or a
 * retained tombstone; only a producer choosing a NEW fingerprint creates a row.
 *
 */
function findByFingerprint(
  doc: NotificationStoreDocument,
  fingerprint: string,
): { id: string | null; fingerprint: string; dismissedAt: string | null; readAt: string | null } | null {
  const key = String(fingerprint || '').trim();
  if (!key) return null;
  for (const row of doc.items) {
    if (row.fingerprint === key) return row;
  }
  return tombstoneIndexOf(doc).fingerprints.has(key) ? { id: null, fingerprint: key, dismissedAt: '', readAt: '' } : null;
}

function isSafeRelativeActionUrl(actionUrl: string): boolean {
  if (!actionUrl.startsWith('/')) return false;
  if (actionUrl.startsWith('//')) return false;
  if (actionUrl.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(actionUrl)) return false;
  return true;
}

/** Reversible chat actions a notification may offer as an "Undo" button. */
export const NOTIFICATION_UNDO_KINDS: readonly string[] = Object.freeze(['archiveChat', 'restoreChat']);

function normalizeUndo(raw: unknown): { kind: string; chatId: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const undoRaw = raw as Record<string, unknown>;
  const kind = String(undoRaw.kind || '').trim();
  const chatId = String(undoRaw.chatId || '').trim();
  if (!NOTIFICATION_UNDO_KINDS.includes(kind) || !chatId || chatId.length > 200) return null;
  return { kind, chatId };
}

export interface ValidatedPublishInput {
  category: string;
  severity: string;
  title: string;
  body: string;
  actionUrl: string;
  fingerprint: string;
  undo?: { kind: string; chatId: string };
}

export function validatePublishInput(input: unknown): { ok: true; value: ValidatedPublishInput } | { ok: false; error: string } {
  if (!input || typeof input !== 'object') return { ok: false, error: 'invalid_input' };
  const raw = input as Record<string, unknown>;
  const category = String(raw.category || '').trim();
  const severity = String(raw.severity || '').trim();
  const fingerprint = String(raw.fingerprint || '').trim();
  const title = sanitizeNotificationText(raw.title, 240);
  const body = sanitizeNotificationText(raw.body, 4000);
  const actionUrl = String(raw.actionUrl || '').trim();
  if (!NOTIFICATION_CATEGORIES.includes(category)) return { ok: false, error: 'invalid_category' };
  if (!NOTIFICATION_SEVERITIES.includes(severity)) return { ok: false, error: 'invalid_severity' };
  if (!fingerprint || fingerprint.length > 512) return { ok: false, error: 'invalid_fingerprint' };
  if (!title) return { ok: false, error: 'invalid_title' };
  // Same-origin relative navigation only: a single leading `/`, no protocol-relative
  // `//`, no backslash, no control/whitespace characters and no scheme.
  if (actionUrl && !isSafeRelativeActionUrl(actionUrl)) {
    return { ok: false, error: 'invalid_action_url' };
  }
  const value: ValidatedPublishInput = { category, severity, title, body, actionUrl, fingerprint };
  const undo = normalizeUndo(raw.undo);
  if (undo) value.undo = undo;
  return { ok: true, value };
}

/**
 * Publish one occurrence of an event.
 *
 * Fingerprint contract: the caller owns occurrence identity. The store treats a
 * fingerprint as ONE occurrence — publishing an already known fingerprint
 * (active, read or dismissed) is a `created: false` no-op for the whole
 * retention window. To surface a genuinely new occurrence the producer MUST
 * derive a NEW fingerprint:
 *   - chat/new-chat/request events: include the durable ids (chatId + runId /
 *     requestId) so a replay of the same event keeps the fingerprint and a new
 *     run gets a different one;
 *   - catalog snapshots: include a stable hash of the resulting sorted id set so
 *     a retry after a failed snapshot write stays deduped while a later change
 *     creates a new item;
 *   - recurring "episode" producers (server self-check, unclassified-errors)
 *     must add an episode counter/version, e.g.
 *     `notificationFingerprintWithEpisode(base, episode)` from
 *     `notification-producers.js`.
 *
 */
export async function publishNotification(
  input: Record<string, unknown>,
  options: { storePath?: string; now?: () => number; broadcast?: boolean } = {},
): Promise<{ created: boolean; id: string | null; revision: number }> {
  const checked = validatePublishInput(input);
  if (!checked.ok) {
    return { created: false, id: null, revision: readNotificationStoreSync(options).revision };
  }
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const shouldBroadcast = options.broadcast !== false;
  return withNotificationStoreLock(() => {
    const doc = readSharedDocument(options);
    const existing = findByFingerprint(doc, checked.value.fingerprint);
    if (existing) {
      return { created: false, id: existing.id, revision: doc.revision };
    }
    const record = {
      id: randomUUID(),
      ...checked.value,
      createdAt,
      readAt: null,
      dismissedAt: null,
    };
    const nextDoc = commitNotificationItems(doc, [record, ...doc.items], nowMs, { storePath: options.storePath });
    if (shouldBroadcast) {
      broadcastNotificationsChanged({ revision: nextDoc.revision, reason: 'publish' });
    }
    return { created: true, id: record.id, revision: nextDoc.revision };
  });
}

/**
 */
export function listNotifications(
  query: { category?: string } = {},
  options: { storePath?: string; preferences?: NotificationCenterPreferences } = {},
): {
  revision: number;
  unreadCount: number;
  preferences: NotificationCenterPreferences;
  items: NotificationRecord[];
} {
  const doc = readNotificationStoreSync(options);
  const preferences = options.preferences || getNotificationCenterPreferences();
  const categoryFilter = String(query.category || '').trim();
  const visible = doc.items.filter((row) => !row.dismissedAt);
  const items: NotificationRecord[] = [];
  let unreadCount = 0;
  for (const row of visible) {
    if (categoryFilter && row.category !== categoryFilter) continue;
    if (!notificationMatchesPreferences(preferences, row)) continue;
    items.push(row);
    if (!row.readAt) unreadCount += 1;
  }
  if (!preferences.showBadge) unreadCount = 0;
  return {
    revision: doc.revision,
    unreadCount,
    preferences,
    items,
  };
}

/**
 */
export async function markNotificationsRead(
  input: { id?: string; all?: boolean },
  options: { storePath?: string; now?: () => number } = {},
): Promise<{ ok: boolean; error?: string; revision: number; changed: boolean }> {
  const all = input?.all === true;
  const id = String(input?.id || '').trim();
  if (!all && !id) return { ok: false, error: 'missing_target', revision: readNotificationStoreSync(options).revision, changed: false };
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return withNotificationStoreLock(() => {
    const doc = readSharedDocument(options);
    let changed = false;
    const nextItems = doc.items.map((row) => {
      if (row.dismissedAt) return row;
      const match = all ? true : row.id === id;
      if (!match) return row;
      if (row.readAt) return row;
      changed = true;
      return { ...row, readAt: nowIso };
    });
    if (!all && id && !doc.items.some((row) => row.id === id)) {
      return { ok: false, error: 'not_found', revision: doc.revision, changed: false };
    }
    if (!changed) {
      // Retention also advances on idempotent writes so a read-only client still
      // ages out stale rows (see the dismissal branch for the tombstone carry-over).
      const nextDoc = commitNotificationItems(doc, nextItems, nowMs, { storePath: options.storePath, onlyIfPruned: true });
      if (nextDoc !== doc) {
        broadcastNotificationsChanged({ revision: nextDoc.revision, reason: 'read' });
        return { ok: true, revision: nextDoc.revision, changed: false };
      }
      return { ok: true, revision: doc.revision, changed: false };
    }
    const nextDoc = commitNotificationItems(doc, nextItems, nowMs, { storePath: options.storePath });
    broadcastNotificationsChanged({ revision: nextDoc.revision, reason: 'read' });
    return { ok: true, revision: nextDoc.revision, changed: true };
  });
}

/**
 * Bulk dismiss covers only the rows the centre lists under the current preferences,
 * so rows hidden by a category filter are never cleared silently.
 *
 */
export async function dismissNotifications(
  input: { id?: string; all?: boolean; readOnly?: boolean },
  options: { storePath?: string; now?: () => number; preferences?: NotificationCenterPreferences } = {},
): Promise<{ ok: boolean; error?: string; revision: number; changed: boolean }> {
  const all = input?.all === true;
  const readOnly = all && input?.readOnly === true;
  const id = String(input?.id || '').trim();
  if (!all && !id) return { ok: false, error: 'missing_target', revision: readNotificationStoreSync(options).revision, changed: false };
  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const preferences = options.preferences || getNotificationCenterPreferences();
  return withNotificationStoreLock(() => {
    const doc = readSharedDocument(options);
    let changed = false;
    const nextItems = doc.items.map((row) => {
      const match = all
        ? !row.dismissedAt && notificationMatchesPreferences(preferences, row) && (!readOnly || Boolean(row.readAt))
        : row.id === id;
      if (!match) return row;
      if (all && row.dismissedAt) return row;
      if (!all && row.id !== id) return row;
      if (row.dismissedAt) return row;
      changed = true;
      return { ...row, dismissedAt: nowIso, readAt: row.readAt || nowIso };
    });
    if (!all && id && !doc.items.some((row) => row.id === id)) {
      return { ok: false, error: 'not_found', revision: doc.revision, changed: false };
    }
    if (!changed) {
      const nextDoc = commitNotificationItems(doc, nextItems, nowMs, { storePath: options.storePath, onlyIfPruned: true });
      if (nextDoc !== doc) {
        broadcastNotificationsChanged({ revision: nextDoc.revision, reason: 'dismiss' });
        return { ok: true, revision: nextDoc.revision, changed: false };
      }
      return { ok: true, revision: doc.revision, changed: false };
    }
    const nextDoc = commitNotificationItems(doc, nextItems, nowMs, { storePath: options.storePath });
    broadcastNotificationsChanged({ revision: nextDoc.revision, reason: 'dismiss' });
    return { ok: true, revision: nextDoc.revision, changed: true };
  });
}

/**
 * Test-only reset of the in-process write queue.
 */
export function __resetNotificationStoreQueueForTest(): void {
  writeQueue = Promise.resolve();
  storeCache = null;
}
