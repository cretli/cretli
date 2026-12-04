import { LitElement, css, html, nothing } from 'lit';
import '../../components/ui/index.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { t } from '../../i18n/index.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** Lists, revokes and audits Chrome extension grants. Human-only: the server rejects agent and preview logins. */
export class CrChromeAccessManager extends LitElement {
  static properties = {
    _grants: { state: true },
    _audit: { state: true },
    _killed: { state: true },
    _busy: { state: true },
    _error: { state: true },
  };

  static styles = css`
    :host { display: block; }
    p { margin: 0 0 var(--cr-space-2); font-size: var(--cr-font-size-sm); overflow-wrap: anywhere; }
    .detail { color: var(--cr-text-muted); }
    .error { color: var(--cr-error); }
    ul { list-style: none; margin: 0 0 var(--cr-space-3); padding: 0; display: grid; gap: var(--cr-space-2); }
    li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--cr-space-2);
      padding: var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-sm); }
    .row { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); margin-bottom: var(--cr-space-3); }
    .history { font-family: var(--cr-font-mono); font-size: var(--cr-font-size-xs); color: var(--cr-text-muted); }
  `;

  constructor() {
    super();
    this._grants = [];
    this._audit = [];
    this._killed = false;
    this._busy = false;
    this._error = false;
    this._refresh = () => { void this.refresh(); };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cretli:browser-consent', this._refresh);
    this._timer = setInterval(this._refresh, 15000);
    this._refresh();
  }

  disconnectedCallback() {
    clearInterval(this._timer);
    window.removeEventListener('cretli:browser-consent', this._refresh);
    super.disconnectedCallback();
  }

  async refresh() {
    if (document.hidden || this._busy) return;
    try {
      const result = await apiFetchJson('/api/browser/access/grants?limit=30', undefined, 'getBrowserAccessGrants');
      if (result?.ok !== true) return;
      this._grants = Array.isArray(result.grants) ? result.grants : [];
      this._audit = Array.isArray(result.audit) ? result.audit : [];
      this._killed = result.killed === true;
    } catch { /* The next poll retries; nothing is granted by a failed read. */ }
  }

  async act(path, options, label) {
    if (this._busy) return;
    this._busy = true;
    this._error = false;
    try {
      const result = await apiFetchJson(path, options, label);
      if (result?.ok !== true) this._error = true;
    } catch {
      this._error = true;
    } finally {
      this._busy = false;
      await this.refresh();
    }
  }

  _scopeLabel(scope) {
    const keys = { run: 'Run', chat: 'Chat', workspace: 'Workspace', tree: 'Tree', operator: 'Operator' };
    return t(`chat.browserAccessScope${keys[scope] || 'Run'}`);
  }

  render() {
    return html`
      <p class="detail">${t('chat.chromeGrantsHint')}</p>
      ${this._killed ? html`<p class="error" role="status">${t('chat.chromeGrantsKilled')}</p>` : nothing}
      ${this._error ? html`<p class="error" role="alert">${t('chat.chromeGrantsError')}</p>` : nothing}
      ${this._grants.length ? html`<ul>${this._grants.map((grant) => html`<li>
        <span>${this._scopeLabel(grant.scope)}${grant.workspaceLabel ? ` · ${grant.workspaceLabel}` : ''}
          <span class="detail"> · ${grant.expiresAt ? t('chat.chromeGrantsExpires', { when: new Date(grant.expiresAt).toLocaleString() }) : t('chat.chromeGrantsNoExpiry')}
          · ${t('chat.chromeGrantsUses', { count: grant.useCount })}</span></span>
        <cr-bar-button ?disabled=${this._busy}
          @click=${() => this.act(`/api/browser/access/grants/${encodeURIComponent(grant.id)}`, { method: 'DELETE' }, 'deleteBrowserAccessGrant')}>
          ${t('chat.chromeGrantsRevoke')}</cr-bar-button></li>`)}</ul>`
        : html`<p class="detail">${t('chat.chromeGrantsEmpty')}</p>`}
      <div class="row">
        <cr-bar-button ?disabled=${this._busy}
          @click=${() => this.act('/api/browser/access/revoke-all', { method: 'POST', headers: JSON_HEADERS, body: '{}' }, 'postBrowserAccessRevokeAll')}>
          ${t('chat.chromeGrantsRevokeAll')}</cr-bar-button>
        <cr-bar-button ?disabled=${this._busy}
          @click=${() => this.act('/api/browser/access/kill', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ killed: !this._killed }) }, 'postBrowserAccessKill')}>
          ${t(this._killed ? 'chat.chromeGrantsKillOff' : 'chat.chromeGrantsKillOn')}</cr-bar-button>
      </div>
      ${this._audit.length ? html`<p>${t('chat.chromeGrantsHistory')}</p>
        <div class="history">${this._audit.slice(0, 15).map((row) => html`<div>${new Date(row.at).toLocaleString()} · ${row.event}${row.scope ? ` · ${row.scope}` : ''}${row.actor ? ` · ${row.actor}` : ''}</div>`)}</div>` : nothing}
    `;
  }
}

if (!customElements.get('cr-chrome-access-manager')) customElements.define('cr-chrome-access-manager', CrChromeAccessManager);
