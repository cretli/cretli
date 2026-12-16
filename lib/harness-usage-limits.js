/** Shared provider usage-limit state for harness model selection. */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { classifyDelegationFailure } from './delegation-failure-class.js';
import path from 'node:path';
import { resolveDataPath } from './runtime-paths.js';
import { writeJsonAtomic, writeTextAtomic } from './persist/atomic-write.js';
import { decodeModelValue } from './model-catalog.js';
import { isToolNotFoundMessage } from './notices.js';
import { createViolationEpisodeRegistry } from './self-check/violation-episodes.js';
import { PLAN_WINDOW_TYPES, normalizeWindowType } from './model-pick-plan-window.js';
import { appendHarnessPlanLimitHistory } from './usage/plan-limit-history.ts';
import {
  STARTUP_FAILURE_LOCKOUT_CODE,
  isStartupFailureLockoutCode,
  isStartupFailureLockoutRow,
  resolveStartupFailureEscalationWindowMs,
  resolveStartupFailureLockoutDurationMs,
} from './delegation-startup-lockout-policy.js';
import {
  filterHarnessUsageLimitsForWorkspace,
  resolveStartupLockoutWorkspaceKey,
  startupLockoutAppliesToWorkspace,
} from './startup-lockout-workspace.js';
import {
  filterLockoutRowsForProfiles,
  lockoutAppliesToScope,
  lockoutScopeFields,
  normalizeProfileScope,
} from './usage/profile-scope.js';

const FILE = resolveDataPath('harness-usage-limits.json');
const HISTORY_FILE = resolveDataPath('usage', 'limits.jsonl');
const DEFAULT_TTL_MS = 60 * 60 * 1000;
/** Keep missed reset notices for one day after a server interruption. */
const RECOVERY_NOTICE_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Account-wide billing failure (no credit): retry much later than a rate limit. */
const BALANCE_TTL_MS = 6 * 60 * 60 * 1000;
/** Provider no longer serves this model id: a retry within the day fails the same way. */
const MODEL_UNAVAILABLE_TTL_MS = 24 * 60 * 60 * 1000;
/** A provider error faster than this, with no output, is a "fast failure". */
export const FAST_FAIL_MAX_DURATION_MS = 15 * 1000;
/** Two matching fast failures inside this window lock the model. */
export const FAST_FAIL_WINDOW_MS = 60 * 60 * 1000;
/** Deliberately shorter than MODEL_UNAVAILABLE_TTL_MS: the evidence is weaker. */
export const REPEATED_FAST_FAIL_TTL_MS = 2 * 60 * 60 * 1000;
export const REPEATED_FAST_FAIL_CODE = 'repeated_fast_fail';
export const REPEATED_FAST_FAIL_EPISODE_TYPE = 'repeated-fast-fail';
/** Retention bounds for the append-only lockout history. */
const HISTORY_MAX_ROWS = 5000;
const HISTORY_MAX_AGE_MS = 92 * 24 * 60 * 60 * 1000;
const HISTORY_DEDUPE_WINDOW_MS = 60 * 1000;
/** Trim every N appends even when the file is still small. */
const HISTORY_TRIM_EVERY = 100;
const HISTORY_MAX_BYTES = 1024 * 1024;
const UNCLASSIFIED_MAX_ROWS = 200;
const UNCLASSIFIED_MAX_AGE_MS = 92 * 24 * 60 * 60 * 1000;

/** Parsed history rows keyed by absolute path, invalidated by mtime/size. */
const historyCache = new Map();
const MAX_CACHED_HISTORY_FILES = 8;
/** Appends since the last retention pass, keyed by absolute history path. */
const historyAppendCounts = new Map();

/**
 * Store id of an account/model lockout. A profile-scoped row gets its own id so
 * two profiles never overwrite each other's lockout; an unscoped (legacy) row
 * keeps the historical `harness:model` id.
 */
const key = (harness, model, profileId = '') => {
  const base = `${String(harness || '').trim().toLowerCase()}:${String(model || '').trim().toLowerCase() || '*'}`;
  const profile = String(profileId || '').trim();
  return profile ? `${base}|p:${profile}` : base;
};
const baseModel = (model) => decodeModelValue(String(model || '').trim()).modelId.toLowerCase();

/**
 * @param {string} workspaceKey
 * @param {string} harness
 * @param {string} model
 * @returns {string}
 */
function startupLimitStoreId(workspaceKey, harness, model) {
  const ws = String(workspaceKey || '').trim();
  const h = String(harness || '').trim().toLowerCase();
  const m = baseModel(model);
  return ws ? `startup:${ws}:${h}:${m}` : `startup:legacy:${h}:${m}`;
}

/**
 * @param {Record<string, any>} row
 * @returns {string}
 */
function limitRowStoreId(row) {
  if (isStartupFailureLockoutRow(row) || row.workspaceKey) {
    return startupLimitStoreId(String(row.workspaceKey || ''), row.harness, row.model);
  }
  return key(row.harness, row.model, row.credentialProfileId);
}

/**
 * Lockout stores keyed by resolved limits file. Production uses the single
 * default root; a `dataDir` override gets its own store, so tests and alternate
 * data roots never share in-memory lockout state with the default root.
 *
 * @type {Map<string, { loaded: boolean, limits: Map<string, Record<string, any>> }>}
 */
const stores = new Map();

/**
 * @param {unknown} dataDir
 * @returns {string}
 */
function resolveLimitsFile(dataDir) {
  const override = String(dataDir || '').trim();
  return override ? path.join(override, 'harness-usage-limits.json') : FILE;
}

/**
 * @param {unknown} dataDir
 * @returns {{ file: string, limits: Map<string, Record<string, any>> }}
 */
function getStore(dataDir) {
  const file = resolveLimitsFile(dataDir);
  let store = stores.get(file);
  if (!store) {
    store = { loaded: false, limits: new Map() };
    stores.set(file, store);
  }
  if (!store.loaded) {
    store.loaded = true;
    try {
      const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row?.harness && new Date(row.resetAt).getTime() > Date.now() - RECOVERY_NOTICE_RETENTION_MS) {
          store.limits.set(limitRowStoreId(row), row);
        }
      }
    } catch { /* optional cache */ }
  }
  return { file, limits: store.limits };
}

/**
 * @param {string} file
 * @param {Map<string, Record<string, any>>} limitsMap
 * @returns {void}
 */
function save(file, limitsMap) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, [...limitsMap.values()]);
  } catch (error) {
    console.warn('[harness-usage-limits] persist failed:', error?.message || error);
  }
}

/**
 * @param {unknown} value
 * @returns {string} trimmed short code (max 64 chars), or ''
 */
function shortCode(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  return text.replace(/\s+/g, ' ').slice(0, 64);
}

/** Plan windows a provider reports per account, not per model. */
/** @type {Set<string>} */
const ACCOUNT_WIDE_PLAN_WINDOWS = new Set([
  PLAN_WINDOW_TYPES.FIVE_HOUR,
  PLAN_WINDOW_TYPES.SEVEN_DAY,
]);

/**
 * Whether a plan-window `rateLimitType` is shared by every model of the harness.
 * A bare `five_hour` / `seven_day` carries no model bucket (and is not a Claude
 * family window such as `seven_day_opus`), so a rejection of it blocks the whole
 * harness. An unknown or model-scoped type stays model-scoped.
 *
 * @param {unknown} rateLimitType
 * @returns {boolean}
 */
function isAccountWidePlanWindow(rateLimitType) {
  const { limitId, type } = normalizeWindowType(shortCode(rateLimitType));
  return !limitId && ACCOUNT_WIDE_PLAN_WINDOWS.has(type);
}

/**
 * Harnesses whose provider plan window is shared by the whole account rather
 * than a single model. A usage-limit lockout for such a harness must be
 * harness-wide (`model: ''`); this is independent of the balance
 * classification, which is about credit wording, not window scope.
 */
// Antigravity reports an "Individual quota" for the account: every model it
// serves (Gemini, Claude, GPT-OSS) is refused until the reset.
const ACCOUNT_WIDE_USAGE_LIMIT_HARNESSES = new Set(['codex', 'antigravity']);

/**
 * @param {unknown} harness
 * @returns {boolean}
 */
export function isAccountWideUsageLimitHarness(harness) {
  return ACCOUNT_WIDE_USAGE_LIMIT_HARNESSES.has(String(harness || '').trim().toLowerCase());
}

/**
 * Accepts epoch seconds, epoch milliseconds, or an ISO-ish string.
 *
 * @param {unknown} value
 * @returns {string} ISO timestamp or ''
 */
function normalizeResetAt(value) {
  if (value == null || value === '') return '';
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    const ms = numeric < 1e12 ? numeric * 1000 : numeric;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }
  const parsed = new Date(String(value).replace(' ', 'T')).getTime();
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

/**
 * Provider says the account is out of credit (DeepSeek "Insufficient Balance",
 * OpenAI/OpenRouter "insufficient_quota" / 402). Account-wide, not per model.
 *
 * @param {unknown} message
 * @returns {boolean}
 */
export function isInsufficientBalanceMessage(message) {
  const text = String(message || '').toLowerCase();
  return /insufficient[\s_-]+(?:balance|funds|credits?|quota)|payment\s+required|out\s+of\s+credits?|credit\s+balance\s+is\s+too\s+low|billing\s+(?:hard\s+)?limit|exceeded\s+your\s+current\s+quota|insufficient_quota|requires\s+more\s+credits|can\s+only\s+afford|arrearage|overdue[\s-]+payment|account\s+(?:is\s+)?(?:suspended|in\s+arrears)|low\s+balance|no\s+credits?\s+(?:left|remaining)|add\s+(?:more\s+)?credits?|top\s+up/.test(text)
    || /(?:status|http|code|error)\D{0,6}402\b/.test(text);
}

/**
 * Provider rejects the model id itself (CodeBuddy `400 model [x] service info
 * not found`, OpenAI-style `model_not_found`) or the account's plan does not
 * include it. Not a quota problem: the same
 * id keeps failing until the account or catalog changes, so the picker must
 * stop choosing it instead of burning one run per attempt.
 *
 * @param {unknown} message
 * @returns {boolean}
 */
export function isModelUnavailableMessage(message) {
  const text = String(message || '').toLowerCase();
  // Quota and balance wording wins: those errors have their own lockout scope.
  if (isUsageLimitMessage(text)) return false;
  // Every pattern names the model: a bare "service info not found" can come
  // from a local tool or MCP server and must not lock a working model.
  return /\bmodel\s+\[[^\]]+\]\s+service\s+info\s+not\s+found|\bmodel_not_found\b|\bmodel\s+\[[^\]]+\]\s+(?:is\s+)?not\s+(?:found|supported|available)/.test(text)
    // Plan does not cover the id (Z.ai coding plan, Codex with a ChatGPT account).
    || /subscription\s+plan\s+does\s+not\s+(?:yet\s+)?include\s+access\s+to|\bmodel\s+is\s+not\s+supported\s+when\s+using/.test(text)
    // Codex: "The selected model may not be available on this ChatGPT account."
    || /\bselected\s+model\s+(?:may\s+)?not\s+(?:be\s+)?available\b/.test(text);
}

/**
 * A message whose only limit signal is an HTTP 429 status number.
 *
 * @param {unknown} message
 * @returns {boolean}
 */
function isBareHttp429Message(message) {
  const text = String(message || '').toLowerCase();
  if (isInsufficientBalanceMessage(text)) return false;
  if (!/\b429\b/.test(text)) return false;
  return !/usage\s+limit|session\s+limit|quota\s+(?:has\s+been\s+)?exhausted|rate\s+limit|too many requests|resource[_ ]exhausted/.test(text);
}

export function isUsageLimitMessage(message) {
  const text = String(message || '').toLowerCase();
  if (isInsufficientBalanceMessage(text)) return true;
  // Antigravity: "Individual quota reached. Please upgrade your subscription…".
  return /usage\s+limit|session\s+limit|quota\s+(?:has\s+been\s+)?exhausted|\bquota\s+reached\b|rate\s+limit|too many requests|resource[_ ]exhausted/.test(text)
    || /\b429\b/.test(text);
}

/** Longest relative reset a provider message may state (Antigravity reports up to a week). */
const MAX_RELATIVE_RESET_MS = 31 * 24 * 60 * 60 * 1000;
const RELATIVE_RESET_UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/**
 * Reads a compact relative reset such as Antigravity's `Resets in 166h45m41s`
 * (also `2d 3h`, `45m`). Only unit-suffixed numbers after "reset(s) in" count,
 * so prose like "try again in a few minutes" is never turned into a window.
 *
 * @param {string} text
 * @param {number} now
 * @returns {string} ISO timestamp or ''
 */
function parseRelativeResetAt(text, now) {
  const match = text.match(/\bresets?\s+in\s+(\d+\s*[dhms](?:\s*\d+\s*[dhms])*)(?![a-z])/i);
  if (!match) return '';
  let ms = 0;
  for (const [, value, unit] of match[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    ms += Number(value) * RELATIVE_RESET_UNIT_MS[/** @type {'d'|'h'|'m'|'s'} */ (unit.toLowerCase())];
  }
  if (!(ms > 0) || ms > MAX_RELATIVE_RESET_MS) return '';
  return new Date(now + ms).toISOString();
}

function zonedParts(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(timestamp));
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function localClockToTimestamp(year, month, day, hour, minute, timeZone) {
  if (!timeZone) {
    const date = new Date(year, month - 1, day, hour, minute, 0, 0);
    return date.getTime();
  }
  // Iteratively correct UTC until its rendered wall clock matches the target.
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 3; i += 1) {
    const p = zonedParts(guess, timeZone);
    const rendered = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute));
    const wanted = Date.UTC(year, month - 1, day, hour, minute);
    guess += wanted - rendered;
  }
  return guess;
}

/**
 * Extracts a reset timestamp that the provider actually stated. Returns '' when
 * the message carries no parseable future date; it never invents a window.
 *
 * @param {unknown} message
 * @returns {string} ISO timestamp or ''
 */
function parseResetAt(message) {
  const text = String(message || '');
  const absolute = text.match(/(?:reset|resets|reset at|reset on)\s*(?:at|on)?\s*([0-9]{4}-[0-9]{2}-[0-9]{2}(?:[ T][0-9]{2}:[0-9]{2}(?::[0-9]{2})?(?:\s*(?:UTC|Z))?)?)/i);
  const now = Date.now();
  if (absolute) {
    const timestamp = new Date(absolute[1].replace(' ', 'T')).getTime();
    if (Number.isFinite(timestamp) && timestamp > now) return new Date(timestamp).toISOString();
  }

  const relative = parseRelativeResetAt(text, now);
  if (relative) return relative;

  // Qwen token-plan errors state the reset as `MM-DD HH:mm:ss UTC` without a year.
  const qwenReset = text.match(/\breset(?:s)?\s+(?:at\s+)?(\d{2})-(\d{2})\s+(\d{2}):(\d{2})(?::(\d{2}))?\s+UTC\b/i);
  if (qwenReset) {
    const [, monthText, dayText, hourText, minuteText, secondText = '0'] = qwenReset;
    const currentYear = new Date(now).getUTCFullYear();
    const createTimestamp = (year) => Date.UTC(year, Number(monthText) - 1, Number(dayText), Number(hourText), Number(minuteText), Number(secondText));
    let timestamp = createTimestamp(currentYear);
    if (new Date(timestamp).getUTCMonth() !== Number(monthText) - 1
      || new Date(timestamp).getUTCDate() !== Number(dayText)
      || timestamp <= now) timestamp = createTimestamp(currentYear + 1);
    if (Number.isFinite(timestamp) && timestamp > now) return new Date(timestamp).toISOString();
  }

  // Providers such as Claude say "resets 8pm (Europe/Warsaw)" and OpenAI/Codex
  // says "try again at 1:01 PM". Preserve a stated zone; otherwise infer
  // today/next day from the local date. A clock shape (minutes or am/pm) is
  // required so a bare duration like "try again in 20 minutes" is never read as
  // a wall clock.
  const clock = text.match(/\b(?:reset(?:s)?|try\s+again|retry|available\s+again)\s+(?:at\s+|after\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i);
  if (clock && (clock[2] != null || clock[3])) {
    const hourText = Number(clock[1]);
    const minute = Number(clock[2] || 0);
    const meridiem = String(clock[3] || '').toLowerCase();
    const timeZone = String(clock[4] || '').trim() || undefined;
    let hour = hourText;
    if (meridiem) hour = (hourText % 12) + (meridiem === 'pm' ? 12 : 0);
    if (hour >= 0 && hour <= 23 && minute <= 59) {
      try {
        const dateParts = timeZone ? zonedParts(now, timeZone) : {
          year: String(new Date(now).getFullYear()),
          month: String(new Date(now).getMonth() + 1).padStart(2, '0'),
          day: String(new Date(now).getDate()).padStart(2, '0'),
        };
        let year = Number(dateParts.year);
        let month = Number(dateParts.month);
        let day = Number(dateParts.day);
        let timestamp = localClockToTimestamp(year, month, day, hour, minute, timeZone);
        if (timestamp <= now) {
          const next = new Date(Date.UTC(year, month - 1, day + 1));
          year = next.getUTCFullYear(); month = next.getUTCMonth() + 1; day = next.getUTCDate();
          timestamp = localClockToTimestamp(year, month, day, hour, minute, timeZone);
        }
        if (Number.isFinite(timestamp) && timestamp > now) return new Date(timestamp).toISOString();
      } catch { /* invalid provider timezone; fall through to the caller fallback */ }
    }
  }
  return '';
}

/**
 * Picks, from ordered candidate error texts, the one whose reset clock the
 * shared parser can actually read. A single run can surface the same
 * usage-limit condition more than once — a generic harness message without a
 * time plus the provider prose with `resets 1:50am (Europe/Warsaw)` — and the
 * clock-bearing variant must win so the lockout uses the provider's window
 * instead of the conservative TTL fallback. Falls back to the first candidate
 * when none states a parseable reset, keeping the clock-less behaviour.
 *
 * @param {unknown} candidates
 * @returns {string}
 */
export function selectUsageLimitMessage(candidates) {
  const list = (Array.isArray(candidates) ? candidates : [candidates])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
  if (!list.length) return '';
  return list.find((text) => parseResetAt(text)) || list[0];
}

/**
 * @param {unknown} primary
 * @param {unknown} extra
 * @returns {string[]} non-empty candidates, primary first, de-duplicated
 */
function collectUsageLimitMessages(primary, extra) {
  const list = [];
  const push = (value) => {
    const text = String(value ?? '').trim();
    if (text && !list.includes(text)) list.push(text);
  };
  push(primary);
  if (Array.isArray(extra)) for (const value of extra) push(value);
  return list;
}

/**
 * Lockout-store reset window: an authentic provider date when the message has
 * one, otherwise the conservative TTL fallback. Only the lockout store may
 * consume the fallback; the plan-limit history must not (see
 * `noteHarnessUsageLimit`).
 *
 * @param {unknown} message
 * @returns {string} ISO timestamp
 */
function readResetAt(message) {
  return parseResetAt(message) || new Date(Date.now() + DEFAULT_TTL_MS).toISOString();
}

/**
 * @param {unknown} dataDir
 * @returns {string}
 */
function resolveHistoryFile(dataDir) {
  const override = String(dataDir || '').trim();
  return override ? path.join(override, 'usage', 'limits.jsonl') : HISTORY_FILE;
}

/**
 * @param {string} file
 * @returns {Record<string, any>[]}
 */
function readHistoryRows(file) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    historyCache.delete(file);
    return [];
  }
  const cached = historyCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.rows;
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // Skip a corrupt line rather than failing the whole history.
    }
  }
  if (historyCache.size >= MAX_CACHED_HISTORY_FILES) {
    const oldest = historyCache.keys().next().value;
    if (oldest) historyCache.delete(oldest);
  }
  historyCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, rows });
  return rows;
}

/**
 * True when `candidate` repeats an incident already in history: the same
 * harness+model already has an active lockout for the same resetAt, or a fully
 * identical row was written within the last 60 s.
 *
 * @param {Record<string, any>[]} rows
 * @param {Record<string, any>} candidate
 * @param {number} now
 * @returns {boolean}
 */
function isDuplicateHistoryRow(rows, candidate, now) {
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (String(row.harness || '').toLowerCase() !== candidate.harness) continue;
    if (String(row.model || '').toLowerCase() !== candidate.model) continue;
    if (String(row.resetAt || '') !== candidate.resetAt) continue;
    // The same incident on two profiles is two incidents: keep both rows.
    if (String(row.credentialProfileId || '') !== String(candidate.credentialProfileId || '')) continue;
    if (['accountId', 'credentialProfileGeneration', 'authMethod'].some((field) => String(row[field] || '') !== String(candidate[field] || ''))) continue;
    const resetTs = new Date(candidate.resetAt).getTime();
    if (Number.isFinite(resetTs) && resetTs > now) return true;
    const ts = Date.parse(String(row.ts || ''));
    if (!Number.isFinite(ts)) continue;
    const age = now - ts;
    if (
      age >= 0
      && age <= HISTORY_DEDUPE_WINDOW_MS
      && String(row.source || '') === candidate.source
      && String(row.code || '') === candidate.code
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Rewrites the history atomically, keeping the retention window: rows from the
 * last 92 days, capped at the newest `HISTORY_MAX_ROWS`.
 *
 * @param {string} file
 * @returns {void}
 */
function trimHistory(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const cutoff = Date.now() - HISTORY_MAX_AGE_MS;
  const kept = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    const ts = Date.parse(String(parsed.ts || ''));
    if (Number.isFinite(ts) && ts < cutoff) continue;
    kept.push(parsed);
  }
  const limited = kept.length > HISTORY_MAX_ROWS ? kept.slice(kept.length - HISTORY_MAX_ROWS) : kept;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(
      tmp,
      limited.length ? `${limited.map((row) => JSON.stringify(row)).join('\n')}\n` : '',
      'utf8',
    );
    fs.renameSync(tmp, file);
    historyAppendCounts.set(file, 0);
    historyCache.delete(file);
  } catch (error) {
    console.warn('[harness-usage-limits] history trim failed:', error?.message || error);
  }
}

/**
 * Schedules a retention pass: every `HISTORY_TRIM_EVERY` appends, or as soon as
 * the file grows past `HISTORY_MAX_BYTES`.
 *
 * @param {string} file
 * @returns {void}
 */
function maybeTrimHistory(file) {
  const appends = (historyAppendCounts.get(file) || 0) + 1;
  historyAppendCounts.set(file, appends);
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch {
    size = 0;
  }
  if (size <= HISTORY_MAX_BYTES && appends < HISTORY_TRIM_EVERY) return;
  trimHistory(file);
}

/**
 * Appends one lockout row. Never carries the raw error text: only a short code.
 * Repeats of the same active incident are dropped, and the file is trimmed on a
 * size/count schedule so it cannot grow without bound.
 *
 * @param {Record<string, any>} row
 * @param {unknown} dataDir
 * @returns {void}
 */
function appendLimitHistory(row, dataDir) {
  try {
    const file = resolveHistoryFile(dataDir);
    const rows = readHistoryRows(file);
    if (isDuplicateHistoryRow(rows, row, Date.now())) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    historyCache.delete(file);
    maybeTrimHistory(file);
  } catch (error) {
    console.warn('[harness-usage-limits] history append failed:', error?.message || error);
  }
}

/**
 * @param {unknown} value
 * @param {boolean} end
 * @returns {string}
 */
function normalizeHistoryBound(value, end) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return end ? `${raw}T23:59:59.999Z` : `${raw}T00:00:00.000Z`;
  return raw;
}

/**
 * Reads the append-only lockout history (`data/usage/limits.jsonl`).
 *
 * @param {{ from?: string, to?: string, harness?: string, limit?: number, dataDir?: string }} [query]
 * @returns {Record<string, any>[]}
 */
export function readHarnessUsageLimitHistory(query = {}) {
  const rows = readHistoryRows(resolveHistoryFile(query.dataDir));
  const harness = String(query.harness || '').trim().toLowerCase();
  const from = normalizeHistoryBound(query.from, false);
  const to = normalizeHistoryBound(query.to, true);
  const requestedLimit = Number.parseInt(String(query.limit ?? ''), 10);
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 0;
  let filtered = rows.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    if (harness && String(row.harness || '').toLowerCase() !== harness) return false;
    const ts = String(row.ts || '');
    if (from && ts < from) return false;
    if (to && ts > to) return false;
    return true;
  });
  filtered.sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
  if (limit > 0 && filtered.length > limit) filtered = filtered.slice(filtered.length - limit);
  return filtered;
}

/**
 * Records a lockout. `source: 'rate-limit-event'` accepts structured SDK data
 * (explicit `resetAt`, `status`); the default `error-text` path keeps the
 * original message-regex behaviour.
 *
 * @param {Record<string, any>} [input]
 * @returns {boolean}
 */
export function noteHarnessUsageLimit(input = {}) {
  const harness = String(input.harness || '').trim().toLowerCase();
  const message = String(input.message || '').trim();
  // One run can report the same condition as several texts (a generic harness
  // error plus the provider prose). Classify against all of them so the
  // clock-bearing variant is never shadowed by the clock-less one.
  const messages = collectUsageLimitMessages(message, input.messages);
  const balance = messages.some((text) => isInsufficientBalanceMessage(text));
  const source = input.source === 'rate-limit-event' ? 'rate-limit-event' : 'error-text';
  const rateLimitType = shortCode(input.rateLimitType);
  // A rejected plan window without a model bucket (`five_hour`, `seven_day`) is
  // shared by every model of the harness: scoping the lockout to the model the
  // SDK happened to name leaves its siblings selectable while the provider
  // rejects them all. Family windows (`seven_day_opus` / `seven_day_sonnet`) and
  // model buckets keep their scope.
  const wholeHarnessWindow = source === 'rate-limit-event' && isAccountWidePlanWindow(rateLimitType);
  // No credit blocks the whole account, so lock the harness, not one model.
  const model = balance || wholeHarnessWindow ? '' : String(input.model || '').trim();
  const status = String(input.status || '').trim().toLowerCase();
  if (!harness) return false;
  // A rejected model id is scoped to that id only; without one there is nothing
  // safe to lock (an empty model would lock the whole harness). The primary
  // message drives this classification, exactly as before.
  const authMode = String(input.authMode || '').trim().toLowerCase();
  if (harness === 'claude' && authMode && authMode !== 'subscription' && source === 'rate-limit-event') {
    return false;
  }
  const unavailable = source === 'error-text' && isModelUnavailableMessage(message);
  if (unavailable) {
    if (!model) return false;
    const detectedAt = new Date().toISOString();
    const resetAt = new Date(Date.now() + MODEL_UNAVAILABLE_TTL_MS).toISOString();
    const store = getStore(input.dataDir);
    // Scope comes from the run's frozen profile snapshot, never from current defaults.
    const unavailableScope = lockoutScopeFields(input);
    store.limits.set(key(harness, model, unavailableScope.credentialProfileId), {
      harness, model, message: message.slice(0, 1000),
      resetAt, detectedAt, source, code: 'model_unavailable',
      failureClass: 'model_unavailable', scope: 'model', expiresAt: resetAt,
      ...unavailableScope,
    });
    save(store.file, store.limits);
    appendLimitHistory({
      ts: detectedAt, harness, model: baseModel(model), resetAt, source, code: 'model_unavailable', ...unavailableScope,
    }, input.dataDir);
    return true;
  }
  // A Codex plan window is account-wide: a usage-limit lockout blocks every
  // model of the harness even though the credit wording that would otherwise
  // force `model: ''` is absent. Kept separate from the balance classification.
  // By this point the branch is always a usage-limit lockout (an error-text
  // message or a rejected plan window), so the harness set alone decides.
  const lockoutModel = isAccountWideUsageLimitHarness(harness) ? '' : model;
  if (harness === 'claude' && authMode && authMode !== 'subscription' && source === 'error-text') {
    if (!balance && messages.some((text) => isUsageLimitMessage(text))) return false;
  }
  if (source === 'rate-limit-event') {
    // Only a rejected window locks a model out; warnings must stay advisory.
    if (status !== 'rejected') return false;
    // The overage lane is a different meter from the plan window.
    if (rateLimitType === 'overage') return false;
  } else if (!messages.some((text) => isUsageLimitMessage(text))) {
    return false;
  } else if (harness === 'claude' && !balance && messages.every((text) => isBareHttp429Message(text))) {
    // A bare HTTP 429 carries no plan statement: not a plan lockout.
    return false;
  }
  // An authentic reset window is either an explicit `input.resetAt` that is
  // still in the future or a date actually parsed from one of the message
  // candidates. Only that value may reach the plan-limit history; the lockout
  // store additionally accepts the conservative TTL fallback via `readResetAt`.
  const resetMessage = selectUsageLimitMessage(messages);
  const explicitResetAt = normalizeResetAt(input.resetAt);
  const authenticResetAt = explicitResetAt && new Date(explicitResetAt).getTime() > Date.now()
    ? explicitResetAt
    : parseResetAt(resetMessage);
  const resetAt = authenticResetAt
    || (balance ? new Date(Date.now() + BALANCE_TTL_MS).toISOString() : readResetAt(resetMessage));
  // Where the reset came from: the provider (structured field or stated in the
  // message) or Cretli's technical TTL, which is never a confirmed reset.
  const resetSource = explicitResetAt && explicitResetAt === authenticResetAt ? 'provider'
    : authenticResetAt ? 'provider-message' : 'fallback-ttl';
  const provenance = {
    resetSource,
    ...(rateLimitType ? { rateLimitType } : {}),
    ...(authMode ? { authMode } : {}),
  };
  const code = shortCode(input.code) || (balance ? 'insufficient_balance' : source === 'rate-limit-event' ? 'rate_limit_rejected' : 'usage_limit');
  const detectedAt = new Date().toISOString();
  const store = getStore(input.dataDir);
  // Associate lockouts with the frozen profile and its confirmed billing
  // account id (never credential material). A run without a profile snapshot
  // writes an unscoped legacy row, which stays conservative for every profile.
  const scopeFields = lockoutScopeFields(input);
  store.limits.set(key(harness, lockoutModel, scopeFields.credentialProfileId), {
    harness, model: lockoutModel, message: message.slice(0, 1000),
    resetAt, detectedAt, source, code, ...provenance,
    ...scopeFields,
  });
  save(store.file, store.limits);
  appendLimitHistory({
    ts: detectedAt,
    harness,
    model: baseModel(lockoutModel),
    resetAt,
    source,
    code,
    ...provenance,
    ...scopeFields,
  }, input.dataDir);
  // The error-text path is source (b) of the plan-limit history: a rejected
  // reading with a parseable reset window but no fabricated utilization. A
  // `rate-limit-event` lockout is the same structured signal already recorded by
  // noteHarnessPlanLimit, so it is skipped here to avoid a double write. The
  // TTL fallback stays out of this row: a message without a stated date is
  // written without `resetsAt` rather than with an invented one.
  // Claude API-key/provider sessions have no plan window to record.
  const noPlan = harness === 'claude' && authMode && authMode !== 'subscription';
  if (source === 'error-text' && !noPlan) {
    appendHarnessPlanLimitHistory({
      harness,
      model: lockoutModel,
      status: 'rejected',
      ...(authenticResetAt ? { resetsAt: authenticResetAt } : {}),
      observedAt: detectedAt,
      dataDir: input.dataDir,
    });
  }
  return true;
}

const FAST_FAIL_AUTH_RE = /\b401\b|unauthori[sz]ed|cursor_auth_error|qwen_auth|\bauth(?:entication|orization)?[ _-]?(?:error|failed|required)\b/i;
const FAST_FAIL_CANCEL_RE = /cancel|plan_guard_cancelled|final[_ -]?report|abort/i;
const FAST_FAIL_LOCAL_RE = /\bENOENT\b|command not found|not installed|spawn\b.*\bfailed|permission denied|\bEACCES\b/i;

/**
 * Classifies a run-end snapshot as a fast provider failure. Returns the evidence
 * variant, or a reason why the snapshot must never count (observable only).
 *
 * @param {Record<string, any>} snapshot
 * @returns {{ ok: true, variant: 'zero_output_tokens' | 'adapter_confirmed_rejection' } | { ok: false, reason: string }}
 */
export function classifyFastProviderFailure(snapshot) {
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const message = String(s.errorMessage || '').trim();
  const code = String(s.errorCode || '').trim();
  /** @param {string} reason @returns {{ ok: false, reason: string }} */
  const no = (reason) => ({ ok: false, reason });
  if (s.status !== 'error') return no('not_error');
  if (String(s.errorSource || '') !== 'provider') return no('not_provider_origin');
  if (FAST_FAIL_CANCEL_RE.test(code) || FAST_FAIL_CANCEL_RE.test(message)) return no('cancelled');
  if (FAST_FAIL_AUTH_RE.test(code) || FAST_FAIL_AUTH_RE.test(message)) return no('auth');
  if (isToolNotFoundMessage(message) || /tool_not_found/i.test(code)) return no('tool_not_found');
  if (FAST_FAIL_LOCAL_RE.test(message)) return no('local_error');
  if (!message) return no('no_message');
  if (isUsageLimitMessage(message) || isInsufficientBalanceMessage(message) || isModelUnavailableMessage(message)) {
    return no('already_classified');
  }
  if (!String(s.harness || '').trim() || !String(s.model || '').trim()) return no('missing_model');
  if (s.durationKnown !== true || !Number.isFinite(s.durationMs)) return no('duration_unknown');
  if (s.durationMs >= FAST_FAIL_MAX_DURATION_MS) return no('not_fast');
  if (s.outputSeen !== false) return no('output_seen');
  if (s.usageKnown === true) {
    return s.outputTokens === 0 ? { ok: true, variant: 'zero_output_tokens' } : no('output_tokens_nonzero');
  }
  if (s.explicitProviderRejectionEvidence === true && s.errorStage === 'before_generation') {
    return { ok: true, variant: 'adapter_confirmed_rejection' };
  }
  return no('no_rejection_proof');
}

/**
 * Feeds one run-end snapshot into the repeated-fast-failure rule. The second
 * qualifying failure with the same signature for the same harness + base model
 * inside the window writes a `repeated_fast_fail` model lockout through the
 * shared store (so `model_pick` and the Watcher orchestrator pick it up) and
 * opens one notification episode.
 *
 * @param {Record<string, any>} snapshot run-end snapshot
 * @param {{ dataDir?: unknown, now?: () => number, publish?: (item: Record<string, unknown>) => Promise<unknown> }} [options]
 * @returns {Promise<{ counted: boolean, locked: boolean, variant?: string, reason?: string, notified?: boolean }>}
 */
export async function noteFastProviderFailure(snapshot, options = {}) {
  const verdict = classifyFastProviderFailure(snapshot);
  if (verdict.ok === false) return { counted: false, locked: false, reason: verdict.reason };
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  const harness = String(snapshot.harness).trim().toLowerCase();
  const model = baseModel(snapshot.model);
  const signature = normalizeFailureSignature(snapshot.errorMessage);
  if (!signature) return { counted: false, locked: false, reason: 'no_signature' };
  const override = String(options.dataDir || '').trim();
  const usageDir = override ? path.join(override, 'usage') : resolveDataPath('usage');
  const obsFile = path.join(usageDir, 'fast-fail-observations.json');
  let rows = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(obsFile, 'utf8'));
    if (Array.isArray(parsed)) rows = parsed;
  } catch { /* first observation */ }
  const sigKey = [harness, model, signature].join('\u0001');
  const runId = String(snapshot.runId || '').trim();
  rows = rows.filter((r) => r && now - Number(r.at) < FAST_FAIL_WINDOW_MS);
  if (runId && rows.some((r) => r.sigKey === sigKey && r.runId === runId)) {
    return { counted: false, locked: false, reason: 'duplicate_run', variant: verdict.variant };
  }
  rows.push({ sigKey, at: now, runId, variant: verdict.variant });
  rows = rows.slice(-200);
  try {
    fs.mkdirSync(usageDir, { recursive: true });
    writeJsonAtomic(obsFile, rows);
  } catch (error) {
    console.warn('[harness-usage-limits] fast-fail persist failed:', error?.message || error);
  }
  const matching = rows.filter((r) => r.sigKey === sigKey);
  if (matching.length < 2) return { counted: true, locked: false, variant: verdict.variant };

  const resetAt = new Date(now + REPEATED_FAST_FAIL_TTL_MS).toISOString();
  const store = getStore(options.dataDir);
  const id = key(harness, model);
  const existing = store.limits.get(id);
  // Never shorten a longer-lived lockout (e.g. model_unavailable) already in place.
  if (!existing || Date.parse(existing.resetAt) < Date.parse(resetAt) || existing.code === REPEATED_FAST_FAIL_CODE) {
    store.limits.set(id, {
      harness, model, message: redactFailureText(snapshot.errorMessage).slice(0, 1000),
      resetAt, detectedAt: new Date(now).toISOString(), source: 'fast-fail',
      code: REPEATED_FAST_FAIL_CODE, failureClass: REPEATED_FAST_FAIL_CODE, scope: 'model', expiresAt: resetAt,
      evidence: [...new Set(matching.map((r) => r.variant))],
    });
    save(store.file, store.limits);
    appendLimitHistory({
      ts: new Date(now).toISOString(), harness, model, resetAt, source: 'fast-fail', code: REPEATED_FAST_FAIL_CODE,
    }, options.dataDir);
  }
  const registry = createViolationEpisodeRegistry({
    dataDir: path.join(usageDir, 'fast-fail-episodes'),
    now: () => now,
    ...(options.publish ? { publish: options.publish } : {}),
  });
  const scope = createHash('sha256').update(sigKey).digest('hex').slice(0, 16);
  const events = await registry.report([{
    type: REPEATED_FAST_FAIL_EPISODE_TYPE, scope, status: 'violated',
    message: `${harness} / ${model} locked after repeated fast provider failures`,
  }]);
  const notified = events.some((e) => e.event === 'opened' || e.event === 'reopened');
  return { counted: true, locked: true, variant: verdict.variant, notified };
}

/**
 * @param {unknown} context
 * @returns {{ chatId?: string, workspaceFolder?: string } | null}
 */
function sanitizeRunContext(context) {
  if (!context || typeof context !== 'object') return null;
  const chatId = String(/** @type {any} */ (context).chatId ?? '').trim();
  const workspaceFolder = String(/** @type {any} */ (context).workspaceFolder ?? '').trim();
  const out = {};
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(chatId)) out.chatId = chatId;
  if (workspaceFolder && workspaceFolder.length <= 1024) out.workspaceFolder = workspaceFolder;
  return Object.keys(out).length ? out : null;
}

/**
 * Keeps run errors that were NOT recognised as a usage limit / balance problem
 * (`data/usage/unclassified-errors.jsonl`, capped), so unknown provider
 * messages can be reviewed and added to `isInsufficientBalanceMessage` /
 * `isUsageLimitMessage`. Dedupes by harness + base model + signature.
 *
 * @param {{ harness?: string, model?: string, message?: string, dataDir?: unknown, context?: unknown }} [input]
 * @returns {boolean} true when a new row was written
 */
export function noteUnclassifiedRunError(input = {}) {
  const harness = String(input.harness || '').trim().toLowerCase();
  const message = String(input.message || '').trim();
  // A rejected model id is recorded as a lockout only when the id is known;
  // without one it must stay visible here instead of vanishing from both stores.
  const lockedAsUnavailable = isModelUnavailableMessage(message) && Boolean(String(input.model || '').trim());
  if (!harness || !message || isUsageLimitMessage(message) || lockedAsUnavailable) return false;
  try {
    const override = String(input.dataDir || '').trim();
    const file = override ? path.join(override, 'usage', 'unclassified-errors.jsonl') : resolveDataPath('usage', 'unclassified-errors.jsonl');
    const redacted = redactFailureText(message);
    const signature = normalizeFailureSignature(redacted);
    if (!redacted || !signature) return false;
    let rows = [];
    try {
      const raw = fs.readFileSync(file, 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          // Never destroy the only copy of a corrupt diagnostic store.
          console.warn('[harness-usage-limits] unclassified error store is corrupt; refusing to overwrite');
          return false;
        }
        if (
          !row
          || typeof row !== 'object'
          || !String(row.harness || '').trim()
          || (!String(row.message || '').trim() && !String(row.signature || '').trim())
        ) {
          console.warn('[harness-usage-limits] unclassified error store is corrupt; refusing to overwrite');
          return false;
        }
        const fallbackSeenAt = String(row.lastSeenAt || row.firstSeenAt || row.ts || '').trim() || new Date().toISOString();
        const migratedMessage = redactFailureText(row.message || row.signature || '');
        rows.push({
          ...row,
          model: baseModel(row.model),
          message: migratedMessage.slice(0, 500),
          signature: normalizeFailureSignature(migratedMessage),
          count: Number.isSafeInteger(row.count) && row.count > 0 ? row.count : 1,
          firstSeenAt: String(row.firstSeenAt || row.ts || fallbackSeenAt),
          lastSeenAt: fallbackSeenAt,
        });
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') return false;
    }
    const model = baseModel(input.model);
    const now = new Date().toISOString();
    const existing = rows.find((row) => (
      String(row.harness || '').trim().toLowerCase() === harness
      && baseModel(row.model) === model
      && String(row.signature || '') === signature
    ));
    const lastContext = sanitizeRunContext(input.context);
    if (existing) {
      existing.count += 1;
      existing.lastSeenAt = now;
      existing.message = redacted.slice(0, 500);
      // A recurrence without context keeps the previous one.
      if (lastContext) existing.lastContext = lastContext;
    } else {
      rows.push({
        ts: now,
        harness,
        model,
        signature,
        message: redacted.slice(0, 500),
        count: 1,
        firstSeenAt: now,
        lastSeenAt: now,
        ...(lastContext ? { lastContext } : {}),
      });
    }
    const cutoff = Date.now() - UNCLASSIFIED_MAX_AGE_MS;
    rows = rows
      .filter((row) => {
        const seen = Date.parse(String(row.lastSeenAt || row.ts || ''));
        return !Number.isFinite(seen) || seen >= cutoff;
      })
      .sort((a, b) => Date.parse(String(a.lastSeenAt || '')) - Date.parse(String(b.lastSeenAt || '')))
      .slice(-UNCLASSIFIED_MAX_ROWS);
    writeTextAtomic(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    return !existing;
  } catch {
    return false;
  }
}

/** Removes credentials and machine-specific locations before persistence. */
export function redactFailureText(value) {
  return String(value ?? '')
    .replace(/\b(?:https?|wss?):\/\/[^\s)\]}>'"]+/gi, '<url>')
    .replace(/\b(?:bearer\s+)[A-Za-z0-9._~+/-]+/gi, 'Bearer <secret>')
    .replace(/\b(?:api[_ -]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, (match) => `${match.split(/[:=]/, 1)[0]}=<secret>`)
    .replace(/\b(?:sk|pk|api)-[A-Za-z0-9_-]{12,}\b/g, '<secret>')
    .replace(/\b[A-Za-z]:\\(?:[^\s\\]+\\)*[^\s\\]*/g, '<path>')
    .replace(/(?:^|\s)(?:\.{0,2}\/|\/)(?:[^\s/:]+\/)*[^\s:]*/g, (match) => `${match.startsWith(' ') ? ' ' : ''}<path>`)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Stable signature shared by server-side grouping and UI consumers. Dynamic
 * request identifiers are folded, while ordinary numbers remain significant.
 */
export function normalizeFailureSignature(value) {
  const normalized = redactFailureText(value)
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b(?:request|trace|correlation|run)[_-]?id\s*[:=]\s*[a-z0-9._:-]+/gi, (match) => `${match.split(/[:=]/, 1)[0]}=<id>`)
    .replace(/\b[0-9a-f]{24,}\b/gi, '<id>')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '';
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return `${normalized.slice(0, 180)}:${digest}`;
}

/**
 * Manual unlock used by the health UI. `model` is optional: when omitted every
 * lockout for the harness is cleared. `dataDir` selects the same store the
 * lockout was recorded into.
 *
 * @param {string} harness
 * @param {string} [model]
 * @param {unknown} [dataDir]
 * @param {{ profileScope?: string }} [options]
 * @returns {number} removed rows
 */
export function clearHarnessUsageLimit(harness, model, dataDir, options = {}) {
  const store = getStore(dataDir);
  // `options.profileScope` (route callers only): 'legacy' removes rows that carry no managed
  // profile; a profile id removes only that profile's rows. Omitted = historical clear-all.
  const profileScope = options && typeof options === 'object' ? options.profileScope : undefined;
  const isLegacyId = (id) => !id || String(id).startsWith('legacy:');
  const wantedHarness = String(harness || '').trim().toLowerCase();
  if (!wantedHarness) return 0;
  const wantedModel = String(model || '').trim();
  const wantedBase = wantedModel ? baseModel(wantedModel) : '';
  let removed = 0;
  for (const [id, row] of [...store.limits]) {
    if (String(row.harness || '').toLowerCase() !== wantedHarness) continue;
    if (wantedModel && String(row.model || '').toLowerCase() !== wantedModel.toLowerCase() && baseModel(row.model) !== wantedBase) {
      continue;
    }
    if (profileScope === 'legacy' && !isLegacyId(row.credentialProfileId)) continue;
    if (typeof profileScope === 'string' && profileScope !== 'legacy') {
      const rowId = String(row.credentialProfileId || '');
      const matches = isLegacyId(profileScope) ? isLegacyId(rowId) : rowId === profileScope;
      if (!matches) continue;
    }
    store.limits.delete(id);
    removed += 1;
  }
  if (removed > 0) save(store.file, store.limits);
  return removed;
}

/**
 * Selective unlock of an `insufficient_balance` lockout. Unlike
 * `clearHarnessUsageLimit` it removes only rows with that code AND an explicit
 * matching `accountId`; legacy rows without an account association, other
 * codes (rate limits, model_unavailable, startup failures) and other
 * harnesses/accounts are left untouched. Call it only after a fresh
 * `is_available=true` reading for the same account.
 *
 * @param {{ harness?: string, accountId?: string, model?: string, dataDir?: unknown }} [input]
 * @returns {number} removed rows
 */
export function clearInsufficientBalanceLimit(input = {}) {
  const harness = String(input.harness || '').trim().toLowerCase();
  const accountId = String(input.accountId || '').trim();
  if (!harness || !accountId) return 0;
  const model = String(input.model || '').trim();
  const store = getStore(input.dataDir);
  let removed = 0;
  for (const [id, row] of [...store.limits]) {
    if (String(row.harness || '').toLowerCase() !== harness) continue;
    if (row.code !== 'insufficient_balance') continue;
    if (String(row.accountId || '') !== accountId) continue;
    if (model && row.model && baseModel(row.model) !== baseModel(model)) continue;
    store.limits.delete(id);
    removed += 1;
  }
  if (removed > 0) save(store.file, store.limits);
  return removed;
}

export function getHarnessUsageLimit(input = {}) {
  const store = getStore(input.dataDir);
  const harness = String(input.harness || '').trim().toLowerCase();
  const model = String(input.model || '').trim();
  const wantedBase = baseModel(model);
  const workspaceKey = (String(input.workspaceKey ?? '').trim()
      || resolveStartupLockoutWorkspaceKey({
        workspaceFolder: input.workspaceFolder,
        executionFolder: input.executionFolder,
        dataDir: input.dataDir,
        workspaceKey: input.workspaceKey,
      })
      || '');
  const nowMs = Number.isFinite(input.now) ? input.now : Date.now();
  const profileScope = normalizeProfileScope(input.credentialProfile || input);
  const matches = [...store.limits.values()].filter((row) => {
    if (row.harness !== harness || new Date(row.resetAt).getTime() <= nowMs) return false;
    if (input.usageOnly === true && isStartupFailureLockoutRow(row)) return false;
    if (!startupLockoutAppliesToWorkspace(row, workspaceKey)) return false;
    // Account/model limits are scoped to the selected profile (or its confirmed
    // account); infrastructure rows ignore it. No selector keeps the old view.
    if (!lockoutAppliesToScope(row, profileScope)) return false;
    if (!row.model || !model) return true;
    return row.model.toLowerCase() === model.toLowerCase() || baseModel(row.model) === wantedBase;
  });
  matches.sort((a, b) => new Date(a.resetAt).getTime() - new Date(b.resetAt).getTime());
  // `latest` returns the row that clears last (the pair is usable only then).
  if (input.latest === true) return matches[matches.length - 1] || null;
  return matches[0] || null;
}

/**
 * @param {unknown} [dataDir]
 * @returns {Record<string, any>[]}
 */
export function listHarnessUsageLimits(dataDir, now = Date.now(), profiles = null) {
  const store = getStore(dataDir);
  const rows = [...store.limits.values()].filter((row) => new Date(row.resetAt).getTime() > now);
  // `profiles` maps harness -> the frozen profile snapshot/scope the work is
  // pinned to; harnesses without an entry keep the unscoped (conservative) view.
  return filterLockoutRowsForProfiles(rows, profiles);
}

/**
 * Pending reset notices survive server restarts and reads of the active limits.
 * Only usage limits qualify; billing and startup failures need separate evidence.
 * @param {{ dataDir?: string, now?: number }} [input]
 * @returns {Record<string, any>[]}
 */
export function listHarnessRecoveryNotices(input = {}) {
  const now = input.now ?? Date.now();
  const store = getStore(input.dataDir);
  for (const [id, row] of store.limits) {
    if (Date.parse(row.resetAt) <= now - RECOVERY_NOTICE_RETENTION_MS) store.limits.delete(id);
  }
  return [...store.limits.values()].filter((row) => {
    const reset = Date.parse(row.resetAt);
    const usageLimit = row.source === 'rate-limit-event' || isUsageLimitMessage(row.message);
    // A structured `code` is authoritative. The raw message can carry an upsell
    // phrase ("purchase more credits") that also matches the balance regex while
    // the row is really a usage limit. Only legacy code-less rows fall back to
    // the message regex.
    const balance = row.code
      ? String(row.code).trim().toLowerCase() === 'insufficient_balance'
      : isInsufficientBalanceMessage(row.message);
    return usageLimit && !balance && !isStartupFailureLockoutRow(row)
      && reset <= now && reset > now - RECOVERY_NOTICE_RETENTION_MS;
  });
}

/**
 * Remove only the consumed episode; an asynchronous publish must not erase a new limit.
 * @param {Record<string, any>} row
 * @param {string} [dataDir]
 * @returns {void}
 */
export function acknowledgeHarnessRecoveryNotice(row, dataDir) {
  const store = getStore(dataDir);
  const id = key(row.harness, row.model);
  if (store.limits.get(id) !== row) return;
  store.limits.delete(id);
  save(store.file, store.limits);
}

/**
 * Lockouts visible to automatic model selection for one logical workspace.
 *
 * @param {{ dataDir?: unknown, workspaceFolder?: unknown, executionFolder?: unknown, workspaceKey?: unknown, profiles?: Record<string, any> | null }} [input]
 * @returns {Record<string, any>[]}
 */
export function listHarnessUsageLimitsForWorkspace(input = {}) {
  const workspaceKey = resolveStartupLockoutWorkspaceKey(input);
  return filterHarnessUsageLimitsForWorkspace(
    listHarnessUsageLimits(input.dataDir, Date.now(), input.profiles),
    workspaceKey,
  );
}

export { STARTUP_FAILURE_LOCKOUT_CODE, isStartupFailureLockoutCode, isStartupFailureLockoutRow };

/**
 * Card/explain view of one lockout row: class, scope, reason and expiry. Rows
 * written before the structured fields existed are derived from `code`.
 *
 * @param {Record<string, any> | null | undefined} row
 * @returns {{ harness: string, model: string, failureClass: string, scope: string, reason: string, expiresAt: string } | null}
 */
export function describeHarnessLockoutRow(row) {
  if (!row || typeof row !== 'object') return null;
  const code = String(row.code || '').trim().toLowerCase();
  const startup = isStartupFailureLockoutRow(row);
  const failureClass = String(row.failureClass || '').trim()
    || (startup ? 'transient_transport' : code === 'model_unavailable' ? 'model_unavailable'
      : ['usage_limit', 'insufficient_balance', 'rate_limit_rejected'].includes(code) ? 'quota' : 'unknown');
  const scope = String(row.scope || '').trim()
    || (startup ? 'workspace+model' : row.model ? 'model' : 'harness');
  return {
    harness: String(row.harness || '').trim().toLowerCase(),
    model: String(row.model || '').trim(),
    failureClass,
    scope,
    reason: code || failureClass,
    expiresAt: String(row.expiresAt || row.resetAt || '').trim(),
  };
}

/**
 * @param {Record<string, any> | null | undefined} row
 * @returns {boolean}
 */
function isNonStartupUsageLockoutRow(row) {
  if (!row || typeof row !== 'object') return false;
  if (isStartupFailureLockoutRow(row)) return false;
  return true;
}

/**
 * @param {string} harness
 * @param {string} model
 * @param {unknown} dataDir
 * @param {number} now
 * @returns {boolean}
 */
function hadRecentStartupFailureLockout(harness, model, dataDir, now, workspaceKey) {
  const windowMs = resolveStartupFailureEscalationWindowMs();
  const cutoff = now - windowMs;
  const wantedHarness = String(harness || '').trim().toLowerCase();
  const wantedModel = baseModel(model);
  const wantedWorkspace = String(workspaceKey || '').trim();
  for (const row of /** @type {Record<string, any>[]} */ (readHarnessUsageLimitHistory({ harness: wantedHarness, dataDir: /** @type {string|undefined} */ (dataDir) }))) {
    if (!isStartupFailureLockoutCode(row?.code)) continue;
    const ts = Date.parse(String(row.ts || ''));
    if (!Number.isFinite(ts) || ts < cutoff) continue;
    const rowModel = String(row.model || '').trim().toLowerCase();
    if (rowModel && rowModel !== wantedModel) continue;
    const rowWorkspace = String(row.workspaceKey || '').trim();
    if (rowWorkspace && wantedWorkspace && rowWorkspace !== wantedWorkspace) continue;
    if (rowWorkspace && !wantedWorkspace) continue;
    return true;
  }
  return false;
}

/** Apply structured executor evidence through the shared lockout store. */
export function noteDelegationFailureLockout(input = {}) {
  const failure = classifyDelegationFailure(input);
  // `no_verdict` is a bounded-fallback class only; it never becomes an exclusion.
  if (failure.failureClass === 'unknown' || failure.failureClass === 'no_verdict') return false;
  if (failure.failureClass === 'quota') {
    return noteHarnessUsageLimit({ ...input, message: input.error });
  }
  if (failure.failureClass === 'transient_transport') return noteHarnessStartupFailureLockout(input);
  const workspaceKey = resolveStartupLockoutWorkspaceKey(input);
  if (!workspaceKey || !input.harness) return false;
  const model = failure.failureClass === 'model_unavailable' ? baseModel(input.model) : '';
  if (failure.failureClass === 'model_unavailable' && !model) return false;
  // Auth and proven harness failures block siblings only in this workspace.
  // Keep them separate from startup failures so technical success cannot erase auth.
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const durationMs = model ? MODEL_UNAVAILABLE_TTL_MS : resolveStartupFailureLockoutDurationMs();
  if (durationMs <= 0) return false;
  const resetAt = new Date(now + durationMs).toISOString();
  const store = getStore(input.dataDir);
  const id = startupLimitStoreId(workspaceKey, input.harness, model);
  const existing = store.limits.get(id);
  if (existing?.failureClass === 'auth' && Date.parse(existing.resetAt) > now && failure.failureClass !== 'auth') return false;
  store.limits.set(id, {
    harness: input.harness, model, workspaceKey, resetAt, expiresAt: resetAt,
    detectedAt: new Date(now).toISOString(), message: String(input.error || '').slice(0, 1000),
    source: 'delegation-failure', code: failure.failureClass, failureClass: failure.failureClass,
    scope: model ? 'workspace+model' : 'workspace+harness',
  });
  save(store.file, store.limits);
  return true;
}

/**
 * Record a temporary picker lockout after a delegation startup failure.
 *
 * @param {{ harness?: string, model?: string, dataDir?: unknown, now?: number, workspaceFolder?: unknown, executionFolder?: unknown, workspaceKey?: unknown }} [input]
 * @returns {boolean}
 */
export function noteHarnessStartupFailureLockout(input = {}) {
  const harness = String(input.harness || '').trim().toLowerCase();
  const model = String(input.model || '').trim();
  if (!harness || !model) return false;
  const workspaceKey = resolveStartupLockoutWorkspaceKey(input);
  if (!workspaceKey) return false;
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  const durationMs = resolveStartupFailureLockoutDurationMs(/** @type {any} */ ({
    harness,
    model,
    repeatedWithinWindow: hadRecentStartupFailureLockout(harness, model, input.dataDir, now, workspaceKey),
  }));
  if (durationMs <= 0) return false;
  const existingUsage = getHarnessUsageLimit({
    harness,
    model,
    dataDir: input.dataDir,
    usageOnly: true,
    workspaceKey,
  });
  if (existingUsage && isNonStartupUsageLockoutRow(existingUsage)) return false;
  const resetAt = new Date(now + durationMs).toISOString();
  const detectedAt = new Date(now).toISOString();
  const store = getStore(input.dataDir);
  const storedModel = baseModel(model);
  store.limits.set(startupLimitStoreId(workspaceKey, harness, model), {
    harness,
    model: storedModel,
    workspaceKey,
    message: 'Delegation executor startup failure',
    resetAt,
    detectedAt,
    source: 'startup-failure',
    code: STARTUP_FAILURE_LOCKOUT_CODE,
    failureClass: 'transient_transport',
    scope: 'workspace+model',
    expiresAt: resetAt,
  });
  save(store.file, store.limits);
  appendLimitHistory({
    ts: detectedAt,
    harness,
    model: storedModel,
    workspaceKey,
    resetAt,
    source: 'startup-failure',
    code: STARTUP_FAILURE_LOCKOUT_CODE,
  }, input.dataDir);
  return true;
}

/**
 * Clear only a startup-failure lockout for one harness/model pair.
 *
 * @param {{ harness?: string, model?: string, dataDir?: unknown, workspaceFolder?: unknown, executionFolder?: unknown, workspaceKey?: unknown }} [input]
 * @returns {boolean}
 */
export function clearHarnessStartupFailureLockout(input = {}) {
  const harness = String(input.harness || '').trim().toLowerCase();
  const model = String(input.model || '').trim();
  if (!harness || !model) return false;
  const workspaceKey = resolveStartupLockoutWorkspaceKey(input);
  const store = getStore(input.dataDir);
  const wantedBase = baseModel(model);
  let removed = false;
  for (const [id, row] of [...store.limits]) {
    if (String(row.harness || '').toLowerCase() !== harness) continue;
    if (!isStartupFailureLockoutRow(row)) continue;
    if (workspaceKey && !startupLockoutAppliesToWorkspace(row, workspaceKey)) continue;
    const limited = String(row.model || '').trim().toLowerCase();
    if (limited && limited !== model.toLowerCase() && limited !== wantedBase) continue;
    store.limits.delete(id);
    removed = true;
  }
  if (removed) save(store.file, store.limits);
  return removed;
}
