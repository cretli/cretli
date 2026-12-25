import { LitElement, css, html, nothing } from 'lit';
import '../../components/ui/index.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { DESKTOP_LOCKED_KEY, answerErrorKey, answerFailureKey } from '../../core/api/answerError.js';
import { DesktopLockController, refreshDesktopAgentState } from '../devices/desktopAgentState.js';
import '../devices/desktopLockNotice.js';
import { t } from '../../i18n/index.js';
import { choiceListStyles } from '../../lib/choiceList.styles.js';
import './chromeAccessManager.js';

/** One global queue covers requests from chats outside the current panel/workspace. */
export class CrBrowserAccessDialog extends LitElement {
  static properties = {
    _prompts: { state: true },
    _busy: { state: true },
    _error: { state: true },
    _scope: { state: true },
    _duration: { state: true },
  };

  static styles = css`
    ${choiceListStyles}
    :host { --cr-dialog-max-width: 30rem; }
    p { margin: 0 0 var(--cr-space-3); font-size: var(--cr-font-size-sm); overflow-wrap: anywhere; }
    .detail { color: var(--cr-text-muted); }
    .actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); }
    .cr-choice-list { padding: var(--cr-space-1); overflow-wrap: anywhere; }
    .cr-choice-item:disabled { cursor: wait; opacity: 0.6; }
    .error { color: var(--cr-error); }
    .options { display: grid; gap: var(--cr-space-2); margin-bottom: var(--cr-space-3); }
  `;

  constructor() {
    super();
    this._prompts = [];
    this._lock = new DesktopLockController(this, () => this._prompts.length > 0, () => {
      if (this._error === DESKTOP_LOCKED_KEY) this._error = '';
    });
    this._busy = false;
    this._error = '';
    this._scope = 'run';
    this._duration = 'login';
    this._reading = false;
    this._refresh = () => { void this.refresh(); };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cretli:browser-consent', this._refresh);
    window.addEventListener('online', this._refresh);
    document.addEventListener('visibilitychange', this._refresh);
    // The global queue also works with no chat socket, for example in Settings.
    this._timer = setInterval(this._refresh, 5000);
    this._refresh();
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    window.removeEventListener('cretli:browser-consent', this._refresh);
    window.removeEventListener('online', this._refresh);
    document.removeEventListener('visibilitychange', this._refresh);
    super.disconnectedCallback();
  }

  async refresh() {
    if (document.hidden || this._reading || this._busy) return;
    this._reading = true;
    try {
      const result = await apiFetchJson('/api/browser/requests', undefined, 'getBrowserRequests');
      const prompts = Array.isArray(result?.prompts) ? result.prompts : [];
      if (prompts[0]?.id !== this._prompts[0]?.id) { this._error = ''; this._scope = 'run'; this._duration = 'login'; }
      this._prompts = prompts;
    } catch {
      // Reconnect/visibility and the next poll retry without granting anything.
    } finally {
      this._reading = false;
    }
  }

  async answer(prompt, decision, extra = {}) {
    if (this._busy || this._lock.locked) return;
    this._busy = true;
    this._error = '';
    const kind = prompt.kind === 'chrome' ? 'access' : 'consent';
    try {
      const result = await apiFetchJson(`/api/browser/${kind}/${encodeURIComponent(prompt.id)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: prompt.chatId, decision, ...extra }),
      }, 'postBrowserAccess');
      if (result?.ok !== true && result?.code !== 'not-found') {
        this._error = answerErrorKey(result, 'chat.browserConsentError');
        return;
      }
      window.dispatchEvent(new CustomEvent('cretli:browser-consent', { detail: { chatId: prompt.chatId } }));
    } catch (error) {
      this._error = answerFailureKey(error, 'chat.browserConsentError');
    } finally {
      if (this._error === DESKTOP_LOCKED_KEY) void refreshDesktopAgentState();
      this._busy = false;
      await this.refresh();
    }
  }

  _scopeOptions(prompt) {
    const labels = {
      run: 'chat.browserAccessScopeRun',
      chat: 'chat.browserAccessScopeChat',
      workspace: 'chat.browserAccessScopeWorkspace',
      global: prompt.actor === 'operator' ? 'chat.browserAccessScopeGlobalOperator' : 'chat.browserAccessScopeGlobal',
      tree: 'chat.browserAccessScopeTree',
      operator: 'chat.browserAccessScopeOperator',
    };
    return (prompt.scopes || []).filter((scope) => labels[scope]).map((scope) => ({ value: scope, label: t(labels[scope]) }));
  }

  _durationOptions(prompt) {
    const all = [['call', 'Call'], ['m15', 'M15'], ['h1', 'H1'], ['eod', 'Eod'], ['login', 'Login'], ['until-revoked', 'UntilRevoked']];
    return all
      // A single-call approval has no meaning for a scope that outlives one call.
      .filter(([value]) => value !== 'call' || this._scope === 'run')
      .filter(([value]) => value !== 'until-revoked' || prompt.persistentAvailable === true)
      .map(([value, key]) => ({ value, label: t(`chat.browserAccessDuration${key}`) }));
  }

  _siteChoice(prompt, decision, label, hint) {
    return html`<button type="button" class="cr-choice-item" data-variant=${decision === 'once' ? 'primary' : 'secondary'}
      ?disabled=${this._busy || this._lock.locked} @click=${() => this.answer(prompt, decision)}>
      <span class="cr-choice-item-label">${t(label)}</span>
      <span class="cr-choice-item-hint">${t(hint)}</span>
    </button>`;
  }

  render() {
    const prompt = this._prompts[0];
    if (!prompt) return nothing;
    const chrome = prompt.kind === 'chrome';
    const self = !chrome && prompt.scope === 'self';
    const scopes = chrome ? this._scopeOptions(prompt) : [];
    const canAllowAlwaysGlobal = chrome && prompt.persistentAvailable === true && Array.isArray(prompt.scopes) && prompt.scopes.includes('global');
    const subject = prompt.actor === 'operator' ? t('chat.browserAccessActorOperator') : (prompt.chatTitle || t('chat.browserAccessUntitled'));
    return html`<cr-dialog open persistent .heading=${t('chat.browserAccessTitle')}>
      <p>${t('chat.browserAccessChat', { chat: subject })}</p>
      ${chrome && prompt.workspaceLabel ? html`<p class="detail">${t('chat.browserAccessWorkspace', { workspace: prompt.workspaceLabel })}</p>` : nothing}
      <p class="detail">${chrome ? t('chat.browserAccessChrome') : t(self ? 'chat.browserConsentSelfText' : 'chat.browserConsentText', { origin: prompt.origin })}</p>
      ${self ? html`<p>${t('chat.browserConsentSelfWarn')}</p>` : nothing}
      ${chrome ? html`<p class="detail">${t('chat.browserAccessBoundary')}</p>` : nothing}
      ${scopes.length ? html`<div class="options">
        <cr-form-field>
          <label slot="label" for="access-scope">${t('chat.browserAccessScopeLabel')}</label>
          <cr-bar-select id="access-scope" aria-label=${t('chat.browserAccessScopeLabel')} .options=${scopes} .value=${this._scope}
            @cr-change=${(event) => { this._scope = event.detail.value; if (this._scope !== 'run' && this._duration === 'call') this._duration = 'login'; }}></cr-bar-select>
        </cr-form-field>
        <cr-form-field>
          <label slot="label" for="access-duration">${t('chat.browserAccessDurationLabel')}</label>
          <cr-bar-select id="access-duration" aria-label=${t('chat.browserAccessDurationLabel')} .options=${this._durationOptions(prompt)} .value=${this._duration}
            @cr-change=${(event) => { this._duration = event.detail.value; }}></cr-bar-select>
        </cr-form-field>
        ${prompt.persistentAvailable === true
          ? html`<p class="detail">${t('chat.browserAccessManageHint')}</p>`
          : html`<p class="detail">${t('chat.browserAccessPersistentUnavailable')}</p>`}
      </div>` : nothing}
      ${this._prompts.length > 1 ? html`<p class="detail">${t('chat.browserAccessQueue', { count: this._prompts.length })}</p>` : nothing}
      ${this._lock.locked ? html`<cr-desktop-lock-notice no-open .lock=${this._lock.lock}></cr-desktop-lock-notice>` : nothing}
      ${this._error && !this._lock.locked ? html`<p class="error" role="alert">${t(this._error)}</p>` : nothing}
      ${!chrome ? html`<div class="cr-choice-list">
        ${self ? html`
          ${this._siteChoice(prompt, 'once', 'chat.browserConsentSelfOnce', 'chat.browserConsentSelfOnceHint')}
          ${this._siteChoice(prompt, 'allow', 'chat.browserConsentSelfAlways', 'chat.browserConsentSelfAlwaysHint')}
        ` : html`
          ${this._siteChoice(prompt, 'once', 'chat.browserSiteSession', 'chat.browserSiteSessionHint')}
          ${this._siteChoice(prompt, 'allow', 'chat.browserConsentAlways', 'chat.browserSiteProjectHint')}
          ${prompt.canShare ? this._siteChoice(prompt, 'shared', 'chat.browserSiteShared', 'chat.browserSiteSharedHint') : nothing}
        `}
      </div>` : nothing}
      <div slot="actions" class="actions">
        <cr-bar-button ?disabled=${this._busy || this._lock.locked} @click=${() => this.answer(prompt, 'deny')}>${t('chat.browserConsentDeny')}</cr-bar-button>
        ${scopes.length ? html`
          ${canAllowAlwaysGlobal ? html`<cr-bar-button ?disabled=${this._busy || this._lock.locked}
            @click=${() => this.answer(prompt, 'grant', { scope: 'global', duration: 'until-revoked' })}>${t('chat.browserAccessAllowAlwaysGlobal')}</cr-bar-button>` : nothing}
          <cr-bar-button variant="primary" ?disabled=${this._busy || this._lock.locked}
            @click=${() => this.answer(prompt, 'grant', { scope: this._scope, duration: this._duration })}>${t('chat.browserAccessAllowSelected')}</cr-bar-button>
        ` : chrome ? html`
          ${prompt.actor !== 'operator' ? html`<cr-bar-button ?disabled=${this._busy || this._lock.locked} @click=${() => this.answer(prompt, 'session')}>${t('chat.browserAccessSession')}</cr-bar-button>` : nothing}
          <cr-bar-button variant="primary" ?disabled=${this._busy || this._lock.locked || prompt.actor === 'operator'} @click=${() => this.answer(prompt, 'allow')}>
            ${t('chat.browserAccessAllow')}
          </cr-bar-button>
        ` : nothing}
      </div>
    </cr-dialog>`;
  }
}

if (!customElements.get('cr-browser-access-dialog')) customElements.define('cr-browser-access-dialog', CrBrowserAccessDialog);

export function initBrowserAccessDialog() {
  if (!document.querySelector('cr-browser-access-dialog')) document.body.appendChild(document.createElement('cr-browser-access-dialog'));
}
