import { LitElement, css, html } from 'lit';
import '../../components/ui/index.js';
import { apiFetchJson } from '../../core/api/runtime.js';
import { DESKTOP_LOCKED_KEY, answerErrorKey, answerFailureKey } from '../../core/api/answerError.js';
import { DesktopLockController, refreshDesktopAgentState } from '../devices/desktopAgentState.js';
import '../devices/desktopLockNotice.js';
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
    .reason-box {
      margin: 0 0 var(--cr-space-3);
      padding: var(--cr-space-2) var(--cr-space-3);
      border-radius: var(--cr-radius-sm);
      border: 1px solid var(--cr-border-strong);
      background: var(--cr-bg);
      color: var(--cr-text-muted);
      overflow-wrap: anywhere;
    }
    cr-desktop-lock-notice { margin-bottom: var(--cr-space-2); }
    .actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); }
    .error { margin: var(--cr-space-2) 0 0; color: var(--cr-error); }
  `;

  constructor() {
    super();
    this.chatId = '';
    this.operator = false;
    this._prompts = [];
    this._busyId = '';
    this._error = '';
    this._lock = new DesktopLockController(this, () => this._prompts.length > 0, () => {
      if (this._error === DESKTOP_LOCKED_KEY) this._error = '';
    });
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
    this._error = '';
    try {
      const payload = await apiFetchJson(`/api/port-exposures/consent/${encodeURIComponent(prompt.id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: this.operator ? prompt.chatId : this.chatId, decision }),
      }, 'postPortExposeConsent');
      if (payload?.ok === false) this._error = answerErrorKey(payload, 'chat.portExposeConsentError');
    } catch (error) {
      this._error = answerFailureKey(error, 'chat.portExposeConsentError');
    }
    if (this._error === DESKTOP_LOCKED_KEY) void refreshDesktopAgentState();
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
          ${prompt.port ? html`<cr-badge outlined mono>port ${prompt.port}</cr-badge>` : ''}
          ${prompt.ttlMs ? html`<cr-badge outlined>${t('chat.portExposeConsentTtl', { minutes: Math.max(1, Math.round(prompt.ttlMs / 60000)) })}</cr-badge>` : ''}
        </div>
        ${prompt.reason ? html`<p class="reason-box">${t('chat.portExposeConsentReason', { reason: prompt.reason })}</p>` : ''}
        ${this._lock.locked ? html`<cr-desktop-lock-notice .lock=${this._lock.lock} chat-id=${this.chatId}></cr-desktop-lock-notice>` : ''}
        <div class="actions">
          <cr-bar-button ?disabled=${this._busyId === prompt.id || this._lock.locked}
            @click=${() => this._answer(prompt, 'once')}>${t('chat.portExposeConsentOnce')}</cr-bar-button>
          <cr-bar-button ?disabled=${this._busyId === prompt.id || this._lock.locked}
            @click=${() => this._answer(prompt, 'session')}>${t('chat.portExposeConsentSession')}</cr-bar-button>
          <cr-bar-button ?disabled=${this._busyId === prompt.id || this._lock.locked}
            @click=${() => this._answer(prompt, 'allow')}>${t('chat.portExposeConsentAlways')}</cr-bar-button>
          <cr-bar-button ?disabled=${this._busyId === prompt.id || this._lock.locked}
            @click=${() => this._answer(prompt, 'deny')}>${t('chat.portExposeConsentDeny')}</cr-bar-button>
        </div>
        ${this._error && !this._lock.locked ? html`<p class="error" data-tone="error">${t(this._error)}</p>` : ''}
      </div>`)}`;
  }
}

if (!customElements.get('cr-expose-consent')) customElements.define('cr-expose-consent', CrExposeConsent);
export { CrExposeConsent };
