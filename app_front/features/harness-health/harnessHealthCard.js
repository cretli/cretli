/**
 * Settings → Harness: visible limit status and expandable statistics.
 *
 * One `GET /api/harnesses/health` request feeds every expanded row; the
 * payload is memoized by `harnessHealthCache.js` for
 * `HARNESS_HEALTH_CACHE_TTL_MS`. Expanding a row for the first time (or pressing
 * Refresh) triggers a load, and a failed load only affects the open card — it
 * never clears the harness list itself.
 *
 * The card is appended inside the harness row `<li>`; `attachHarnessHealthRow`
 * tags that row with `.harness-health-row`, which lays the controls out on one
 * grid line and lets the card span the full width underneath. The drag handle
 * keeps reordering whole rows (card included).
 */

import { getHarnessHealth, clearHarnessUsageLimit, ackUnclassifiedError, getIntegrationProfiles } from '../../core/api/index.js';
import { ACCOUNT_HARNESSES, healthProfileOfHarness } from '../accounts/accountsModel.js';
import { t, getCurrentLang } from '../../i18n/index.js';
import { addDaysIso } from '../usage/usageCharts.js';
import { paintHarnessBilling } from '../usage/billingPanel.js';
import { openUsageBilling } from './openUsageBilling.js';
import {
  HARNESS_HEALTH_RANGE_DAYS,
  buildHealthCardModel,
  renderHealthCardHtml,
} from './harnessHealthModel.js';
import {
  HARNESS_HEALTH_CACHE_TTL_MS,
  createHarnessHealthCache,
} from './harnessHealthCache.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { beginHealthProfileTransaction, isCurrentHealthProfileTransaction } from '../accounts/healthProfileCoordinator.js';

export { HARNESS_HEALTH_CACHE_TTL_MS };

/** @type {Map<string, { harnessId: string, label: string, toggle: HTMLElement, card: HTMLElement, summary: HTMLElement, state: string, notice: string }>} */
const cards = new Map();
/** @typedef {{ harnessId: string, label: string, card: HTMLElement, state: string, notice: string }} HealthCardRecord */
/** @type {Set<string>} */
const expanded = new Set();
const statisticsPanels = new Map();
/** Rendered context, captured before any asynchronous confirmation. */
const renderedScopes = new WeakMap();
let langListenerWired = false;
let resetTimer = null;

/**
 * @param {number} [now]
 * @returns {{ from: string, to: string }}
 */
export function harnessHealthRangeQuery(now = Date.now()) {
  const to = new Date(now).toISOString().slice(0, 10);
  return { from: addDaysIso(to, -(HARNESS_HEALTH_RANGE_DAYS - 1)), to };
}

/**
 * Managed-account selections per harness (`credentialProfileId` + current generation). A harness
 * without an entry keeps the legacy, unscoped view and unlock.
 *
 * @type {Map<string, { credentialProfileId: string, credentialProfileGeneration: number }>}
 */
const harnessProfiles = new Map();
let healthScopeVersion = 0;
let listingSyncSeq = 0;
let healthContextAvailable = false;

/**
 * Scopes one harness card to a managed account (null restores the legacy view). The shared cache
 * is dropped so the next read is account-scoped.
 *
 * @param {string} harnessId
 * @param {{ credentialProfileId: string, credentialProfileGeneration: number } | null} profile
 * @returns {void}
 */
export function setHarnessHealthProfile(harnessId, profile) {
  listingSyncSeq += 1;
  healthContextAvailable = true;
  if (storeHarnessProfile(harnessId, profile)) {
    healthCache.invalidate();
    // A changed default must repaint the open cards instead of waiting for the next manual refresh.
    const open = [...cards.values()].find((record) => expanded.has(record.harnessId)) || [...statisticsPanels.values()][0];
    if (open) void reloadCard(open, true);
  }
}

/**
 * Retains confirmed profile ids while making reads and clears fail closed until a
 * current authoritative listing succeeds.
 * @param {{ revision: number }} token
 * @returns {boolean}
 */
export function markHarnessHealthContextUnavailable(token) {
  if (!isCurrentHealthProfileTransaction(token)) return false;
  listingSyncSeq += 1;
  healthContextAvailable = false;
  healthScopeVersion += 1;
  healthCache.invalidate();
  return true;
}

/**
 * Stores one harness selection without touching the cache.
 *
 * @param {string} harnessId
 * @param {{ credentialProfileId: string, credentialProfileGeneration: number } | null} profile
 * @returns {boolean} whether the selection changed
 */
function storeHarnessProfile(harnessId, profile) {
  const id = String(harnessId || '').trim().toLowerCase();
  if (!id) return false;
  const next = profile?.credentialProfileId && Number.isSafeInteger(profile.credentialProfileGeneration)
    ? { credentialProfileId: profile.credentialProfileId, credentialProfileGeneration: profile.credentialProfileGeneration }
    : null;
  const prev = harnessProfiles.get(id) || null;
  if (prev?.credentialProfileId === next?.credentialProfileId
    && prev?.credentialProfileGeneration === next?.credentialProfileGeneration) return false;
  if (next) harnessProfiles.set(id, next); else harnessProfiles.delete(id);
  healthScopeVersion += 1;
  return true;
}

/**
 * Re-reads the account listing so a direct Harness-tab visit (or card expansion) never depends on
 * the Accounts tab having been opened. A failed listing is unknown context: retain the last
 * confirmed selection and block health reads rather than changing scope to legacy.
 *
 * @returns {Promise<{ revision: number, source: string } | false>}
 */
async function syncProfilesFromListing() {
  const syncSeq = ++listingSyncSeq;
  const transaction = beginHealthProfileTransaction('harness');
  try {
    const data = await getIntegrationProfiles();
    if (syncSeq !== listingSyncSeq || !isCurrentHealthProfileTransaction(transaction)) return false;
    if (!data?.ok) {
      healthContextAvailable = false;
      return false;
    }
    for (const harness of ACCOUNT_HARNESSES) storeHarnessProfile(harness, healthProfileOfHarness(data, harness));
    healthContextAvailable = true;
    return transaction;
  } catch {
    if (syncSeq === listingSyncSeq) healthContextAvailable = false;
    return false;
  }
}

/**
 * Current account selection of a harness card (a copy; null = legacy view).
 *
 * @param {string} harnessId
 * @returns {{ credentialProfileId: string, credentialProfileGeneration: number } | null}
 */
export function getHarnessHealthProfile(harnessId) {
  const profile = harnessProfiles.get(String(harnessId || '').trim().toLowerCase());
  return profile ? { ...profile } : null;
}

/**
 * Clears a lockout for the harness card, scoped to its selected account when there is one.
 *
 * @param {string} harnessId
 * @param {string} model
 * @returns {Promise<any>}
 */
export function clearHarnessLimitForCard(harnessId, model, scopeVersion = healthScopeVersion) {
  if (scopeVersion !== healthScopeVersion) return Promise.reject(new Error('health scope changed'));
  if (!healthContextAvailable) return Promise.reject(new Error('integration profile context unavailable'));
  return clearHarnessUsageLimit(harnessId, { model, profile: harnessProfiles.get(String(harnessId || '').trim().toLowerCase()) });
}

/**
 * Host view plus, for every harness with a selected account, that harness's entry re-read for the
 * account so the card (and its unlock button) reflect the account's own limits.
 *
 * @param {{ from: string, to: string, fresh?: boolean }} query
 * @returns {Promise<Record<string, any> | null>}
 */
export async function fetchHealthWithProfiles({ from, to, fresh }) {
  const transaction = await syncProfilesFromListing();
  if (!transaction) throw new Error('integration profile context unavailable');
  const scopeVersion = healthScopeVersion;
  const contextToken = listingSyncSeq;
  const isCurrent = () => scopeVersion === healthScopeVersion && contextToken === listingSyncSeq
    && healthContextAvailable && isCurrentHealthProfileTransaction(transaction);
  let base;
  try {
    base = await getHarnessHealth({ from, to, fresh });
    if (base && !base.ok) throw new Error(base.error || 'health request failed');
  } catch (error) {
    if (!isCurrent()) return null;
    // The listing sync above may have moved the scope after the cache captured it.
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { healthScopeVersion: scopeVersion });
  }
  if (!isCurrent()) return null;
  if (!base || harnessProfiles.size === 0) return base ? { ...base, healthScopeVersion: scopeVersion } : base;
  const harnesses = { ...base.harnesses };
  const entries = [...harnessProfiles];
  const results = await Promise.all(entries.map(([harness, profile]) => getHarnessHealth({ from, to, fresh, harness, profile }).catch(() => null)));
  if (!isCurrent()) return null;
  entries.forEach(([harness], index) => {
    const scoped = results[index];
    // A refused selection (stale generation, archived account) is never replaced by host data.
    harnesses[harness] = scoped?.ok && scoped.harnesses?.[harness] ? scoped.harnesses[harness] : null;
  });
  return { ...base, harnesses, healthScopeVersion: scopeVersion };
}

const healthCache = createHarnessHealthCache({
  // The wrapper keeps the request shape explicit for the UI contract test.
  fetchHealth: fetchHealthWithProfiles,
  rangeQuery: harnessHealthRangeQuery,
  ttlMs: HARNESS_HEALTH_CACHE_TTL_MS,
  getScopeVersion: () => healthScopeVersion,
  getPayloadScopeVersion: (data) => data.healthScopeVersion,
});

/**
 * Repaints one card from the cached payload and restores its sticky notice.
 *
 * @param {HealthCardRecord} record
 * @returns {void}
 */
function renderCard(record) {
  const payload = healthCache.getCached();
  if (!payload || payload.healthScopeVersion !== healthScopeVersion) return;
  renderedScopes.set(record, payload.healthScopeVersion);
  const entry = payload?.harnesses ? payload.harnesses[record.harnessId] : null;
  const model = buildHealthCardModel(entry, { now: Date.now(), lang: getCurrentLang() });
  record.card.innerHTML = renderHealthCardHtml(model, {
    t,
    lang: getCurrentLang(),
    harnessLabel: record.label,
  });
  record.card.hidden = false;
  record.state = 'ready';
  applyNotice(record);
  // Linked billing wallet (shown once per wallet); fills asynchronously.
  const billingSlot = document.createElement('div');
  billingSlot.setAttribute('data-harness-billing', record.harnessId);
  record.card.appendChild(billingSlot);
  void paintHarnessBilling(record.harnessId, billingSlot);
}

/**
 * @returns {void}
 */
function renderExpandedCards() {
  if (resetTimer) clearTimeout(resetTimer);
  let nextReset = Infinity;
  for (const record of cards.values()) {
    const entry = healthCache.getCached()?.harnesses?.[record.harnessId];
    const model = buildHealthCardModel(entry, { now: Date.now(), lang: getCurrentLang() });
    record.summary.hidden = !model.activeLimit;
    record.summary.textContent = model.activeLimit
      ? (model.activeLimit.resetConfirmed === false
        ? t('harnessHealth.rowBlockedUnconfirmed')
        : t('harnessHealth.rowBlocked', { time: model.activeLimit.resetTime }))
        + (model.activeLimit.model || model.activeLimit.quotaPool
          ? ` · ${t('harnessHealth.activeLimitModel', { model: model.activeLimit.model || model.activeLimit.quotaPool })}` : '')
      : '';
    if (model.activeLimit) nextReset = Math.min(nextReset, Date.parse(model.activeLimit.resetAt));
  }
  for (const id of expanded) {
    const record = cards.get(id);
    if (record && healthCache.hasCache()) renderCard(record);
  }
  if (healthCache.hasCache()) {
    for (const record of statisticsPanels.values()) {
      renderCard(record);
      const limit = buildHealthCardModel(healthCache.getCached()?.harnesses?.[record.harnessId]).activeLimit;
      if (limit) nextReset = Math.min(nextReset, Date.parse(limit.resetAt));
    }
  }
  if (Number.isFinite(nextReset)) resetTimer = setTimeout(renderExpandedCards, Math.min(2_147_483_647, Math.max(1, nextReset - Date.now() + 20)));
}

/**
 * The `hidden` attribute is protected by CSS; the state string only drives the
 * busy/error affordances.
 *
 * @param {{ card: HTMLElement, state: string, notice: string }} record
 * @param {'loading'|'error'} state
 * @returns {void}
 */
function setCardState(record, state) {
  renderedScopes.delete(record);
  record.state = state;
  record.card.hidden = false;
  if (state === 'loading') {
    record.card.innerHTML = '<div class="harness-health-panel">'
      + `<p class="harness-health-loading">${escapeForText(t('harnessHealth.loading'))}</p>`
      + noticeSlotHtml(record)
      + '</div>';
    return;
  }
  record.card.innerHTML = '<div class="harness-health-panel harness-health-error">'
    + `<p>${escapeForText(t('harnessHealth.loadFailed'))}</p>`
    + `<button type="button" class="harness-health-retry" data-action="retry">${escapeForText(t('harnessHealth.retry'))}</button>`
    + noticeSlotHtml(record)
    + '</div>';
}

/**
 * @param {{ notice: string }} record
 * @returns {string}
 */
function noticeSlotHtml(record) {
  return `<span class="harness-health-notice" data-role="notice" aria-live="polite">${escapeForText(record.notice)}</span>`;
}

/**
 * Local escape for the few strings injected outside the model renderer.
 *
 * @param {unknown} value
 * @returns {string}
 */
function escapeForText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Re-writes the sticky notice into whichever panel is currently mounted.
 *
 * @param {{ card: HTMLElement, notice: string }} record
 * @returns {void}
 */
function applyNotice(record) {
  const notice = record.card.querySelector('[data-role="notice"]');
  if (notice) notice.textContent = record.notice || '';
}

/**
 * Stores the notice on the record so a later re-render (including the error
 * state) can restore it. Without this, a forced refresh after "Unlock" would
 * erase the success message when the refresh fails.
 *
 * @param {{ card: HTMLElement, notice: string }} record
 * @param {string} message
 * @returns {void}
 */
function setNotice(record, message) {
  record.notice = message == null ? '' : String(message);
  applyNotice(record);
}

/**
 * Marks every expanded card as failed. The harness list is untouched.
 *
 * @returns {void}
 */
function markExpandedError() {
  for (const record of statisticsPanels.values()) setCardState(record, 'error');
  for (const id of expanded) {
    const record = cards.get(id);
    if (record) setCardState(record, 'error');
  }
}

/**
 * @param {HealthCardRecord} record
 * @returns {Promise<void>}
 */
async function loadAndRender(record) {
  setCardState(record, 'loading');
  try {
    const data = await healthCache.load(false);
    if (!data) return;
    renderExpandedCards();
  } catch {
    markExpandedError();
  }
}

/**
 * @param {HealthCardRecord} record
 * @param {boolean} force
 * @returns {Promise<void>}
 */
async function reloadCard(record, force) {
  setCardState(record, 'loading');
  try {
    const data = await healthCache.load(force);
    if (!data) return;
    renderExpandedCards();
  } catch {
    markExpandedError();
  }
}

/**
 * POSTs the manual unlock, drops the memoized payload and only then refreshes.
 * Dropping the cache first means a failing refresh can never re-render the
 * lockout that the POST just cleared.
 *
 * @param {HealthCardRecord} record
 * @param {string} model
 * @returns {Promise<void>}
 */
async function unlockHarness(record, model) {
  const unlockVersion = renderedScopes.get(record);
  if (unlockVersion === undefined || unlockVersion !== healthScopeVersion || !healthContextAvailable) return;
  const label = record.label || record.harnessId;
  if (!(await crConfirm(t('harnessHealth.unlockConfirm', { harness: label })))) return;
  if (unlockVersion !== healthScopeVersion || !healthContextAvailable) return;
  setNotice(record, t('harnessHealth.unlocking'));
  const button = record.card.querySelector('[data-action="unlock"]');
  if (button instanceof HTMLButtonElement) button.disabled = true;
  try {
    if (unlockVersion !== healthScopeVersion) throw new Error('health scope changed');
    const data = await clearHarnessLimitForCard(record.harnessId, model, unlockVersion);
    if (unlockVersion !== healthScopeVersion) return;
    if (!data?.ok) throw new Error(data?.error || 'clear failed');
    healthCache.invalidate();
    renderExpandedCards();
    await reloadCard(record, true);
    if (unlockVersion !== healthScopeVersion) return;
    setNotice(record, data.removed > 0 ? t('harnessHealth.unlockDone') : t('harnessHealth.unlockNone'));
  } catch {
    if (unlockVersion !== healthScopeVersion) return;
    const stillThere = record.card.querySelector('[data-action="unlock"]');
    if (stillThere instanceof HTMLButtonElement) stillThere.disabled = false;
    setNotice(record, t('harnessHealth.unlockFailed'));
  }
}

/**
 * Marks one unrecognized-error signature as reviewed. A 409 (a newer occurrence won
 * the race) keeps the entry visible; either way the card reloads from the server.
 *
 * @param {HealthCardRecord} record
 * @param {string} id
 * @param {string} version
 * @returns {Promise<void>}
 */
async function ackUnclassified(record, id, version) {
  try {
    const data = /** @type {{ ok?: boolean } | null} */ (await ackUnclassifiedError({ id, version: Number(version) || undefined }));
    healthCache.invalidate();
    await reloadCard(record, true);
    setNotice(record, data?.ok ? t('harnessHealth.unclassifiedAcked') : t('harnessHealth.unclassifiedAckStale'));
  } catch {
    setNotice(record, t('harnessHealth.unclassifiedAckFailed'));
  }
}

/**
 * Opens Settings → Usage grouped by harness (the closest supported filter).
 *
 * @param {string} _harnessId
 * @returns {void}
 */
function openUsageForHarness(_harnessId) {
  if (typeof document === 'undefined') return;
  const groupSelect = document.getElementById('usage-group-select');
  if (groupSelect instanceof HTMLSelectElement) {
    groupSelect.value = 'harness';
    groupSelect.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const tabBtn = document.querySelector('#settings-tabs [data-settings-tab="usage"]')
    || document.querySelector('.settings-tab[data-settings-tab="usage"]');
  if (tabBtn instanceof HTMLElement) tabBtn.click();
}

/**
 * Keeps the chevron's accessible name in sync with the open/closed state and
 * the active language.
 *
 * @param {{ toggle: HTMLElement, label: string }} record
 * @param {boolean} isOpen
 * @returns {void}
 */
function applyToggleLabel(record, isOpen) {
  const text = t(isOpen ? 'harnessHealth.toggleAriaHide' : 'harnessHealth.toggleAriaShow', { harness: record.label });
  record.toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  record.toggle.classList.toggle('is-open', isOpen);
  record.toggle.setAttribute('aria-label', text);
  record.toggle.title = text;
  const label = record.toggle.querySelector('[data-role="stats-label"]');
  if (label) label.textContent = t('harnessHealth.statistics');
}

/**
 * Appends the chevron + health card to one harness row. Safe to call again
 * after a list re-render: expanded state and cached data are preserved.
 *
 * @param {HTMLElement} itemEl the `.harness-setup-status-row` element
 * @param {string} harnessId
 * @param {string} label translated harness label
 * @returns {void}
 */
export function attachHarnessHealthRow(itemEl, harnessId, label) {
  if (typeof document === 'undefined' || !(itemEl instanceof HTMLElement)) return;
  const id = String(harnessId || '').trim().toLowerCase();
  if (!id) return;
  const safeLabel = String(label || id);

  const previous = cards.get(id);
  if (previous?.card?.isConnected) previous.card.remove();
  if (previous?.toggle?.isConnected) previous.toggle.remove();
  if (previous?.summary?.isConnected) previous.summary.remove();

  // Grid keeps drag/checkbox/status/usage/chevron on one line at 320–360 px;
  // the card spans the full width on the row underneath.
  itemEl.classList.add('harness-health-row');

  const isOpen = expanded.has(id);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = `harness-health-toggle${isOpen ? ' is-open' : ''}`;
  toggle.dataset.harnessId = id;
  toggle.setAttribute('aria-controls', `harness-health-card-${id}`);
  toggle.innerHTML = '<span data-role="stats-label"></span><span class="mdi mdi-chevron-down" aria-hidden="true"></span>';

  const summary = document.createElement('span');
  summary.className = 'harness-health-row-limit';
  summary.hidden = true;
  summary.setAttribute('role', 'status');

  const card = document.createElement('div');
  card.className = 'harness-health-card';
  card.id = `harness-health-card-${id}`;
  card.dataset.harnessId = id;
  card.hidden = !isOpen;

  const record = { harnessId: id, label: safeLabel, toggle, card, summary, state: 'idle', notice: '' };
  cards.set(id, record);
  applyToggleLabel(record, isOpen);

  itemEl.append(toggle, summary, card);
  // One cached request feeds all summaries; expanding statistics adds no read.
  void healthCache.load(false).then((data) => {
    if (data) renderExpandedCards();
  }).catch(() => { /* Unknown health must not imply a lockout. */ });

  toggle.addEventListener('click', () => {
    const open = !expanded.has(id);
    applyToggleLabel(record, open);
    if (!open) {
      expanded.delete(id);
      card.hidden = true;
      return;
    }
    expanded.add(id);
    card.hidden = false;
    if (healthCache.isCacheFresh()) {
      renderCard(record);
      return;
    }
    void loadAndRender(record);
  });

  bindCardActions(record);

  if (isOpen) {
    if (healthCache.isCacheFresh()) renderCard(record);
    else void loadAndRender(record);
  }

  ensureLanguageListener();
}


function bindCardActions(record) {
  record.card.addEventListener('click', (event) => {
    const raw = event.target;
    if (raw instanceof Element && raw.closest('[data-billing-open]')) {
      event.preventDefault();
      openUsageBilling();
      return;
    }
    const target = raw instanceof Element ? raw.closest('[data-action]') : null;
    if (!target) return;
    const action = target.getAttribute('data-action');
    if (action === 'refresh' || action === 'retry') {
      event.preventDefault();
      void reloadCard(record, true);
    } else if (action === 'unlock') {
      event.preventDefault();
      void unlockHarness(record, target.getAttribute('data-model') || '');
    } else if (action === 'ack-unclassified') {
      event.preventDefault();
      void ackUnclassified(record, target.getAttribute('data-id') || '', target.getAttribute('data-version') || '');
    } else if (action === 'details') {
      event.preventDefault();
      openUsageForHarness(record.harnessId);
    }
  });
}

/** Opens the dedicated statistics tab without replacing the overview row. */
export async function showHarnessStatistics(harnessId) {
  const card = document.querySelector(`.settings-section[data-settings-tab="harness-${harnessId}-stats"] [data-role="harness-statistics"]`);
  if (!(card instanceof HTMLElement)) return;
  let record = statisticsPanels.get(harnessId);
  if (!record || record.card !== card) {
    const label = document.querySelector(`#settings-harness-tabs [data-harness-tab="${harnessId}"]`)?.textContent || harnessId;
        record = { harnessId, label, card, state: 'idle', notice: '' };
    statisticsPanels.set(harnessId, record);
    bindCardActions(record);
  }
  ensureLanguageListener();
  await loadAndRender(record);
}


function ensureLanguageListener() {
  if (!langListenerWired && typeof window !== 'undefined') {
    langListenerWired = true;
    window.addEventListener('cr-lang-changed', () => {
      for (const [cardId, cardRecord] of cards) {
        if (cardRecord) applyToggleLabel(cardRecord, expanded.has(cardId));
      }
      if (!healthCache.hasCache()) return;
      renderExpandedCards();
      for (const openId of expanded) {
        const openRecord = cards.get(openId);
        if (openRecord) renderCard(openRecord);
      }
    });
  }
}
