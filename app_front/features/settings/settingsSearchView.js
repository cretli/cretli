import { collectSearchFields, watchSearchField } from './settingsSearchFields.js';
import { resolveSettingsSectionTab } from './settingsEmbeddedPanels.js';
import { remapSettingsTab } from '../../../lib/spa-routes.js';
import { SETTINGS_SUBCATEGORIES } from './settingsCategories.js';
import { buildSettingsSearchIndex, filterSettingsSearch, normalizeSettingsSearch, searchTerms, SETTINGS_CATEGORIES } from './settingsSearch.js';
import { getSharedSpaNavigation } from '../../app/appShell/spaNavigationBridge.js';
import { isStatusParserPanelEnabled } from '../../app/appShell/panelRouter.js';
import { t } from '../../i18n/index.js';

const SCOPE_LABEL_KEYS = { global: 'scopeGlobal', server: 'scopeServer', workspace: 'scopeWorkspace', folder: 'scopeFolder', 'per-item': 'scopePerItem', browser: 'scopeBrowser' };

function highlight(element, value, terms) {
  const text = normalizeSettingsSearch(value);
  const ranges = [];
  for (const term of terms) {
    for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) {
      ranges.push([i, i + term.length]);
    }
  }
  let offset = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (end <= offset) continue;
    const mark = document.createElement('mark');
    mark.textContent = value.slice(Math.max(start, offset), end);
    element.append(value.slice(offset, start), mark);
    offset = end;
  }
  element.append(value.slice(offset));
}

const PAGE_SIZE = 30;

export function initSettingsSearch(options = {}) {
  const nav = options.nav || document.getElementById('settings-tabs');
  const sidebar = options.sidebar || document.querySelector('.settings-category-sidebar');
  if (!nav || !sidebar) return;
  const input = /** @type {import('../../components/ui/cr-bar-input.js').CrBarInput} */ (options.input || document.createElement('cr-bar-input'));
  if (!input.id) input.id = 'settings-category-search';
  input.type = 'search';
  input.setAttribute('data-i18n-placeholder', 'settings.searchPlaceholder');
  input.setAttribute('data-i18n-aria', 'settings.searchPlaceholder');
  input.setAttribute('aria-label', t('settings.searchPlaceholder'));
  input.setAttribute('placeholder', t('settings.searchPlaceholder'));
  const results = document.createElement('div');
  results.id = 'settings-search-results';
  results.setAttribute('role', 'list');
  results.setAttribute('aria-label', t('settings.searchResults'));
  const empty = document.createElement('p');
  empty.setAttribute('role', 'status');
  empty.dataset.i18n = 'settings.searchEmpty';
  empty.textContent = t('settings.searchEmpty');
  empty.hidden = true;
  if (!options.input) sidebar.prepend(input);
  const summary = document.createElement('div');
  summary.className = 'settings-search-summary';
  summary.hidden = results.hidden = true;
  const count = document.createElement('span');
  count.setAttribute('role', 'status');
  const clear = document.createElement('button');
  clear.type = 'button';
  summary.append(count, clear);
  const more = document.createElement('button');
  more.type = 'button';
  more.hidden = true;
  more.className = 'settings-search-more';
  sidebar.prepend(summary, empty, results, more);
  const panel = document.getElementById('settings-panel');
  if (!panel) return;
  let labels = [];
  let recent = [];
  let pending;
  let limit = PAGE_SIZE;
  let showRecent = false;
  let index;
  let indexedDevMode;
  function getIndex() {
    const devMode = isStatusParserPanelEnabled();
    if (!index || indexedDevMode !== devMode) {
      const pages = SETTINGS_SUBCATEGORIES.filter(node => node.id !== 'harness-overview' && (devMode || !node.devOnly));
      recent = [];
      labels = collectSearchFields(panel, t);
      index = buildSettingsSearchIndex(SETTINGS_CATEGORIES, [
        ...labels.map(({ label, tab, target }, targetId) => {
          const scope = target?.closest('[data-settings-scope]')?.dataset.settingsScope;
          return { targetId, tab, label, ...(scope && tab === 'workspace-browser' ? { scopes: [scope] } : {}) };
        }),
        ...pages.map(node => ({ nodeId: node.id, tab: node.tab, label: t(node.labelKey) })),
      ], t);
      const destinations = new Set();
      index = index.filter(record => {
        const id = record.tab + ':' + record.title;
        if (destinations.has(id)) return false;
        destinations.add(id);
        return true;
      });
      indexedDevMode = devMode;
    }
    return index;
  }
  function render(extend = false) {
    const query = String(input.value || '').trim();
    const terms = searchTerms(query);
    if (!extend) limit = PAGE_SIZE;
    if (showRecent && recent.length && indexedDevMode !== isStatusParserPanelEnabled()) recent = [];
    const candidates = query ? filterSettingsSearch(getIndex(), query) : showRecent ? recent : [];
    const matches = options.matchesScope ? candidates.filter(row => options.matchesScope(row.scopes)) : candidates;
    if (!extend && (query || matches.length)) sidebar.scrollTop = 0;
    options.onFilter?.(query, matches);
    const fragment = document.createDocumentFragment();
    summary.hidden = results.hidden = !matches.length;
    clear.hidden = !!query;
    clear.textContent = t('settings.searchClearHistory');
    count.textContent = query ? t('settings.searchCount', { count: matches.length }) : t('settings.searchRecent');
    more.hidden = matches.length <= limit;
    more.textContent = t('settings.searchMore');
    empty.hidden = !query || matches.length > 0;
    // Keep the best hit first, then group equally visible results by destination.
    const groups = new Map();
    for (const result of matches) {
      const key = query ? result.tab : result;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(result);
    }
    let previousTab;
    for (const result of [...groups.values()].flat().slice(0, limit)) {
      const row = document.createElement('div');
      row.setAttribute('role', 'listitem');
      const button = document.createElement('button');
      button.type = 'button';
      const title = document.createElement('strong');
      if (query && previousTab && previousTab !== result.tab) row.className = 'settings-search-group-start';
      previousTab = result.tab;
      highlight(title, result.label, terms);
      const detail = document.createElement('small');
      const scopeLabels = (result.scopes || []).map((scope) => t(`settings.${SCOPE_LABEL_KEYS[scope]}`)).join(' / ');
      highlight(detail, [result.path, scopeLabels].filter(Boolean).join(' · '), terms);
      button.append(title, detail);
      button.addEventListener('click', async () => {
        pending?.abort();
        const request = new AbortController();
        pending = request;
        const field = labels[result.targetId];
        await (/** @type {any} */ (getSharedSpaNavigation()))?.navigate({ panel: 'settings', settingsTab: result.tab }, { explicit: true });
        const active = () => !request.signal.aborted && panel.classList.contains('active')
          && panel.dataset.activeSettingsTab === remapSettingsTab(result.tab);
        if (!active()) return;
        recent = [result, ...recent.filter(item => item !== result)].slice(0, 5);
        panel.querySelectorAll('.settings-search-highlight').forEach(node => node.classList.remove('settings-search-highlight'));
        let target;
        if (result.tab === 'diagnostics-performance' && (field || result.section)) {
          const { tempFilesSearchTarget } = await import('./performanceSettings.js');
          target = await tempFilesSearchTarget();
        }
        if (!active()) return;
        if (field) watchSearchField(panel, field, resolveSettingsSectionTab(result.tab), request.signal, reveal);
        else if (target) reveal(target);

        function reveal(target) {
          if (!active() || !target.isConnected) return;
          target.classList.add('settings-search-highlight');
          target.scrollIntoView({ block: 'center' });
          if (target.tabIndex < 0 && !target.hasAttribute('tabindex') && !target.matches('cr-bar-button,cr-checkbox,cr-bar-input,cr-bar-select')) {
            target.setAttribute('tabindex', '-1');
            target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
          }
          const control = target.shadowRoot?.querySelector('input,button,select,textarea');
          (control || target).focus({ preventScroll: true });
        }
      });
      row.append(button);
      fragment.append(row);
    }
    results.replaceChildren(fragment);
  }
  more.addEventListener('click', () => {
    const firstNew = limit;
    limit += PAGE_SIZE;
    render(true);
    results.querySelectorAll('button')[firstNew]?.focus();
  });
  clear.addEventListener('click', () => {
    recent = [];
    render();
    input.focus();
  });
  input.addEventListener('focus', () => {
    showRecent = true;
    if (!input.value && recent.length) render();
  });
  input.addEventListener('input', () => {
    pending?.abort();
    showRecent = true;
    render();
  });
  function onKeydown(rawEvent) {
    const event = /** @type {KeyboardEvent} */ (rawEvent);
    if (event.isComposing || !['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return;
    const buttons = [...results.querySelectorAll('button')];
    if (event.key === 'Escape' && (input.value || !results.hidden)) {
      event.preventDefault();
      event.stopPropagation();
      input.value = '';
      input.focus();
      showRecent = false;
      render();
    } else if (['ArrowDown', 'ArrowUp'].includes(event.key) && buttons.length && (event.composedPath().includes(input) || event.composedPath().includes(results))) {
      event.preventDefault();
      const current = buttons.findIndex(button => button === document.activeElement);
      const next = current < 0 ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1)
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
    } else if (event.key === 'Enter' && event.composedPath().includes(input) && buttons.length) {
      event.preventDefault();
      buttons[0].click();
    }
  }
  sidebar.addEventListener('keydown', onKeydown);
  input.addEventListener('keydown', onKeydown);
  window.addEventListener('cr-settings-scope-filter', () => {
    pending?.abort();
    render();
  });
  window.addEventListener('cr-lang-changed', () => {
    recent = [];
    index = undefined;
    results.setAttribute('aria-label', t('settings.searchResults'));
    render();
  });
}
