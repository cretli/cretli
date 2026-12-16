import { LitElement, css, html, nothing } from 'lit';
import '../../../../components/ui/cr-bar-button.js';
import { apiFetchJson } from '../../../../core/api/runtime.js';
import { t } from '../../../../i18n/index.js';
import {
  externalActionCheckRequest,
  externalActionDismissRequest,
  externalActionWidgetView,
} from './externalActionWidgetModel.js';

/**
 * Native renderer of the server-only `external_action` chat widget.
 * Opens the trusted-origin action URL in a separate tab (`noopener,noreferrer`, never an iframe)
 * and lets the user verify completion via the server's declared read-only `status_tool`.
 */
export class CrExternalActionWidget extends LitElement {
  static properties = {
    item: { attribute: false },
    _opened: { state: true },
    _busy: { state: true },
    _pendingMessage: { state: true },
    _error: { state: true },
  };

  static styles = css`
    :host { display: block; min-width: 0; color: var(--cr-text); font-size: var(--cr-font-size-sm); }
    .head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-2); margin: 0 0 var(--cr-space-2); }
    .title { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
    .origin { display: inline-flex; align-items: center; gap: var(--cr-space-1); padding: 0 var(--cr-space-2); border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-sm); font-family: var(--cr-font-mono); font-size: var(--cr-font-size-xs); color: var(--cr-text-muted); max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .summary { margin: 0 0 var(--cr-space-2); overflow-wrap: anywhere; }
    .hint { margin: 0 0 var(--cr-space-3); color: var(--cr-text-muted); font-size: var(--cr-font-size-xs); overflow-wrap: anywhere; }
    .actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); align-items: center; }
    .status { margin: var(--cr-space-2) 0 0; color: var(--cr-text-muted); overflow-wrap: anywhere; }
    .error { margin: var(--cr-space-2) 0 0; color: var(--cr-error); overflow-wrap: anywhere; }
  `;

  constructor() {
    super();
    /** @type {Record<string, any> | null} */
    this.item = null;
    this._opened = false;
    this._busy = false;
    this._pendingMessage = '';
    this._error = '';
  }

  _openExternal() {
    const view = externalActionWidgetView(this.item);
    if (!view.valid || !view.url) return;
    window.open(view.url, '_blank', 'noopener,noreferrer');
    this._opened = true;
    this._error = '';
  }

  async _checkStatus() {
    const item = this.item || {};
    const request = externalActionCheckRequest(String(item.id || ''), String(item.chatId || ''));
    if (!request || this._busy) return;
    this._busy = true;
    this._error = '';
    this._pendingMessage = '';
    try {
      const payload = await apiFetchJson(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
      }, 'postChatExternalActionCheck');
      if (payload?.ok === false) {
        this._error = t('chatWidgets.externalAction.checkError');
      } else if (payload?.completed) {
        window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', {
          detail: { widgetId: String(item.id || ''), chatId: String(item.chatId || '') },
        }));
      } else {
        this._pendingMessage = payload?.summary || t('chatWidgets.externalAction.stillPending');
      }
    } catch {
      this._error = t('chatWidgets.externalAction.checkError');
    }
    this._busy = false;
  }

  async _dismiss() {
    const item = this.item || {};
    const request = externalActionDismissRequest(String(item.id || ''), String(item.chatId || ''));
    if (!request || this._busy) return;
    this._busy = true;
    this._error = '';
    try {
      const payload = await apiFetchJson(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
      }, 'postChatExternalActionDismiss');
      if (payload?.ok === false) {
        this._error = t('chatWidgets.externalAction.dismissError');
      } else {
        window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', {
          detail: { widgetId: String(item.id || ''), chatId: String(item.chatId || '') },
        }));
      }
    } catch {
      this._error = t('chatWidgets.externalAction.dismissError');
    }
    this._busy = false;
  }

  render() {
    const item = this.item || {};
    const view = externalActionWidgetView(item);
    if (!view.valid) {
      return html`<div data-external-action-widget data-invalid="true"><p class="error">${t('chatWidgets.externalAction.invalid')}</p></div>`;
    }
    const header = html`<div class="head">
      <p class="title">${view.title}</p>
      <span class="origin" title=${view.origin}>${view.serverName ? `${view.serverName} · ${view.host}` : view.host}</span>
    </div>`;
    if (item.state !== 'live') {
      return html`<div data-external-action-widget data-state=${String(item.state || '')}>${header}</div>`;
    }
    const openLabel = view.ctaLabel || t('chatWidgets.externalAction.openInHost', { host: view.host });
    const checkLabel = view.hasStatusTool
      ? t('chatWidgets.externalAction.doneCheck')
      : t('chatWidgets.externalAction.done');
    return html`<div role="group" data-external-action-widget data-state="live" data-origin=${view.origin}>
      ${header}
      ${view.summary ? html`<p class="summary">${view.summary}</p>` : nothing}
      <p class="hint">${t('chatWidgets.externalAction.separateTabHint', { origin: view.origin })}</p>
      <div class="actions">
        <cr-bar-button variant="primary" ?disabled=${this._busy} @click=${this._openExternal}>${openLabel}</cr-bar-button>
        <cr-bar-button ?disabled=${this._busy} @click=${this._checkStatus}>${this._busy ? t('chatWidgets.externalAction.checking') : checkLabel}</cr-bar-button>
        <cr-bar-button ?disabled=${this._busy} @click=${this._dismiss}>${t('chatWidgets.externalAction.dismiss')}</cr-bar-button>
      </div>
      ${this._pendingMessage ? html`<p class="status" role="status">${this._pendingMessage}</p>` : nothing}
      ${this._error ? html`<p class="error" role="alert">${this._error}</p>` : nothing}
    </div>`;
  }
}

if (!customElements.get('cr-external-action-widget')) customElements.define('cr-external-action-widget', CrExternalActionWidget);
