import { LitElement, css, html, nothing } from 'lit';
import '../../components/ui/index.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { t } from '../../i18n/index.js';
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
    :host { --cr-dialog-max-width: 30rem; }
    p { margin: 0 0 var(--cr-space-3); font-size: var(--cr-font-size-sm); overflow-wrap: anywhere; }
    .detail { color: var(--cr-text-muted); }
    .actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); }
    .error { color: var(--cr-error); }
    .options { display: grid; gap: var(--cr-space-2); margin-bottom: var(--cr-space-3); }
    .options label { display: grid; gap: var(--cr-space-1); font-size: var(--cr-font-size-sm); }
  `;

  constructor() {
    super();
    this._prompts = [];
    this._busy = false;
    this._error = false;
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
      if (prompts[0]?.id !== this._prompts[0]?.id) { this._error = false; this._scope = 'run'; this._duration = 'login'; }
      this._prompts = prompts;
    } catch {
      // Reconnect/visibility and the next poll retry without granting anything.
    } finally {
      this._reading = false;
    }
  }

  async answer(prompt, decision, extra = {}) {
    if (this._busy) return;
    this._busy = true;
    this._error = false;
    const kind = prompt.kind === 'chrome' ? 'access' : 'consent';
    try {
      const result = await apiFetchJson(`/api/browser/${kind}/${encodeURIComponent(prompt.id)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: prompt.chatId, decision, ...extra }),
      }, 'postBrowserAccess');
      if (result?.ok !== true && result?.code !== 'not-found') {
        this._error = true;
        return;
      }
      window.dispatchEvent(new CustomEvent('cretli:browser-consent', { detail: { chatId: prompt.chatId } }));
    } catch {
      this._error = true;
    } finally {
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

  render() {
    const prompt = this._prompts[0];
    if (!prompt) return nothing;
    const chrome = prompt.kind === 'chrome';
    const scopes = chrome ? this._scopeOptions(prompt) : [];
    const canAllowAlwaysGlobal = chrome && prompt.persistentAvailable === true && Array.isArray(prompt.scopes) && prompt.scopes.includes('global');
    const subject = prompt.actor === 'operator' ? t('chat.browserAccessActorOperator') : (prompt.chatTitle || t('chat.browserAccessUntitled'));
    return html`<cr-dialog open persistent .heading=${t('chat.browserAccessTitle')}>
      <p>${t('chat.browserAccessChat', { chat: subject })}</p>
      ${chrome && prompt.workspaceLabel ? html`<p class="detail">${t('chat.browserAccessWorkspace', { workspace: prompt.workspaceLabel })}</p>` : nothing}
      <p class="detail">${chrome ? t('chat.browserAccessChrome') : t('chat.browserConsentText', { origin: prompt.origin })}</p>
      ${chrome ? html`<p class="detail">${t('chat.browserAccessBoundary')}</p>` : nothing}
      ${scopes.length ? html`<div class="options">
        <label>${t('chat.browserAccessScopeLabel')}
          <cr-bar-select .options=${scopes} .value=${this._scope}
            @cr-change=${(event) => { this._scope = event.detail.value; if (this._scope !== 'run' && this._duration === 'call') this._duration = 'login'; }}></cr-bar-select></label>
        <label>${t('chat.browserAccessDurationLabel')}
          <cr-bar-select .options=${this._durationOptions(prompt)} .value=${this._duration}
            @cr-change=${(event) => { this._duration = event.detail.value; }}></cr-bar-select></label>
        ${prompt.persistentAvailable === true
          ? html`<p class="detail">${t('chat.browserAccessManageHint')}</p>`
          : html`<p class="detail">${t('chat.browserAccessPersistentUnavailable')}</p>`}
      </div>` : nothing}
      ${this._prompts.length > 1 ? html`<p class="detail">${t('chat.browserAccessQueue', { count: this._prompts.length })}</p>` : nothing}
      ${this._error ? html`<p class="error" role="alert">${t('chat.browserConsentError')}</p>` : nothing}
      <div slot="actions" class="actions">
        <cr-bar-button ?disabled=${this._busy} @click=${() => this.answer(prompt, 'deny')}>${t('chat.browserConsentDeny')}</cr-bar-button>
        ${scopes.length ? html`
          ${canAllowAlwaysGlobal ? html`<cr-bar-button ?disabled=${this._busy}
            @click=${() => this.answer(prompt, 'grant', { scope: 'global', duration: 'until-revoked' })}>${t('chat.browserAccessAllowAlwaysGlobal')}</cr-bar-button>` : nothing}
          <cr-bar-button variant="primary" ?disabled=${this._busy}
            @click=${() => this.answer(prompt, 'grant', { scope: this._scope, duration: this._duration })}>${t('chat.browserAccessAllowSelected')}</cr-bar-button>
        ` : html`
          ${chrome && prompt.actor !== 'operator' ? html`<cr-bar-button ?disabled=${this._busy} @click=${() => this.answer(prompt, 'session')}>${t('chat.browserAccessSession')}</cr-bar-button>` : nothing}
          ${!chrome && prompt.canShare ? html`<cr-bar-button ?disabled=${this._busy} @click=${() => this.answer(prompt, 'shared')}>${t('chat.browserConsentShared')}</cr-bar-button>` : nothing}
          ${!chrome ? html`<cr-bar-button ?disabled=${this._busy} @click=${() => this.answer(prompt, 'allow')}>${t('chat.browserConsentAlways')}</cr-bar-button>` : nothing}
          <cr-bar-button variant="primary" ?disabled=${this._busy || (chrome && prompt.actor === 'operator')} @click=${() => this.answer(prompt, chrome ? 'allow' : 'once')}>
            ${t(chrome ? 'chat.browserAccessAllow' : 'chat.browserConsentOnce')}
          </cr-bar-button>
        `}
      </div>
    </cr-dialog>`;
  }
}

if (!customElements.get('cr-browser-access-dialog')) customElements.define('cr-browser-access-dialog', CrBrowserAccessDialog);

export function initBrowserAccessDialog() {
  if (!document.querySelector('cr-browser-access-dialog')) document.body.appendChild(document.createElement('cr-browser-access-dialog'));
}
