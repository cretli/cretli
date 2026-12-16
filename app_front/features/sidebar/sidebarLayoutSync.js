/**
 * Server-backed sidebar layout and sort / filter preferences (`prefs`). Local
 * storage stays as a first-paint cache. A remote frame never publishes back to
 * the server. The `prefs` channel shares this module's debounced queue; its
 * storage codec lives in sidebarPrefsSync.js, plugged in through a bridge.
 */

import { getSidebarLayout, patchSidebarLayout } from '../../core/api/index.js';
import {
  readStorageValueWithAlias,
  writeStorageValueWithAlias,
} from '../../lib/storageKeyAlias.js';
import { getUiFreezeCounters, measureFreezeSpan } from '../../lib/uiFreezeCounters.js';
import { normalizePath } from '../../app/appShell/workspaceHelpers.js';

export const SIDEBAR_LAYOUT_KEYS = Object.freeze([
  'chatOrder',
  'workspaceOrder',
  'favoriteChatIds',
  'collapsedWorkspaces',
  'subchatExpanded',
  'archiveOpen',
]);

/** Layout list fields compared as order-insensitive sets (normalized paths or ids). */
const SIDEBAR_LAYOUT_SET_KEYS = new Set([
  'collapsedWorkspaces',
  'subchatExpanded',
  'archiveOpen',
]);

const MIGRATED_KEY = 'cretli-sidebar-layout-migrated';
const PUBLISH_DELAY_MS = 80;

/**
 * @typedef {{
 *   applyRemote: (prefs: Record<string, any>) => void,
 *   readLocal: () => Record<string, any>,
 *   isMigrated: () => boolean,
 *   markMigrated: () => void,
 * }} SidebarPrefsBridge
 */

/** @type {(Record<string, any> & { prefs?: Record<string, any> }) | null} */
let pending = null;
/** @type {SidebarPrefsBridge | null} */
let prefsBridge = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let timer = null;
let suppressPublish = false;
let localUpdatedAt = '';
let flushAttempts = 0;
/** @type {((layout: object) => void) | null} */
let applyHandler = null;
/** @type {(() => object) | null} */
let readLocalHandler = null;
/** @type {(body: object) => Promise<object | null | undefined>} */
let patchLayoutImpl = (body) => patchSidebarLayout(body);
/** @type {() => Promise<object | null | undefined>} */
let getLayoutImpl = () => getSidebarLayout();
let setTimeoutFn = (fn, ms) => setTimeout(fn, ms);
let clearTimeoutFn = (id) => clearTimeout(id);

/**
 * @param {object | null | undefined} source
 * @returns {Record<string, string[]>}
 */
export function pickSidebarLayoutFields(source) {
  /** @type {Record<string, string[]>} */
  const next = {};
  SIDEBAR_LAYOUT_KEYS.forEach((key) => {
    if (!Object.prototype.hasOwnProperty.call(source || {}, key)) return;
    if (!Array.isArray(source?.[key])) return;
    next[key] = source[key].map((item) => String(item || '').trim()).filter(Boolean);
  });
  return next;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function pickSidebarPrefsObject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return { ...raw };
}

/**
 * Merge two queued bodies; `prefs` merge key by key, `newer` wins.
 *
 * @param {Record<string, any> | null | undefined} older
 * @param {Record<string, any> | null | undefined} newer
 * @returns {Record<string, any>}
 */
function mergePendingBodies(older, newer) {
  const merged = { ...(older || {}), ...(newer || {}) };
  const prefs = { ...pickSidebarPrefsObject(older?.prefs), ...pickSidebarPrefsObject(newer?.prefs) };
  if (Object.keys(prefs).length) merged.prefs = prefs;
  else delete merged.prefs;
  return merged;
}

/**
 * Remote prefs after stripping keys this browser is still publishing locally,
 * so an unsent local change is never overwritten by an older server frame.
 *
 * @param {object | null | undefined} message
 * @param {Record<string, any> | null | undefined} pendingLocal
 * @returns {Record<string, any>}
 */
export function pickEffectiveRemoteSidebarPrefs(message, pendingLocal) {
  const prefs = pickSidebarPrefsObject(/** @type {any} */ (message)?.prefs);
  const queued = pickSidebarPrefsObject(pendingLocal?.prefs);
  Object.keys(queued).forEach((key) => {
    delete prefs[key];
  });
  return prefs;
}

/**
 * Prefs to upload once from a browser that never synced them: only keys the
 * server does not hold yet, so the server wins wherever it has a value.
 *
 * @param {unknown} serverPrefs
 * @param {Record<string, any> | null | undefined} localPrefs
 * @param {boolean} alreadyMigrated
 * @returns {Record<string, any> | null}
 */
export function buildSidebarPrefsUpload(serverPrefs, localPrefs, alreadyMigrated) {
  if (alreadyMigrated) return null;
  const server = pickSidebarPrefsObject(serverPrefs);
  const local = pickSidebarPrefsObject(localPrefs);
  /** @type {Record<string, any>} */
  const upload = {};
  Object.keys(local).forEach((key) => {
    if (Object.prototype.hasOwnProperty.call(server, key)) return;
    if (local[key] === undefined) return;
    upload[key] = local[key];
  });
  return Object.keys(upload).length > 0 ? upload : null;
}

/**
 * Plug in the preference codec (sidebarPrefsSync.js). `null` detaches it.
 *
 * @param {SidebarPrefsBridge | null} bridge
 * @returns {void}
 */
export function setSidebarPrefsBridge(bridge) {
  prefsBridge = bridge && typeof bridge.applyRemote === 'function' ? bridge : null;
}

/**
 * @returns {boolean} true while a remote apply runs (publishing is suppressed)
 */
export function isSidebarLayoutApplyingRemote() {
  return suppressPublish;
}

/**
 * Canonical form for comparing layout lists (order-sensitive vs set-like fields).
 *
 * @param {string} key
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeSidebarLayoutList(key, raw) {
  if (!Array.isArray(raw)) return [];
  if (key === 'collapsedWorkspaces') {
    const seen = new Set();
    const next = [];
    raw.forEach((item) => {
      const value = normalizePath(String(item || ''));
      if (!value || seen.has(value)) return;
      seen.add(value);
      next.push(value);
    });
    next.sort();
    return next;
  }
  if (SIDEBAR_LAYOUT_SET_KEYS.has(key)) {
    const seen = new Set();
    const next = [];
    raw.forEach((item) => {
      const value = String(item || '').trim();
      if (!value || seen.has(value)) return;
      seen.add(value);
      next.push(value);
    });
    next.sort();
    return next;
  }
  const seen = new Set();
  const next = [];
  raw.forEach((item) => {
    const value = String(item || '').trim();
    if (!value || seen.has(value)) return;
    seen.add(value);
    next.push(value);
  });
  return next;
}

/**
 * @param {string} key
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function sidebarLayoutListsEqual(key, a, b) {
  const left = normalizeSidebarLayoutList(key, a);
  const right = normalizeSidebarLayoutList(key, b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Remote fields after stripping keys the browser is still publishing locally.
 *
 * @param {object | null | undefined} message
 * @param {Record<string, string[]> | null | undefined} pendingLocal
 * @returns {Record<string, string[]>}
 */
export function pickEffectiveRemoteSidebarLayoutFields(message, pendingLocal) {
  const fields = pickSidebarLayoutFields(message);
  SIDEBAR_LAYOUT_KEYS.forEach((key) => {
    if (pendingLocal && Object.prototype.hasOwnProperty.call(pendingLocal, key)) delete fields[key];
  });
  return fields;
}

/**
 * Keep only layout keys whose normalized value differs from the local snapshot.
 *
 * @param {Record<string, string[]>} fields
 * @param {object | null | undefined} localSnapshot
 * @returns {Record<string, string[]>}
 */
export function filterChangedSidebarLayoutFields(fields, localSnapshot) {
  /** @type {Record<string, string[]>} */
  const changed = {};
  SIDEBAR_LAYOUT_KEYS.forEach((key) => {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) return;
    const localList = Array.isArray(localSnapshot?.[key]) ? localSnapshot[key] : [];
    if (!sidebarLayoutListsEqual(key, fields[key], localList)) {
      changed[key] = fields[key];
    }
  });
  return changed;
}

/**
 * Fields to upload once when the server has never stored them and this
 * browser still has a local copy.
 *
 * @param {object | null | undefined} server
 * @param {object | null | undefined} local
 * @param {boolean} alreadySynced
 * @returns {Record<string, string[]> | null}
 */
export function buildSidebarLayoutUpload(server, local, alreadySynced) {
  if (alreadySynced) return null;
  /** @type {Record<string, string[]>} */
  const upload = {};
  SIDEBAR_LAYOUT_KEYS.forEach((key) => {
    const serverList = Array.isArray(server?.[key]) ? server[key] : [];
    const localList = Array.isArray(local?.[key]) ? local[key] : [];
    if (serverList.length === 0 && localList.length > 0) upload[key] = localList;
  });
  return Object.keys(upload).length > 0 ? upload : null;
}

/**
 * @param {{
 *   apply?: (layout: object) => void,
 *   readLocal?: () => object,
 *   patchLayout?: (body: object) => Promise<object | null | undefined>,
 *   getLayout?: () => Promise<object | null | undefined>,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 * }} [deps]
 * @returns {void}
 */
export function configureSidebarLayoutSync(deps = {}) {
  applyHandler = typeof deps.apply === 'function' ? deps.apply : null;
  readLocalHandler = typeof deps.readLocal === 'function' ? deps.readLocal : null;
  if (typeof deps.patchLayout === 'function') patchLayoutImpl = deps.patchLayout;
  if (typeof deps.getLayout === 'function') getLayoutImpl = deps.getLayout;
  if (typeof deps.setTimeoutFn === 'function') setTimeoutFn = deps.setTimeoutFn;
  if (typeof deps.clearTimeoutFn === 'function') clearTimeoutFn = deps.clearTimeoutFn;
}

/**
 * @returns {void}
 */
export function __resetSidebarLayoutSyncForTest() {
  pending = null;
  prefsBridge = null;
  if (timer != null) clearTimeoutFn(timer);
  timer = null;
  suppressPublish = false;
  localUpdatedAt = '';
  flushAttempts = 0;
  applyHandler = null;
  readLocalHandler = null;
  patchLayoutImpl = (body) => patchSidebarLayout(body);
  getLayoutImpl = () => getSidebarLayout();
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms);
  clearTimeoutFn = (id) => clearTimeout(id);
}

/**
 * @param {object} layout
 * @returns {void}
 */
function applyLayout(layout) {
  if (typeof applyHandler !== 'function') return;
  const applyNow = () => {
    suppressPublish = true;
    try {
      applyHandler(layout);
    } finally {
      suppressPublish = false;
    }
  };
  const counters = getUiFreezeCounters();
  if (!counters) {
    applyNow();
    return;
  }
  // Task 0.1: time the whole remote/local layout apply (including the forced
  // sidebar rerender it triggers). The span lets a long-task report attribute
  // the stall instead of only showing it after the task finished.
  measureFreezeSpan(
    'sidebar.layout.apply',
    { fields: Object.keys(layout || {}).length },
    applyNow
  );
}

/**
 * @param {Record<string, any>} prefs
 * @returns {void}
 */
function applyPrefs(prefs) {
  if (!prefsBridge || !Object.keys(prefs).length) return;
  suppressPublish = true;
  try {
    prefsBridge.applyRemote(prefs);
  } finally {
    suppressPublish = false;
  }
}

/**
 * @param {object} partial list fields and/or `prefs`
 * @returns {boolean} false when a remote apply is in progress
 */
export function publishSidebarLayout(partial) {
  if (suppressPublish) return false;
  const fields = pickSidebarLayoutFields(partial);
  const prefs = pickSidebarPrefsObject(/** @type {any} */ (partial)?.prefs);
  const hasPrefs = Object.keys(prefs).length > 0;
  if (!Object.keys(fields).length && !hasPrefs) return false;
  pending = mergePendingBodies(pending, hasPrefs ? { ...fields, prefs } : fields);
  if (timer != null) clearTimeoutFn(timer);
  timer = setTimeoutFn(() => {
    timer = null;
    void flushSidebarLayoutSync();
  }, PUBLISH_DELAY_MS);
  return true;
}

/**
 * @returns {Promise<void>}
 */
export async function flushSidebarLayoutSync() {
  if (timer != null) {
    clearTimeoutFn(timer);
    timer = null;
  }
  const body = pending;
  pending = null;
  if (!body) return;
  try {
    const saved = await patchLayoutImpl(body);
    if (!saved?.ok) throw new Error('save failed');
    flushAttempts = 0;
    if (typeof saved.updatedAt === 'string') localUpdatedAt = saved.updatedAt;
  } catch (_) {
    flushAttempts += 1;
    pending = mergePendingBodies(body, pending);
    if (flushAttempts > 3 || timer != null) return;
    timer = setTimeoutFn(() => {
      timer = null;
      void flushSidebarLayoutSync();
    }, PUBLISH_DELAY_MS * flushAttempts);
  }
}

/**
 * @param {object | null | undefined} message
 * @returns {void}
 */
export function applyRemoteSidebarLayout(message) {
  if (!message || message.type !== 'sidebarLayout') return;
  const counters = getUiFreezeCounters();
  if (counters) counters.bump('sidebar.layout.frames');
  const remoteUpdatedAt = typeof message.updatedAt === 'string' ? message.updatedAt : '';
  if (remoteUpdatedAt && localUpdatedAt && remoteUpdatedAt < localUpdatedAt) {
    if (counters) counters.bump('sidebar.layout.stale');
    return;
  }
  applyPrefs(pickEffectiveRemoteSidebarPrefs(message, pending));
  const localSnapshot = typeof readLocalHandler === 'function' ? readLocalHandler() : {};
  let fields = pickEffectiveRemoteSidebarLayoutFields(message, pending);
  fields = filterChangedSidebarLayoutFields(fields, localSnapshot);
  if (remoteUpdatedAt) localUpdatedAt = remoteUpdatedAt;
  if (!Object.keys(fields).length) {
    if (counters) counters.bump('sidebar.layout.skipped');
    return;
  }
  applyLayout(fields);
}

function readMigratedFlag() {
  if (typeof localStorage === 'undefined') return false;
  try {
    return readStorageValueWithAlias(localStorage, MIGRATED_KEY, '') === '1';
  } catch (_) {
    return false;
  }
}

function writeMigratedFlag() {
  if (typeof localStorage === 'undefined') return;
  try {
    writeStorageValueWithAlias(localStorage, MIGRATED_KEY, '1');
  } catch (_) {}
}

/**
 * Load the server layout. The first successful load on a browser uploads
 * local lists only for fields the server still has empty, and (once, behind its
 * own flag) local prefs the server does not hold yet.
 *
 * @returns {Promise<void>}
 */
export async function hydrateSidebarLayout() {
  let data;
  try {
    data = await getLayoutImpl();
  } catch (_) {
    return;
  }
  if (!data?.ok) return;
  const alreadySynced = readMigratedFlag();
  const local = typeof readLocalHandler === 'function' ? readLocalHandler() : {};
  /** @type {Record<string, any> | null} */
  let upload = buildSidebarLayoutUpload(data, local, alreadySynced);
  const prefsUpload = prefsBridge
    ? buildSidebarPrefsUpload(data.prefs, prefsBridge.readLocal(), prefsBridge.isMigrated())
    : null;
  if (prefsUpload) upload = { ...(upload || {}), prefs: prefsUpload };
  let next = data;
  if (upload) {
    try {
      const saved = await patchLayoutImpl(upload);
      if (!saved?.ok) return;
      next = saved;
    } catch (_) {
      return;
    }
  }
  writeMigratedFlag();
  prefsBridge?.markMigrated();
  if (typeof next.updatedAt === 'string') localUpdatedAt = next.updatedAt;
  applyPrefs(pickEffectiveRemoteSidebarPrefs(next, pending));
  applyLayout(pickSidebarLayoutFields(next));
}
