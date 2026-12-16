/**
 * Settings → Chat → Widget security: the allowlist of MCP servers whose Views may render in chat
 * (empty by default) and the list of recorded widget trust consents, each revocable.
 * Server: `GET /api/chat-widget-security`, `PUT /api/chat-widget-security/allowlist`,
 * `DELETE /api/chat-widget-security/consents/:id` (lib/chat-widgets/security/consent-routes.js).
 * The card is added to the Chat settings section once, next to the chat widget preferences.
 */

import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { allowlistRows, toggleAllowlist } from './chatWidgetSecurityModel.js';

const CARD_ID = 'chat-widget-security-settings-card';

export class CrChatWidgetSecuritySettings extends LitElement {
  static properties = {
    _servers: { state: true },
    _allowlist: { state: true },
    _consents: { state: true },
    _limits: { state: true },
    _busy: { state: true },
    _error: { state: true },
  };

  constructor() {
    super();
    /** @type {Array<{ id?: string, name?: string }>} */
    this._servers = [];
    /** @type {string[]} */
    this._allowlist = [];
    /** @type {any[]} */
    this._consents = [];
    /** @type {Record<string, number> | null} */
    this._limits = null;
    this._busy = false;
    this._error = '';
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
      const [security, mcp] = await Promise.all([
        cretliApiFetch('/api/chat-widget-security', { cache: 'no-store' }).then((r) => r.json()),
        cretliApiFetch('/api/mcp/servers', { cache: 'no-store' }).then((r) => r.json()).catch(() => ({ servers: [] })),
      ]);
      if (!security?.ok) throw new Error(String(security?.code || 'load_failed'));
      this._allowlist = Array.isArray(security.allowlist) ? security.allowlist : [];
      this._consents = Array.isArray(security.consents) ? security.consents : [];
      this._limits = security.limits || null;
      this._servers = Array.isArray(mcp?.servers) ? mcp.servers : [];
    } catch {
      this._error = t('chatWidgets.security.loadError');
    }
  }

  /** @param {string} id @param {boolean} allowed */
  async _setAllowed(id, allowed) {
    if (this._busy) return;
    this._busy = true;
    this._error = '';
    try {
      const response = await cretliApiFetch('/api/chat-widget-security/allowlist', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ servers: toggleAllowlist(this._allowlist, id, allowed) }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.ok) throw new Error(String(body?.code || response.status));
      this._allowlist = Array.isArray(body.allowlist) ? body.allowlist : [];
    } catch {
      this._error = t('chatWidgets.security.saveError');
    }
    this._busy = false;
  }

  /** @param {string} id */
  async _revoke(id) {
    if (this._busy) return;
    this._busy = true;
    this._error = '';
    try {
      const response = await cretliApiFetch(`/api/chat-widget-security/consents/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(String(response.status));
      this._consents = this._consents.filter((row) => row.id !== id);
    } catch {
      this._error = t('chatWidgets.security.saveError');
    }
    this._busy = false;
  }

  /** @param {any} row */
  _renderConsent(row) {
    const domains = row.domains && typeof row.domains === 'object' ? Object.values(row.domains).flat() : [];
    const permissions = Array.isArray(row.permissions) ? row.permissions : [];
    return html`<li class="cr-list-item" data-widget-consent=${row.id}>
      <div>
        <strong>${row.label || row.serverId || row.subject}</strong>
        <span class="cr-hint">${row.decision === 'allow' ? t('chatWidgets.security.decisionAllow') : t('chatWidgets.security.decisionDeny')}</span>
        ${row.resourceUri ? html`<div class="cr-hint">${row.resourceUri}</div>` : nothing}
        ${domains.length ? html`<div class="cr-hint">${t('chatWidgets.security.domains', { list: domains.join(', ') })}</div>` : nothing}
        ${permissions.length ? html`<div class="cr-hint">${t('chatWidgets.security.permissions', { list: permissions.join(', ') })}</div>` : nothing}
      </div>
      <cr-bar-button data-widget-consent-revoke ?disabled=${this._busy} @click=${() => this._revoke(row.id)}>${t('chatWidgets.security.revoke')}</cr-bar-button>
    </li>`;
  }

  render() {
    const rows = allowlistRows(this._servers, this._allowlist);
    const limits = this._limits;
    return html`
      <p class="cr-hint">${t('chatWidgets.security.allowlistHint')}</p>
      ${rows.length ? html`<ul class="cr-list" data-widget-ui-allowlist>
        ${rows.map((row) => html`<li class="cr-list-item">
          <cr-checkbox data-widget-ui-server=${row.id} ?checked=${row.allowed} ?disabled=${this._busy}
            @change=${(/** @type {any} */ event) => this._setAllowed(row.id, Boolean(event.target.checked))}>
            <span>${row.name}${row.missing ? html` <span class="cr-hint">(${t('chatWidgets.security.serverMissing')})</span>` : nothing}</span>
          </cr-checkbox>
        </li>`)}
      </ul>` : html`<p class="cr-hint">${t('chatWidgets.security.noServers')}</p>`}
      <h4 class="cr-section-title">${t('chatWidgets.security.consentsTitle')}</h4>
      ${this._consents.length
    ? html`<ul class="cr-list" data-widget-consents>${this._consents.map((row) => this._renderConsent(row))}</ul>`
    : html`<p class="cr-hint">${t('chatWidgets.security.noConsents')}</p>`}
      ${limits ? html`<p class="cr-hint">${t('chatWidgets.security.limits', {
    kib: Math.round((Number(limits.maxHtmlBytes) || 0) / 1024),
    active: Number(limits.maxActivePerChat) || 0,
    calls: Number(limits.toolCallsPerMinute) || 0,
  })}</p>` : nothing}
      ${this._error ? html`<p class="cr-status" role="alert">${this._error}</p>` : nothing}`;
  }
}

if (!customElements.get('cr-chat-widget-security-settings')) {
  customElements.define('cr-chat-widget-security-settings', CrChatWidgetSecuritySettings);
}

/**
 * Mounts the card in the Chat settings section once; a missing section makes this a no-op.
 * @param {ParentNode} [root]
 * @returns {HTMLElement | null}
 */
export function initChatWidgetSecuritySettings(root = document) {
  const section = root.querySelector('section.settings-section[data-settings-tab="chat-widgets"]');
  if (!section) return null;
  const existing = section.querySelector(`#${CARD_ID}`);
  if (existing instanceof HTMLElement) return existing;
  const title = document.createElement('h3');
  title.className = 'settings-section-title';
  title.textContent = t('chatWidgets.security.title');
  const card = document.createElement('div');
  card.id = CARD_ID;
  card.className = 'cr-card cr-settings-card';
  card.append(document.createElement('cr-chat-widget-security-settings'));
  section.append(title, card);
  return card;
}
