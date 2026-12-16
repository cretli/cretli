import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadSettings } from '../../lib/persist/settings.js';
import { catalogEntriesFromModelIds, encodeModelValue, normalizeChatEnabledModels } from '../../lib/model-catalog.js';
import { EFFORT_LEVEL_ALIASES, EFFORT_LEVELS } from '../../lib/model-effort.js';

const execFileAsync = promisify(execFile);

/**
 * Where Google's Unix installer puts the binary (`$HOME/.local/bin/agy`); '' without HOME.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function defaultAntigravityInstallPath(env = process.env) {
  const home = String(env.HOME || '').trim();
  return home ? path.join(home, '.local', 'bin', 'agy') : '';
}

export function resolveAntigravityCli(env = process.env, settings = loadSettings()) {
  const configured = String(env.ANTIGRAVITY_BIN || settings.antigravityBin || '').trim();
  if (configured) return configured;
  // A service manager PATH often lacks ~/.local/bin: fall back to the installer location.
  if (!isAntigravityCliFound('agy', env)) {
    const installed = defaultAntigravityInstallPath(env);
    if (installed && isAntigravityCliFound(installed, env)) return installed;
  }
  return 'agy';
}

export function isAntigravityCliFound(bin = resolveAntigravityCli(), env = process.env) {
  const names = process.platform === 'win32' ? ['', '.exe', '.cmd'] : [''];
  const dirs = bin.includes('/') || bin.includes('\\') ? [''] : String(env.PATH || '').split(path.delimiter);
  return dirs.some((dir) => names.some((suffix) => {
    try {
      const file = dir ? path.join(dir, bin + suffix) : bin + suffix;
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  }));
}

/**
 * Normalize a token to a canonical effort level (`low`, `medium`, `high`, `xhigh`, `max`) or ''.
 *
 * @param {unknown} token
 * @returns {string}
 */
function canonicalAntigravityEffort(token) {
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

/**
 * Normalize `antigravityChatEnabledModels`, migrating legacy hyphenated effort slugs
 * without creating duplicates.
 *
 * @param {unknown} list
 * @returns {string[]}
 */
export function normalizeAntigravityEnabledModels(list) {
  const normalized = normalizeChatEnabledModels(list).map(normalizeAntigravityModelValue);
  return Array.from(new Set(normalized.filter(Boolean)));
}

/**
 * Convert a parsed `agy models` row into a catalog entry. Rows whose slug and label both
 * carry the same effort level become `base::effort=<level>` variants so pickers collapse
 * them into one model row with effort chips, signal bars and horizontal swipe navigation.
 *
 * @param {{ id: string, name: string }} row
 */
export function toAntigravityCatalogEntry(row) {
  const slug = String(row?.id || '').trim();
  const displayName = String(row?.name || '').trim();
  const slugMatch = /^(.+)-([a-z0-9]+)$/i.exec(slug);
  const labelMatch = /^(.+?)\s+\(([^()]+)\)$/.exec(displayName);
  const slugEffort = slugMatch ? canonicalAntigravityEffort(slugMatch[2]) : '';
  const labelEffort = labelMatch ? canonicalAntigravityEffort(labelMatch[2]) : '';
  if (slugMatch && labelMatch && slugEffort && slugEffort === labelEffort) {
    const baseId = slugMatch[1];
    const baseName = labelMatch[1].trim();
    const rawEffort = slugMatch[2].toLowerCase();
    const effortTag = rawEffort.toUpperCase();
    return {
      value: encodeModelValue(baseId, [{ id: 'effort', value: rawEffort }]),
      modelId: baseId,
      params: [{ id: 'effort', value: rawEffort }],
      variantLabel: effortTag,
      label: `${baseName} — ${effortTag}`,
      group: baseName,
      isDefault: slugEffort === 'medium',
    };
  }
  return {
    value: slug,
    modelId: slug,
    label: displayName,
    group: displayName.replace(/\s+\([^()]+\)$/, ''),
  };
}

export function fallbackCatalog(settings = loadSettings()) {
  return catalogEntriesFromModelIds(['default', ...normalizeAntigravityEnabledModels(settings.antigravityChatEnabledModels)]);
}

/** Parse the documented `agy models` slug/label table without inventing model ids. */
export function parseAntigravityModels(output) {
  // ANSI colour escapes are presentation only.
  // eslint-disable-next-line no-control-regex
  const clean = String(output).replace(/\x1b\[[0-9;]*m/g, '');
  return clean.split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^([a-z0-9]+(?:[._/-][a-z0-9]+)+)(?:\t+| {2,})(.+)$/i);
    return match ? [{ id: match[1], name: match[2].trim() }] : [];
  });
}

export async function listAntigravityModels({ run = execFileAsync } = {}) {
  const { stdout } = await run(resolveAntigravityCli(), ['models'], { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true });
  const models = parseAntigravityModels(stdout);
  const catalog = [{ value: 'default', label: 'Antigravity default', modelId: 'default' }, ...models.map(toAntigravityCatalogEntry)];
  const result = { models: catalog.map((row) => ({ id: row.value, name: row.label })), catalog, modelsSource: 'cli' };
  // Any successful CLI read (including an explicit refresh) feeds the cache the picker reads.
  if (run === execFileAsync) modelsCache = { value: result, at: Date.now(), cli: resolveAntigravityCli() };
  return result;
}

/** `agy models` takes ~1.5 s; the model picker opens far more often than the CLI's list changes. */
export const ANTIGRAVITY_MODELS_CACHE_TTL_MS = 10 * 60_000;
/** @type {{ value: Awaited<ReturnType<typeof listAntigravityModels>>, at: number, cli: string } | null} */
let modelsCache = null;
/** @type {Promise<Awaited<ReturnType<typeof listAntigravityModels>>> | null} */
let modelsInFlight = null;

/**
 * Model list for pickers: fresh cache as is; a stale one is returned at once and refreshed in the background;
 * without one the CLI read is awaited. Concurrent callers share one CLI run.
 * @param {{ list?: typeof listAntigravityModels, now?: () => number }} [deps]
 */
export async function getAntigravityModelsCached(deps = {}) {
  const list = deps.list || listAntigravityModels;
  const now = (deps.now || Date.now)();
  const revalidate = () => {
    if (!modelsInFlight) {
      const cli = resolveAntigravityCli();
      modelsInFlight = list()
        .then((value) => { modelsCache = { value, at: (deps.now || Date.now)(), cli }; return value; })
        .finally(() => { modelsInFlight = null; });
    }
    return modelsInFlight;
  };
  const cached = modelsCache && modelsCache.cli === resolveAntigravityCli() ? modelsCache : null;
  if (cached && now - cached.at < ANTIGRAVITY_MODELS_CACHE_TTL_MS) return cached.value;
  if (cached) {
    revalidate().catch(() => {});
    return cached.value;
  }
  return revalidate();
}

/** Test hook. */
export function resetAntigravityModelsCacheForTests(value = null) {
  modelsCache = value;
  modelsInFlight = null;
}
