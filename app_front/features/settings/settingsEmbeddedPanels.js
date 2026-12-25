import { isMcpOperatorSettingsTab, isWatcherSettingsTab, remapSettingsTab } from '../../../lib/spa-routes.js';

/**
 * Settings tabs backed by full-stage ops/diagnostic panels.
 * Opening these tabs in Settings mounts the real panel inside Settings while
 * direct top-level routes (`/projects`, `/fleet`, `/logs`,
 * `/instances`, `/tests`) continue to render the same panel standalone.
 */
export const SETTINGS_EMBEDDED_PANELS = Object.freeze({
  'integrations-ssh': 'projects',
  'integrations-fleet': 'fleet',
  'diagnostics-logs': 'logs',
  'diagnostics-instances': 'instances',
  'diagnostics-tests': 'tests',
});

/** Settings Usage tree tabs -> internal Usage sub-view id. */
export const SETTINGS_USAGE_TAB_VIEWS = Object.freeze({
  usage: 'overview',
  'usage-api-keys': 'keys',
  'usage-analytics': 'analysis',
  'usage-billing': 'billing',
  'usage-limits': 'limits',
  'usage-delegations': 'delegations',
  'usage-settings': 'settings',
});

/**
 * Maps tabs that share a single multi-view DOM container to that section's tab id.
 * Watcher and MCP Operator sub-tabs are handled by their route helpers.
 */
export const SETTINGS_SECTION_FALLBACK_MAP = Object.freeze({
  'usage-api-keys': 'usage',
  'usage-analytics': 'usage',
  'usage-billing': 'usage',
  'usage-limits': 'usage',
  'usage-delegations': 'usage',
  'usage-settings': 'usage',
});

/**
 * Synchronously switch the Usage sub-view DOM inside `<section data-settings-tab="usage">`
 * so clicking any of the 6 Usage tree leaves immediately renders its matching sub-view
 * before the deferred Usage data chunk finishes loading.
 *
 * @param {string} tabId
 * @param {Document | null | undefined} [doc]
 * @returns {string} resolved Usage view id or '' when tabId is not a Usage tab
 */
export function syncSettingsUsageSubView(tabId, doc = typeof document !== 'undefined' ? document : null) {
  const resolved = remapSettingsTab(tabId);
  const view = SETTINGS_USAGE_TAB_VIEWS[resolved] || '';
  if (!view || !doc?.querySelector) return view;
  const root = doc.querySelector('.settings-section[data-settings-tab="usage"]');
  if (!root) return view;
  root.querySelectorAll?.('[data-usage-view]')?.forEach((host) => {
    const views = String(host.getAttribute('data-usage-view') || '').split(/\s+/);
    /** @type {HTMLElement} */ (host).hidden = !views.includes(view);
  });
  root.querySelectorAll?.('[data-usage-view-part]')?.forEach((part) => {
    /** @type {HTMLElement} */ (part).hidden = part.getAttribute('data-usage-view-part') !== view;
  });
  root.querySelectorAll?.('[data-usage-view-tab]')?.forEach((tab) => {
    const selected = tab.getAttribute('data-usage-view-tab') === view;
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    /** @type {HTMLElement} */ (tab).tabIndex = selected ? 0 : -1;
  });
  const shared = root.querySelector?.('#usage-view-overview');
  if (shared) shared.setAttribute('aria-labelledby', `usage-view-tab-${view === 'analysis' ? 'analysis' : 'overview'}`);
  return view;
}

/**
 * @param {string} tabId
 * @returns {string} panel id or '' when the tab uses a regular settings section
 */
export function embeddedPanelForSettingsTab(tabId) {
  const resolved = remapSettingsTab(tabId);
  return SETTINGS_EMBEDDED_PANELS[resolved] || '';
}

/**
 * Resolve the DOM `<section data-settings-tab="...">` id rendered for a settings tab.
 * Returns '' for embedded ops/diagnostic panels (they mount in `#settings-embedded-panel-host`).
 *
 * @param {string} tabId
 * @returns {string}
 */
export function resolveSettingsSectionTab(tabId) {
  const resolved = remapSettingsTab(tabId);
  if (!resolved || SETTINGS_EMBEDDED_PANELS[resolved]) return '';
  if (isWatcherSettingsTab(resolved)) return 'watcher';
  if (isMcpOperatorSettingsTab(resolved)) return 'mcp-operator';
  return SETTINGS_SECTION_FALLBACK_MAP[resolved] || resolved;
}

/** @type {WeakMap<Document, { panelId: string, panel: HTMLElement, anchor: Comment }>} */
const mountedByDocument = new WeakMap();

/**
 * Ensure the host container sibling to `.settings-sections` exists.
 *
 * @param {Document} doc
 * @returns {{ host: HTMLElement | null, sections: HTMLElement | null }}
 */
function resolveHostAndSections(doc) {
  const settingsPanel = doc?.getElementById?.('settings-panel');
  const content = settingsPanel?.querySelector?.('.settings-content') || null;
  const sections = /** @type {HTMLElement | null} */ (content?.querySelector?.('.settings-sections') || null);
  if (!content || !sections) return { host: null, sections };
  let host = /** @type {HTMLElement | null} */ (doc.getElementById('settings-embedded-panel-host'));
  if (!host) {
    host = doc.createElement('div');
    host.id = 'settings-embedded-panel-host';
    host.className = 'settings-embedded-panel-host';
    host.hidden = true;
    sections.after(host);
  }
  return { host, sections };
}

/**
 * Restore any embedded panel back to its original location in the document.
 *
 * @param {Document | null | undefined} [doc]
 * @returns {string} restored panel id or ''
 */
export function restoreEmbeddedSettingsPanel(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return '';
  const mounted = mountedByDocument.get(doc);
  const { host, sections } = resolveHostAndSections(doc);
  if (host) host.hidden = true;
  if (sections) sections.hidden = false;
  if (!mounted) return '';
  mountedByDocument.delete(doc);
  const { panelId, panel, anchor } = mounted;
  panel.classList.remove('is-settings-embedded', 'active');
  if (anchor.parentNode) {
    anchor.parentNode.insertBefore(panel, anchor);
    anchor.remove();
  } else if (doc.body && panel.parentNode !== doc.body) {
    doc.body.appendChild(panel);
  }
  return panelId;
}

/**
 * Mount a full-stage ops/diagnostic panel inside the Settings content pane.
 *
 * @param {string} panelId
 * @param {Document | null | undefined} [doc]
 * @returns {boolean}
 */
export function mountEmbeddedSettingsPanel(panelId, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || !panelId) return false;
  const current = mountedByDocument.get(doc);
  const { host, sections } = resolveHostAndSections(doc);
  if (!host || !sections) return false;
  if (current && current.panelId === panelId && current.panel.parentNode === host) {
    sections.hidden = true;
    host.hidden = false;
    current.panel.classList.add('is-settings-embedded', 'active');
    return true;
  }
  if (current) restoreEmbeddedSettingsPanel(doc);
  const panel = /** @type {HTMLElement | null} */ (doc.getElementById(`${panelId}-panel`));
  if (!panel) return false;
  const anchor = doc.createComment(`settings-panel-anchor:${panelId}`);
  if (panel.parentNode) {
    panel.parentNode.insertBefore(anchor, panel);
  }
  host.appendChild(panel);
  panel.classList.add('is-settings-embedded', 'active');
  sections.hidden = true;
  host.hidden = false;
  mountedByDocument.set(doc, { panelId, panel, anchor });
  return true;
}

/**
 * @param {Document | null | undefined} [doc]
 * @returns {string}
 */
export function getMountedEmbeddedSettingsPanelId(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return '';
  return mountedByDocument.get(doc)?.panelId || '';
}
