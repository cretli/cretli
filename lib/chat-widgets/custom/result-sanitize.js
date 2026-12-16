/**
 * Result sanitizer of builtin tools called by widgets (custom packages and app embeds).
 *
 * Tool results are written for agents on the host and carry absolute paths: the Cretli install
 * (`execution_protocol_path` of `todo_show`), the user's home directory, the data directory and the
 * workspace folder. A widget (repository code in a sandbox) must not learn them, so on the widget
 * path only:
 * - the key `execution_protocol_path` is dropped, and the text lines that print it;
 * - every remaining occurrence of the Cretli install root, the data dir, the workspace folder or the
 *   home directory in any string is replaced by `<cretli>`, `<data>`, `<workspace>` or `~`
 *   (longest prefix first, so a workspace under the home directory becomes `<workspace>`).
 * - object keys are sanitized too (colliding keys get a `~2` suffix), replacement happens only on
 *   path-component boundaries, and anything deeper than MAX_DEPTH, past MAX_NODES or cyclic is replaced
 *   by a `[redacted: ...]` marker (fail closed).
 * Agent-facing behaviour of the tools is unchanged.
 */

import os from 'node:os';
import fs from 'node:fs';
import { resolveDataPath, resolveProjectPath } from '../../runtime-paths.js';

const DROPPED_KEYS = new Set(['execution_protocol_path']);
export const MAX_DEPTH = 24;
export const MAX_NODES = 20000;
export const REDACTED_DEEP = '[redacted: too deep]';
export const REDACTED_LARGE = '[redacted: too large]';
export const REDACTED_CYCLE = '[redacted: cycle]';

/** @param {string} value */
function variants(value) {
  const out = new Set();
  if (!value || value === '/' ) return out;
  out.add(value);
  try { out.add(fs.realpathSync(value)); } catch { /* A missing path has no other spelling. */ }
  return out;
}

/**
 * @param {{ workspaceFolder: string }} input
 * @returns {Array<[string, string]>} [absolute prefix, replacement], longest first
 */
export function hostPathReplacements({ workspaceFolder }) {
  /** @type {Array<[string, string]>} */
  const pairs = [];
  const add = (/** @type {string} */ dir, /** @type {string} */ label) => { for (const entry of variants(dir)) pairs.push([entry.replace(/\/+$/, ''), label]); };
  add(workspaceFolder, '<workspace>');
  add(resolveProjectPath(), '<cretli>');
  add(resolveDataPath(), '<data>');
  add(os.homedir(), '~');
  return pairs.filter(([dir]) => dir).sort((a, b) => b[0].length - a[0].length);
}

/** A path-name character: a match touching one of these is a different, longer name. */
const NAME_CHAR = '[A-Za-z0-9_@+~-]';

/**
 * Replace host directories in one string, only on path-component boundaries: `/home/u/app` is
 * replaced in `/home/u/app/x` or `"/home/u/app"` but not in `/home/u/application` or `/x/home/u/app`.
 * @param {string} text
 * @param {Array<[string, string]>} pairs longest prefix first
 */
function replacePaths(text, pairs) {
  let out = text;
  for (const [dir, label] of pairs) {
    if (!out.includes(dir)) continue;
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<!${NAME_CHAR})${escaped}(?!${NAME_CHAR}|\\.${NAME_CHAR})`, 'g'), () => label);
  }
  return out;
}

/**
 * @typedef {{ pairs: Array<[string, string]>, nodes: number, active: WeakSet<object> }} ScrubState
 */

/**
 * Fail closed: anything past the depth or node budget, and any cycle, is replaced by a marker string
 * instead of being passed through unchanged. Object keys are sanitized like values; keys that collapse
 * to the same name are kept apart with a numeric suffix, and every key is defined as an own data
 * property so `__proto__` / `constructor` never touch the prototype.
 * @param {unknown} value
 * @param {ScrubState} state
 * @param {number} depth
 * @returns {unknown}
 */
function scrub(value, state, depth) {
  // Every value, primitive leaves included, spends the node budget so wide arrays of strings cannot
  // force unbounded sanitizing work.
  if (++state.nodes > MAX_NODES) return REDACTED_LARGE;
  if (typeof value === 'string') return replacePaths(value, state.pairs);
  if (!value || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return REDACTED_DEEP;
  if (state.active.has(value)) return REDACTED_CYCLE;
  state.active.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => scrub(entry, state, depth + 1));
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (DROPPED_KEYS.has(key)) continue;
      const clean = replacePaths(key, state.pairs);
      let name = clean;
      for (let n = 2; Object.prototype.hasOwnProperty.call(out, name); n += 1) name = `${clean}~${n}`;
      Object.defineProperty(out, name, { value: scrub(entry, state, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    state.active.delete(value);
  }
}

/**
 * @template {{ content: unknown[], structuredContent?: unknown }} T
 * @param {T} result
 * @param {{ workspaceFolder: string }} context
 * @returns {T}
 */
export function sanitizeWidgetToolResult(result, context) {
  /** @type {ScrubState} */
  const state = { pairs: hostPathReplacements(context), nodes: 0, active: new WeakSet() };
  const content = result.content.map((block) => {
    const record = /** @type {any} */ (block);
    if (record && typeof record.text === 'string') {
      const text = record.text.split('\n').filter((line) => !/^\s*execution_protocol_path:/.test(line)).join('\n');
      return /** @type {any} */ (scrub({ ...record, text }, state, 0));
    }
    return scrub(block, state, 0);
  });
  return { ...result, content, ...(result.structuredContent !== undefined ? { structuredContent: scrub(result.structuredContent, state, 0) } : {}) };
}
