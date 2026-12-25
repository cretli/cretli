import { actionHeaderStyles } from '../actionHeaderStyles.js';
import { LitElement, css, html, nothing } from 'lit';
import '../../../../components/ui/index.js';
import { crHeaders, cretliApiFetch } from '../../../../core/api/runtime.js';
import { readBarInputLiveValue } from '../../../../components/ui/read-bar-input-live-value.js';
import { t } from '../../../../i18n/index.js';
import { secretErrorKey, secretMinutesLeft, secretRequestView, secretSubmitRequest } from './secretRequestModel.js';

/**
 * Native renderer of the server-only `secret_request` widget (no iframe). While live it shows a
 * masked field, a "Replace" checkbox when the target file exists, Save and Cancel. The value is
 * read from the field only on Save, sent once to the side channel and cleared from the field; it
 * is never kept in component state, logged or dispatched in an event. The server settles the
 * instance (`done` after a write, `expired` on Cancel or timeout) and broadcasts
 * `chatWidgetChanged`; the outcome line (name, length, fingerprint) is drawn by `cr-chat-widget`.
 */
export class CrSecretRequestWidget extends LitElement {
  static properties = {
    item: { attribute: false },
    _replace: { state: true },
    _busy: { state: true },
    _errorKey: { state: true },
  };

  static styles = [actionHeaderStyles, css`
    :host { display: block; min-width: 0; color: var(--cr-text); font-size: var(--cr-font-size-sm); }
    .text { margin: 0 0 var(--cr-space-2); overflow-wrap: anywhere; }
    .hint { margin: 0 0 var(--cr-space-2); color: var(--cr-text-muted); overflow-wrap: anywhere; }
    .field { display: block; margin: 0 0 var(--cr-space-2); }
    .actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); align-items: center; margin-top: var(--cr-space-2); }
    .message[data-tone='error'] { margin: var(--cr-space-2) 0 0; color: var(--cr-error); }
    a { color: var(--cr-text); text-decoration: underline; }
    code { font-family: var(--cr-font-mono, monospace); }
  `];

  constructor() {
    super();
    /** @type {Record<string, any> | null} */
    this.item = null;
    this._replace = false;
    this._busy = false;
    this._errorKey = '';
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._expiryTimer = null;
  }

  disconnectedCallback() {
    if (this._expiryTimer) clearTimeout(this._expiryTimer);
    this._expiryTimer = null;
    super.disconnectedCallback();
  }

  updated() {
    // The server expires the card and broadcasts the change; this re-read is only a fallback for a
    // missed frame, so an expired card never keeps an editable field.
    if (this._expiryTimer) clearTimeout(this._expiryTimer);
    this._expiryTimer = null;
    const view = secretRequestView(this.item);
    const at = Date.parse(view.expiresAt);
    if (this.item?.state === 'live' && Number.isFinite(at)) {
      this._expiryTimer = setTimeout(() => this._reload(), Math.max(0, at - Date.now()) + 1000);
    }
  }

  _reload() {
    const item = this.item || {};
    window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', { detail: { widgetId: String(item.id || ''), chatId: String(item.chatId || '') } }));
  }

  _field() {
    return /** @type {any} */ (this.renderRoot?.querySelector('cr-bar-input[data-secret-input]'));
  }

  _clearField() {
    const field = this._field();
    if (!field) return;
    field.value = '';
    const inner = field.shadowRoot?.querySelector('input');
    if (inner) inner.value = '';
  }

  /** @param {{ action: 'store', value: string, replace: boolean } | { action: 'cancel' }} input */
  async _send(input) {
    const item = this.item || {};
    const view = secretRequestView(item);
    const request = secretSubmitRequest(String(item.id || ''), String(item.chatId || ''), view.token, input);
    if (!request || this._busy) return;
    this._busy = true;
    this._errorKey = '';
    let body = null;
    let ok = false;
    try {
      const init = { method: 'POST', credentials: /** @type {RequestCredentials} */ ('include'), headers: crHeaders({ 'Content-Type': 'application/json' }, request.url), body: JSON.stringify(request.body) };
      // Plain fetch first: the shared API wrapper treats a 401 as a lost session, while here it only
      // means this card's one-time token is no longer valid. A stale CSRF token (403) is retried
      // through the wrapper, which refreshes it.
      let response = await fetch(request.url, init);
      if (response.status === 403) response = await cretliApiFetch(request.url, init);
      body = await response.json().catch(() => null);
      ok = response.ok && body?.ok !== false;
    } catch {
      ok = false;
    }
    if (input.action === 'store') this._clearField();
    this._busy = false;
    if (!ok) {
      this._errorKey = secretErrorKey(String(body?.code || ''));
      // A spent token and a target that now exists both need fresh server data: a new state, or
      // `secret.exists` so the Replace checkbox appears.
      if (body?.code === 'invalid_secret_token' || body?.code === 'secret_exists') this._reload();
      return;
    }
    this._reload();
  }

  _save() {
    const value = readBarInputLiveValue(this._field());
    if (!value) { this._errorKey = secretErrorKey('empty_secret_value'); return; }
    void this._send({ action: 'store', value, replace: this._replace });
  }

  render() {
    const item = this.item || {};
    const view = secretRequestView(item);
    const firebase = view.name === 'firebase-login';
    const title = html`<p class="title">${firebase ? t('chatWidgets.secret.firebaseTitle') : t('chatWidgets.secret.title')}</p>`;
    const target = firebase ? nothing : html`<p class="hint">${t('chatWidgets.secret.target')} <code>data/secrets/${view.name}</code></p>`;
    if (item.state !== 'live') {
      // The outcome line (name, length, fingerprint) comes from the server `resolution`.
      return html`<div data-secret-widget data-secret-state=${String(item.state || '')}>${title}${target}</div>`;
    }
    if (view.missing) {
      return html`<div data-secret-widget>${title}${target}<p class="hint">${t('chatWidgets.secret.unavailable')}</p></div>`;
    }
    const minutes = secretMinutesLeft(view.expiresAt);
    return html`<div role="group" data-secret-widget data-secret-state="live" aria-label=${firebase ? t('chatWidgets.secret.firebaseTitle') : t('chatWidgets.secret.title')}>
      <div class="head">${title}</div>
      <p class="text">${view.label}</p>
      ${firebase && item.secret?.firebaseUrl ? html`
        <p class="text"><a href=${item.secret.firebaseUrl} target="_blank" rel="noopener noreferrer">${t('chatWidgets.secret.firebaseOpen')}</a></p>
        <p class="hint">${t('chatWidgets.secret.firebaseSession', { session: item.secret.session })}</p>
      ` : target}
      <cr-bar-input class="field" data-secret-input type="password" autocomplete="off"
        aria-label=${t('chatWidgets.secret.inputLabel')} placeholder=${t('chatWidgets.secret.placeholder')}
        ?disabled=${this._busy}
        @keydown=${(/** @type {KeyboardEvent} */ event) => { if (event.key === 'Enter') this._save(); }}></cr-bar-input>
      ${view.validate === 'url' ? html`<p class="hint">${t('chatWidgets.secret.validateUrl')}</p>` : nothing}
      ${view.exists ? html`<cr-checkbox data-secret-replace .checked=${this._replace} ?disabled=${this._busy}
        @cr-change=${(/** @type {CustomEvent} */ event) => { this._replace = event.detail?.checked === true; }}>${t('chatWidgets.secret.replace')}</cr-checkbox>` : nothing}
      <p class="hint">${firebase ? t('chatWidgets.secret.firebasePrivacy') : t('chatWidgets.secret.privacy')}${minutes !== null ? ` ${t('chatWidgets.secret.expiresIn', { minutes })}` : ''}</p>
      <div class="actions">
        <cr-bar-button variant="primary" data-secret-save ?disabled=${this._busy} @click=${() => this._save()}>${firebase ? t('chatWidgets.secret.firebaseSend') : t('chatWidgets.secret.save')}</cr-bar-button>
        <cr-bar-button data-secret-cancel ?disabled=${this._busy} @click=${() => this._send({ action: 'cancel' })}>${t('chatWidgets.secret.cancel')}</cr-bar-button>
      </div>
      ${this._errorKey ? html`<p class="message" data-tone="error" role="alert">${t(this._errorKey)}</p>` : nothing}
    </div>`;
  }
}

if (!customElements.get('cr-secret-request-widget')) customElements.define('cr-secret-request-widget', CrSecretRequestWidget);
