/**
 * Settings → Usage: retention/alerts form and the auto-resume panel
 * (load, paint, save). Reads and writes its own endpoints, independent of the
 * ledger views.
 */

import {
  cancelUsageLimitResume,
  getUsageLimitResumeItems,
  getUsageLimitResumeSettings,
  getUsageSettings,
  saveUsageLimitResumeSettings,
  saveUsageSettings,
} from '../../../core/api/index.js';
import { getCurrentLang, t } from '../../../i18n/index.js';
import {
  LIMIT_RESUME_NUMBER_FIELDS,
  LIMIT_RESUME_TOGGLE_FIELDS,
  buildLimitResumePatch,
  renderLimitResumeRowsView,
} from '../usageLimitResumeView.js';
import { formatInteger } from '../usageCharts.js';
import { renderUsage } from '../usageDom.js';
import { refreshLimitOffersPanel } from './limitOffersPanel.js';
import { html } from 'lit';

/** @param {string} id @returns {any} */
const byId = (id) => document.getElementById(id);

/** Badge tone per Claude transcript directory status. */
const RETENTION_STATUS_TONE = Object.freeze({
  managed: 'ok',
  user: 'muted',
  external: 'muted',
  invalid: 'warn',
  unwritable: 'error',
});

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = value / 1024;
  let index = 0;
  while (scaled >= 1024 && index < units.length - 1) {
    scaled /= 1024;
    index += 1;
  }
  return `${scaled.toFixed(scaled >= 10 ? 0 : 1)} ${units[index]}`;
}

/**
 * @param {any} storage
 * @returns {string}
 */
function formatStorageText(storage) {
  if (!storage || storage.exists !== true) return t('usage.storageMissing');
  return t('usage.storageInfo', {
    size: formatBytes(storage.bytes),
    files: formatInteger(storage.files, getCurrentLang()),
    days: formatInteger(storage.dayFiles, getCurrentLang()),
    oldest: storage.oldestDay || '—',
    newest: storage.newestDay || '—',
  });
}

/**
 * Paint the retention/alerts form and the `data/usage/` size from the
 * `GET/POST /api/usage/settings` payload.
 *
 * @param {any} payload
 * @returns {void}
 */
function paintUsageSettingsForm(payload) {
  const settings = payload?.settings || {};
  const alerts = settings.alerts || {};
  const retentionEl = byId('usage-retention-days');
  if (retentionEl) retentionEl.value = String(settings.retentionDays ?? 90);
  const claudeRetentionEl = byId('usage-claude-retention-days');
  if (claudeRetentionEl) claudeRetentionEl.value = String(settings.claudeTranscriptRetentionDays ?? 365);
  const claudeStatus = byId('usage-claude-retention-status');
  if (claudeStatus) {
    const rows = Array.isArray(payload?.claudeTranscriptRetention) ? payload.claudeTranscriptRetention : [];
    renderUsage(claudeStatus, rows.map((row) => {
      const name = String(row.directory || '').split(/[\\/]/).pop();
      const size = row.projectsBytes == null ? '—' : formatBytes(row.projectsBytes);
      const days = row.cleanupPeriodDays == null
        ? '—'
        : t('usage.claudeRetentionDays', { days: formatInteger(row.cleanupPeriodDays, getCurrentLang()) });
      return html`<li class="usage-retention-dir">
        <span class="usage-retention-dir-name" title=${String(row.directory || '')}>${name}</span>
        <span class="usage-badge" data-tone=${RETENTION_STATUS_TONE[row.status] || 'muted'}>${t(`usage.claudeRetentionStatus.${row.status}`)}</span>
        ${row.cleanupPeriodDays == null && row.projectsBytes == null ? '' : html`<span class="usage-retention-dir-meta">${days} · ${size}</span>`}
      </li>`;
    }));
  }
  const thresholdEl = byId('usage-alert-plan-threshold');
  if (thresholdEl) thresholdEl.value = String(alerts.planLimitThresholdPercent ?? 80);
  const unusedThresholdEl = byId('usage-alert-unused-threshold');
  if (unusedThresholdEl) unusedThresholdEl.value = String(alerts.planUnusedThresholdPercent ?? 20);
  const feedEl = byId('usage-offers-feed-url');
  if (feedEl) feedEl.value = settings.offers?.feedUrl || '';
  const dailyEl = byId('usage-budget-daily');
  if (dailyEl) dailyEl.value = alerts.dailyBudgetUsd == null ? '' : String(alerts.dailyBudgetUsd);
  const monthlyEl = byId('usage-budget-monthly');
  if (monthlyEl) monthlyEl.value = alerts.monthlyBudgetUsd == null ? '' : String(alerts.monthlyBudgetUsd);
  const toggles = [
    ['usage-alert-plan-limit', alerts.planLimit],
    ['usage-alert-plan-unused', alerts.planUnused],
    ['usage-alert-lockout', alerts.lockout],
    ['usage-alert-budget', alerts.budget],
  ];
  for (const [id, value] of toggles) {
    const el = byId(id);
    if (el) el.checked = value === true;
  }
  const advice = settings.resumeAdvice || {};
  const adviceEnabledEl = byId('usage-resume-advice-enabled');
  if (adviceEnabledEl) adviceEnabledEl.checked = advice.enabled !== false;
  const adviceMinEl = byId('usage-resume-advice-min-tokens');
  if (adviceMinEl) adviceMinEl.value = String(advice.minContextTokens ?? 100000);
  const infoEl = byId('usage-storage-info');
  if (infoEl) infoEl.textContent = formatStorageText(payload?.storage);
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function parseOptionalUsd(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const numeric = Number(raw);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

/**
 * Integer form field: an empty/invalid value is omitted from the patch so the
 * server keeps the stored value instead of clamping an accidental 0.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function parseOptionalInt(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const numeric = Number(raw);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null;
}

/**
 * @returns {object}
 */
function collectUsageSettingsPatch() {
  const patch = {
    alerts: {
      planLimit: byId('usage-alert-plan-limit')?.checked === true,
      planUnused: byId('usage-alert-plan-unused')?.checked === true,
      lockout: byId('usage-alert-lockout')?.checked === true,
      budget: byId('usage-alert-budget')?.checked === true,
      dailyBudgetUsd: parseOptionalUsd(byId('usage-budget-daily')?.value),
      monthlyBudgetUsd: parseOptionalUsd(byId('usage-budget-monthly')?.value),
    },
  };
  const retentionDays = parseOptionalInt(byId('usage-retention-days')?.value);
  if (retentionDays != null) patch.retentionDays = retentionDays;
  const claudeRetention = byId('usage-claude-retention-days')?.value;
  if (/^\d+$/.test(String(claudeRetention))) {
    const days = Number(claudeRetention);
    if (Number.isInteger(days) && days >= 30 && days <= 3650) patch.claudeTranscriptRetentionDays = days;
  }
  const threshold = parseOptionalInt(byId('usage-alert-plan-threshold')?.value);
  if (threshold != null) patch.alerts.planLimitThresholdPercent = threshold;
  const unusedThreshold = parseOptionalInt(byId('usage-alert-unused-threshold')?.value);
  if (unusedThreshold != null) patch.alerts.planUnusedThresholdPercent = unusedThreshold;
  const feedEl = byId('usage-offers-feed-url');
  if (feedEl) patch.offers = { feedUrl: String(feedEl.value ?? '').trim() };
  patch.resumeAdvice = { enabled: byId('usage-resume-advice-enabled')?.checked !== false };
  const adviceMin = parseOptionalInt(byId('usage-resume-advice-min-tokens')?.value);
  if (adviceMin != null) patch.resumeAdvice.minContextTokens = adviceMin;
  return patch;
}

/**
 * @param {boolean} pruneNow
 * @returns {Promise<void>}
 */
export async function submitUsageSettings(pruneNow) {
  const statusEl = byId('usage-settings-status');
  if (statusEl) statusEl.textContent = t('usage.saving');
  try {
    const patch = collectUsageSettingsPatch();
    const result = await saveUsageSettings(pruneNow ? { ...patch, pruneNow: true } : patch);
    if (result?.error === 'offers_feed_url_invalid') {
      if (statusEl) statusEl.textContent = t('usage.offers.feedUrlInvalid');
      return;
    }
    if (!result?.ok) throw new Error(result?.error || 'save failed');
    paintUsageSettingsForm(result);
    if (statusEl) statusEl.textContent = pruneNow ? t('usage.pruned') : t('usage.saved');
  } catch (error) {
    console.warn('[usage] settings save failed:', error);
    if (statusEl) statusEl.textContent = t('usage.saveFailed');
  }
}

/**
 * @param {any} settings `usageLimitResume` block from the API
 * @returns {void}
 */
function paintLimitResumeForm(settings) {
  for (const [id, key] of Object.entries(LIMIT_RESUME_TOGGLE_FIELDS)) {
    const el = byId(id);
    if (el) el.checked = settings?.[key] === true;
  }
  for (const [id, key] of Object.entries(LIMIT_RESUME_NUMBER_FIELDS)) {
    const el = byId(id);
    if (el) el.value = settings?.[key] == null ? '' : String(settings[key]);
  }
}

/**
 * @returns {Promise<void>}
 */
export async function refreshLimitResumeList() {
  const listEl = byId('usage-resume-list');
  if (!listEl) return;
  try {
    const result = await getUsageLimitResumeItems();
    if (!result?.ok) throw new Error(result?.error || 'load failed');
    renderUsage(listEl, renderLimitResumeRowsView(result.items, t, getCurrentLang()));
  } catch (error) {
    console.warn('[usage] auto-resume list failed:', error);
    listEl.textContent = t('usageLimitResume.loadFailed');
  }
}

/**
 * @returns {Promise<void>}
 */
async function refreshLimitResumePanel() {
  try {
    const payload = await getUsageLimitResumeSettings();
    if (payload?.ok) paintLimitResumeForm(payload.settings);
  } catch (error) {
    console.warn('[usage] auto-resume settings load failed:', error);
  }
  await refreshLimitResumeList();
}

/**
 * @returns {Promise<void>}
 */
export async function submitLimitResumeSettings() {
  const statusEl = byId('usage-resume-status');
  const save = byId('usage-resume-save');
  if (save?.disabled) return;
  if (save) save.disabled = true;
  const footer = byId('usage-resume-footer-status');
  if (footer) footer.textContent = t('usageLimitResume.saving');
  if (statusEl) statusEl.textContent = '';
  try {
    const values = {};
    for (const id of Object.keys(LIMIT_RESUME_TOGGLE_FIELDS)) values[id] = byId(id)?.checked === true;
    for (const id of Object.keys(LIMIT_RESUME_NUMBER_FIELDS)) values[id] = byId(id)?.value;
    const result = await saveUsageLimitResumeSettings(buildLimitResumePatch(values));
    if (!result?.ok) throw new Error(result?.error || 'save failed');
    paintLimitResumeForm(result.settings);
    if (footer) footer.textContent = t('usageLimitResume.title');
    if (statusEl) statusEl.textContent = t('usageLimitResume.saved');
  } catch (error) {
    console.warn('[usage] auto-resume settings save failed:', error);
    if (footer) footer.textContent = t('usageLimitResume.saveFailed');
  } finally {
    if (save) save.disabled = false;
  }
}

/**
 * @param {string} id pause id
 * @returns {Promise<void>}
 */
export async function cancelLimitResumePause(id) {
  const statusEl = byId('usage-resume-status');
  try {
    const result = await cancelUsageLimitResume(id);
    if (!result?.ok) throw new Error(result?.error || 'cancel failed');
  } catch (error) {
    console.warn('[usage] auto-resume cancel failed:', error);
    if (statusEl) statusEl.textContent = t('usageLimitResume.cancelFailed');
  }
  await refreshLimitResumeList();
}

/**
 * Load the retention/alerts form, the directory size and the cards below the plan limits.
 *
 * @returns {Promise<void>}
 */
export async function refreshUsageSettingsPanel() {
  if (typeof document === 'undefined') return;
  try {
    const payload = await getUsageSettings();
    if (payload?.ok) paintUsageSettingsForm(payload);
  } catch (error) {
    console.warn('[usage] settings load failed:', error);
  }
  await Promise.all([refreshLimitResumePanel(), refreshLimitOffersPanel()]);
}
