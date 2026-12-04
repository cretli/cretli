/**
 * `settings` chat widget: one Settings section embedded in a chat card, so the human can act on it
 * (for example reinstall the Windows helper) without leaving the chat. Shared by the server (props
 * check, plain-text fallback) and the browser renderer, so it has no Node imports.
 *
 * The widget only renders the same section code as the Settings page; every action is a human click
 * on that section's own REST routes (session + CSRF). `widget_show` reads, it never changes a setting.
 */

/**
 * Sections that can be embedded, keyed by their Settings tab id (`settingsCategories.js`). A section
 * is listed here only once its front-end module can mount into a chat card next to the Settings page.
 */
export const SETTINGS_WIDGET_SECTIONS = Object.freeze({
  'connection-network': Object.freeze({
    tabs: Object.freeze(['status', 'exposures', 'diagnostics', 'policy']),
    labelKey: 'settings.connectionTabNetwork',
  }),
  // Compact Watcher card for the chat's own workspace (mode, pause, live cycles, decision log).
  watcher: Object.freeze({
    tabs: Object.freeze(['status']),
    labelKey: 'settings.category.watcher',
  }),
});

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {Record<string, any> | null | undefined} props
 * @returns {{ section: string, tab: string, supported: boolean }}
 */
export function readSettingsWidgetProps(props) {
  const section = text(props?.section);
  const spec = Object.hasOwn(SETTINGS_WIDGET_SECTIONS, section) ? SETTINGS_WIDGET_SECTIONS[/** @type {keyof typeof SETTINGS_WIDGET_SECTIONS} */ (section)] : null;
  const requested = text(props?.tab);
  const tab = spec ? (requested || spec.tabs[0]) : requested;
  return { section, tab, supported: Boolean(spec) && spec.tabs.includes(tab) };
}

/** Registry check: a listed section and, when given, one of its tabs. */
export function isValidSettingsWidgetProps(props) {
  if (props?.tab !== undefined && typeof props.tab !== 'string') return false;
  return readSettingsWidgetProps(props).supported;
}

/** Human-readable list for tool descriptions and refusals: `connection-network (status|exposures|...)`. */
export function describeSettingsWidgetSections() {
  return Object.entries(SETTINGS_WIDGET_SECTIONS).map(([id, spec]) => `${id} (tab: ${spec.tabs.join('|')})`).join('; ');
}

/**
 * Fallback line for `connection-network`: what the card shows, so the agent can refer to it.
 *
 * @param {Record<string, any> | null | undefined} report net-env report (`getNetEnvReport`)
 * @param {Array<Record<string, any>> | null | undefined} exposures open ledger entries
 * @param {string} tab
 */
export function describeNetworkSettingsLine(report, exposures, tab) {
  const parts = [`Settings > Network (tab ${tab})`];
  if (!report) {
    parts.push('network report unavailable');
  } else {
    if (report.platform === 'wsl2') {
      const helper = report.helper || {};
      parts.push(`Windows helper: ${helper.state === 'ready' ? 'ready' : (helper.state || 'unknown')}${helper.installed === false ? ' (not installed)' : ''}`);
    }
    const issues = (Array.isArray(report.issues) ? report.issues : []).filter((issue) => issue?.code !== 'loopback-only');
    parts.push(issues.length ? `findings: ${[...new Set(issues.map((issue) => issue.code))].join(', ')}` : 'no findings');
  }
  if (Array.isArray(exposures)) {
    const open = exposures.filter((entry) => entry && entry.state !== 'closed');
    parts.push(open.length ? `exposures: ${open.map((entry) => `${entry.port} ${entry.state}`).join(', ')}` : 'no open exposures');
  }
  return parts.join('; ');
}

/**
 * Fallback line for `watcher`: the chat workspace's Watcher state as the card shows it.
 *
 * @param {Record<string, any> | null | undefined} view workspace watcher view (`workspaceWatcherShow`)
 */
export function describeWatcherSettingsLine(view) {
  const parts = ['Settings > Workspace Watcher'];
  const watcher = view?.watcher;
  if (!watcher || typeof watcher !== 'object') {
    parts.push('watcher state unavailable');
    return parts.join('; ');
  }
  parts.push(`mode ${text(watcher.mode) || 'off'}`);
  if (watcher.paused === true) parts.push('paused');
  const stopReason = text(watcher.stopReason);
  if (stopReason) parts.push(`stopped: ${stopReason}`);
  // Older rows mirror only slot 0 in `activeCycle`.
  const listed = Array.isArray(watcher.activeCycles) && watcher.activeCycles.length
    ? watcher.activeCycles
    : (watcher.activeCycle ? [watcher.activeCycle] : []);
  const cycles = listed
    .filter((cycle) => cycle && typeof cycle === 'object');
  parts.push(cycles.length
    ? `active cycles: ${cycles.map((cycle) => text(cycle.todoIds?.[0]).slice(0, 8) || '?').join(', ')}`
    : 'no active cycle');
  const ready = Number(view?.snapshot?.readyTodoCount);
  if (Number.isFinite(ready)) parts.push(`ready todos: ${ready}`);
  return parts.join('; ');
}
