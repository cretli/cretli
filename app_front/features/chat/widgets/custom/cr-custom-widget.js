import { LitElement, css, html, nothing } from 'lit';
import { t, getCurrentLang } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import { MCP_APP_ERRORS, McpAppHostBridge, bridgeError } from '../sandbox/mcpAppBridge.js';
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
import { callWidgetTool } from './widgetToolCall.js';

/** Same flags as every sandboxed widget frame: never `allow-same-origin`. */
const SANDBOX_FLAGS = 'allow-scripts allow-forms';
export const CUSTOM_WIDGET_DEFAULT_HEIGHT = 240;

/**
 * Custom widget package (`custom:<id>`, docs/chat-widgets.md). Nothing is framed before the
 * server allowed it:
 * 1. the trust gate (`POST /api/chat-widgets/:id/sandbox-session`) validates the package of the
 *    chat's workspace and needs the human's consent for this exact version (a `widget_trust` card
 *    in the chat); a refusal shows a text line and retries when a widget of the chat changes;
 * 2. `POST /api/chat-widgets/:id/custom-frame` with the session token returns a one-time URL of
 *    the approved snapshot on the widget proxy (`/widget-proxy/<instance>/<entry>`), framed with
 *    `sandbox="allow-scripts allow-forms"` (opaque origin).
 * The package talks to Cretli only through the MCP Apps bridge; `tools/call` goes to the server's
 * shared tool gate (permissions.tools, read-only tools, consent for mutating ones).
 */
export class CrCustomWidget extends LitElement {
  static properties = {
    item: { attribute: false },
    _phase: { state: true },
    _messageKey: { state: true },
    _messageParams: { state: true },
    _url: { state: true },
    _title: { state: true },
    _height: { state: true },
    _notice: { state: true },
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
    .notice { color: var(--cr-text-muted); font-size: var(--cr-font-size-sm); margin: var(--cr-space-1) 0 0; }
  `;

  constructor() {
    super();
    /** @type {Record<string, any> | null} */
    this.item = null;
    /** @type {'idle' | 'checking' | 'ready' | 'blocked' | 'ended'} */
    this._phase = 'idle';
    this._messageKey = '';
    /** @type {Record<string, unknown>} */
    this._messageParams = {};
    this._retryOnChange = false;
    this._url = '';
    this._title = '';
    this._height = 0;
    /** @type {{ key: string, params?: Record<string, unknown> } | null} */
    this._notice = null;
    this._token = '';
    this._seq = 0;
    /** @type {McpAppHostBridge | null} */
    this._bridge = null;
    this._audit = createAuditBuffer({ flush: (entries) => this._sendAudit(entries) });
    this._onMessage = (/** @type {MessageEvent} */ event) => this._handleWindowMessage(event);
    this._onWidgetChanged = (/** @type {CustomEvent} */ event) => this._retry(event);
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this._onMessage);
    window.addEventListener('cr-chat-widget-changed', /** @type {EventListener} */ (this._onWidgetChanged));
  }

  disconnectedCallback() {
    window.removeEventListener('message', this._onMessage);
    window.removeEventListener('cr-chat-widget-changed', /** @type {EventListener} */ (this._onWidgetChanged));
    this._release();
    this._phase = 'idle';
    super.disconnectedCallback();
  }

  get _widgetId() { return String(this.item?.id || ''); }

  get _chatId() { return String(this.item?.chatId || ''); }

  get _live() { return this.item?.state === 'live'; }

  /** @param {Map<string, unknown>} changed */
  updated(changed) {
    if (changed?.has('item')) {
      const previous = /** @type {Record<string, any> | undefined} */ (changed.get('item'));
      if (previous?.state === 'live' && !this._live) {
        this._release();
        this._phase = 'ended';
      }
    }
    if (this._phase === 'idle' && this._live && this._widgetId && this._chatId) void this._open();
  }

  _base() {
    return `/api/chat-widgets/${encodeURIComponent(this._widgetId)}`;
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
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: this._chatId }),
      }, { skipWriteNotify: true });
      status = response.status;
      body = await response.json().catch(() => null);
    } catch {
      status = 0;
    }
    if (seq !== this._seq || !this.isConnected) return;
    if (body?.status === 'invalid_package' || body?.status === 'disabled') {
      this._block(body.status === 'disabled' ? 'chatWidgets.custom.disabled' : 'chatWidgets.custom.invalid', { code: String(body.code || '') }, false);
      return;
    }
    const verdict = interpretSessionResponse(status, body);
    if (verdict.phase !== 'allowed') {
      this._block(verdict.messageKey, verdict.params || {}, verdict.retryOnChange);
      return;
    }
    this._token = verdict.token;
    let frameStatus = 0;
    /** @type {any} */
    let frameBody = null;
    try {
      const response = await cretliApiFetch(`${this._base()}/custom-frame`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [WIDGET_TOKEN_HEADER]: this._token },
        body: JSON.stringify({ chatId: this._chatId }),
      }, { skipWriteNotify: true });
      frameStatus = response.status;
      frameBody = await response.json().catch(() => null);
    } catch {
      frameStatus = 0;
    }
    if (seq !== this._seq || !this.isConnected) return;
    if (frameStatus === 200 && frameBody?.ok && typeof frameBody.url === 'string' && frameBody.url.startsWith('/widget-proxy/')) {
      this._url = frameBody.url;
      this._title = typeof frameBody.title === 'string' ? frameBody.title : '';
      if (Number.isInteger(frameBody.height)) this._height = clampViewHeight(frameBody.height);
      this._phase = 'ready';
      this._startBridge();
      return;
    }
    const code = String(frameBody?.code || `http_${frameStatus}`);
    if (code === 'too_many_active_widgets') this._block('chatWidgets.mcpApp.tooManyActive', { limit: Number(frameBody?.limit) || 0 }, true);
    else this._block('chatWidgets.mcpApp.sessionError', { code }, code === 'widget_consent_invalid');
  }

  /**
   * @param {string} key
   * @param {Record<string, unknown>} params
   * @param {boolean} retryOnChange
   */
  _block(key, params, retryOnChange) {
    this._phase = 'blocked';
    this._messageKey = key;
    this._messageParams = params;
    this._retryOnChange = retryOnChange;
  }

  /**
   * A widget of this chat changed (e.g. its trust card was answered): ask the gate again.
   * @param {CustomEvent} event
   */
  _retry(event) {
    const chatId = String(event?.detail?.chatId || '');
    if (this._phase !== 'blocked' || !this._retryOnChange) return;
    if (chatId && chatId !== this._chatId) return;
    this._phase = 'idle';
    this.requestUpdate();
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
    const query = `?chatId=${encodeURIComponent(this._chatId)}`;
    const headers = { [WIDGET_TOKEN_HEADER]: token };
    void cretliApiFetch(`${this._base()}/custom-frame${query}`, { method: 'DELETE', keepalive: true, headers }, { skipWriteNotify: true })
      .catch(() => {})
      .finally(() => {
        void cretliApiFetch(`${this._base()}/sandbox-session${query}`, { method: 'DELETE', keepalive: true, headers }, { skipWriteNotify: true }).catch(() => {});
      });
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
      body: JSON.stringify({ chatId: this._chatId, entries }),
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
    const requireLive = () => {
      if (!this._live) throw bridgeError(MCP_APP_ERRORS.CLOSED, 'The widget is no longer live');
    };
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
        // The server's tool gate is the authority; the host only relays.
        isToolAllowed: () => true,
        callTool: async ({ name, arguments: args }) => {
          requireLive();
          return callWidgetTool({
            fetchFn: (url, init) => cretliApiFetch(url, init),
            widgetId: this._widgetId,
            chatId: this._chatId,
            token: this._token,
            name,
            args,
            onNotice: (notice) => { this._notice = notice; },
          });
        },
        message: async ({ text }) => {
          requireLive();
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
      return html`<p class="muted" role="status" data-custom-widget-phase="checking">${t('chatWidgets.mcpApp.checking')}</p>`;
    }
    if (this._phase === 'ended') {
      return html`<p class="muted" role="status" data-custom-widget-phase="ended">${t('chatWidgets.custom.ended')}</p>`;
    }
    if (this._phase === 'blocked') {
      return html`<p class="muted" role="status" data-custom-widget-phase="blocked">${t(this._messageKey, /** @type {Record<string, string | number>} */ (this._messageParams))}</p>`;
    }
    const height = this._height || CUSTOM_WIDGET_DEFAULT_HEIGHT;
    return html`<iframe
        class="frame"
        data-custom-widget-frame
        sandbox=${SANDBOX_FLAGS}
        referrerpolicy="no-referrer"
        title=${this._title || t('chatWidgets.custom.frameTitle')}
        style=${`height:${height}px`}
        src=${this._url}
      ></iframe>
      ${this._notice ? html`<p class="notice" role="status" data-custom-widget-notice>${t(this._notice.key, /** @type {Record<string, string | number>} */ (this._notice.params || {}))}</p>` : nothing}`;
  }
}

if (!customElements.get('cr-custom-widget')) customElements.define('cr-custom-widget', CrCustomWidget);
