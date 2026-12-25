/**
 * Legacy `chats.json` store: the synchronous implementation behind `chats-backend-legacy`.
 * Only the legacy backend adapter, the sync liveness seam of `chat-run-service.js` and tests that pin legacy file
 * behavior import it; every other caller uses the `*Async` facade in `chats-persist.js`.
 *
 * Chat list persistence (SDK + OpenRouter harnesses).
 * data/chats.json: { chats: [ { id, title, cursorSessionId, agentTransport, createdAt } ] }
 *
 * The facade `chats-persist.js` exposes only the `*Async` API; the sync API throws `chats_sync_api_unavailable`
 * when the active runtime is not the legacy one.
 */

import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { writeJsonAtomic, writeTextAtomic } from './atomic-write.js';
import { linkSharedChatRows } from './chats-shared-rows.js';
import { backupChatsBeforeWrite, isChatShrinkRefused } from './chats-shrink-backup.js';
import { ChatsBackendError } from './chats-backend-marker.js';
import { resolveDataPath, assertDataWriteAllowed } from '../runtime-paths.js';
import {
  applyAutoTitleToRow,
  applyChatUpdates,
  applyReadMarks,
  applySessionField,
  applyTitleLock,
  conversationForkArgs,
  isTemporaryForkOf,
  listView,
  migrateWorkspaceIdsOnList,
  planAddChat,
  publishAutoTitle,
  publishChatRead,
  publishChatUpdated,
  publishTitleLock,
  rotatedSdkChat,
  withTitleSource,
  temporaryForkTitle,
} from './chats-backend-domain.js';
import { broadcastChatListChanged } from '../chat-list-updates.js';
import { notifyChatCreated } from '../chat-created-push.js';
import { assertSyncChatsApi } from './chats-runtime.js';
import { removeMessageBookmarksForChat } from './message-bookmarks-persist.js';


/** @typedef {import('../shared-types/persist-records.js').ChatRecord} ChatRecord */

const DATA_FILE = resolveDataPath('chats.json');

/**
 * Parsed chat list keyed by inode, size and mtime. `saveChats` drops it.
 * Callers receive shallow copies so a title edit cannot dirty the cache.
 *
 * `rejected` marks a newer file version that was refused because it lost many chats (`keepCacheOnSharpShrink`).
 *
 * `pending` marks read markers applied in memory but not yet written (`deferReadMarkUpdate`); `ownWrite` a list this
 * process wrote itself (the file under `signature` is its serialization).
 *
 * @type {{ signature: string, statSig?: string, contentRevision?: string, chats: Record<string, any>[], rejected?: { signature: string, statSig?: string, revision: string }, pending?: { base: string, revision: string }, ownWrite?: boolean } | null}
 */
let chatsCache = null;

/**
 * id -> cached row, built lazily from `chatsCache.chats` and dropped with it. Rows are the cache's own
 * objects (read-only for callers); lookups never copy the list.
 *
 * @type {{ source: Record<string, any>[], byId: Map<string, Record<string, any>> } | null}
 */
let chatsIndex = null;

/** Read counters for diagnostics and tests: file parses vs. cache hits vs. per-call list copies. */
const chatsReadStats = { parses: 0, hits: 0, listCopies: 0 };

/**
 * @returns {{ parses: number, hits: number, listCopies: number }}
 */
export function getChatsReadStats() {
  return { ...chatsReadStats };
}

/**
 * High-precision file stat signature (`dev:ino:size:mtimeNs:ctimeNs`) paired with
 * `mtimeMs` for a racy-git freshness guard: when the file's mtime is older than
 * `STAT_RACY_WINDOW_MS`, any in-place overwrite (even same-size) must advance the
 * filesystem timestamp, and any atomic rename changes the inode and ctime. Inside
 * the window, snapshots still read and hash the file so same-tick in-place rewrites
 * never reuse a stale revision.
 */
const STAT_RACY_WINDOW_MS = 50;

/**
 * @returns {{ statSig: string, mtimeMs: number } | null}
 */
function readChatsDetailedStat() {
  try {
    const stat = fs.statSync(DATA_FILE, { bigint: true });
    return {
      statSig: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      mtimeMs: Number(stat.mtimeNs / 1_000_000n),
    };
  } catch {
    return null;
  }
}

/**
 * @returns {string}
 */
function readChatsFileSignature() {
  try {
    const stat = fs.statSync(DATA_FILE);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return '';
  }
}

/**
 * @param {Record<string, any>[]} chats
 * @returns {Record<string, any>[]}
 */
function copyChats(chats) {
  chatsReadStats.listCopies += 1;
  const out = new Array(chats.length);
  for (let i = 0; i < chats.length; i += 1) out[i] = copyChatOnWrite(chats[i]);
  linkSharedChatRows(out, chats);
  return out;
}

/**
 * Preserve the private-row behavior of loadChats without eagerly enumerating every field.
 * Cached rows are immutable; a returned row gets a shallow private copy on its first write.
 * @param {Record<string, any>} row
 * @returns {Record<string, any>}
 */
function copyChatOnWrite(row) {
  // Wrap the underlying row, never another copy-on-write proxy: rows of a committed list stay proxies, and nesting
  // them on every archive made each write slower than the one before.
  const base = cowTargets.get(row);
  if (base) row = base.copy() || base.target;
  let copy = null;
  const proxy = new Proxy(row, {
    get(target, key, receiver) {
      return Reflect.get(copy || target, key, receiver);
    },
    set(target, key, value) {
      if (!copy) copy = { ...target };
      return Reflect.set(copy, key, value);
    },
    deleteProperty(target, key) {
      if (!copy) copy = { ...target };
      return Reflect.deleteProperty(copy, key);
    },
    defineProperty(target, key, descriptor) {
      if (!copy) copy = { ...target };
      return Reflect.defineProperty(copy, key, descriptor);
    },
    ownKeys(target) {
      return Reflect.ownKeys(copy || target);
    },
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(copy || target, key);
      return descriptor ? { ...descriptor, configurable: true } : undefined;
    },
    has(target, key) {
      return Reflect.has(copy || target, key);
    },
  });
  const target = row;
  cowTargets.set(proxy, { target, copy: () => copy });
  return proxy;
}

/**
 * Copy-on-write proxy -> its row and private copy, so serialization reads the plain object (no proxy traps) and
 * hits `rowJsonCache` for every row the caller did not change.
 *
 * @type {WeakMap<object, { target: Record<string, any>, copy: () => Record<string, any> | null }>}
 */
const cowTargets = new WeakMap();

function ensureDir() {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * @returns {import('../shared-types/persist-records.js').ChatRecord[]}
 */
export function loadChats() {
  assertSyncChatsApi();
  ensureDir();
  return /** @type {import('../shared-types/persist-records.js').ChatRecord[]} */ (readChatsForSignature(readChatsFileSignature()));
}

/**
 * Read-side snapshot for the ChatCatalog: the same copy `loadChats()` returns plus
 * the store revision. The revision is a hash of the bytes actually read ('' when no
 * file exists), so it always describes the rows returned with it, even when the file
 * is rewritten with the same size and mtime. Never writes.
 *
 * @returns {{ chats: Record<string, any>[], revision: string }}
 */
export function loadChatsSnapshot() {
  assertSyncChatsApi();
  return /** @type {{ chats: Record<string, any>[], revision: string }} */ (readChatsSnapshot(true));
}

/**
 * Read-only snapshot with the same revision contract as `loadChatsSnapshot()`, but without copying
 * cached rows. Callers must never mutate the returned rows.
 *
 * @returns {{ chats: readonly Record<string, any>[], revision: string }}
 */
export function peekChatsSnapshot() {
  assertSyncChatsApi();
  return readChatsSnapshot(false);
}

/**
 * @param {boolean} copy
 * @returns {{ chats: Record<string, any>[] | readonly Record<string, any>[], revision: string }}
 */
function readChatsSnapshot(copy) {
  ensureDir();
  if (chatsCache?.pending) {
    // Deferred read markers: the in-memory list is ahead of the file (see `deferReadMarkUpdate`).
    if (readChatsFileSignature() === chatsCache.signature) {
      return { chats: copy ? copyChats(chatsCache.chats) : chatsCache.chats, revision: chatsCache.pending.revision };
    }
    clearPendingReadMarks();
  }
  const detailBefore = readChatsDetailedStat();
  if (!detailBefore) return { chats: [], revision: '' };
  const statSafe = Date.now() - detailBefore.mtimeMs >= STAT_RACY_WINDOW_MS;
  if (statSafe && chatsCache?.contentRevision && chatsCache.statSig === detailBefore.statSig) {
    chatsReadStats.hits += 1;
    return { chats: copy ? copyChats(chatsCache.chats) : chatsCache.chats, revision: chatsCache.contentRevision };
  }
  if (statSafe && chatsCache?.rejected?.statSig === detailBefore.statSig) return keptSnapshot(copy);
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE);
  } catch {
    return { chats: [], revision: '' };
  }
  const detailAfter = readChatsDetailedStat();
  const stableStatSig = detailAfter && detailAfter.statSig === detailBefore.statSig ? detailBefore.statSig : '';
  const revision = createHash('sha1').update(raw).digest('hex');
  if (chatsCache?.contentRevision === revision) {
    if (stableStatSig) chatsCache.statSig = stableStatSig;
    return { chats: copy ? copyChats(chatsCache.chats) : chatsCache.chats, revision };
  }
  // The file is still exactly what `commitChatUpdate` wrote from the cached list: adopt the hash just computed
  // instead of re-parsing the whole file (which also replaced the cached rows and so threw away the per-row
  // serialization cache of the next write).
  if (chatsCache?.ownWrite && !chatsCache.contentRevision && readChatsFileSignature() === chatsCache.signature) {
    chatsCache = { signature: chatsCache.signature, statSig: stableStatSig, contentRevision: revision, chats: chatsCache.chats };
    return { chats: copy ? copyChats(chatsCache.chats) : chatsCache.chats, revision };
  }
  if (chatsCache && chatsCache.rejected?.revision === revision) {
    if (stableStatSig) chatsCache.rejected.statSig = stableStatSig;
    return keptSnapshot(copy);
  }
  try {
    const data = JSON.parse(raw.toString('utf8'));
    const all = Array.isArray(data.chats) ? data.chats : [];
    const chats = all.filter((chat) => chat && typeof chat === 'object').map(withTitleSource);
    const signature = readChatsFileSignature();
    if (keepCacheOnSharpShrink(chats.length, signature, revision)) {
      if (stableStatSig && chatsCache?.rejected) chatsCache.rejected.statSig = stableStatSig;
      return keptSnapshot(copy);
    }
    chatsCache = { signature, statSig: stableStatSig, contentRevision: revision, chats };
    return { chats: copy ? copyChats(chats) : chats, revision };
  } catch {
    // Same recovery as readCachedChatRows: back up the damaged file instead of losing it.
    chatsCache = null;
    if (copy) return { chats: readChatsForSignature(readChatsFileSignature()), revision };
    return { chats: readCachedChatRows(readChatsFileSignature()) || [], revision };
  }
}

/**
 * Second line of defense: a file that lost many chats compared with the warm cache was written behind this
 * process's back (a test or a script pointed at the real data dir). Adopting it would make the next write persist
 * the loss, so the cache stays, an alert is logged once per file version, and the next write restores the rows.
 * The store's own writes never reach this: `saveChats` drops the cache before it writes.
 *
 * @param {number} nextCount chats in the file just parsed
 * @param {string} signature file signature of that version
 * @param {string} [revision] content hash of that version, when known
 * @returns {boolean} true when the cache was kept
 */
function keepCacheOnSharpShrink(nextCount, signature, revision) {
  if (!chatsCache || !isChatShrinkRefused(chatsCache.chats.length, nextCount)) return false;
  if (chatsCache.rejected?.signature !== signature) {
    console.error(
      `[cretli] ${DATA_FILE} on disk shrank from ${chatsCache.chats.length} to ${nextCount} chats outside this `
      + 'process; keeping the in-memory list and not adopting the file (the next write restores it).',
    );
  }
  chatsCache = { ...chatsCache, rejected: { signature, revision: revision || chatsCache.rejected?.revision || '' } };
  return true;
}

/**
 * Snapshot of the kept cache after a refused reload. Its revision describes the kept rows, not the shrunk file.
 *
 * @param {boolean} copy
 * @returns {{ chats: Record<string, any>[] | readonly Record<string, any>[], revision: string }}
 */
function keptSnapshot(copy) {
  const cache = /** @type {NonNullable<typeof chatsCache>} */ (chatsCache);
  const revision = cache.contentRevision || `kept:${cache.signature}`;
  return { chats: copy ? copyChats(cache.chats) : cache.chats, revision };
}

/**
 * Chats in `chats.json` on disk, for the shrink check of a write while the cache is empty (fresh process). The store
 * writes the file with a 2-space indent, where every row starts a line with exactly four spaces and `{`, so counting
 * those lines avoids a full parse. Any other layout is parsed (and then cached). Never `null` while the file exists:
 * an unreadable file is moved aside by `readCachedChatRows`, so it is no longer at risk and counts as 0.
 *
 * @returns {number}
 */
function countChatsOnDisk() {
  let raw;
  try {
    raw = fs.readFileSync(DATA_FILE);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') return 0;
    throw err;
  }
  if (raw.subarray(0, 14).toString('utf8') === '{\n  "chats": [') {
    if (raw.subarray(0, 16).toString('utf8') === '{\n  "chats": []\n') return 0;
    const marker = Buffer.from('\n    {');
    let count = 0;
    for (let at = raw.indexOf(marker); at !== -1; at = raw.indexOf(marker, at + marker.length)) count += 1;
    return count;
  }
  return readCachedChatRows(readChatsFileSignature())?.length ?? 0;
}

/**
 * Refuses a write that would drop many chats unless the caller declared the shrink; takes the pre-shrink backup
 * either way (a refused write keeps it as evidence). The previous count comes from the cache, or from the file on
 * disk when the cache is empty, so a fresh process that saves `[]` over a full file is refused too.
 *
 * @param {number} nextCount
 * @param {boolean} allowShrink
 */
function guardChatsWrite(nextCount, allowShrink) {
  const previousCount = chatsCache ? chatsCache.chats.length : countChatsOnDisk();
  backupChatsBeforeWrite(DATA_FILE, previousCount, nextCount);
  if (allowShrink || !isChatShrinkRefused(previousCount, nextCount)) return;
  console.error(`[cretli] refused to write ${nextCount} chats over ${previousCount} in ${DATA_FILE}`);
  throw new ChatsBackendError(
    'chats_shrink_refused',
    `Refusing to shrink chats.json from ${previousCount} to ${nextCount} chats; pass allowShrink to drop them on purpose`,
    { previous: previousCount, next: nextCount },
  );
}

/**
 * @param {string} signature
 * @returns {Record<string, any>[]}
 */
function readChatsForSignature(signature) {
  if (!signature) return [];
  if (chatsCache?.signature === signature) {
    chatsReadStats.hits += 1;
    return copyChats(chatsCache.chats);
  }
  const cached = readCachedChatRows(signature);
  if (cached) return copyChats(cached);
  return [];
}

/**
 * Cached rows (no copy) for a file signature; parses the file once when the cache is stale.
 * Returned rows are shared: callers must not mutate them.
 *
 * @param {string} signature
 * @returns {Record<string, any>[] | null} null when the file is missing or unreadable
 */
function readCachedChatRows(signature) {
  if (!signature) return null;
  if (chatsCache && (chatsCache.signature === signature || chatsCache.rejected?.signature === signature)) {
    chatsReadStats.hits += 1;
    return chatsCache.chats;
  }
  try {
    chatsReadStats.parses += 1;
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const all = Array.isArray(data.chats) ? data.chats : [];
    const chats = all.filter((chat) => chat && typeof chat === 'object').map(withTitleSource);
    if (keepCacheOnSharpShrink(chats.length, signature)) return /** @type {NonNullable<typeof chatsCache>} */ (chatsCache).chats;
    chatsCache = { signature, chats };
    return chats;
  } catch (err) {
    chatsCache = null;
    // Returning [] silently would let the next saveChats() overwrite the damaged
    // file and destroy every chat, so keep a copy the user can recover from.
    const backup = `${DATA_FILE}.corrupt-${Date.now()}`;
    try {
      assertDataWriteAllowed(DATA_FILE);
      fs.renameSync(DATA_FILE, backup);
      console.error(`[cretli] ${DATA_FILE} is unreadable (${err.message}). Moved to ${backup}.`);
    } catch (renameErr) {
      console.error(
        `[cretli] ${DATA_FILE} is unreadable (${err.message}) and could not be backed up: ${renameErr.message}`,
      );
    }
    return null;
  }
}

/**
 * Read-only view of the persisted rows without the per-call copy `loadChats()` makes. Hot polling paths
 * only; never mutate the returned rows.
 *
 * @returns {readonly Record<string, any>[]}
 */
export function peekChats() {
  assertSyncChatsApi();
  ensureDir();
  return readCachedChatRows(readChatsFileSignature()) || [];
}

/**
 * O(ids) lookup of persisted rows by id (read-only shared rows, unknown ids skipped, request order kept).
 *
 * @param {Iterable<string>} ids
 * @returns {Record<string, any>[]}
 */
export function peekChatsByIds(ids) {
  assertSyncChatsApi();
  const rows = peekChats();
  if (!chatsIndex || chatsIndex.source !== rows) {
    const byId = new Map();
    for (const row of rows) {
      if (typeof row.id === 'string') byId.set(row.id, row);
    }
    chatsIndex = { source: /** @type {Record<string, any>[]} */ (rows), byId };
  }
  const found = [];
  for (const id of ids) {
    const row = chatsIndex.byId.get(id);
    if (row) found.push(row);
  }
  return found;
}

/**
 * One persisted row by id as a private shallow copy, without copying the whole list. Prefer this over
 * `loadChats().find(...)` in read-only lookups.
 *
 * @param {string} id
 * @returns {Record<string, any> | null}
 */
export function getChatById(id) {
  assertSyncChatsApi();
  const key = String(id || '').trim();
  if (!key) return null;
  const row = peekChatsByIds([key])[0];
  return row ? /** @type {any} */ ({ ...row }) : null;
}

/**
 * @param {string} cursorSessionId
 * @returns {import('../shared-types/persist-records.js').ChatRecord | null}
 */
export function getChatByCursorSessionId(cursorSessionId) {
  assertSyncChatsApi();
  const row = peekChats().find((c) => c.cursorSessionId === cursorSessionId);
  return row ? /** @type {any} */ ({ ...row }) : null;
}

/**
 * Rewrites the whole list. A large drop (`isChatShrinkRefused`) throws `chats_shrink_refused` without writing
 * unless `allowShrink` is set.
 *
 * @param {Array<ChatRecord>} chats
 * @param {{ allowShrink?: boolean }} [options]
 */
export function saveChats(chats, { allowShrink = false } = {}) {
  assertSyncChatsApi();
  ensureDir();
  guardChatsWrite(chats.length, allowShrink === true);
  chatsCache = null;
  chatsIndex = null;
  writeJsonAtomic(DATA_FILE, { chats });
}

/**
 * Serialized UTF-8 per row object, indented for the `chats` array and followed by a separator.
 * Cached rows are immutable (copy-on-write), so unchanged rows need neither serialization nor encoding.
 *
 * @type {WeakMap<object, Buffer>}
 */
const rowJsonCache = new WeakMap();

/**
 * @param {Record<string, any>} row
 * @returns {Buffer}
 */
function serializedRow(row) {
  const cow = cowTargets.get(row);
  if (cow) row = cow.copy() || cow.target;
  let text = rowJsonCache.get(row);
  if (text === undefined) {
    text = Buffer.from(`    ${JSON.stringify(row, null, 2).replace(/\n/g, '\n    ')},\n`);
    rowJsonCache.set(row, text);
  }
  return text;
}

// Group immutable rows so one metadata edit does not rebuild a 50,000-part
// buffer. Only the immediately preceding serialization is eligible for reuse.
const BLOCK_ROWS = 256;
/** @typedef {{ rows: Record<string, any>[], bytes: Buffer }} SerializedBlock */
/** @type {WeakMap<object, SerializedBlock>} */
let serializedBlocks = new WeakMap();

/** @param {Record<string, any> | null | undefined} row */
function serializedElement(row) {
  return row && typeof row === 'object' ? serializedRow(row) : Buffer.from('    null,\n');
}

/**
 * @param {Record<string, any>[]} chats
 * @param {number} start
 * @param {WeakMap<object, SerializedBlock>} next
 */
function serializedBlock(chats, start, next) {
  const first = chats[start];
  const cached = serializedBlocks.get(first);
  if (cached) {
    let i = 0;
    while (i < BLOCK_ROWS && cached.rows[i] === chats[start + i]) i++;
    if (i === BLOCK_ROWS) {
      next.set(first, cached);
      return cached.bytes;
    }
  }
  const rows = chats.slice(start, start + BLOCK_ROWS);
  const bytes = Buffer.concat(Array.from(rows, serializedElement));
  // A copy-on-write proxy can keep its identity while changing its target.
  if (first && typeof first === 'object' && !rows.some((row) => cowTargets.has(row))) {
    next.set(first, { rows, bytes });
  }
  return bytes;
}

/**
 * Same bytes as `JSON.stringify({ chats }, null, 2)`, reusing encoded rows that did not change.
 * Assemble directly into the write buffer instead of joining and UTF-8 encoding a full document each time.
 *
 * @param {Record<string, any>[]} chats
 * @returns {Buffer}
 */
function serializeChatsFile(chats) {
  if (!chats.length) return Buffer.from('{\n  "chats": []\n}');
  /** @type {Buffer[]} */
  const parts = [Buffer.from('{\n  "chats": [\n')];
  let length = parts[0].length;
  const next = new WeakMap();
  let i = 0;
  // Leave the last row to the tail loop, which removes its separator.
  for (; i + BLOCK_ROWS < chats.length; i += BLOCK_ROWS) {
    const block = serializedBlock(chats, i, next);
    parts.push(block);
    length += block.length;
  }
  serializedBlocks = next;
  for (; i < chats.length; i += 1) {
    // JSON.stringify yields "null" for an undefined element; keep that shape.
    let row = serializedElement(chats[i]);
    if (i === chats.length - 1) row = row.subarray(0, row.length - 2);
    parts.push(row);
    length += row.length;
  }
  const tail = Buffer.from('\n  ]\n}');
  parts.push(tail);
  return Buffer.concat(parts, length + tail.length);
}

/**
 * Single-chat update, step 1: a list whose target row is a private copy and whose other rows are the
 * cache's shared (read-only) rows. Only a pointer array is copied, never the rows. Pair with
 * `commitChatUpdate`; the whole read-modify-write runs synchronously, so no other writer interleaves.
 *
 * @param {string} id
 * @returns {Record<string, any>[]}
 */
function loadChatsForUpdate(id) {
  ensureDir();
  const rows = readCachedChatRows(readChatsFileSignature());
  if (!rows) return [];
  const list = rows.slice();
  const idx = list.findIndex((c) => c.id === id);
  if (idx !== -1) list[idx] = { ...list[idx] };
  return list;
}

/**
 * Single-chat update, step 2: writes the list atomically (temp file + rename) and installs it as the
 * read cache, so the next read needs no re-parse. The previous cache array and its rows stay untouched
 * for readers that still hold them.
 *
 * @param {Record<string, any>[]} chats list from `loadChatsForUpdate`
 */
function commitChatUpdate(chats) {
  ensureDir();
  // The list comes from the cache, so the count is cache-only in practice; a single-chat update never shrinks.
  guardChatsWrite(chats.length, false);
  clearPendingReadMarks();
  chatsCache = null;
  chatsIndex = null;
  const bytes = serializeChatsFile(chats);
  writeTextAtomic(DATA_FILE, bytes);
  const signature = readChatsFileSignature();
  const detail = readChatsDetailedStat();
  // `ownWrite`: while the file keeps this signature its bytes are the serialization of `chats` (see readChatsSnapshot).
  // A run of metadata updates only consumes the rows. Hash the exact written
  // bytes when a revision is requested, then release the serialization buffer.
  if (signature) {
    const revision = lazyRevision(bytes);
    chatsCache = { signature, statSig: detail?.statSig || '', get contentRevision() { return revision(); }, chats, ownWrite: true };
  }
}

/** @param {Buffer} bytes */
function lazyRevision(bytes) {
  let digest = '';
  return () => {
    if (!digest) {
      digest = createHash('sha1').update(bytes).digest('hex');
      bytes = Buffer.alloc(0);
    }
    return digest;
  };
}

/**
 * Deferred read markers
 * ---------------------
 * `lastSeenAt` / `lastFinishedAt` only drive the unread dot and the auto-archive countdown, yet each one rewrote the
 * whole multi-megabyte `chats.json` (several times a minute with a few active chats). A read-mark-only update is
 * therefore applied to the in-memory list at once (every reader of this process sees it, the broadcast goes out as
 * before) and written at most `CHAT_READ_MARK_FLUSH_MS` later, or earlier by any other write of this store, which
 * starts from the same in-memory list and so carries the marks along.
 *
 * Durability: a crash inside the window loses only those markers (a chat may show as unread again, or its finish time
 * is older); every other field stays synchronous. The pending write runs on process exit and on `flushChatReadMarks()`.
 * When the file changes behind this process meanwhile, the file wins and the pending markers are dropped, never
 * written over it. While markers are pending, snapshots carry a `pending:` revision: equal revisions still mean equal
 * rows, but that revision is not a hash of the file. `CRETLI_CHAT_READ_MARK_FLUSH_MS=0` keeps the write synchronous.
 */
const CHAT_READ_MARK_FLUSH_MS = (() => {
  const raw = process.env.CRETLI_CHAT_READ_MARK_FLUSH_MS;
  if (raw == null || String(raw).trim() === '') return 15000;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 120000) : 0;
})();

/** @type {{ timer: NodeJS.Timeout | null, generation: number }} */
const pendingReadMarks = { timer: null, generation: 0 };
let readMarkExitHookInstalled = false;

function clearPendingReadMarks() {
  if (pendingReadMarks.timer) clearTimeout(pendingReadMarks.timer);
  pendingReadMarks.timer = null;
  if (chatsCache?.pending) chatsCache = { signature: chatsCache.signature, chats: chatsCache.chats };
}

/**
 * Install `chats` (from `loadChatsForUpdate`) as the in-memory list and schedule its write. Falls back to the
 * synchronous commit whenever the cache does not mirror the file on disk.
 *
 * @param {Record<string, any>[]} chats
 */
function deferReadMarkUpdate(chats) {
  const signature = readChatsFileSignature();
  if (CHAT_READ_MARK_FLUSH_MS <= 0 || !signature || !chatsCache || chatsCache.rejected || chatsCache.signature !== signature) {
    commitChatUpdate(chats);
    return;
  }
  pendingReadMarks.generation += 1;
  const base = chatsCache.pending?.base || chatsCache.contentRevision || signature;
  chatsCache = { signature, chats, pending: { base, revision: `pending:${base}:${pendingReadMarks.generation}` } };
  chatsIndex = null;
  if (!pendingReadMarks.timer) {
    pendingReadMarks.timer = setTimeout(() => {
      pendingReadMarks.timer = null;
      try {
        flushChatReadMarks();
      } catch (err) {
        console.error('[cretli] deferred chat read-mark write failed:', err?.message || err);
      }
    }, CHAT_READ_MARK_FLUSH_MS);
    if (typeof pendingReadMarks.timer.unref === 'function') pendingReadMarks.timer.unref();
  }
  if (!readMarkExitHookInstalled) {
    readMarkExitHookInstalled = true;
    process.once('exit', () => {
      try {
        flushChatReadMarks();
      } catch (err) {
        console.error('[cretli] chat read-mark exit flush failed:', err?.message || err);
      }
    });
  }
}

/**
 * Write pending read markers now (no-op without any). Dropped instead when `chats.json` changed behind this process.
 *
 * @returns {{ written: boolean }}
 */
export function flushChatReadMarks() {
  if (pendingReadMarks.timer) clearTimeout(pendingReadMarks.timer);
  pendingReadMarks.timer = null;
  const cache = chatsCache;
  if (!cache?.pending) return { written: false };
  if (readChatsFileSignature() !== cache.signature) {
    clearPendingReadMarks();
    return { written: false };
  }
  commitChatUpdate(cache.chats);
  return { written: true };
}

/** @returns {boolean} true while read markers wait for their deferred write */
export function hasPendingChatReadMarks() {
  return Boolean(chatsCache?.pending);
}

/**
 * Test seam: forgets the parsed list, so a fixture written straight to `chats.json` is adopted even when it has far
 * fewer chats than the previous one (the live store refuses such a reload, see `keepCacheOnSharpShrink`).
 */
export function resetChatsCacheForTests() {
  // Like a restart: deferred read markers land first (or are dropped when the fixture replaced the file).
  flushChatReadMarks();
  chatsCache = null;
  chatsIndex = null;
}

/**
 * Test seam: runs `commitChatUpdate` (and its shrink guard) with a caller-built list.
 *
 * @param {Record<string, any>[]} chats
 */
export function commitChatUpdateForTests(chats) {
  assertSyncChatsApi();
  commitChatUpdate(chats);
}


/**
 * @param {string} cursorSessionId - SDK session key (uuid)
 * @param {string} [title] - optional title
 * @param {string} [workspaceFile] - absolute path to the .code-workspace file (multi-root)
 * @param {string} [workspaceFolder] - logical workspace folder; also the default runner cwd
 * @param {string} [model] - agent model (e.g. Auto)
 * @param {{ executionFolder?: string, sdkMode?: string, sdkUiMode?: string, sdkSystemPrompt?: string, todoId?: string, isTemporary?: boolean, forkParentChatId?: string, forkKind?: string, summaries?: unknown[], delegationSessionIdentity?: string, delegationSessionGeneration?: number, agentTransport?: string, [key: string]: any }} [extras]
 * @returns {import('../shared-types/persist-records.js').ChatRecord}
 */
export function addChat(cursorSessionId, title, workspaceFile, workspaceFolder, model, extras = null) {
  assertSyncChatsApi();
  ensureDir();
  // Shallow pointer copy of cached rows (no per-row Proxy wrapping): `planAddChat` is read-only
  // on existing rows and `commitChatUpdate` reuses `rowJsonCache` and keeps `chatsCache` warm.
  const rows = readCachedChatRows(readChatsFileSignature());
  const chats = rows ? rows.slice() : [];
  const plan = planAddChat(listView(chats), cursorSessionId, title, workspaceFile, workspaceFolder, model, extras);
  if ('existing' in plan) return /** @type {any} */ ({ ...plan.existing });
  const entry = /** @type {any} */ (plan.entry);
  chats.push(entry);
  commitChatUpdate(chats);
  broadcastChatListChanged({ reason: 'create', chatId: entry.id });
  // Temporary fork chats (title/summary helpers) are internal and stay silent.
  if (entry.isTemporary !== true) {
    notifyChatCreated({ chatId: entry.id, chatTitle: entry.title });
  }
  return /** @type {any} */ ({ ...entry });
}

/**
 * Creates a persistent conversation fork with a new session and the source chat metadata.
 * @param {Record<string, any>} parentChat
 * @param {{
 *   workspaceFile?: string,
 *   workspaceFolder?: string,
 *   agentTransport?: string,
 *   model?: string,
 *   title?: string,
 *   forkKind?: string,
 * }} [overrides]
 * @returns {Record<string, any>}
 */
export function createConversationForkChat(parentChat, overrides = null) {
  return addChat(...conversationForkArgs(parentChat, overrides));
}

/**
 * Creates a temporary SDK chat for a fork (title / summary), replacing a previous fork of the same kind.
 * @param {string} parentChatId
 * @param {'title'|'summary'} forkKind
 * @param {string} [workspaceFile]
 * @param {string|null} [workspaceFolder]
 * @param {string} [model]
 * @returns {Record<string, any>}
 */
export function createTemporaryForkChat(parentChatId, forkKind, workspaceFile, workspaceFolder, model) {
  deleteTemporaryForkChats(parentChatId, forkKind);
  return addChat(randomUUID(), temporaryForkTitle(forkKind), workspaceFile, workspaceFolder, model || undefined, {
    isTemporary: true,
    forkParentChatId: parentChatId,
    forkKind,
    sdkMode: 'agent',
  });
}

/**
 * Removes the temporary fork chats linked to a source chat.
 * @param {string} parentChatId
 * @param {'title'|'summary'} [forkKind]
 * @returns {Array<Record<string, any>>}
 */
export function deleteTemporaryForkChats(parentChatId, forkKind) {
  assertSyncChatsApi();
  const chats = loadChats();
  const doomed = chats.filter((c) => isTemporaryForkOf(c, parentChatId, forkKind));
  if (doomed.length === 0) return [];
  const doomedIds = new Set(doomed.map((c) => c.id));
  // The list was just read and only the matched temporary forks are dropped, so a large drop is intended.
  saveChats(chats.filter((c) => !doomedIds.has(c.id)), { allowShrink: true });
  for (const chat of doomed) {
    try { removeMessageBookmarksForChat(chat.id); } catch (err) {
      console.warn('[message-bookmarks] cleanup failed:', err?.message || err);
    }
  }
  return doomed;
}

/**
 * @param {string} id - our own chat id (uuid)
 */
export function removeChat(id) {
  assertSyncChatsApi();
  // filter() builds a fresh array and nothing mutates the rows, so the per-call row copy of
  // loadChats() is skipped; saveChats() drops the shared cache before writing.
  const chats = /** @type {Array<ChatRecord>} */ (peekChats().filter((c) => c.id !== id));
  saveChats(chats);
}

/**
 * @param {string} id - chat id (uuid)
 * @param {{ title?: string, model?: string, sdkMode?: string, sdkUiMode?: string, sdkSystemPrompt?: string|null, summary?: string, summaryTitle?: string, todoId?: string|null, archived?: boolean, forkParentChatId?: string|null, executionFolder?: string|null, delegationSessionIdentity?: string|null, delegationSessionGeneration?: number, widgetPinnedUrl?: string|null, [key: string]: any }} updates - fields to update; summary + summaryTitle append one entry to summaries
 * @returns {import('../shared-types/persist-records.js').ChatRecord | null}
 */
export function updateChat(id, updates) {
  assertSyncChatsApi();
  // Archive and widget-pin dedupe rewrite OTHER rows. Those must be private copies: the shared cache rows carry a
  // cached serialized text (rowJsonCache), so an in-place edit would never reach the file.
  const touchesOtherRows = Object.prototype.hasOwnProperty.call(updates, 'archived')
    || Object.prototype.hasOwnProperty.call(updates, 'widgetPinnedUrl');
  const chats = touchesOtherRows ? loadChats() : loadChatsForUpdate(id);
  const idx = chats.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const info = applyChatUpdates(chats, idx, id, updates);
  if (updates.credentialProfileMigration !== true) chats[idx].updatedAt = new Date().toISOString();
  commitChatUpdate(chats);
  publishChatUpdated(id, chats[idx], updates, info);
  return /** @type {any} */ ({ ...chats[idx] });
}

/** Pin legacy profiles in one atomic chats.json rewrite, starting from the latest cached rows. */
export function migrateChatCredentialProfiles(targets) {
  assertSyncChatsApi();
  if (!targets.length) return 0;
  ensureDir();
  const rows = readCachedChatRows(readChatsFileSignature()) || [];
  const byId = new Map(targets.map((target) => [target.id, target]));
  const chats = rows.slice();
  let pinned = 0;
  for (let i = 0; i < chats.length; i += 1) {
    const row = chats[i];
    const target = byId.get(row.id);
    if (!target || String(row.credentialProfileId || '').trim()) continue;
    const updated = { ...row };
    applyChatUpdates([updated], 0, row.id, {
      credentialProfileId: target.profileId,
      credentialProfileGeneration: target.generation,
      credentialProfileMigration: true,
    });
    chats[i] = updated;
    pinned += 1;
  }
  if (pinned) commitChatUpdate(chats);
  return pinned;
}

/**
 * Archives several chats (each with its fork subtree, exactly like `updateChat(id, { archived: true })`) in ONE
 * list read and ONE durable write. Ids are processed in order and processing stops at the first failure (an
 * unknown id counts as a failure); everything applied before it is committed.
 *
 * @param {string[]} ids chat ids, children before parents
 * @returns {{ archived: string[], failed: boolean }} `archived` lists the ids whose archive was committed
 */
export function archiveChats(ids) {
  assertSyncChatsApi();
  const chats = loadChats();
  /** @type {{ id: string, idx: number, info: ReturnType<typeof applyChatUpdates> }[]} */
  const applied = [];
  let failed = false;
  for (const id of ids) {
    const idx = chats.findIndex((c) => c.id === id);
    if (idx === -1) { failed = true; break; }
    try {
      const info = applyChatUpdates(chats, idx, id, { archived: true });
      chats[idx].updatedAt = new Date().toISOString();
      applied.push({ id, idx, info });
    } catch {
      failed = true;
      break;
    }
  }
  if (applied.length) {
    commitChatUpdate(chats);
    for (const entry of applied) publishChatUpdated(entry.id, chats[entry.idx], { archived: true }, entry.info);
  }
  return { archived: applied.map((entry) => entry.id), failed };
}

/**
 * Records the read markers of a chat (`lastFinishedAt` / `lastSeenAt`) without
 * touching `updatedAt`, so the row never moves in the list. Broadcasts one
 * `read` frame that carries both values; clients patch the row in place.
 *
 * @param {string} id - chat id
 * @param {{ finishedAt?: string, seenAt?: string, archivePostponedAt?: string }} marks ISO timestamps
 * @returns {{ lastFinishedAt: string, lastSeenAt: string } | null} null when the chat is
 *   unknown or nothing changed
 */
export function markChatReadState(id, marks = {}) {
  assertSyncChatsApi();
  const chats = loadChatsForUpdate(id);
  const idx = chats.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const state = applyReadMarks(chats[idx], marks);
  if (!state) return null;
  // Only seen/finished markers are deferred; an auto-archive postpone is a user decision and stays synchronous.
  const deferrable = !(typeof marks.archivePostponedAt === 'string' && marks.archivePostponedAt.trim());
  if (deferrable) deferReadMarkUpdate(chats);
  else commitChatUpdate(chats);
  publishChatRead(id, state);
  return state;
}

/**
 * Applies a generated title. The only place that decides "auto never overwrites manual":
 * the chat is re-read synchronously right before the write, so a rename made while the
 * (slow) generation was running wins.
 *
 * @param {string} id - chat id (uuid)
 * @param {string} title
 * @param {{ reason?: string, expectedVersion?: number, force?: boolean, summary?: string }} [options]
 *   expectedVersion: titleRev observed when generation started (CAS); force: explicit regenerate;
 *   summary: optional generator summary stored in the title history
 * @returns {{ applied: boolean, skipped?: 'not_found' | 'empty' | 'manual' | 'stale' | 'unchanged', chat: Record<string, any> | null }}
 */
export function applyAutoTitle(id, title, options = {}) {
  assertSyncChatsApi();
  const chats = loadChatsForUpdate(id);
  const idx = chats.findIndex((c) => c.id === id);
  if (idx === -1) return { applied: false, skipped: 'not_found', chat: null };
  const chat = chats[idx];
  const outcome = applyAutoTitleToRow(chat, title, options);
  if (!outcome.applied) return { applied: false, skipped: outcome.skipped, chat };
  commitChatUpdate(chats);
  publishAutoTitle(id, chat, outcome.nextTitle, options.reason, options.summary);
  return { applied: true, chat: { ...chat } };
}

/**
 * Title lock toggle (chat settings): locked => 'manual' (auto never overwrites it); unlocked =>
 * back to 'default' for a placeholder name, otherwise 'auto'. The title text itself is unchanged.
 *
 * @param {string} id - chat id (uuid)
 * @param {boolean} locked
 * @returns {Record<string, any> | null} the updated chat, or null when not found
 */
export function setChatTitleLocked(id, locked) {
  assertSyncChatsApi();
  const chats = loadChatsForUpdate(id);
  const idx = chats.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  const chat = chats[idx];
  if (!applyTitleLock(chat, locked)) return chat;
  commitChatUpdate(chats);
  publishTitleLock(id, chat);
  return { ...chat };
}

/**
 * Sets one server-owned session id field (see CHAT_SESSION_FIELDS) and returns the chat, or null when unknown.
 *
 * @param {string} id
 * @param {string} field
 * @param {string | null | undefined} value an empty value removes the field
 * @returns {Record<string, any> | null}
 */
export function setChatSessionField(id, field, value) {
  assertSyncChatsApi();
  const chats = loadChatsForUpdate(id);
  const idx = chats.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  if (!applySessionField(chats[idx], field, value)) return chats[idx];
  commitChatUpdate(chats);
  return { ...chats[idx] };
}

/**
 * Cloud @cursor/sdk agent id — set only by the server (SDK WebSocket), never through the public PATCH.
 * @param {string} id - chat id (uuid)
 * @param {string | null | undefined} sdkAgentId - e.g. bc-…; an empty value removes the field
 * @returns {Record<string, any> | null}
 */
export function setChatSdkAgentId(id, sdkAgentId) {
  return setChatSessionField(id, 'sdkAgentId', sdkAgentId);
}

/**
 * OpenCode session id — set by server when session.create succeeds.
 * @param {string} id - chat uuid
 * @param {string | null | undefined} opencodeSessionId
 * @returns {Record<string, any> | null}
 */
export function setChatOpenCodeSessionId(id, opencodeSessionId) {
  return setChatSessionField(id, 'opencodeSessionId', opencodeSessionId);
}

/**
 * CodeBuddy session id — set by server from the SDK system/init message.
 * @param {string} id - chat uuid
 * @param {string | null | undefined} codebuddySessionId
 * @returns {Record<string, any> | null}
 */
export function setChatCodeBuddySessionId(id, codebuddySessionId) {
  return setChatSessionField(id, 'codebuddySessionId', codebuddySessionId);
}

/**
 * DeepSeek Harness session id — set by the server from the first SDK run.
 * @param {string} id - chat uuid
 * @param {string | null | undefined} deepseekSessionId
 * @returns {Record<string, any> | null}
 */
export function setChatDeepSeekSessionId(id, deepseekSessionId) {
  return setChatSessionField(id, 'deepseekSessionId', deepseekSessionId);
}

/**
 * Codex SDK thread id — set by the server from thread.started.
 * @param {string} id - chat uuid
 * @param {string | null | undefined} codexThreadId
 * @returns {Record<string, any> | null}
 */
export function setChatCodexThreadId(id, codexThreadId) {
  return setChatSessionField(id, 'codexThreadId', codexThreadId);
}

/**
 * Qwen Code session id — set by the server after the first successful query().
 * @param {string} id - chat uuid
 * @param {string | null | undefined} qwenSessionId
 * @returns {Record<string, any> | null}
 */
export function setChatQwenSessionId(id, qwenSessionId) {
  return setChatSessionField(id, 'qwenSessionId', qwenSessionId);
}

/**
 * Claude Agent SDK session id — set by the server after the first query().
 * @param {string} id - chat uuid
 * @param {string | null | undefined} claudeSessionId
 * @returns {Record<string, any> | null}
 */
export function setChatClaudeSessionId(id, claudeSessionId) {
  return setChatSessionField(id, 'claudeSessionId', claudeSessionId);
}

/**
 * Detaches the chat from its old agent and local store by rotating the SDK session key.
 *
 * @param {string} id
 * @returns {Record<string, any> | null}
 */
export function rotateChatSdkSession(id) {
  assertSyncChatsApi();
  const chats = loadChatsForUpdate(id);
  const idx = chats.findIndex((chat) => chat.id === id);
  if (idx === -1) return null;
  chats[idx] = rotatedSdkChat(chats[idx]);
  commitChatUpdate(chats);
  return { ...chats[idx] };
}

/**
 * Fill `workspaceId` on chats whose folder belongs to exactly one registry
 * workspace. Never removes or rewrites existing fields (`workspaceFile` stays);
 * chats that already have a `workspaceId`, no folder, or an ambiguous folder
 * are skipped and counted.
 *
 * @param {Record<string, any>} settings - settings carrying the SQL registry view
 * @param {{ dryRun?: boolean }} [options] - dryRun (default true) only reports
 * @returns {{ dryRun: boolean, total: number, updated: number, alreadySet: number, noFolder: number, unmatched: number, ambiguous: number, assignments: Array<{ chatId: string, workspaceId: string }> }}
 */
export function migrateChatWorkspaceIds(settings, options = {}) {
  assertSyncChatsApi();
  const chats = loadChats();
  const report = migrateWorkspaceIdsOnList(chats, settings, options);
  if (!report.dryRun && report.updated > 0) saveChats(chats);
  return report;
}
