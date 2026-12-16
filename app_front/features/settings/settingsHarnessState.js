/**
 * DOM-free view model of a harness page in Settings: maps the `harnessStatus`
 * payload of `GET /api/settings` onto the state shown to the user and builds
 * the "Configuring: X" header. The caller owns translation.
 */

/** Harnesses that can also be set up with a sign-in, so "needs a key" would be too narrow. */
const SIGN_IN_HARNESSES = new Set(['claude', 'codex']);
/**
 * Harnesses whose server status only proves the CLI is installed (`configured` mirrors
 * `available`): the sign-in is checked when a session starts, so "ready" would be a guess.
 */
const UNVERIFIED_SIGN_IN_HARNESSES = new Set(['antigravity']);

/**
 * `unsupported` means the server answered but does not serve this harness;
 * `no-data` means there is no usable answer at all.
 *
 * @param {Record<string, any> | null | undefined} harnessStatus
 * @param {string} harnessId
 * @returns {'ready' | 'unverified' | 'missing-key' | 'missing-install' | 'no-data' | 'unsupported'}
 */
export function resolveHarnessState(harnessStatus, harnessId) {
  if (!harnessStatus || typeof harnessStatus !== 'object') return 'no-data';
  if (!Object.hasOwn(harnessStatus, harnessId)) return 'unsupported';
  const entry = harnessStatus[harnessId];
  if (typeof entry?.available !== 'boolean') return 'no-data';
  if (!entry.available) return 'missing-install';
  if (entry.configured !== true) return 'missing-key';
  return UNVERIFIED_SIGN_IN_HARNESSES.has(harnessId) ? 'unverified' : 'ready';
}

/**
 * @param {string} state
 * @param {{ id: string, statusMissingKey?: string | null }} harness
 * @param {(key: string) => string} t
 * @returns {string}
 */
export function harnessStateText(state, harness, t) {
  if (state === 'ready') return t('settings.harnessStatusReady');
  if (state === 'unverified') return t('settings.ai.stateUnverified');
  if (state === 'missing-key') {
    return t(SIGN_IN_HARNESSES.has(harness.id) ? 'settings.ai.stateMissingLogin' : 'settings.harnessStatusNeedsKey');
  }
  if (state === 'missing-install') return t(harness.statusMissingKey || 'settings.ai.stateMissingInstall');
  if (state === 'unsupported') return t('settings.ai.stateUnsupported');
  if (state === 'checking') return t('settings.ai.stateChecking');
  return t('settings.ai.stateNoData');
}

/**
 * @param {object} input
 * @param {string} input.tab Canonical settings tab id of the harness page.
 * @param {{ id: string, label: string, statusMissingKey?: string | null }} input.harness
 * @param {Record<string, any> | null | undefined} input.status `undefined` while the first read is pending.
 * @param {string} input.scopeLabel
 * @param {(key: string, params?: Record<string, string>) => string} input.t
 */
export function buildHarnessContext({ tab, harness, status, scopeLabel, t }) {
  const state = status === undefined ? 'checking' : resolveHarnessState(status, harness.id);
  return {
    title: t('settings.ai.configuring', { harness: harness.label, scope: scopeLabel }),
    state,
    stateText: t('settings.ai.stateLabel', { state: harnessStateText(state, harness, t) }),
    note: t('settings.ai.browseNote'),
    // The favorites list is shared by the chat picker and delegations.
    warning: tab.endsWith('-models') ? t('settings.ai.modelsListWarning') : '',
  };
}
