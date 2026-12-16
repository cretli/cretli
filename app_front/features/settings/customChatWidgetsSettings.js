/**
 * Settings → Chat → Custom widgets: the custom widget packages (`custom:<id>`) of the active
 * workspace (`.cretli/widgets/<id>/`) and the user's global ones (`data/widgets/<id>/`).
 * Per package: validity and errors, enable/disable, the recorded trust decision with revoke, and
 * a preview of what the package contains (manifest, tools, network domains, files, hash). The
 * preview never runs package code: rendering happens only in a chat, after the trust card.
 * Server: `GET /api/chat-widget-custom`, `PUT /api/chat-widget-custom/enabled`
 * (lib/chat-widgets/custom/routes.js) and the consent revoke route of the widget security card.
 */

import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { getWatcherWorkspaceFolder } from '../watcher/watcherWorkspaceScope.js';
import { customWidgetRowView } from './customChatWidgetsModel.js';

const CARD_ID = 'custom-chat-widgets-settings-card';

export class CrCustomChatWidgetsSettings extends LitElement {
  static properties = {
    _rows: { state: true },
    _busy: { state: true },
    _error: { state: true },
    _open: { state: true },
  };

  constructor() {
    super();
    /** @type {any[]} */
    this._rows = [];
    this._busy = false;
    this._error = '';
    /** @type {string} subject of the package whose preview is open */
    this._open = '';
  }

  /** Light DOM, so the shared settings card and list styles apply. */
  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    void this.refresh();
  }

  async refresh() {
    this._error = '';
    try {
      const folder = getWatcherWorkspaceFolder();
      const query = folder ? `?workspaceFolder=${encodeURIComponent(folder)}` : '';
      const body = await cretliApiFetch(`/api/chat-widget-custom${query}`, { cache: 'no-store' }).then((r) => r.json());
      if (!body?.ok) throw new Error(String(body?.code || 'load_failed'));
      this._rows = Array.isArray(body.packages) ? body.packages : [];
    } catch {
      this._error = t('chatWidgets.custom.settings.loadError');
    }
  }

  /** @param {string} subject @param {boolean} enabled */
  async _setEnabled(subject, enabled) {
    if (this._busy) return;
    this._busy = true;
    this._error = '';
    try {
      const response = await cretliApiFetch('/api/chat-widget-custom/enabled', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, enabled }),
      });
      if (!response.ok) throw new Error(String(response.status));
      await this.refresh();
    } catch {
      this._error = t('chatWidgets.custom.settings.saveError');
    }
    this._busy = false;
  }

  /** @param {string} id */
  async _revoke(id) {
    if (this._busy || !id) return;
    this._busy = true;
    this._error = '';
    try {
      const response = await cretliApiFetch(`/api/chat-widget-security/consents/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(String(response.status));
      await this.refresh();
    } catch {
      this._error = t('chatWidgets.custom.settings.saveError');
    }
    this._busy = false;
  }

  /** @param {any} row */
  _renderRow(row) {
    const view = customWidgetRowView(row);
    const open = this._open === row.subject;
    return html`<li class="cr-list-item" data-custom-widget-row=${view.type} data-custom-widget-state=${view.state}>
      <div>
        <strong>${view.title}</strong>
        <span class="cr-hint mono">${view.type}</span>
        <span class="cr-hint">${t(`chatWidgets.custom.settings.scope.${view.scope}`)} · ${t(`chatWidgets.custom.settings.state.${view.state}`)}</span>
        ${view.errors.length ? html`<div class="cr-hint" data-custom-widget-errors>${t('chatWidgets.custom.settings.errors', { list: view.errors.join(', ') })}</div>` : nothing}
        ${open ? html`<div data-custom-widget-preview>
          <div class="cr-hint">${t('chatWidgets.custom.settings.tools', { list: view.tools.join(', ') || t('chatWidgets.custom.settings.none') })}</div>
          <div class="cr-hint">${t('chatWidgets.custom.settings.domains', { list: view.domains.join(', ') || t('chatWidgets.custom.settings.noNetwork') })}</div>
          <div class="cr-hint mono">${t('chatWidgets.custom.settings.hash', { hash: view.hash || '—' })}</div>
          <ul class="cr-list">${view.files.map((file) => html`<li class="cr-hint mono">${file.path} (${file.bytes} B)</li>`)}</ul>
        </div>` : nothing}
      </div>
      <div>
        <cr-bar-button data-custom-widget-preview-toggle @click=${() => { this._open = open ? '' : row.subject; }}>${t(open ? 'chatWidgets.custom.settings.hidePreview' : 'chatWidgets.custom.settings.preview')}</cr-bar-button>
        ${view.state !== 'invalid' ? html`<cr-checkbox data-custom-widget-enabled ?checked=${row.enabled !== false} ?disabled=${this._busy}
          @change=${(/** @type {any} */ event) => this._setEnabled(row.subject, Boolean(event.target.checked))}><span>${t('chatWidgets.custom.settings.enabled')}</span></cr-checkbox>` : nothing}
        ${view.consentId ? html`<cr-bar-button data-custom-widget-revoke ?disabled=${this._busy} @click=${() => this._revoke(view.consentId)}>${t('chatWidgets.custom.settings.revoke')}</cr-bar-button>` : nothing}
        ${view.toolsConsentId ? html`<cr-bar-button data-custom-widget-revoke-tools ?disabled=${this._busy} @click=${() => this._revoke(view.toolsConsentId)}>${t('chatWidgets.custom.settings.revokeTools')}</cr-bar-button>` : nothing}
      </div>
    </li>`;
  }

  render() {
    return html`
      <p class="cr-hint">${t('chatWidgets.custom.settings.hint')}</p>
      ${this._rows.length
    ? html`<ul class="cr-list" data-custom-widgets>${this._rows.map((row) => this._renderRow(row))}</ul>`
    : html`<p class="cr-hint">${t('chatWidgets.custom.settings.empty')}</p>`}
      <cr-bar-button data-custom-widgets-refresh ?disabled=${this._busy} @click=${() => this.refresh()}>${t('chatWidgets.custom.settings.refresh')}</cr-bar-button>
      ${this._error ? html`<p class="cr-status" role="alert">${this._error}</p>` : nothing}`;
  }
}

if (!customElements.get('cr-custom-chat-widgets-settings')) {
  customElements.define('cr-custom-chat-widgets-settings', CrCustomChatWidgetsSettings);
}

/**
 * Mounts the card in the Chat settings section once; a missing section makes this a no-op.
 * @param {ParentNode} [root]
 * @returns {HTMLElement | null}
 */
export function initCustomChatWidgetsSettings(root = document) {
  const section = root.querySelector('section.settings-section[data-settings-tab="chat-widgets"]');
  if (!section) return null;
  const existing = section.querySelector(`#${CARD_ID}`);
  if (existing instanceof HTMLElement) return existing;
  const title = document.createElement('h3');
  title.className = 'settings-section-title';
  title.textContent = t('chatWidgets.custom.settings.title');
  const card = document.createElement('div');
  card.id = CARD_ID;
  card.className = 'cr-card cr-settings-card';
  card.append(document.createElement('cr-custom-chat-widgets-settings'));
  section.append(title, card);
  return card;
}
