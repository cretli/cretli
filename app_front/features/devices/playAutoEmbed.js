/**
 * Google Play auto-approval and trusted build folders, embedded in a `settings` chat widget
 * (section `android-play`, tab `auto`).
 *
 * The agent can prefill a proposal (package, mode, build folder) through the widget props; the card
 * only shows it. Every write is a human click on the owner-only Play routes (session + CSRF), the
 * same routes and protection level as Settings > Google Play. Each request carries `chatId`, so the
 * server resolves the workspace stored on this chat, never the one picked in the header.
 */
import { html, nothing, render } from 'lit';
import '../../components/ui/index.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { PLAY_AUTO_WIDGET_MODES } from '../../../lib/chat-widgets/types/settings.js';
import { autoRoute, canApplyAutoMode, draftAfterFolderChange, draftAfterPackageChange, initialDraft, isBroadAutoMode } from './playAutoDraft.js';

/** i18n key per mode, shared with the Settings panel where the label already exists. */
const MODE_LABELS = Object.freeze({
  prepare5s: 'devices.play.autoModePrepare',
  '30m': 'devices.play.autoMode30m',
  '1h': 'devices.play.autoMode1h',
  '4h': 'devices.play.autoMode4h',
  eod: 'devices.play.autoModeEod',
  permanent: 'devices.play.autoModePermanent',
});

/** Server error code -> message key; unknown codes are shown as-is. */
const ERROR_KEYS = Object.freeze({
  'trust-list-full': 'devices.play.autoErrFull',
  'vault-link-unsupported': 'devices.play.autoErrLink',
  'trust-path-too-broad': 'devices.play.autoErrBroad',
  'trust-path-not-gradle': 'devices.play.autoErrNotGradle',
  'trust-path-not-found': 'devices.play.autoErrNotFound',
  'trust-path-not-directory': 'devices.play.autoErrNotDirectory',
  'invalid-trust-path': 'devices.play.autoErrInvalidPath',
  'owner-session-required': 'devices.play.autoErrOwner',
});

/**
 * @param {string} method
 * @param {string} url
 * @param {Record<string, any>} [body]
 */
async function call(method, url, body) {
  const response = await cretliApiFetch(url, {
    method,
    cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok === false) throw Object.assign(new Error(result.error || 'play-request-failed'), { code: result.error });
  return result;
}

/** @param {unknown} error */
function errorText(error) {
  const code = /** @type {any} */ (error)?.code || (error instanceof Error ? error.message : String(error));
  if (code === 'secret-store-write-unconfirmed') return t('devices.play.autoUnconfirmed');
  return Object.hasOwn(ERROR_KEYS, code) ? t(ERROR_KEYS[code]) : String(code);
}

/**
 * Mount the card into `root`; returns the unmount function.
 *
 * @param {HTMLElement} root
 * @param {{ tab?: string, chatId?: string, packageName?: string, mode?: string, buildFolder?: string }} [options]
 * @returns {() => void}
 */
export function mountPlayAutoEmbed(root, options = {}) {
  const chatId = options.chatId || '';
  /** @type {{ alive: boolean, busy: boolean, error: string, trustError: string, auto: any, trust: any, draft: { packageName: string, mode: string, confirmed: boolean, worktrees: boolean }, folder: string }} */
  const state = {
    alive: true, busy: false, error: '', trustError: '', auto: null, trust: null,
    // The agent's mode is only shown preselected; a broader one still needs the confirmation below.
    draft: initialDraft(options),
    folder: options.buildFolder || '',
  };

  /** @param {() => Promise<void>} work @param {'error' | 'trustError'} slot */
  const run = async (work, slot) => {
    if (state.busy) return;
    state.busy = true; state[slot] = ''; draw();
    try { await work(); } catch (error) { state[slot] = errorText(error); }
    finally { state.busy = false; draw(); }
  };

  const loadAuto = async () => {
    if (!state.draft.packageName || !chatId) return;
    state.auto = await call('GET', autoRoute('', chatId, { packageName: state.draft.packageName }));
  };
  const loadTrust = async () => { if (chatId) state.trust = await call('GET', autoRoute('/build-folders', chatId)); };

  const enable = () => run(async () => {
    if (!canApplyAutoMode(state.draft)) return;
    state.auto = await call('PUT', autoRoute('', chatId), { packageName: state.draft.packageName, mode: state.draft.mode });
  }, 'error');
  const disable = () => run(async () => {
    state.auto = await call('DELETE', autoRoute('', chatId), { packageName: state.draft.packageName });
  }, 'error');
  const addFolder = () => run(async () => {
    state.trust = await call('PUT', autoRoute('/build-folders', chatId), { path: state.folder.trim(), worktrees: state.draft.worktrees });
  }, 'trustError');
  const removeFolder = (/** @type {Record<string, any>} */ slot) => run(async () => {
    state.trust = await call('DELETE', autoRoute('/build-folders', chatId), slot.path ? { path: slot.path } : { slot: slot.slot });
  }, 'trustError');

  const onPackage = (/** @type {Event} */ event) => {
    const value = String(/** @type {any} */ (event.target)?.value || '').trim();
    if (value === state.draft.packageName) return;
    state.draft = draftAfterPackageChange(state.draft, value);
    state.auto = null;
    draw();
  };
  const onFolder = (/** @type {Event} */ event) => {
    const value = String(/** @type {any} */ (event.target)?.value || '');
    if (value === state.folder) return;
    state.draft = draftAfterFolderChange(state.draft, state.folder, value);
    state.folder = value;
    draw();
  };

  function draw() {
    if (!state.alive) return;
    const { draft, auto, trust } = state;
    const broad = isBroadAutoMode(draft.mode);
    const folders = Array.isArray(trust?.folders) ? trust.folders : [];
    const active = auto?.active === true;
    render(html`
      <section class="cr-form" data-play-auto-card>
        <h4 class="cr-section-title">${t('devices.play.autoTitle')}</h4>
        <p class="cr-hint">${t('chatWidgets.playAuto.proposalHint')}</p>
        <label class="cr-field"><span class="cr-field-label">${t('devices.play.autoPackage')}</span>
          <cr-bar-input name="autoPackage" type="text" autocomplete="off" .value=${draft.packageName} @change=${onPackage}></cr-bar-input></label>
        <cr-bar-button data-play-auto-load ?disabled=${state.busy || !draft.packageName} @click=${() => void run(loadAuto, 'error')}>${t('devices.play.autoLoad')}</cr-bar-button>
        ${auto ? html`<p class="cr-hint" data-play-auto-state=${active ? String(auto.mode || 'on') : 'off'}>${active
          ? (auto.mode === 'permanent' ? t('devices.play.autoStatePermanent') : t('chatWidgets.playAuto.stateOn', { mode: String(auto.mode || '') }))
          : t('devices.play.autoStateOff')}</p>` : nothing}
        <div class="cr-field"><span class="cr-field-label">${t('devices.play.autoModeLabel')}</span>
          <cr-bar-select name="autoMode" data-play-auto-mode aria-label=${t('devices.play.autoModeLabel')} .value=${draft.mode}
            .options=${PLAY_AUTO_WIDGET_MODES.map((mode) => ({ value: mode, label: t(MODE_LABELS[mode]) }))}
            @cr-change=${(/** @type {CustomEvent} */ event) => { state.draft = { ...state.draft, mode: event.detail.value, confirmed: false }; draw(); }}></cr-bar-select></div>
        ${broad ? html`<cr-alert role="status" data-play-auto-broad>
          <p>${t('chatWidgets.playAuto.broadWarning')}</p>
          <cr-checkbox name="autoConfirm" data-play-auto-confirm .checked=${draft.confirmed} @cr-change=${(/** @type {CustomEvent} */ event) => { state.draft = { ...state.draft, confirmed: event.detail.checked }; draw(); }}>${t('chatWidgets.playAuto.broadConfirm')}</cr-checkbox>
        </cr-alert>` : nothing}
        ${state.error ? html`<cr-alert tone="error" role="alert" data-play-auto-error>${state.error}</cr-alert>` : nothing}
        <div class="cr-row">
          <cr-bar-button variant="primary" data-play-auto-enable ?disabled=${state.busy || !canApplyAutoMode(draft)} @click=${() => void enable()}>${t('devices.play.autoEnable')}</cr-bar-button>
          <cr-bar-button variant="danger" data-play-auto-disable ?disabled=${state.busy || !draft.packageName} @click=${() => void disable()}>${t('devices.play.autoDisableNow')}</cr-bar-button>
        </div>
        <p class="cr-hint">${t('devices.play.autoScopeNote')}</p>

        <div data-play-auto-trust>
          <h4 class="cr-section-title">${t('devices.play.autoTrustTitle')}</h4>
          <p class="cr-hint">${t('devices.play.autoTrustHint')}</p>
          ${trust ? (folders.length ? html`<ul class="cr-list">${folders.map((slot) => html`<li class="cr-list-item" data-trust-slot=${slot.slot}>
            <span>${slot.path || t('devices.play.autoTrustCorrupt', { slot: slot.slot })}</span>
            ${slot.worktrees ? html` <span class="cr-meta-text">${t('devices.play.autoTrustWorktreesOn')}</span>` : nothing}
            <cr-bar-button ?disabled=${state.busy} @click=${() => void removeFolder(slot)}>${t('devices.play.autoTrustRemove')}</cr-bar-button></li>`)}</ul>`
            : html`<p class="cr-hint">${t('devices.play.autoTrustEmpty')}</p>`) : html`<cr-bar-button data-play-trust-load ?disabled=${state.busy} @click=${() => void run(loadTrust, 'trustError')}>${t('chatWidgets.playAuto.loadTrust')}</cr-bar-button>`}
          <label class="cr-field"><span class="cr-field-label">${t('devices.play.autoTrustPath')}</span>
            <cr-bar-input name="trustPath" type="text" autocomplete="off" .value=${state.folder} @change=${onFolder}></cr-bar-input></label>
          <cr-checkbox name="trustWorktrees" data-play-trust-worktrees .checked=${draft.worktrees} @cr-change=${(/** @type {CustomEvent} */ event) => { state.draft = { ...state.draft, worktrees: event.detail.checked }; draw(); }}>${t('devices.play.autoTrustWorktrees')}</cr-checkbox>
          ${state.trustError ? html`<cr-alert tone="error" role="alert" data-play-trust-error>${state.trustError}</cr-alert>` : nothing}
          <cr-bar-button variant="primary" data-play-trust-add ?disabled=${state.busy || !state.folder.trim()} @click=${() => void addFolder()}>${t('devices.play.autoTrustAdd')}</cr-bar-button>
        </div>
      </section>`, root);
  }

  draw();
  // Reads only: the current state of the proposed package and the trusted list.
  void run(async () => { if (state.draft.packageName) await loadAuto(); }, 'error').then(() => run(loadTrust, 'trustError'));
  return () => { state.alive = false; render(nothing, root); };
}
