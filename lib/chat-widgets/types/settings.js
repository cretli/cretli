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
  // Google Play: bulk key import (`import`) and auto-approval with trusted build folders (`auto`).
  'android-play': Object.freeze({
    tabs: Object.freeze(['import', 'auto']),
    labelKey: 'devices.play.title',
  }),
  // Android device connection: USB helper installer and Wireless debugging pairing.
  'connection-devices': Object.freeze({
    tabs: Object.freeze(['connect']),
    labelKey: 'settings.category.android',
  }),
  // Sign a new phone in to the Crejt Cretli app with a one-time QR code.
  'connection-companion': Object.freeze({
    tabs: Object.freeze(['pair']),
    labelKey: 'settings.companionTitle',
  }),
  'harness-claude-keys': Object.freeze({
    tabs: Object.freeze(['anthropic']),
    labelKey: 'settings.accessAnthropic',
  }),
  'interface-voice-engines': Object.freeze({
    tabs: Object.freeze(['openai']),
    labelKey: 'settings.accessOpenAi',
  }),
});

/**
 * Auto-approval modes an agent may propose on the `android-play` `auto` tab. Mirrors `AUTO_MODES` of
 * `lib/android/play/auto-approve.js` (kept here because this module has no Node imports); the owner
 * route stays the authority and refuses anything else.
 */
export const PLAY_AUTO_WIDGET_MODES = Object.freeze(['prepare5s', '30m', '1h', '4h', 'eod', 'permanent']);
/** Modes that also approve publishing and so need an extra explicit confirmation in the card. */
export const PLAY_AUTO_BROAD_MODES = Object.freeze(['30m', '1h', '4h', 'eod', 'permanent']);
/** Proposal props only valid on the `auto` tab. */
const PLAY_AUTO_PROP_KEYS = Object.freeze(['packageName', 'mode', 'buildFolder']);
const PLAY_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const BUILD_FOLDER_MAX = 1024;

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
  const read = readSettingsWidgetProps(props);
  if (!read.supported) return false;
  const proposed = PLAY_AUTO_PROP_KEYS.filter((key) => props?.[key] !== undefined);
  if (!proposed.length) return true;
  // A proposal belongs to the Play `auto` tab only.
  if (read.section !== 'android-play' || read.tab !== 'auto') return false;
  if (props.packageName !== undefined && !(typeof props.packageName === 'string' && props.packageName.length <= 255 && PLAY_PACKAGE_RE.test(props.packageName))) return false;
  if (props.mode !== undefined && !PLAY_AUTO_WIDGET_MODES.includes(props.mode)) return false;
  if (props.buildFolder !== undefined && !isProposedBuildFolder(props.buildFolder)) return false;
  return true;
}

/** Absolute POSIX or Windows path, no `..` segment, no NUL or line break. @param {unknown} value */
function isProposedBuildFolder(value) {
  if (typeof value !== 'string' || !value || value.length > BUILD_FOLDER_MAX) return false;
  if (/[\0\r\n]/.test(value)) return false;
  if (!(value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value))) return false;
  return !value.split(/[\\/]/).includes('..');
}

/**
 * The proposal an agent filled in, or `null` when none. Only the `auto` tab carries one.
 * @param {Record<string, any> | null | undefined} props
 * @returns {{ packageName: string, mode: string, buildFolder: string } | null}
 */
export function readPlayAutoProposal(props) {
  const { section, tab, supported } = readSettingsWidgetProps(props);
  if (!supported || section !== 'android-play' || tab !== 'auto') return null;
  return { packageName: text(props?.packageName), mode: text(props?.mode), buildFolder: text(props?.buildFolder) };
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

/**
 * Fallback line for `android-play`: what the import card offers. Showing it reads nothing secret and
 * changes nothing; the preview and the approval are the human's clicks.
 *
 * @param {{ available?: boolean, reason?: string, apps?: string[] } | null | undefined} sources
 */
export function describePlayImportSettingsLine(sources) {
  const parts = ['Settings > Google Play > bulk key import'];
  if (!sources) parts.push('import folder unavailable');
  else if (!sources.available) parts.push(`import folder unavailable (${text(sources.reason) || 'unknown'})`);
  else parts.push(Array.isArray(sources.apps) && sources.apps.length ? `apps in the import folder: ${sources.apps.join(', ')}` : 'no apps in the import folder');
  parts.push('the human checks the folder and approves');
  return parts.join('; ');
}

/**
 * Fallback line for the `android-play` `auto` tab: the proposal and nothing else. It names no folder
 * path and reads no secret; the human clicks to apply anything.
 *
 * @param {{ packageName?: string, mode?: string, buildFolder?: string } | null | undefined} proposal
 */
export function describePlayAutoSettingsLine(proposal) {
  const parts = ['Settings > Google Play > auto-approval and trusted build folders'];
  if (proposal?.packageName) parts.push(`proposed package: ${proposal.packageName}`);
  if (proposal?.mode) parts.push(`proposed mode: ${proposal.mode}`);
  if (proposal?.buildFolder) parts.push('proposed trusted build folder (shown in the card)');
  if (!proposal?.packageName && !proposal?.mode && !proposal?.buildFolder) parts.push('no proposal');
  parts.push('nothing is applied until the human clicks');
  return parts.join('; ');
}
