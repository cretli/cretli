/**
 * Settings → Usage sub-views (Overview / Analysis / Billing / Limits /
 * Delegations / Settings): which hosts are visible, the remembered choice and
 * the tab bar wiring. Loading lives in `usageSettings.js`; this module only
 * switches what is shown.
 */

import { getUsagePlanLimits } from '../../core/api/index.js';
import { t, getCurrentLang } from '../../i18n/index.js';
import { renderPlanLimitsView, renderPlanLoading } from './planLimitsView.js';
import { renderUsage } from './usageDom.js';

/** Sub-views of Settings → Usage, in tab order. */
export const USAGE_VIEWS = Object.freeze(['overview', 'keys', 'analysis', 'billing', 'limits', 'delegations', 'settings']);
const USAGE_VIEW_STORAGE_KEY = 'cretli-usage-view';

/**
 * @param {unknown} view
 * @returns {string}
 */
export function normalizeUsageView(view) {
  return USAGE_VIEWS.includes(String(view)) ? String(view) : 'overview';
}

/** @returns {string} */
export function readStoredUsageView() {
  try {
    return normalizeUsageView(typeof localStorage !== 'undefined' ? localStorage.getItem(USAGE_VIEW_STORAGE_KEY) : '');
  } catch {
    return 'overview';
  }
}

/** @param {string} view */
export function storeUsageView(view) {
  try {
    localStorage.setItem(USAGE_VIEW_STORAGE_KEY, normalizeUsageView(view));
  } catch {
    /* the remembered view is a convenience */
  }
}

/** @returns {HTMLElement|null} */
export function getUsageSection() {
  if (typeof document === 'undefined') return null;
  return document.querySelector('.settings-section[data-settings-tab="usage"]');
}

/**
 * Show one sub-view. Hosts list the views they belong to in `data-usage-view`
 * (the filter bar serves Overview and Analysis); `data-usage-view-part`
 * splits the shared ledger content between those two.
 *
 * @param {string} view
 * @param {ParentNode|null} [root]
 * @returns {void}
 */
export function applyUsageView(view, root = getUsageSection()) {
  if (!root) return;
  for (const host of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-usage-view]'))) {
    const views = String(host.getAttribute('data-usage-view') || '').split(/\s+/);
    host.hidden = !views.includes(view);
  }
  for (const part of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-usage-view-part]'))) {
    part.hidden = part.getAttribute('data-usage-view-part') !== view;
  }
  for (const tab of /** @type {NodeListOf<HTMLElement>} */ (root.querySelectorAll('[data-usage-view-tab]'))) {
    const selected = tab.getAttribute('data-usage-view-tab') === view;
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    tab.tabIndex = selected ? 0 : -1;
  }
  const shared = root.querySelector('#usage-view-overview');
  if (shared) shared.setAttribute('aria-labelledby', `usage-view-tab-${view === 'analysis' ? 'analysis' : 'overview'}`);
}

/**
 * Sub-view tabs: click selects, Left/Right/Home/End move between tabs
 * (WAI-ARIA tabs pattern with automatic activation).
 *
 * @param {(view: string) => void} onSelect
 * @returns {void}
 */
export function wireUsageViewTabs(onSelect) {
  const root = getUsageSection();
  if (!root) return;
  const tabs = /** @type {HTMLElement[]} */ ([...root.querySelectorAll('[data-usage-view-tab]')]);
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      // On a phone the last tabs sit past the edge of the scrolling tab bar.
      tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      onSelect(normalizeUsageView(tab.getAttribute('data-usage-view-tab')));
    });
    tab.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
      const index = tabs.indexOf(tab);
      let next = -1;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      tabs[next].focus();
      tabs[next].scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      onSelect(normalizeUsageView(tabs[next].getAttribute('data-usage-view-tab')));
    });
  }
}

const SHOW_HOURLY_KEY = 'cretli-usage-show-hourly';
let refreshId = 0;

export async function refreshPlanLimitsPanel(force = false) {
  const planEl = document.getElementById('usage-plan-limits');
  if (!planEl) return;
  const id = ++refreshId;
  const reload = document.getElementById('usage-limits-reload');
  const setBusy = busy => {
    if (id !== refreshId) return;
    reload?.toggleAttribute('disabled', busy);
    planEl.setAttribute('aria-busy', String(busy));
  };
  if (reload) reload.onclick = () => refreshPlanLimitsPanel(true);
  setBusy(true);
  renderUsage(planEl, renderPlanLoading(t));
  try {
    const snapshot = await getUsagePlanLimits({ scope: 'accounts' });
    if (id !== refreshId) return;
    if (!snapshot?.ok) throw new Error('limits');
    const accounts = (snapshot.accounts || []).map(account => ({
      ...account, status: ['claude', 'codex'].includes(account.harness) ? 'loading' : '',
    }));
    const state = { ...snapshot, accounts, statuses: {}, refreshing: true, failed: false };
    let showHourly = false;
    try { showHourly = localStorage.getItem(SHOW_HOURLY_KEY) === '1'; } catch { /* optional preference */ }
    const onToggleHourly = checked => {
      showHourly = checked;
      try { localStorage.setItem(SHOW_HOURLY_KEY, checked ? '1' : '0'); } catch { /* keep in memory */ }
      draw();
    };
    const draw = () => {
      if (id !== refreshId) return;
      const busy = state.refreshing || accounts.some(a => a.status === 'loading')
        || Object.values(state.statuses).includes('loading');
      setBusy(busy);
      renderUsage(planEl, renderPlanLimitsView(state, { t, lang: getCurrentLang(), onRefresh, showHourly, onToggleHourly }));
    };
    async function refreshLocal(harness = '') {
      if (harness) state.statuses[harness] = 'loading';
      draw();
      try {
        const local = await getUsagePlanLimits({ scope: 'local', harness, force: !!harness || force });
        if (!local?.ok) throw new Error('limits');
        if (harness) {
          for (const key of ['planLimits', 'lockouts']) {
            state[key] = [...state[key].filter(row => row.harness !== harness),
              ...local[key].filter(row => row.harness === harness)];
          }
          if (harness === 'codex') state.codex = local.codex;
          if (harness === 'claude' && typeof local.claudeLoginEmail === 'string') {
            state.localLabels = { ...state.localLabels, claude: local.claudeLoginEmail };
          }
          state.statuses[harness] = local.statuses?.[harness] || 'unavailable';
        } else {
          Object.assign(state, local);
        }
      } catch {
        if (harness) state.statuses[harness] = 'unavailable';
        else state.failed = true;
      }
      if (!harness) state.refreshing = false;
      draw();
    }
    async function refreshAccount(account, manual) {
      account.status = 'loading';
      draw();
      try {
        const result = await getUsagePlanLimits({ scope: 'accounts', profile: account, force: manual });
        if (!result?.ok || !result.status) throw new Error('limits');
        Object.assign(account, result);
      } catch { account.status = 'unavailable'; }
      draw();
    }
    function onRefresh(harness, account) {
      if (id !== refreshId) return;
      if (account) {
        if (account.status !== 'loading') void refreshAccount(account, true);
      } else if (!state.refreshing && state.statuses[harness] !== 'loading') {
        void refreshLocal(harness);
      }
    }
    // Limit automatic reads to one additional CLI process at a time.
    async function refreshAccounts() {
      for (const account of accounts) {
        if (id !== refreshId) return;
        if (account.status === 'loading') await refreshAccount(account, force);
      }
    }
    await Promise.all([refreshLocal(), refreshAccounts()]);
  } catch {
    if (id === refreshId) renderUsage(planEl, t('usage.sectionLoadFailed'));
    setBusy(false);
  }
}
