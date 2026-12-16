/**
 * One swipe picker on top of a provider settings page (Keys, Models,
 * Permissions, Statistics) switches the same page between harnesses, so the
 * sidebar lists those pages once instead of once per harness.
 *
 * A context header on the page names the harness being configured and its state.
 * Both only browse: they never change which harness or model runs a task.
 */
import { SETTINGS_CATEGORIES, SETTINGS_SUBCATEGORIES } from './settingsCategories.js';
import { buildSettingsTree, harnessIdForSettingsTab } from './settingsTreeModel.js';
import { resolveSettingsNodeIcon } from './settingsTreeIcons.js';
import { getSharedSpaNavigation } from '../../app/appShell/spaNavigationBridge.js';
import { remapSettingsTab } from '../../../lib/spa-routes.js';
import { listHarnessUiMeta } from '../../core/harness/harnessUiRegistry.js';
import { buildHarnessContext } from './settingsHarnessState.js';
import { settingsScopeLabel } from './settingsScopeBadges.js';
import { t } from '../../i18n/index.js';

const STORAGE_KEY = 'cretli-settings-harness';
/** Logos drawn black on transparent need inverting on the matching theme (same rule as the sidebar). */
const INVERT_DARK = new Set(['sdk', 'opencode']);
const INVERT_LIGHT = new Set(['codex']);

const tree = buildSettingsTree(SETTINGS_CATEGORIES, SETTINGS_SUBCATEGORIES);

/** Harness last chosen in the picker, used when the sidebar opens a provider page. */
export function readChosenHarness() {
  try { return localStorage.getItem(STORAGE_KEY) || ''; } catch (_) { return ''; }
}

/** @param {string} id */
function rememberHarness(id) {
  try { localStorage.setItem(STORAGE_KEY, id); } catch (_) {}
}

/** Lazy so importing the picker does not pull the whole API client graph. */
async function readHarnessStatus() {
  const api = await import('../../core/api/index.js');
  const data = await api.getSettings();
  return data?.harnessStatus || null;
}

/** @param {HTMLElement} content */
function createContextHeader(content) {
  const header = document.createElement('div');
  header.id = 'settings-harness-context';
  header.hidden = true;
  const part = (tag, className) => {
    const element = document.createElement(tag);
    element.className = className;
    header.append(element);
    return element;
  };
  const parts = {
    header,
    title: part('h2', 'settings-harness-context-title'),
    pages: part('nav', 'cr-tabs settings-provider-pages'),
    state: part('p', 'settings-harness-context-state'),
    note: part('p', 'settings-harness-context-note'),
    warning: part('p', 'settings-harness-context-warning'),
  };
  parts.state.setAttribute('role', 'status');
  // Inside the scroll box, so the header never eats the height of a phone screen.
  const sections = content.querySelector(':scope > .settings-sections');
  if (sections) sections.prepend(header);
  else content.append(header);
  return parts;
}

/**
 * @param {{ loadStatus?: () => Promise<Record<string, any> | null> }} [options]
 */
export function initSettingsHarnessPicker({ loadStatus = readHarnessStatus } = {}) {
  const content = document.querySelector('#settings-panel .settings-content');
  if (!content || document.getElementById('settings-harness-picker')) return;
  const picker = /** @type {any} */ (document.createElement('cr-swipe-picker'));
  picker.id = 'settings-harness-picker';
  picker.hidden = true;
  const nav = content.querySelector(':scope > .settings-nav');
  if (nav) nav.after(picker);
  else content.prepend(picker);
  const context = createContextHeader(/** @type {HTMLElement} */ (content));

  const providers = (tree.find(node => node.id === 'harness')?.children || [])
    .filter(node => /^harness-[a-z]+$/.test(node.id) && node.id !== 'harness-overview');
  const items = () => {
    const light = document.body.classList.contains('theme-light');
    return providers.map(node => {
      const id = node.id.slice('harness-'.length);
      const icon = resolveSettingsNodeIcon(node);
      return {
        value: id,
        label: t(node.labelKey),
        iconSrc: icon?.kind === 'img' ? icon.src : '',
        iconInvert: light ? INVERT_LIGHT.has(id) : INVERT_DARK.has(id),
      };
    });
  };

  let tab = '';
  /** `undefined` until the first read answers, `null` when it failed. */
  let status;
  let statusSeq = 0;

  const renderContext = () => {
    const id = harnessIdForSettingsTab(tree, tab);
    context.header.hidden = !id;
    const meta = id && listHarnessUiMeta().find(entry => entry.id === id);
    if (!meta) { context.header.hidden = true; return; }
    const view = buildHarnessContext({
      tab,
      harness: { id, label: t(meta.settingsLabelKey), statusMissingKey: meta.statusMissingKey },
      status,
      scopeLabel: settingsScopeLabel('global'),
      t,
    });
    context.title.textContent = view.title;
    context.state.textContent = view.stateText;
    context.state.setAttribute('data-state', view.state);
    context.note.textContent = view.note;
    context.warning.textContent = view.warning;
    context.warning.hidden = !view.warning;
  };

  const refreshStatus = async () => {
    const seq = ++statusSeq;
    let next = null;
    try { next = await loadStatus(); } catch (_) {}
    if (seq !== statusSeq) return;
    status = next || null;
    renderContext();
  };

  /** @param {string} nextTab */
  const sync = (nextTab) => {
    tab = remapSettingsTab(nextTab || '');
    const id = harnessIdForSettingsTab(tree, tab);
    picker.hidden = !id;
    renderContext();
    if (!id) return;
    const provider = providers.find(node => node.id === `harness-${id}`);
    context.pages.setAttribute('aria-label', t('settings.category.harness'));
    context.pages.replaceChildren(...provider.children.map(leaf => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cr-tab';
      button.dataset.providerPage = leaf.tab;
      button.textContent = t(`settings.ai.pages.${leaf.id.slice(provider.id.length + 1)}`);
      button.title = t(leaf.labelKey);
      if (leaf.tab === tab) {
        button.classList.add('active');
        button.setAttribute('aria-current', 'page');
      }
      button.addEventListener('click', () => {
        void (/** @type {any} */ (getSharedSpaNavigation()))?.navigate({ panel: 'settings', settingsTab: leaf.tab }, { explicit: true });
      });
      return button;
    }));
    rememberHarness(id);
    picker.label = t('settings.tabsHarness');
    picker.items = items();
    picker.value = id;
  };
  /** @param {string} nextTab */
  const visit = (nextTab) => {
    sync(nextTab);
    if (!picker.hidden) void refreshStatus();
  };

  picker.addEventListener('cr-change', (/** @type {CustomEvent} */ event) => {
    const next = String(event.detail?.value || '');
    const current = harnessIdForSettingsTab(tree, tab);
    if (!next || !current || next === current) return;
    // Stay on the same page (Keys, Models, ...) of the newly chosen harness.
    const suffix = tab.slice(`harness-${current}`.length);
    rememberHarness(next);
    void (/** @type {any} */ (getSharedSpaNavigation()))?.navigate({ panel: 'settings', settingsTab: `harness-${next}${suffix}` }, { explicit: true });
  });
  window.addEventListener('cr-settings-tab-changed', (event) => visit(/** @type {CustomEvent} */ (event).detail?.tabId));
  // A saved key answers with a fresh snapshot, which beats any read still in flight.
  window.addEventListener('cretli-harness-status', (event) => {
    statusSeq += 1;
    status = /** @type {CustomEvent} */ (event).detail || null;
    renderContext();
  });
  window.addEventListener('cr-lang-changed', () => sync(tab));
  visit(document.getElementById('settings-panel')?.dataset.activeSettingsTab || '');
}
