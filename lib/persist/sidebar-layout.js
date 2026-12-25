/**
 * Shared sidebar layout (chat order, workspace order, favorites, fold state) and
 * the sort / filter preferences of the sidebar and its panels (`prefs`).
 * Stored apart from config.json so a drag does not race settings that hold secrets.
 */

import fs from 'fs';
import path from 'path';
import { writeJsonAtomic } from './atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';

const LAYOUT_FILE = resolveDataPath('sidebar-layout.json');

/** @type {Readonly<Record<string, { limit: number, kind: 'id' | 'path' }>>} */
export const SIDEBAR_LAYOUT_FIELDS = Object.freeze({
  chatOrder: { limit: 5000, kind: 'id' },
  workspaceOrder: { limit: 500, kind: 'path' },
  favoriteChatIds: { limit: 2000, kind: 'id' },
  collapsedWorkspaces: { limit: 500, kind: 'path' },
  subchatExpanded: { limit: 2000, kind: 'id' },
  archiveOpen: { limit: 500, kind: 'id' },
});

const MAX_ITEM_LENGTH = 1024;

/**
 * Whitelist of synced sort / filter preferences. Screen-dependent settings
 * (sidebar width, open / pinned state, preview sizes) stay per device and are
 * intentionally absent.
 *
 * @typedef {{ type: 'bool' }
 *   | { type: 'enum', values: readonly string[] }
 *   | { type: 'int', min: number, max: number }
 *   | { type: 'list', limit: number, kind: 'id' | 'path' }} SidebarPrefSpec
 * @type {Readonly<Record<string, SidebarPrefSpec>>}
 */
export const SIDEBAR_PREFS_FIELDS = Object.freeze({
  sortMode: { type: 'enum', values: Object.freeze(['opened', 'created', 'updated', 'title']) },
  favoritesFirst: { type: 'bool' },
  groupByWorkspace: { type: 'bool' },
  recentFlat: { type: 'bool' },
  recentCollapsed: { type: 'bool' },
  recentUseWindowMin: { type: 'int', min: 1, max: 10080 },
  onlyFavorites: { type: 'bool' },
  onlyLiveChats: { type: 'bool' },
  onlyManualChats: { type: 'bool' },
  onlyWorktree: { type: 'bool' },
  onlyActiveWorkspace: { type: 'bool' },
  pinActiveWorkspace: { type: 'bool' },
  hideSubagents: { type: 'bool' },
  hideDelegationSubchats: { type: 'bool' },
  hideWatcherChats: { type: 'bool' },
  watcherShowAll: { type: 'bool' },
  hideArchive: { type: 'bool' },
  hiddenWorkspaces: { type: 'list', limit: 500, kind: 'path' },
  sidebarContent: { type: 'enum', values: Object.freeze(['chats', 'todo', 'files', 'docs']) },
  decisionsSortMode: { type: 'enum', values: Object.freeze(['priority', 'newest', 'oldest']) },
  decisionsViewMode: { type: 'enum', values: Object.freeze(['list', 'deck']) },
  filesShowHidden: { type: 'bool' },
  pickerSplitAccounts: { type: 'bool' },
  pickerBalanceAccounts: { type: 'bool' },
  todoWsCollapsed: { type: 'list', limit: 500, kind: 'path' },
  docsWsCollapsed: { type: 'list', limit: 500, kind: 'path' },
});

/**
 * @param {any} value
 * @param {'id' | 'path'} kind
 * @returns {string}
 */
function normalizeItem(value, kind) {
  const raw = String(value || '').trim();
  if (!raw || raw.length > MAX_ITEM_LENGTH) return '';
  if (kind === 'path') return raw.replace(/\\/g, '/').replace(/\/$/, '');
  return raw;
}

/**
 * @param {string} field
 * @param {any} raw
 * @returns {string[]}
 */
export function sanitizeSidebarLayoutList(field, raw) {
  const spec = SIDEBAR_LAYOUT_FIELDS[field];
  if (!spec || !Array.isArray(raw)) return [];
  const seen = new Set();
  const next = [];
  raw.forEach((item) => {
    if (next.length >= spec.limit) return;
    const value = normalizeItem(item, spec.kind);
    if (!value || seen.has(value)) return;
    seen.add(value);
    next.push(value);
  });
  return next;
}

/**
 * Validate one preference value. Returns `undefined` for an unknown key or a
 * value of the wrong type so the caller can drop it.
 *
 * @param {string} key
 * @param {any} value
 * @returns {boolean | string | number | string[] | undefined}
 */
export function sanitizeSidebarPrefValue(key, value) {
  if (!Object.prototype.hasOwnProperty.call(SIDEBAR_PREFS_FIELDS, key)) return undefined;
  const spec = SIDEBAR_PREFS_FIELDS[key];
  if (spec.type === 'bool') return typeof value === 'boolean' ? value : undefined;
  if (spec.type === 'enum') return typeof value === 'string' && spec.values.includes(value) ? value : undefined;
  if (spec.type === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return undefined;
    return value >= spec.min && value <= spec.max ? value : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const next = [];
  for (const item of value) {
    if (next.length >= spec.limit) break;
    if (typeof item !== 'string') continue;
    const normalized = normalizeItem(item, spec.kind);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    next.push(normalized);
  }
  return next;
}

/**
 * Keep only whitelisted preference keys with valid values.
 *
 * @param {any} raw
 * @returns {Record<string, boolean | string | number | string[]>}
 */
export function sanitizeSidebarPrefs(raw) {
  /** @type {Record<string, boolean | string | number | string[]>} */
  const prefs = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return prefs;
  for (const key of Object.keys(SIDEBAR_PREFS_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const value = sanitizeSidebarPrefValue(key, raw[key]);
    if (value !== undefined) prefs[key] = value;
  }
  return prefs;
}

/**
 * @param {any} a
 * @param {any} b
 * @returns {boolean}
 */
function prefValuesEqual(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => item === b[index]);
  }
  return a === b;
}

/**
 * @returns {Record<string, string[]>}
 */
export function emptySidebarLayout() {
  /** @type {Record<string, string[]>} */
  const layout = {};
  Object.keys(SIDEBAR_LAYOUT_FIELDS).forEach((field) => {
    layout[field] = [];
  });
  return layout;
}

/**
 * @typedef {{ updatedAt: string, prefs: Record<string, boolean | string | number | string[]> } & Record<string, any>} SidebarLayoutRecord
 */

/**
 * @param {any} raw
 * @returns {SidebarLayoutRecord}
 */
export function sanitizeSidebarLayout(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const layout = emptySidebarLayout();
  Object.keys(SIDEBAR_LAYOUT_FIELDS).forEach((field) => {
    layout[field] = sanitizeSidebarLayoutList(field, source[field]);
  });
  const updatedAt = typeof source.updatedAt === 'string' ? source.updatedAt.trim() : '';
  return { ...layout, prefs: sanitizeSidebarPrefs(source.prefs), updatedAt };
}

/**
 * @param {string} [filePath]
 * @returns {string}
 */
function resolveFile(filePath) {
  return typeof filePath === 'string' && filePath.trim() ? filePath.trim() : LAYOUT_FILE;
}

/**
 * @param {string} [filePath]
 * @returns {SidebarLayoutRecord}
 */
export function loadSidebarLayout(filePath) {
  const target = resolveFile(filePath);
  if (!fs.existsSync(target)) return sanitizeSidebarLayout(null);
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    return sanitizeSidebarLayout(parsed);
  } catch {
    return sanitizeSidebarLayout(null);
  }
}

/**
 * @param {Record<string, any>} layout
 * @param {string} [filePath]
 * @returns {void}
 */
function saveSidebarLayout(layout, filePath) {
  const target = resolveFile(filePath);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(target, sanitizeSidebarLayout(layout));
}

/**
 * Replace only the list fields present in `patch` (each must be an array) and
 * merge `patch.prefs` key by key. `prefs` must be a plain object; inside it,
 * unknown keys and values of the wrong type are dropped, never stored.
 *
 * @param {any} patch
 * @param {string} [filePath]
 * @returns {{ ok: true, changed: boolean, layout: SidebarLayoutRecord } | { ok: false, error: string }}
 */
export function patchSidebarLayout(patch, filePath) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'invalid' };
  }
  const hasPrefs = Object.prototype.hasOwnProperty.call(patch, 'prefs');
  if (hasPrefs && (!patch.prefs || typeof patch.prefs !== 'object' || Array.isArray(patch.prefs))) {
    return { ok: false, error: 'invalid' };
  }
  for (const field of Object.keys(SIDEBAR_LAYOUT_FIELDS)) {
    if (Object.prototype.hasOwnProperty.call(patch, field) && !Array.isArray(patch[field])) {
      return { ok: false, error: 'invalid' };
    }
  }
  const current = loadSidebarLayout(filePath);
  /** @type {Record<string, any>} */
  const next = { ...current, prefs: { ...current.prefs } };
  let changed = false;
  for (const field of Object.keys(SIDEBAR_LAYOUT_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
    next[field] = sanitizeSidebarLayoutList(field, patch[field]);
    changed = true;
  }
  if (hasPrefs) {
    const incoming = sanitizeSidebarPrefs(patch.prefs);
    for (const [key, value] of Object.entries(incoming)) {
      if (prefValuesEqual(next.prefs[key], value)) continue;
      next.prefs[key] = value;
      changed = true;
    }
  }
  if (!changed) return { ok: true, changed: false, layout: current };
  const layout = sanitizeSidebarLayout({ ...next, updatedAt: new Date().toISOString() });
  saveSidebarLayout(layout, filePath);
  return { ok: true, changed: true, layout };
}
