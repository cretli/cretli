import { LitElement, css, html, nothing } from 'lit';
import { t, getCurrentLang } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import { MCP_APP_ERRORS, McpAppHostBridge, bridgeError } from '../sandbox/mcpAppBridge.js';
import { callWidgetTool } from '../custom/widgetToolCall.js';
import { buildHostContext, clampViewHeight } from '../sandbox/mcpAppModel.js';
import { findSendBar } from '../sandbox/cr-mcp-app.js';
import {
  MCP_APP_SECURITY_ERRORS,
  WIDGET_TOKEN_HEADER,
  auditEntryFor,
  createAuditBuffer,
  interpretSessionResponse,
  validateViewMessage,
} from '../sandbox/mcpAppSecurity.js';

/** Same flags as every sandboxed widget frame: never `allow-same-origin`. */
const SANDBOX_FLAGS = 'allow-scripts allow-forms';
export const APP_EMBED_DEFAULT_HEIGHT = 360;

/**
 * Embedded view of a registry app (`app` widget, view `embed`). The app content is framed
 * directly from the Cretli app proxy (`/widget-proxy/<instance>/...`, lib/chat-widgets/app-proxy.js)
 * with `sandbox="allow-scripts allow-forms"`, so it runs in an opaque origin.
 *
 * Nothing is framed before the server allowed it: the widget trust gate
 * (`POST /api/chat-widgets/:id/sandbox-session`) opens a session bound to (chat, widget), then
 * `POST /api/chat-widgets/:id/app-proxy` with that session token returns a one-time proxy URL. A
 * stopped app is never started here; the parent widget shows Start for the human.
 *
 * The app may speak the MCP Apps bridge (`ui/message` into the composer, `size-changed`,
 * `tools/call`). A `tools/call` goes to the server's shared tool gate: only read-only builtin tools
 * listed in `widget.permissions.tools` of `.cretli/apps.json`, and only after the human consented
 * to that exact entry (a trust card opens in the chat on the first call).
 */
export class CrAppEmbed extends LitElement {
  static properties = {
    widgetId: { type: String, attribute: 'widget-id' },
    chatId: { type: String, attribute: 'chat-id' },
    frameTitle: { type: String, attribute: 'frame-title' },
    frameHeight: { type: Number, attribute: 'frame-height' },
    live: { type: Boolean },
    _notice: { state: true },
    _phase: { state: true },
    _messageKey: { state: true },
    _messageParams: { state: true },
    _url: { state: true },
    _height: { state: true },
  };

  static styles = css`
    :host { display: block; min-width: 0; }
    .frame {
      display: block;
      width: 100%;
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-md);
      background: var(--cr-bg);
    }
    .muted { color: var(--cr-text-muted); font-size: var(--cr-font-size-sm); }
  `;

  constructor() {
    super();
    this.widgetId = '';
    this.chatId = '';
    this.frameTitle = '';
    this.frameHeight = 0;
    this.live = false;
    /** @type {'idle' | 'checking' | 'ready' | 'blocked' | 'stopped' | 'ended'} */
    this._phase = 'idle';
    this._messageKey = '';
    /** @type {Record<string, unknown>} */
    this._messageParams = {};
    this._url = '';
    this._height = 0;
    /** @type {{ key: string, params?: Record<string, unknown> } | null} */
    this._notice = null;
    this._token = '';
    this._seq = 0;
    /** @type {McpAppHostBridge | null} */
    this._bridge = null;
    this._audit = createAuditBuffer({ flush: (entries) => this._sendAudit(entries) });
    this._onMessage = (/** @type {MessageEvent} */ event) => this._handleWindowMessage(event);
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this._onMessage);
  }

  disconnectedCallback() {
    window.removeEventListener('message', this._onMessage);
    this._release();
    this._phase = 'idle';
    super.disconnectedCallback();
  }

  updated(/** @type {Map<string, unknown>} */ changed) {
    // The widget is done or expired: release the proxy instance (and its tunnels) at once instead
    // of leaving it to the server's idle expiry.
    if (changed?.has('live') && !this.live && (this._token || this._phase === 'ready')) {
      this._release();
      this._phase = 'ended';
    }
    if (changed?.has('live') && this.live && this._phase === 'ended') this._phase = 'idle';
    if (this._phase === 'idle' && this.live && this.widgetId && this.chatId) void this._open();
  }

  _base() {
    return `/api/chat-widgets/${encodeURIComponent(this.widgetId)}`;
  }

  async _open() {
    const seq = ++this._seq;
    this._phase = 'checking';
    this._url = '';
    let status = 0;
    /** @type {any} */
    let body = null;
    try {
      const response = await cretliApiFetch(`${this._base()}/sandbox-session`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: this.chatId }),
      }, { skipWriteNotify: true });
      status = response.status;
      body = await response.json().catch(() => null);
    } catch {
      status = 0;
    }
    if (seq !== this._seq || !this.isConnected) return;
    const verdict = interpretSessionResponse(status, body);
    if (verdict.phase !== 'allowed') {
      this._block(verdict.messageKey, verdict.params || {});
      return;
    }
    this._token = verdict.token;
    let proxyStatus = 0;
    /** @type {any} */
    let proxyBody = null;
    try {
      const response = await cretliApiFetch(`${this._base()}/app-proxy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [WIDGET_TOKEN_HEADER]: this._token },
        body: JSON.stringify({ chatId: this.chatId }),
      }, { skipWriteNotify: true });
      proxyStatus = response.status;
      proxyBody = await response.json().catch(() => null);
    } catch {
      proxyStatus = 0;
    }
    if (seq !== this._seq || !this.isConnected) return;
    if (proxyStatus === 200 && proxyBody?.ok && typeof proxyBody.url === 'string' && proxyBody.url.startsWith('/widget-proxy/')) {
      this._url = proxyBody.url;
      this._phase = 'ready';
      this._startBridge();
      return;
    }
    const code = String(proxyBody?.code || `http_${proxyStatus}`);
    if (code === 'app_not_running') {
      this._phase = 'stopped';
      // The parent re-reads the status and shows Start; the app is never started from here.
      this.dispatchEvent(new CustomEvent('cr-app-embed-stopped', { bubbles: true, composed: true }));
      return;
    }
    if (code === 'too_many_active_widgets') this._block('chatWidgets.mcpApp.tooManyActive', { limit: Number(proxyBody?.limit) || 0 });
    else this._block('chatWidgets.app.embedError', { code });
  }

  /** @param {string} key @param {Record<string, unknown>} params */
  _block(key, params) {
    this._phase = 'blocked';
    this._messageKey = key;
    this._messageParams = params;
  }

  _release() {
    this._seq += 1;
    const bridge = this._bridge;
    this._bridge = null;
    if (bridge) void bridge.teardown({ reason: 'removed', timeoutMs: 300 });
    this._audit.flush();
    const token = this._token;
    this._token = '';
    this._url = '';
    if (!token) return;
    const query = `?chatId=${encodeURIComponent(this.chatId)}`;
    const headers = { [WIDGET_TOKEN_HEADER]: token };
    void cretliApiFetch(`${this._base()}/app-proxy${query}`, { method: 'DELETE', keepalive: true, headers }, { skipWriteNotify: true })
      .catch(() => {})
      .finally(() => {
        void cretliApiFetch(`${this._base()}/sandbox-session${query}`, { method: 'DELETE', keepalive: true, headers }, { skipWriteNotify: true }).catch(() => {});
      });
  }

  /** Reopens the frame (the app was restarted). */
  reload() {
    this._release();
    this._phase = 'idle';
  }

  /** @returns {HTMLIFrameElement | null} */
  get _frame() {
    return /** @type {HTMLIFrameElement | null} */ (this.renderRoot?.querySelector('iframe.frame') || null);
  }

  /** @param {Array<Record<string, unknown>>} entries */
  _sendAudit(entries) {
    const token = this._token;
    if (!token || !entries.length) return;
    void cretliApiFetch(`${this._base()}/sandbox-audit`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', [WIDGET_TOKEN_HEADER]: token },
      body: JSON.stringify({ chatId: this.chatId, entries }),
    }, { skipWriteNotify: true }).catch(() => {});
  }

  /** @param {Record<string, unknown>} message */
  _postToFrame(message) {
    this._audit.push(auditEntryFor('host->view', message));
    // The frame has an opaque origin, so '*' is the only possible target; the window is our own frame.
    this._frame?.contentWindow?.postMessage(message, '*');
  }

  _startBridge() {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    this._bridge = new McpAppHostBridge({
      send: (message) => this._postToFrame(message),
      hostInfo: { name: 'Cretli', version: '1' },
      getHostContext: () => buildHostContext({
        theme: root.dataset.theme === 'light' ? 'light' : 'dark',
        locale: getCurrentLang(),
        readToken: (/** @type {string} */ token) => style.getPropertyValue(token),
        displayMode: 'inline',
        containerWidth: this.getBoundingClientRect().width || 0,
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      }),
      handlers: {
        sizeChanged: ({ height }) => { if (height) this._height = clampViewHeight(height); },
        // The server's tool gate is the authority (permissions.tools, read-only, consent).
        isToolAllowed: () => true,
        callTool: async ({ name, arguments: args }) => {
          if (!this.live) throw bridgeError(MCP_APP_ERRORS.CLOSED, 'The widget is no longer live');
          return callWidgetTool({
            fetchFn: (url, init) => cretliApiFetch(url, init),
            widgetId: this.widgetId,
            chatId: this.chatId,
            token: this._token,
            name,
            args,
            onNotice: (notice) => { this._notice = notice; },
          });
        },
        message: async ({ text }) => {
          if (!this.live) throw bridgeError(MCP_APP_ERRORS.CLOSED, 'The widget is no longer live');
          const sendBar = findSendBar(this);
          const input = sendBar?.input;
          if (!input || input.disabled || input.readOnly) throw bridgeError(MCP_APP_ERRORS.NOT_ALLOWED, 'No chat composer to insert into');
          input.value = input.value ? `${input.value}\n${text}` : text;
          input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          sendBar.focusInput?.();
        },
      },
    });
  }

  /** @param {MessageEvent} event */
  _handleWindowMessage(event) {
    const frame = this._frame;
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;
    const check = validateViewMessage(data);
    if (check.ok === false) {
      this._audit.push(auditEntryFor('view->host', data, { outcome: 'rejected', code: check.code, chars: check.chars }));
      if (check.id !== undefined) {
        this._postToFrame({ jsonrpc: '2.0', id: check.id, error: { code: MCP_APP_SECURITY_ERRORS.INVALID_REQUEST, message: `Message refused by the host: ${check.code}` } });
      }
      return;
    }
    this._audit.push(auditEntryFor('view->host', data, { outcome: 'received', chars: check.chars }));
    void this._bridge?.handleMessage(data);
  }

  render() {
    if (this._phase === 'idle' || this._phase === 'checking') {
      return html`<p class="muted" role="status" data-app-embed-phase="checking">${t('chatWidgets.app.embedLoading')}</p>`;
    }
    if (this._phase === 'ended') {
      return html`<p class="muted" role="status" data-app-embed-phase="ended">${t('chatWidgets.app.embedEnded')}</p>`;
    }
    if (this._phase === 'stopped') {
      return html`<p class="muted" role="status" data-app-embed-phase="stopped">${t('chatWidgets.app.embedStopped')}</p>`;
    }
    if (this._phase === 'blocked') {
      return html`<p class="muted" role="status" data-app-embed-phase="blocked">${t(this._messageKey, /** @type {Record<string, string | number>} */ (this._messageParams))}</p>`;
    }
    const height = this._height || clampViewHeight(this.frameHeight || APP_EMBED_DEFAULT_HEIGHT);
    return html`<iframe
        class="frame"
        data-app-embed-frame
        sandbox=${SANDBOX_FLAGS}
        referrerpolicy="no-referrer"
        title=${this.frameTitle || t('chatWidgets.app.embedFrameTitle')}
        style=${`height:${height}px`}
        src=${this._url}
      ></iframe>
      ${this._notice ? html`<p class="muted" role="status" data-app-embed-notice>${t(this._notice.key, /** @type {Record<string, string | number>} */ (this._notice.params || {}))}</p>` : nothing}`;
  }
}

if (!customElements.get('cr-app-embed')) customElements.define('cr-app-embed', CrAppEmbed);
