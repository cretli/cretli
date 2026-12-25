/**
 * Usage telemetry settings: journal retention and optional alerts.
 *
 * Stored in `data/config.json` under the `usage` key. Every field has a safe
 * default: retention keeps 90 days and every alert is OFF until the operator
 * opts in. This module is pure (it only reads settings when no object is
 * passed) so the routes and tests can inject a plain object.
 */

import { loadSettings } from '../persist/settings.js';

/** Version of the normalized settings document. */
export const USAGE_SETTINGS_SCHEMA_VERSION = 1;

/** Keep three months of `data/usage/YYYY-MM-DD.jsonl` by default. */
export const USAGE_DEFAULT_RETENTION_DAYS = 90;
export const USAGE_MIN_RETENTION_DAYS = 1;
export const USAGE_MAX_RETENTION_DAYS = 3650;

/** Accept only explicit integer retention values; coercion must never shorten retention. */
export function parseClaudeTranscriptRetentionDays(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const days = Number(value);
  return Number.isInteger(days) && days >= 30 && days <= 3650 ? days : null;
}

/** Plan windows at/above this utilization trigger the optional alert. */
export const USAGE_DEFAULT_PLAN_LIMIT_THRESHOLD_PERCENT = 80;
export const USAGE_MIN_PLAN_LIMIT_THRESHOLD_PERCENT = 1;
export const USAGE_MAX_PLAN_LIMIT_THRESHOLD_PERCENT = 100;

/** Weekly quota expected to go unused at/above this share triggers the optional alert. */
export const USAGE_DEFAULT_PLAN_UNUSED_THRESHOLD_PERCENT = 20;

/** Budget bounds so a typo cannot arm an absurd threshold. */
export const USAGE_MIN_BUDGET_USD = 0.01;
export const USAGE_MAX_BUDGET_USD = 1_000_000;

/** Cheap-resume banner: advisory threshold on the context size in tokens. */
export const USAGE_DEFAULT_RESUME_ADVICE_MIN_TOKENS = 100_000;
export const USAGE_MIN_RESUME_ADVICE_MIN_TOKENS = 1_000;
export const USAGE_MAX_RESUME_ADVICE_MIN_TOKENS = 10_000_000;

/**
 * Canonical defaults. Deep-frozen: every normalizer builds fresh nested
 * objects, so no caller can mutate this constant.
 */
export const DEFAULT_USAGE_SETTINGS = Object.freeze({
  schemaVersion: USAGE_SETTINGS_SCHEMA_VERSION,
  retentionDays: USAGE_DEFAULT_RETENTION_DAYS,
  claudeTranscriptRetentionDays: 365,
  alerts: Object.freeze({
    // All alert channels default off; the operator opts in explicitly.
    planLimit: false,
    lockout: false,
    budget: false,
    planUnused: false,
    planLimitThresholdPercent: USAGE_DEFAULT_PLAN_LIMIT_THRESHOLD_PERCENT,
    planUnusedThresholdPercent: USAGE_DEFAULT_PLAN_UNUSED_THRESHOLD_PERCENT,
    dailyBudgetUsd: null,
    monthlyBudgetUsd: null,
  }),
  // Empty = no feed of deadline offers is read.
  offers: Object.freeze({ feedUrl: '' }),
  resumeAdvice: Object.freeze({
    enabled: true,
    minContextTokens: USAGE_DEFAULT_RESUME_ADVICE_MIN_TOKENS,
  }),
});

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampInt(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

/**
 * Address of the optional JSON feed with deadline offers: this computer only,
 * without credentials. Anything else normalizes to '' (no feed).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeOffersFeedUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 500) return '';
  let url;
  try { url = new URL(raw); } catch { return ''; }
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname)) return '';
  if (url.username || url.password) return '';
  url.hash = '';
  return url.href;
}

/**
 * True when a settings patch carries a feed address that would not be stored,
 * so the writers can refuse it instead of silently keeping the old one.
 *
 * @param {unknown} patch
 * @returns {boolean}
 */
export function hasInvalidOffersFeedUrl(patch) {
  if (!isPlainObject(patch) || !isPlainObject(patch.offers) || patch.offers.feedUrl == null) return false;
  if (typeof patch.offers.feedUrl !== 'string') return true;
  return patch.offers.feedUrl.trim() !== '' && !normalizeOffersFeedUrl(patch.offers.feedUrl);
}

/**
 * A budget is either `null` (disabled) or a bounded positive USD amount.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function normalizeBudgetUsd(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.min(USAGE_MAX_BUDGET_USD, Math.max(USAGE_MIN_BUDGET_USD, Number(numeric.toFixed(6))));
}

/**
 * Resolve a budget field from a patch. Omitted, empty and invalid values keep
 * the stored budget (same retention rule as the other fields); only an explicit
 * `null` clears the configured threshold.
 *
 * @param {unknown} value
 * @param {number|null} current
 * @returns {number|null}
 */
function resolveBudgetPatch(value, current) {
  if (value === null) return null;
  const normalized = normalizeBudgetUsd(value);
  return normalized == null ? current : normalized;
}

/**
 * Lenient normalization: always returns a full, fresh, validated object.
 * Missing fields fall back to defaults; wrong types and unknown enum ids are
 * replaced with defaults; unknown keys are ignored.
 *
 * @param {unknown} raw
 * @returns {{
 *   schemaVersion: number,
 *   retentionDays: number,
 *   claudeTranscriptRetentionDays: number,
 *   alerts: {
 *     planLimit: boolean,
 *     lockout: boolean,
 *     budget: boolean,
 *     planUnused: boolean,
 *     planLimitThresholdPercent: number,
 *     planUnusedThresholdPercent: number,
 *     dailyBudgetUsd: number|null,
 *     monthlyBudgetUsd: number|null,
 *   },
 *   offers: { feedUrl: string },
 *   resumeAdvice: { enabled: boolean, minContextTokens: number },
 * }}
 */
export function normalizeUsageSettings(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const rawAlerts = isPlainObject(source.alerts) ? source.alerts : {};
  const rawAdvice = isPlainObject(source.resumeAdvice) ? source.resumeAdvice : {};
  return {
    schemaVersion: USAGE_SETTINGS_SCHEMA_VERSION,
    retentionDays: clampInt(
      source.retentionDays,
      USAGE_MIN_RETENTION_DAYS,
      USAGE_MAX_RETENTION_DAYS,
      USAGE_DEFAULT_RETENTION_DAYS
    ),
    claudeTranscriptRetentionDays: parseClaudeTranscriptRetentionDays(source.claudeTranscriptRetentionDays) ?? 365,
    alerts: {
      planLimit: rawAlerts.planLimit === true,
      lockout: rawAlerts.lockout === true,
      budget: rawAlerts.budget === true,
      planUnused: rawAlerts.planUnused === true,
      planLimitThresholdPercent: clampInt(
        rawAlerts.planLimitThresholdPercent,
        USAGE_MIN_PLAN_LIMIT_THRESHOLD_PERCENT,
        USAGE_MAX_PLAN_LIMIT_THRESHOLD_PERCENT,
        USAGE_DEFAULT_PLAN_LIMIT_THRESHOLD_PERCENT
      ),
      planUnusedThresholdPercent: clampInt(
        rawAlerts.planUnusedThresholdPercent,
        USAGE_MIN_PLAN_LIMIT_THRESHOLD_PERCENT,
        USAGE_MAX_PLAN_LIMIT_THRESHOLD_PERCENT,
        USAGE_DEFAULT_PLAN_UNUSED_THRESHOLD_PERCENT
      ),
      dailyBudgetUsd: normalizeBudgetUsd(rawAlerts.dailyBudgetUsd),
      monthlyBudgetUsd: normalizeBudgetUsd(rawAlerts.monthlyBudgetUsd),
    },
    offers: { feedUrl: normalizeOffersFeedUrl(isPlainObject(source.offers) ? source.offers.feedUrl : '') },
    resumeAdvice: {
      enabled: rawAdvice.enabled !== false,
      minContextTokens: clampInt(
        rawAdvice.minContextTokens,
        USAGE_MIN_RESUME_ADVICE_MIN_TOKENS,
        USAGE_MAX_RESUME_ADVICE_MIN_TOKENS,
        USAGE_DEFAULT_RESUME_ADVICE_MIN_TOKENS
      ),
    },
  };
}

/**
 * @param {Record<string, any>|null} [settings] - `loadSettings()` result; loaded when omitted
 * @returns {ReturnType<typeof normalizeUsageSettings>}
 */
export function getUsageSettings(settings = null) {
  const cfg = settings || loadSettings();
  return normalizeUsageSettings(cfg.usage);
}

/**
 * Merge a (possibly partial) settings patch over the current values. Omitted
 * fields keep their value; invalid values fall back to the current value, never
 * to a silent default that would flip an alert on. Budgets additionally accept
 * an explicit `null` to clear the configured threshold (an empty or invalid
 * value keeps it instead).
 *
 * @param {unknown} current
 * @param {unknown} patch
 * @returns {ReturnType<typeof normalizeUsageSettings>}
 */
export function applyUsageSettingsPatch(current, patch) {
  if (!isPlainObject(patch)) return normalizeUsageSettings(current);
  const base = normalizeUsageSettings(current);
  const next = { ...base, alerts: { ...base.alerts }, offers: { ...base.offers }, resumeAdvice: { ...base.resumeAdvice } };
  if (Object.prototype.hasOwnProperty.call(patch, 'retentionDays') && patch.retentionDays != null && patch.retentionDays !== '') {
    next.retentionDays = clampInt(
      patch.retentionDays,
      USAGE_MIN_RETENTION_DAYS,
      USAGE_MAX_RETENTION_DAYS,
      base.retentionDays
    );
  }
  next.claudeTranscriptRetentionDays = parseClaudeTranscriptRetentionDays(patch.claudeTranscriptRetentionDays) ?? base.claudeTranscriptRetentionDays;
  if (isPlainObject(patch.alerts)) {
    const alerts = patch.alerts;
    if (typeof alerts.planLimit === 'boolean') next.alerts.planLimit = alerts.planLimit;
    if (typeof alerts.lockout === 'boolean') next.alerts.lockout = alerts.lockout;
    if (typeof alerts.budget === 'boolean') next.alerts.budget = alerts.budget;
    if (typeof alerts.planUnused === 'boolean') next.alerts.planUnused = alerts.planUnused;
    for (const key of ['planLimitThresholdPercent', 'planUnusedThresholdPercent']) {
      if (!Object.prototype.hasOwnProperty.call(alerts, key) || alerts[key] == null || alerts[key] === '') continue;
      next.alerts[key] = clampInt(
        alerts[key],
        USAGE_MIN_PLAN_LIMIT_THRESHOLD_PERCENT,
        USAGE_MAX_PLAN_LIMIT_THRESHOLD_PERCENT,
        base.alerts[key]
      );
    }
    if (Object.prototype.hasOwnProperty.call(alerts, 'dailyBudgetUsd')) {
      next.alerts.dailyBudgetUsd = resolveBudgetPatch(alerts.dailyBudgetUsd, base.alerts.dailyBudgetUsd);
    }
    if (Object.prototype.hasOwnProperty.call(alerts, 'monthlyBudgetUsd')) {
      next.alerts.monthlyBudgetUsd = resolveBudgetPatch(alerts.monthlyBudgetUsd, base.alerts.monthlyBudgetUsd);
    }
  }
  if (isPlainObject(patch.offers) && typeof patch.offers.feedUrl === 'string') {
    const feedUrl = normalizeOffersFeedUrl(patch.offers.feedUrl);
    // Only an explicit empty string clears the feed; an invalid address keeps it.
    if (feedUrl || !patch.offers.feedUrl.trim()) next.offers.feedUrl = feedUrl;
  }
  if (isPlainObject(patch.resumeAdvice)) {
    const advice = patch.resumeAdvice;
    if (typeof advice.enabled === 'boolean') next.resumeAdvice.enabled = advice.enabled;
    if (advice.minContextTokens != null && advice.minContextTokens !== '') {
      next.resumeAdvice.minContextTokens = clampInt(
        advice.minContextTokens,
        USAGE_MIN_RESUME_ADVICE_MIN_TOKENS,
        USAGE_MAX_RESUME_ADVICE_MIN_TOKENS,
        base.resumeAdvice.minContextTokens
      );
    }
  }
  return normalizeUsageSettings(next);
}
