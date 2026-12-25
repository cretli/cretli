import { EFFORT_LEVEL_ALIASES, EFFORT_LEVELS } from './model-effort.js';
import { encodeModelValue } from './model-catalog.js';

/**
 * Normalize a token to a canonical effort level (`low`, `medium`, `high`, `xhigh`, `max`) or ''.
 *
 * @param {unknown} token
 * @returns {string}
 */
export function canonicalAntigravityEffort(token) {
  const raw = String(token || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!raw) return '';
  const mapped = EFFORT_LEVEL_ALIASES[raw] || raw;
  return EFFORT_LEVELS.includes(mapped) && mapped !== 'none' ? mapped : '';
}

/**
 * Migrate a legacy hyphenated Antigravity effort slug (`gemini-4-neon-medium`) to the
 * shared parameterized value (`gemini-4-neon::effort=medium`). Non-effort slugs stay as-is.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeAntigravityModelValue(value) {
  const raw = String(value || '').trim();
  if (!raw || raw.includes('::')) return raw;
  const match = /^(.+)-([a-z0-9]+)$/i.exec(raw);
  if (!match) return raw;
  const effort = canonicalAntigravityEffort(match[2]);
  if (!effort) return raw;
  return encodeModelValue(match[1], [{ id: 'effort', value: match[2].toLowerCase() }]);
}
