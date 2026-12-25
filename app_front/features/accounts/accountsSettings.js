/**
 * Settings → Accounts: list, create, sign in/out, rename, archive and choose the default account
 * of each harness. Capabilities come from the server per adapter and method; an unverified adapter
 * shows its accounts but offers no sign-in. No credential is ever displayed or stored here.
 */
import { html, render, nothing } from 'lit';
import '../../components/ui/index.js';
import {
  accountLoginCancel, accountLoginComplete, accountLoginStart, accountLoginStatus, accountLogout,
  archiveIntegrationProfile, createIntegrationProfile, getIntegrationProfiles,
  renameIntegrationProfile, setDefaultIntegrationProfile,
} from '../../core/api/index.js';
import { t } from '../../i18n/index.js';
import { markHarnessHealthContextUnavailable, syncHarnessHealthProfiles, beginHealthProfileTransaction, isCurrentHealthProfileTransaction } from './healthProfileSync.js';
import { isBalanceAccountsEnabled, isSplitAccountsEnabled, onAccountPrefsChange, setBalanceAccountsEnabled, setSplitAccountsEnabled } from './splitAccountsPreference.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { getSharedSpaNavigation } from '../../app/appShell/spaNavigationBridge.js';
import {
  ACCOUNT_HARNESSES, accountDisplayName, accountErrorMessage, accountStateLabel, accountStateTone,
  isManagedHarness, profilesOfHarness,
} from './accountsModel.js';

/** Key-based agents have no accounts: connecting one means adding its API key. */
const KEY_HARNESSES = [
  ['sdk', 'settings.harnessSdk'], ['openrouter', 'settings.harnessOpenRouter'], ['opencode', 'settings.harnessOpenCode'],
  ['codebuddy', 'settings.harnessCodeBuddy'], ['deepseek', 'settings.harnessDeepSeek'], ['mistral', 'settings.harnessMistral'],
  ['zai', 'settings.harnessZai'], ['mimo', 'settings.harnessMimo'], ['qwen', 'settings.harnessQwen'],
];

function openSettingsTab(settingsTab) {
  void (/** @type {any} */ (getSharedSpaNavigation()))?.navigate({ panel: 'settings', settingsTab }, { explicit: true });
}

const HARNESS_LABEL_KEYS = { claude: 'settings.harnessClaude', codex: 'settings.harnessCodex', antigravity: 'settings.harnessAntigravity' };

/** @type {{ listing: any, loading: boolean, message: string, error: boolean, create: any, login: any, rename: any }} */
const state = { listing: null, loading: false, message: '', error: false, create: null, login: null, rename: null };
let pollTimer = null;
let accountsRefreshRevision = 0;

const host = () => document.getElementById('accounts-root');

function setMessage(text, error = false) {
  state.message = text;
  state.error = error;
  paint();
}

/** Run a mutation, show the localized outcome and reload the listing. */
async function act(fn, okKey) {
  const data = await fn();
  if (!data?.ok) {
    setMessage(accountErrorMessage(data) || t('accounts.error.generic'), true);
    return data;
  }
  setMessage(okKey ? t(okKey) : '');
  await refreshAccountsSettings({ keepMessage: true });
  return data;
}

export async function refreshAccountsSettings({ keepMessage = false } = {}) {
  if (!host()) return;
  const refreshRevision = ++accountsRefreshRevision;
  const transaction = beginHealthProfileTransaction('accounts');
  state.loading = true;
  if (!keepMessage) state.message = '';
  paint();
  try {
    const data = await getIntegrationProfiles();
    if (!isCurrentHealthProfileTransaction(transaction)) return;
    if (data?.ok) {
      state.listing = data;
      syncHarnessHealthProfiles(data, undefined, transaction);
    } else {
      markHarnessHealthContextUnavailable(transaction);
      setMessage(t('accounts.error.generic'), true);
    }
  } catch {
    if (!isCurrentHealthProfileTransaction(transaction)) return;
    markHarnessHealthContextUnavailable(transaction);
    setMessage(t('accounts.error.generic'), true);
  } finally {
    // The global transaction controls whether this request may commit a profile
    // selection. The local revision owns the Accounts loading indicator.
    if (refreshRevision === accountsRefreshRevision) {
      state.loading = false;
      paint();
    }
  }
}

function stopPolling() { clearInterval(pollTimer); pollTimer = null; }

/** Codex device login completes on its own: poll its attempt until it ends. */
function pollLogin() {
  stopPolling();
  pollTimer = setInterval(async () => {
    const login = state.login;
    if (!login || login.profile.harness !== 'codex' || !login.attemptId) return stopPolling();
    const data = await accountLoginStatus(login.profile, login.attemptId);
    const phase = data?.login?.phase;
    if (!data?.ok || (phase && phase !== 'waiting')) {
      stopPolling();
      if (phase === 'completed' || data?.ready) { state.login = null; await refreshAccountsSettings(); }
      else if (phase === 'error') { login.error = t('accounts.login.failed'); paint(); }
    } else if (data.login) { login.url = data.login.url || login.url; login.userCode = data.login.userCode || login.userCode; paint(); }
  }, 3000);
}

async function startLogin(profile, extra = {}) {
  const data = await accountLoginStart(profile, extra);
  if (!data?.ok) { setMessage(accountErrorMessage(data) || t('accounts.error.generic'), true); return; }
  const login = data.login || {};
  state.login = { profile, attemptId: login.attemptId || '', url: login.url || '', userCode: login.userCode || '', error: '', apiKeyMethod: profile.authMethod === 'codex-cli-api-key' };
  // The API-key method has no browser step: the key was sent once and the field is gone.
  if (state.login.apiKeyMethod) { state.login = null; await refreshAccountsSettings(); return; }
  paint();
  pollLogin();
}

async function cancelLogin() {
  const login = state.login;
  stopPolling();
  state.login = null;
  paint();
  if (login?.attemptId) await accountLoginCancel(login.profile, login.attemptId);
  await refreshAccountsSettings();
}

function field(id) {
  return /** @type {any} */ (document.getElementById(id));
}

/** One-line explanation under a row, so a state chip never has to be decoded alone. */
function rowHint(profile) {
  if (profile.legacy) return t('accounts.hostHint');
  if (profile.state === 'unverified') return t('accounts.rowUnverified');
  if (profile.state === 'disconnected') return t('accounts.rowDisconnected');
  return '';
}

/** Name of the account new chats of this harness start with ('' when none). */
function defaultAccountName(rows) {
  const def = rows.find((p) => p.isDefault && p.status === 'active');
  return def ? accountDisplayName(def) : '';
}

function row(profile) {
  const caps = profile.capabilities || {};
  const live = profile.status === 'active' && !profile.legacy;
  return html`<li class="accounts-row" data-account-id=${profile.id}>
    <div class="accounts-row-main">
      <span class="accounts-row-name">${accountDisplayName(profile)}</span>
      <span class="cr-badge accounts-state" data-tone=${accountStateTone(profile)}>${accountStateLabel(profile)}</span>
      ${profile.isDefault ? html`<span class="cr-badge accounts-default">${t('accounts.default')}</span>` : nothing}
      ${rowHint(profile) ? html`<p class="cr-hint accounts-row-hint">${rowHint(profile)}</p>` : nothing}
    </div>
    <div class="accounts-row-actions">
      ${live && caps.login && profile.state === 'disconnected'
        ? html`<cr-bar-button @click=${() => (profile.authMethod === 'codex-cli-api-key'
          ? (state.login = { profile, attemptId: '', url: '', userCode: '', error: '', apiKeyMethod: true }, paint())
          : startLogin(profile))}>${t('accounts.signIn')}</cr-bar-button>` : nothing}
      ${live && caps.logout && profile.state === 'ready'
        ? html`<cr-bar-button @click=${() => act(() => accountLogout(profile), 'accounts.signedOut')}>${t('accounts.signOut')}</cr-bar-button>` : nothing}
      ${profile.status === 'active' && !profile.isDefault && profile.usable
        ? html`<cr-bar-button @click=${() => act(() => setDefaultIntegrationProfile(profile.harness, profile.id, profile.identityGeneration), 'accounts.defaultSet')}>${t('accounts.makeDefault')}</cr-bar-button>` : nothing}
      ${live ? html`<cr-bar-button @click=${() => { state.rename = { profile }; paint(); }}>${t('accounts.rename')}</cr-bar-button>` : nothing}
      ${live ? html`<cr-bar-button variant="danger" @click=${() => archive(profile)}>${t('accounts.archive')}</cr-bar-button>` : nothing}
    </div>
  </li>`;
}

async function archive(profile) {
  const ok = await crConfirm(t('accounts.archiveConfirm', { name: accountDisplayName(profile) }), { confirmLabel: t('accounts.archive') });
  if (ok) await act(() => archiveIntegrationProfile(profile.id, profile.identityGeneration), 'accounts.archived');
}

function harnessCard(harness) {
  const listing = state.listing;
  const managed = isManagedHarness(listing, harness);
  const adapter = listing.adapters?.[harness];
  const rows = profilesOfHarness(listing, harness);
  const anyVerified = (adapter?.methods || []).some((m) => m.capabilities?.run);
  return html`<div class="cr-card accounts-card" data-harness=${harness}>
    <div class="cr-row accounts-card-head">
      <h4 class="cr-section-title">${t(HARNESS_LABEL_KEYS[harness])}</h4>
      <span class="accounts-card-actions">
        <cr-bar-button data-role="open-harness-settings" @click=${() => openSettingsTab(`harness-${harness}`)}>${t('accounts.openSettings', { name: t(HARNESS_LABEL_KEYS[harness]) })}</cr-bar-button>
      ${managed ? html`<cr-bar-button variant="primary" @click=${() => { state.create = { harness, methods: (adapter.methods || []).map((m) => m.method) }; paint(); }}>${t('accounts.add')}</cr-bar-button>` : nothing}
      </span>
    </div>
    ${defaultAccountName(rows) ? html`<p class="accounts-summary" data-role="default-summary">${t('accounts.summary', { name: defaultAccountName(rows) })}</p>` : nothing}
    ${managed ? nothing : html`<p class="cr-hint">${t('accounts.singletonHint')}</p>`}
    ${managed && !anyVerified ? html`<p class="cr-hint" data-role="unverified-hint">${(harness === 'claude' ? t('accounts.unverifiedHintClaude') : t('accounts.unverifiedHintCodex'))}</p>` : nothing}
    <ul class="accounts-list">${rows.map(row)}</ul>
  </div>`;
}

function splitPickerCard() {
  return html`<div class="cr-card accounts-card" data-role="split-picker">
    <cr-checkbox id="accounts-split-picker" .checked=${isSplitAccountsEnabled()}
      @cr-change=${(/** @type {CustomEvent} */ event) => { setSplitAccountsEnabled(event.detail?.checked === true); }}>${t('accounts.splitPicker')}</cr-checkbox>
    <p class="cr-hint">${t('accounts.splitPickerHint')}</p>
    <cr-checkbox id="accounts-balance-picker" .checked=${isBalanceAccountsEnabled()}
      @cr-change=${(/** @type {CustomEvent} */ event) => { setBalanceAccountsEnabled(event.detail?.checked === true); }}>${t('accounts.balancePicker')}</cr-checkbox>
    <p class="cr-hint">${t('accounts.balancePickerHint')}</p>
  </div>`;
}

function keyAgentsCard() {
  return html`<div class="cr-card accounts-card" data-role="key-agents">
    <h4 class="cr-section-title">${t('accounts.keyAgentsTitle')}</h4>
    <p class="cr-hint">${t('accounts.keyAgentsHint')}</p>
    <div class="accounts-card-actions">
      ${KEY_HARNESSES.map(([id, label]) => html`<cr-bar-button data-harness-keys=${id} @click=${() => openSettingsTab(`harness-${id}-keys`)}>${t(label)}</cr-bar-button>`)}
    </div>
  </div>`;
}

function createDialog() {
  const c = state.create;
  const close = () => { state.create = null; paint(); };
  const submit = async () => {
    const label = String(field('accounts-create-label')?.value || '').trim();
    const authMethod = c.methods.length > 1 ? String(field('accounts-create-method')?.value || c.methods[0]) : c.methods[0];
    const data = await act(() => createIntegrationProfile({ harness: c.harness, label, authMethod }), 'accounts.created');
    if (data?.ok) close();
  };
  return html`<cr-dialog size="form" .open=${!!c} .heading=${t('accounts.addTitle')} @cr-dialog-close=${close}>
    ${c ? html`<cr-form-field><label slot="label" for="accounts-create-label">${t('accounts.labelField')}</label>
      <cr-bar-input id="accounts-create-label" aria-label=${t('accounts.labelField')} maxlength="80" placeholder=${t('accounts.labelPlaceholder')}></cr-bar-input></cr-form-field>
      ${c.methods.length > 1 ? html`<cr-form-field><label slot="label" for="accounts-create-method">${t('accounts.methodField')}</label>
        <cr-bar-select id="accounts-create-method" aria-label=${t('accounts.methodField')} .value=${c.methods[0]} .options=${c.methods.map((m) => ({ value: m, label: t(`accounts.method.${m}`) }))}></cr-bar-select></cr-form-field>` : nothing}` : nothing}
    <cr-bar-button slot="actions" @click=${close}>${t('common.cancel')}</cr-bar-button>
    <cr-bar-button slot="actions" variant="primary" @click=${submit}>${t('accounts.create')}</cr-bar-button>
  </cr-dialog>`;
}

function renameDialog() {
  const r = state.rename;
  const close = () => { state.rename = null; paint(); };
  const submit = async () => {
    const data = await act(() => renameIntegrationProfile(r.profile.id, String(field('accounts-rename-label')?.value || '').trim()), 'accounts.renamed');
    if (data?.ok) close();
  };
  return html`<cr-dialog size="form" .open=${!!r} .heading=${t('accounts.renameTitle')} @cr-dialog-close=${close}>
    ${r ? html`<cr-form-field><label slot="label" for="accounts-rename-label">${t('accounts.labelField')}</label>
      <cr-bar-input id="accounts-rename-label" aria-label=${t('accounts.labelField')} maxlength="80" .value=${r.profile.label}></cr-bar-input></cr-form-field>` : nothing}
    <cr-bar-button slot="actions" @click=${close}>${t('common.cancel')}</cr-bar-button>
    <cr-bar-button slot="actions" variant="primary" @click=${submit}>${t('accounts.save')}</cr-bar-button>
  </cr-dialog>`;
}

function loginDialog() {
  const l = state.login;
  const close = () => cancelLogin();
  const submitCode = async () => {
    const code = String(field('accounts-login-code')?.value || '').trim();
    if (field('accounts-login-code')) field('accounts-login-code').value = '';
    const data = await accountLoginComplete(l.profile, l.attemptId, code);
    if (!data?.ok) { l.error = accountErrorMessage(data) || t('accounts.login.failed'); paint(); return; }
    state.login = null;
    await refreshAccountsSettings();
  };
  const submitKey = async () => {
    const apiKey = String(field('accounts-login-key')?.value || '').trim();
    if (field('accounts-login-key')) field('accounts-login-key').value = '';
    if (!apiKey) return;
    const profile = l.profile;
    state.login = null;
    await startLogin(profile, { apiKey });
  };
  return html`<cr-dialog size="form" .open=${!!l} .heading=${t('accounts.login.title', { name: l ? accountDisplayName(l.profile) : '' })} @cr-dialog-close=${close}>
    ${l && l.apiKeyMethod ? html`<cr-form-field><label slot="label" for="accounts-login-key">${t('accounts.login.apiKey')}</label>
        <cr-bar-input id="accounts-login-key" aria-label=${t('accounts.login.apiKey')} type="password" autocomplete="off"></cr-bar-input>
        <p slot="hint">${t('accounts.login.apiKeyHint')}</p></cr-form-field>` : nothing}
    ${l && !l.apiKeyMethod ? html`<p>${t('accounts.login.openLink')}</p>
      ${l.url ? html`<p><a href=${l.url} target="_blank" rel="noopener noreferrer">${t('accounts.login.linkText')}</a></p>` : html`<p class="cr-hint">${t('accounts.login.waiting')}</p>`}
      ${l.userCode ? html`<p>${t('accounts.login.deviceCode')} <code>${l.userCode}</code></p>` : nothing}
      ${l.profile.harness === 'claude' ? html`<cr-form-field><label slot="label" for="accounts-login-code">${t('accounts.login.code')}</label>
        <cr-bar-input id="accounts-login-code" aria-label=${t('accounts.login.code')} autocomplete="off"></cr-bar-input></cr-form-field>` : nothing}` : nothing}
    ${l?.error ? html`<p class="cr-alert" data-tone="error" role="alert">${l.error}</p>` : nothing}
    <cr-bar-button slot="actions" @click=${close}>${t('common.cancel')}</cr-bar-button>
    ${l && l.apiKeyMethod ? html`<cr-bar-button slot="actions" variant="primary" @click=${submitKey}>${t('accounts.signIn')}</cr-bar-button>` : nothing}
    ${l && !l.apiKeyMethod && l.profile.harness === 'claude' ? html`<cr-bar-button slot="actions" variant="primary" @click=${submitCode}>${t('accounts.login.submit')}</cr-bar-button>` : nothing}
  </cr-dialog>`;
}

function paint() {
  const el = host();
  if (!el) return;
  const listing = state.listing;
  render(html`
    ${state.message ? html`<p class="cr-status accounts-status" role="status" aria-live="polite" data-tone=${state.error ? 'error' : 'ok'}>${state.message}</p>` : nothing}
    ${!listing ? html`<p class="cr-hint">${state.loading ? t('accounts.loading') : t('accounts.error.generic')}</p>` : html`
      ${listing.enabled ? nothing : html`<p class="cr-alert" data-tone="warn" data-role="disabled">${t('accounts.disabled')}</p>`}
      ${listing.enabled ? splitPickerCard() : nothing}
      ${ACCOUNT_HARNESSES.map((harness) => harnessCard(harness))}
      ${keyAgentsCard()}`}
    ${createDialog()}${renameDialog()}${loginDialog()}`, el);
}

let wired = false;
/** Wire the refresh button once; the panel loads when its tab is shown. */
export function initAccountsSettings() {
  if (wired) return;
  wired = true;
  onAccountPrefsChange(paint);
  document.getElementById('accounts-refresh')?.addEventListener('click', () => { void refreshAccountsSettings(); });
}
