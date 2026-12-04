import { LitElement, css, html } from 'lit';
import '../../components/ui/index.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { t } from '../../i18n/index.js';

/** Window event the chat socket dispatches when a chat's port exposure prompts changed. */
export const PORT_EXPOSE_CONSENT_EVENT = 'cretli:port-expose-consent';

/**
 * Prompt shown when an agent or external MCP operator asks to expose a port to the LAN
 * and the policy is `ask`. Answers: allow once, allow for session, always allow in range,
 * or deny. The server owns the pending list, so a reload or reconnect restores the card;
 * this element only mirrors it.
 *
 * With the `operator` attribute it lists the cards of external MCP operator sessions
 * instead (they have no chat); the Apps panel mounts it that way.
 */
const OPERATOR_PREFIX = 'operator:';

class CrExposeConsent extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    operator: { type: Boolean },
    _prompts: { state: true },
    _busyId: { state: true },
    _error: { state: true },
  };

  static styles = css`
    :host { display: block; }
    :host([hidden]) { display: none; }
    .prompt {
      margin: var(--cr-space-2) 0;
      padding: var(--cr-space-3);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-lg);
      background: var(--cr-surface);
      color: var(--cr-text);
      font-size: var(--cr-font-size-sm);
    }
    .title { margin: 0 0 var(--cr-space-2); font-weight: 600; font-size: var(--cr-font-size-md); }
    .text { margin: 0 0 var(--cr-space-2); line-height: 1.45; overflow-wrap: anywhere; }
    .meta { display: flex; flex-wrap: wrap; gap: var(--cr-space-1); margin: 0 0 var(--cr-space-2); }
    .pill {
      display: inline-flex; align-items: center;
      padding: 0.1rem var(--cr-space-2);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-bg);
      color: var(--cr-text-muted);
      font-size: var(--cr-font-size-xs);
    }
    .pill--mono { font-family: var(--cr-font-mono); color: var(--cr-text); }
    .reason-box {
      margin: 0 0 var(--cr-space-3);
      padding: var(--cr-space-2) var(--cr-space-3);
      border-radius: var(--cr-radius-sm);
      border: 1px solid var(--cr-border-strong);
      border-left: 2px solid var(--cr-accent);
      background: var(--cr-bg);
      color: var(--cr-text-muted);
      overflow-wrap: anywhere;
    }
    .actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); }
    .error { margin: var(--cr-space-2) 0 0; color: var(--cr-error); }
  `;

  constructor() {
    super();
    this.chatId = '';
    this.operator = false;
    this._prompts = [];
    this._busyId = '';
    this._error = false;
    this._onEvent = (event) => {
      const target = String(event?.detail?.chatId || '');
      if (!target) return;
      if (this.operator ? target.startsWith(OPERATOR_PREFIX) : target === this.chatId) void this.refresh();
    };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener(PORT_EXPOSE_CONSENT_EVENT, this._onEvent);
    void this.refresh();
  }

  disconnectedCallback() {
    window.removeEventListener(PORT_EXPOSE_CONSENT_EVENT, this._onEvent);
    super.disconnectedCallback();
  }

  async refresh() {
    if (!this.chatId && !this.operator) return;
    try {
      const url = this.operator
        ? '/api/port-exposures/consent?scope=operator'
        : `/api/port-exposures/consent?chatId=${encodeURIComponent(this.chatId)}`;
      const payload = await apiFetchJson(url, undefined, 'getPortExposeConsent');
      this._prompts = Array.isArray(payload?.prompts) ? payload.prompts : [];
    } catch {
      // The next live frame retries; a failed read must not break the chat.
    }
    this.hidden = this._prompts.length === 0;
  }

  async _answer(prompt, decision) {
    this._busyId = prompt.id;
    this._error = false;
    try {
      const payload = await apiFetchJson(`/api/port-exposures/consent/${encodeURIComponent(prompt.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: this.operator ? prompt.chatId : this.chatId, decision }),
      }, 'postPortExposeConsent');
      if (payload?.ok === false) this._error = true;
    } catch {
      this._error = true;
    }
    this._busyId = '';
    await this.refresh();
  }

  render() {
    return html`${this._prompts.map((prompt) => html`
      <div class="prompt" role="group" data-port-expose-consent>
        <p class="title">${t('chatWidgets.consent.title.port_expose')}</p>
        <p class="text">${prompt.operator
          ? t('chat.portExposeOperatorConsentText', { port: prompt.port, client: prompt.label || prompt.chatId.slice(OPERATOR_PREFIX.length) })
          : t('chat.portExposeConsentText', { port: prompt.port })}</p>
        <div class="meta">
          ${prompt.port ? html`<span class="pill pill--mono">port ${prompt.port}</span>` : ''}
          ${prompt.ttlMs ? html`<span class="pill">${t('chat.portExposeConsentTtl', { minutes: Math.max(1, Math.round(prompt.ttlMs / 60000)) })}</span>` : ''}
        </div>
        ${prompt.reason ? html`<p class="reason-box">${t('chat.portExposeConsentReason', { reason: prompt.reason })}</p>` : ''}
        <div class="actions">
          <cr-bar-button ?disabled=${this._busyId === prompt.id}
            @click=${() => this._answer(prompt, 'once')}>${t('chat.portExposeConsentOnce')}</cr-bar-button>
          <cr-bar-button ?disabled=${this._busyId === prompt.id}
            @click=${() => this._answer(prompt, 'session')}>${t('chat.portExposeConsentSession')}</cr-bar-button>
          <cr-bar-button ?disabled=${this._busyId === prompt.id}
            @click=${() => this._answer(prompt, 'allow')}>${t('chat.portExposeConsentAlways')}</cr-bar-button>
          <cr-bar-button ?disabled=${this._busyId === prompt.id}
            @click=${() => this._answer(prompt, 'deny')}>${t('chat.portExposeConsentDeny')}</cr-bar-button>
        </div>
        ${this._error ? html`<p class="error" data-tone="error">${t('chat.portExposeConsentError')}</p>` : ''}
      </div>`)}`;
  }
}

if (!customElements.get('cr-expose-consent')) customElements.define('cr-expose-consent', CrExposeConsent);
export { CrExposeConsent };
