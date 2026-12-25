import '../../../../components/ui/cr-alert.js';
import { LitElement, css, html, nothing } from 'lit';
import '../../../../components/ui/cr-dialog.js';
import '../../../../components/ui/cr-bar-button.js';
import { BodyDialogHost } from '../bodyDialogHost.js';
import { t, getCurrentLang } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import { MCP_APP_ERRORS, McpAppHostBridge, bridgeError, isToolAllowedForApp } from './mcpAppBridge.js';
import {
  MCP_APP_DEFAULT_HEIGHT,
  buildHostContext,
  buildSandboxProxyUrl,
  clampViewHeight,
  diffHostContext,
  resolveSandboxSource,
} from './mcpAppModel.js';
import {
  MCP_APP_SECURITY_ERRORS,
  WIDGET_TOKEN_HEADER,
  auditEntryFor,
  createAuditBuffer,
  fullscreenDecision,
  interpretSessionResponse,
  permissionsAllowAttribute,
  sandboxSessionBody,
  validateViewMessage,
} from './mcpAppSecurity.js';

const SANDBOX_FLAGS = 'allow-scripts allow-forms';

/**
 * Chat composer of the pane that holds `el`: walks out of shadow roots to the chat pane
 * (`pane._sendBar`), else the active pane.
 * @param {Element} el
 */
export function findSendBar(el) {
  /** @type {any} */
  let node = el;
  while (node) {
    if (node._sendBar) return node._sendBar;
    node = node.parentElement || (node.getRootNode?.() instanceof ShadowRoot ? node.getRootNode().host : null);
  }
  return /** @type {any} */ (document.querySelector('.chat-tab-pane.active'))?._sendBar || null;
}

/**
 * Safe-area insets from CSS `env()`; zeros where the platform has none.
 */
function readSafeAreaInsets() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)';
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const insets = {
    top: parseFloat(style.paddingTop) || 0,
    right: parseFloat(style.paddingRight) || 0,
    bottom: parseFloat(style.paddingBottom) || 0,
    left: parseFloat(style.paddingLeft) || 0,
  };
  probe.remove();
  return insets;
}

/**
 * Sandbox host of one iframe widget (`mcp-app`, `app` with `view: embed`, `custom:<id>`).
 * The View runs in a double iframe: a proxy page (`/sandbox-proxy`) framed WITHOUT
 * `allow-same-origin` (opaque origin), which creates the View in a nested `srcdoc` frame with the
 * same flags. All View traffic is JSON-RPC over `postMessage` (docs/mcp-apps.md, "Front").
 *
 * Nothing is framed before the server's trust gate (`POST /api/chat-widgets/:id/sandbox-session`)
 * allows it: the UI allowlist, the trust consent (a `widget_trust` card in the chat) and the
 * limits. The gate returns the exact CSP and permissions applied to the proxy and a token bound
 * to this (chat, widget) for server calls; every View message is validated and audited
 * (docs/mcp-apps.md, "Threat model").
 */
export class CrMcpApp extends LitElement {
  static properties = {
    item: { attribute: false },
    displayMode: { type: String, reflect: true, attribute: 'display-mode' },
    _height: { state: true },
    _phase: { state: true },
    _error: { state: true },
    _linkUrl: { state: true },
    _trust: { state: true },
    _askFullscreen: { state: true },
  };

  static styles = css`
    :host { display: block; }
    .frame {
      display: block;
      width: 100%;
      border: 0;
      background: transparent;
      transition: height var(--cr-transition, 120ms ease);
    }
    .frame[data-border='true'] { border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-md); }
    .muted { color: var(--cr-text-muted); font-size: var(--cr-font-size-sm); }
    cr-alert { margin-top: var(--cr-space-2); }
    .toolbar { display: none; justify-content: flex-end; gap: var(--cr-space-2); padding: var(--cr-space-2); }
    :host {
      /* Stacking token of the fullscreen View; it must stay above the chat chrome. */
      --cr-mcp-app-fullscreen-z: var(--cr-z-overlay, 1000);
    }
    :host([display-mode='fullscreen']) .shell {
      position: fixed;
      inset: 0;
      box-sizing: border-box;
      width: auto;
      height: auto;
      margin: 0;
      border: 0;
      color: inherit;
      z-index: var(--cr-mcp-app-fullscreen-z);
      display: flex;
      flex-direction: column;
      background: var(--cr-bg);
      padding: env(safe-area-inset-top, 0) env(safe-area-inset-right, 0) env(safe-area-inset-bottom, 0) env(safe-area-inset-left, 0);
    }
    :host([display-mode='fullscreen']) .toolbar { display: flex; align-items: center; }
    .origin {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--cr-text-muted);
      font-size: var(--cr-font-size-sm);
    }
    :host([display-mode='fullscreen']) .frame { flex: 1; height: auto !important; border-radius: 0; }
  `;

  constructor() {
    super();
    /** @type {Record<string, any> | null} */
    this.item = null;
    this.displayMode = 'inline';
    this._height = MCP_APP_DEFAULT_HEIGHT;
    /** @type {'loading' | 'ready' | 'error'} */
    this._phase = 'loading';
    this._error = '';
    this._linkUrl = '';
    /** @type {((value: boolean) => void) | null} */
    this._linkResolve = null;
    /** @type {McpAppHostBridge | null} */
    this._bridge = null;
    /** @type {Record<string, unknown>} */
    this._sentContext = {};
    this._proxyUrl = '';
    /** @type {{ phase: 'idle' | 'checking' | 'allowed' | 'blocked', [key: string]: any }} */
    this._trust = { phase: 'idle' };
    this._token = '';
    /** @type {Record<string, number>} */
    this._limits = {};
    this._sessionSeq = 0;
    this._dialogHost = new BodyDialogHost({ topLayer: true });
    this._askFullscreen = false;
    /** @type {((value: boolean) => void) | null} */
    this._fullscreenResolve = null;
    this._audit = createAuditBuffer({ flush: (entries) => this._sendAudit(entries) });
    this._onMessage = (/** @type {MessageEvent} */ event) => this._handleWindowMessage(event);
    this._onContextChange = () => this._pushHostContext();
    this._onWidgetChanged = (/** @type {CustomEvent} */ event) => this._retryTrust(event);
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('message', this._onMessage);
    window.addEventListener('cr-theme-change', this._onContextChange);
    window.addEventListener('cr-lang-changed', this._onContextChange);
    window.addEventListener('cr-chat-widget-changed', /** @type {EventListener} */ (this._onWidgetChanged));
  }

  disconnectedCallback() {
    window.removeEventListener('message', this._onMessage);
    window.removeEventListener('cr-theme-change', this._onContextChange);
    window.removeEventListener('cr-lang-changed', this._onContextChange);
    window.removeEventListener('cr-chat-widget-changed', /** @type {EventListener} */ (this._onWidgetChanged));
    this._resolveLink(false);
    this._resolveFullscreen(false);
    this._dialogHost.paint(nothing);
    const bridge = this._bridge;
    this._bridge = null;
    if (bridge) void bridge.teardown({ reason: 'removed', timeoutMs: 500 });
    this._audit.flush();
    this._releaseSession();
    // A later reconnect (the element moved in the DOM) starts from the trust gate again.
    this._trust = { phase: 'idle' };
    this._proxyUrl = '';
    super.disconnectedCallback();
  }

  /** @param {Map<string, unknown>} changed */
  willUpdate(changed) {
    if (changed.has('item')) {
      const previous = /** @type {Record<string, any> | undefined} */ (changed.get('item'));
      // live → done/expired: the View is told to release resources and stops reaching Cretli.
      if (previous?.state === 'live' && this.item?.state !== 'live' && this._bridge) {
        void this._bridge.teardown({ reason: String(this.item?.state || 'done') });
      }
      if (previous?.state === 'live' && this.item?.state !== 'live') {
        this._resolveFullscreen(false);
        if (this.displayMode === 'fullscreen') this._exitFullscreen();
        this._releaseSession();
      }
    }
  }

  updated() {
    this._syncFullscreen();
    this._dialogHost.paint(this._confirmDialog());
    if (this._trust.phase === 'idle' && this._source.hasView) void this._openSession();
  }

  /**
   * Trust gate: asks the server whether this View may render and with which CSP/permissions.
   */
  async _openSession() {
    const item = this.item || {};
    const seq = ++this._sessionSeq;
    if (item.state !== 'live') {
      this._trust = { phase: 'blocked', ...interpretSessionResponse(409, { code: 'widget_not_live' }) };
      return;
    }
    this._trust = { phase: 'checking' };
    let status = 0;
    /** @type {any} */
    let body = null;
    try {
      const response = await cretliApiFetch(`/api/chat-widgets/${encodeURIComponent(String(item.id || ''))}/sandbox-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sandboxSessionBody({ chatId: String(item.chatId || ''), source: this._source })),
      }, { skipWriteNotify: true });
      status = response.status;
      body = await response.json().catch(() => null);
    } catch {
      status = 0;
    }
    if (seq !== this._sessionSeq || !this.isConnected) return;
    const verdict = interpretSessionResponse(status, body);
    if (verdict.phase !== 'allowed') {
      this._trust = verdict;
      return;
    }
    this._token = verdict.token;
    this._limits = verdict.limits;
    this._proxyUrl = buildSandboxProxyUrl({ hostOrigin: location.origin, csp: verdict.csp, permissions: verdict.permissions });
    this._trust = verdict;
  }

  /**
   * A widget of this chat changed (e.g. its trust card was answered): ask the gate again when the
   * refusal can change that way.
   * @param {CustomEvent} event
   */
  _retryTrust(event) {
    const chatId = String(event?.detail?.chatId || '');
    if (this._trust.phase !== 'blocked' || !this._trust.retryOnChange) return;
    if (chatId && chatId !== String(this.item?.chatId || '')) return;
    void this._openSession();
  }

  _releaseSession() {
    const token = this._token;
    this._token = '';
    if (!token) return;
    const item = this.item || {};
    const url = `/api/chat-widgets/${encodeURIComponent(String(item.id || ''))}/sandbox-session?chatId=${encodeURIComponent(String(item.chatId || ''))}`;
    void cretliApiFetch(url, { method: 'DELETE', keepalive: true, headers: { [WIDGET_TOKEN_HEADER]: token } }, { skipWriteNotify: true }).catch(() => {});
  }

  /** @param {Array<Record<string, unknown>>} entries */
  _sendAudit(entries) {
    const token = this._token;
    const item = this.item || {};
    if (!token || !entries.length) return;
    void cretliApiFetch(`/api/chat-widgets/${encodeURIComponent(String(item.id || ''))}/sandbox-audit`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', [WIDGET_TOKEN_HEADER]: token },
      body: JSON.stringify({ chatId: String(item.chatId || ''), entries }),
    }, { skipWriteNotify: true }).catch(() => {});
  }

  get _source() {
    return resolveSandboxSource(this.item);
  }

  _isLive() {
    return this.item?.state === 'live';
  }

  /** @returns {HTMLIFrameElement | null} */
  get _frame() {
    return /** @type {HTMLIFrameElement | null} */ (this.renderRoot?.querySelector('iframe.frame') || null);
  }

  /** @param {Record<string, unknown>} message */
  _postToFrame(message) {
    // The proxy has an opaque origin, so '*' is the only possible target; the window reference
    // is our own frame.
    const method = typeof message?.method === 'string' ? message.method : '';
    // The resource handoff carries the View HTML; it is a host↔proxy message, not View traffic.
    if (!method.startsWith('ui/notifications/sandbox-')) this._audit.push(auditEntryFor('host->view', message));
    this._frame?.contentWindow?.postMessage(message, '*');
  }

  _hostContext() {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    return buildHostContext({
      theme: root.dataset.theme === 'light' ? 'light' : 'dark',
      locale: getCurrentLang(),
      readToken: (token) => style.getPropertyValue(token),
      displayMode: this.displayMode,
      safeAreaInsets: readSafeAreaInsets(),
      containerWidth: this.getBoundingClientRect().width || 0,
      toolName: this._source.toolName,
      timeZone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return ''; } })(),
      userAgent: navigator.userAgent,
      touch: typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
    });
  }

  _pushHostContext() {
    if (!this._bridge) return;
    const next = this._hostContext();
    const changes = diffHostContext(this._sentContext, next);
    // Width jitter alone is not worth a notification.
    delete changes.containerDimensions;
    if (!Object.keys(changes).length) return;
    this._sentContext = next;
    this._bridge.hostContextChanged(changes);
  }

  /** @param {MessageEvent} event */
  _handleWindowMessage(event) {
    const frame = this._frame;
    if (!frame || event.source !== frame.contentWindow) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.jsonrpc !== '2.0') return;
    if (data.method === 'ui/notifications/sandbox-proxy-ready') {
      void this._startView();
      return;
    }
    const check = validateViewMessage(data);
    if (check.ok === false) {
      this._audit.push(auditEntryFor('view->host', data, { outcome: 'rejected', code: check.code, chars: check.chars }));
      // A request gets an answer, so an oversized or malformed call fails instead of hanging.
      if (check.id !== undefined) {
        this._postToFrame({ jsonrpc: '2.0', id: check.id, error: { code: MCP_APP_SECURITY_ERRORS.INVALID_REQUEST, message: `Message refused by the host: ${check.code}` } });
      }
      return;
    }
    this._audit.push(auditEntryFor('view->host', data, { outcome: 'received', chars: check.chars }));
    void this._bridge?.handleMessage(data);
  }

  async _startView() {
    const source = this._source;
    let viewHtml = source.html;
    try {
      if (!viewHtml && source.mediaUrl) {
        const response = await cretliApiFetch(source.mediaUrl, { cache: 'force-cache' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        viewHtml = await response.text();
      }
    } catch {
      this._phase = 'error';
      this._error = t('chatWidgets.mcpApp.loadError');
      return;
    }
    if (!viewHtml) {
      this._phase = 'error';
      this._error = t('chatWidgets.mcpApp.noView');
      return;
    }
    const maxHtmlBytes = Number(this._limits.maxHtmlBytes) || 0;
    if (maxHtmlBytes && new Blob([viewHtml]).size > maxHtmlBytes) {
      this._phase = 'error';
      this._error = t('chatWidgets.mcpApp.htmlTooLarge', { max: Math.round(maxHtmlBytes / 1024) });
      return;
    }
    if (this._bridge) void this._bridge.teardown({ reason: 'reloaded', timeoutMs: 200 });
    this._bridge = new McpAppHostBridge({
      send: (message) => this._postToFrame(message),
      hostInfo: { name: 'Cretli', version: '1' },
      getHostContext: () => {
        this._sentContext = this._hostContext();
        return this._sentContext;
      },
      toolInput: source.toolInput,
      toolResult: source.toolResult,
      handlers: this._handlers(source),
    });
    this._postToFrame({ jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: { html: viewHtml } });
  }

  /** @param {ReturnType<typeof resolveSandboxSource>} source */
  _handlers(source) {
    const requireLive = () => {
      if (!this._isLive()) throw bridgeError(MCP_APP_ERRORS.CLOSED, 'The widget is no longer live');
    };
    return {
      initialized: () => { this._phase = 'ready'; },
      sizeChanged: ({ height }) => { if (height) this._height = clampViewHeight(height); },
      isToolAllowed: (/** @type {string} */ name) => (source.canCallTools ? isToolAllowedForApp(source.tools, name) : false),
      callTool: async ({ name, arguments: args }) => {
        requireLive();
        const response = await cretliApiFetch(`/api/chat-widgets/${encodeURIComponent(String(this.item?.id || ''))}/tools-call`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [WIDGET_TOKEN_HEADER]: this._token },
          body: JSON.stringify({ chatId: String(this.item?.chatId || ''), name, arguments: args }),
        });
        const body = await response.json().catch(() => ({}));
        if (response.ok && body?.ok && body.result) {
          if (this._error) this._error = '';
          return body.result;
        }
        const code = String(body?.code || `http_${response.status}`);
        if (code === 'tool_call_rate_limited') {
          const seconds = Math.max(1, Math.ceil((Number(body?.retryAfterMs) || 1000) / 1000));
          this._error = t('chatWidgets.mcpApp.rateLimited', { seconds });
          throw bridgeError(MCP_APP_SECURITY_ERRORS.RATE_LIMITED, `tools/call rate limit reached (${Number(body?.limit) || '?'} per minute); retry in ${seconds}s`);
        }
        const notAllowed = response.status === 403 || code === 'tool_not_found';
        throw bridgeError(notAllowed ? MCP_APP_ERRORS.NOT_ALLOWED : MCP_APP_ERRORS.INTERNAL, `tools/call refused: ${code}`);
      },
      message: async ({ text }) => {
        requireLive();
        if (!this._insertIntoComposer(text)) throw bridgeError(MCP_APP_ERRORS.NOT_ALLOWED, 'No chat composer to insert into');
      },
      openLink: async (/** @type {string} */ url) => {
        requireLive();
        return this._confirmLink(url);
      },
      requestDisplayMode: async (/** @type {string} */ mode) => {
        if (mode === 'fullscreen' && this.displayMode !== 'fullscreen') {
          // A View must not cover Cretli on its own: only a live widget, and only with a user
          // gesture or the user's explicit yes in a host dialog.
          const decision = fullscreenDecision({
            live: this._isLive(),
            userActive: /** @type {any} */ (navigator).userActivation?.isActive === true,
          });
          if (decision === 'refuse') return this.displayMode;
          if (decision === 'ask' && !(await this._confirmFullscreen())) return this.displayMode;
          if (!this._isLive()) return this.displayMode;
        }
        this.displayMode = mode === 'fullscreen' ? 'fullscreen' : 'inline';
        this._sentContext = { ...this._sentContext, displayMode: this.displayMode };
        queueMicrotask(() => this._bridge?.hostContextChanged({ displayMode: this.displayMode }));
        return this.displayMode;
      },
      updateModelContext: () => {},
      log: () => {},
    };
  }

  /**
   * Inserts the View's message into this chat's composer; it is never sent automatically.
   * @param {string} text
   */
  _insertIntoComposer(text) {
    const sendBar = findSendBar(this);
    const input = sendBar?.input;
    if (!input || input.disabled || input.readOnly) return false;
    input.value = input.value ? `${input.value}${/\s$/.test(input.value) ? '' : '\n'}${text}` : text;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    sendBar.focusInput?.();
    input.setSelectionRange?.(input.value.length, input.value.length);
    return true;
  }

  /** @param {string} url */
  _confirmLink(url) {
    this._resolveLink(false);
    this._linkUrl = url;
    return new Promise((resolve) => { this._linkResolve = resolve; });
  }

  /** @param {boolean} open */
  _resolveLink(open) {
    const resolve = this._linkResolve;
    const url = this._linkUrl;
    this._linkResolve = null;
    this._linkUrl = '';
    if (!resolve) return;
    if (open && url) window.open(url, '_blank', 'noopener,noreferrer');
    resolve(open);
  }

  _confirmFullscreen() {
    this._resolveFullscreen(false);
    this._askFullscreen = true;
    return new Promise((resolve) => { this._fullscreenResolve = resolve; });
  }

  /** @param {boolean} allow */
  _resolveFullscreen(allow) {
    const resolve = this._fullscreenResolve;
    this._fullscreenResolve = null;
    this._askFullscreen = false;
    if (resolve) resolve(allow);
  }

  /** Who the fullscreen View comes from; always visible so it cannot pass for Cretli UI. */
  _originLabel() {
    const source = this._source;
    return source.serverId || source.toolName || String(this.item?.type || '');
  }

  _exitFullscreen() {
    this.displayMode = 'inline';
    this._bridge?.hostContextChanged({ displayMode: 'inline' });
    this._sentContext = { ...this._sentContext, displayMode: 'inline' };
  }

  /**
   * The top layer escapes the transformed chat mount without moving the iframe, which would reload
   * the View. Removing the `popover` attribute on exit leaves the top layer again.
   */
  _syncFullscreen() {
    if (this.displayMode !== 'fullscreen') return;
    const shell = /** @type {HTMLElement | null} */ (this.renderRoot.querySelector('.shell'));
    if (typeof shell?.showPopover !== 'function' || shell.matches(':popover-open')) return;
    shell.showPopover();
    // The top layer stacks by opening order: reopen a pending question above the View.
    this._dialogHost.paint(nothing);
  }

  /** The open confirmation; painted on the body (bodyDialogHost.js). */
  _confirmDialog() {
    if (this._linkUrl) {
      return html`<cr-dialog open .heading=${t('chatWidgets.mcpApp.openLinkTitle')} @cr-dialog-close=${() => this._resolveLink(false)}>
        <p>${t('chatWidgets.mcpApp.openLinkBody')}</p>
        <p style="overflow-wrap: anywhere; font-family: var(--cr-font-mono); font-size: var(--cr-font-size-sm)">${this._linkUrl}</p>
        <cr-bar-button slot="actions" data-mcp-app-link-cancel @click=${() => this._resolveLink(false)}>${t('chatWidgets.mcpApp.openLinkCancel')}</cr-bar-button>
        <cr-bar-button slot="actions" variant="primary" data-mcp-app-link-open @click=${() => this._resolveLink(true)}>${t('chatWidgets.mcpApp.openLinkConfirm')}</cr-bar-button>
      </cr-dialog>`;
    }
    if (this._askFullscreen) {
      return html`<cr-dialog open .heading=${t('chatWidgets.mcpApp.fullscreenTitle')} @cr-dialog-close=${() => this._resolveFullscreen(false)}>
        <p>${t('chatWidgets.mcpApp.fullscreenBody', { source: this._originLabel() })}</p>
        <cr-bar-button slot="actions" data-mcp-app-fullscreen-cancel @click=${() => this._resolveFullscreen(false)}>${t('chatWidgets.mcpApp.fullscreenCancel')}</cr-bar-button>
        <cr-bar-button slot="actions" variant="primary" data-mcp-app-fullscreen-allow @click=${() => this._resolveFullscreen(true)}>${t('chatWidgets.mcpApp.fullscreenAllow')}</cr-bar-button>
      </cr-dialog>`;
    }
    return nothing;
  }

  render() {
    const source = this._source;
    if (!source.hasView) return html`<p class="muted">${t('chatWidgets.mcpApp.noView')}</p>`;
    const trust = this._trust;
    if (trust.phase === 'idle' || trust.phase === 'checking') {
      return html`<p class="muted" role="status" data-mcp-app-trust="checking">${t('chatWidgets.mcpApp.checking')}</p>`;
    }
    if (trust.phase === 'blocked') {
      // Text fallback: the View is never framed without the server's allowance.
      return html`<p class="muted" role="status" data-mcp-app-trust=${trust.reason}>${t(trust.messageKey, trust.params || {})}</p>`;
    }
    const title = source.toolName ? t('chatWidgets.mcpApp.frameTitleTool', { tool: source.toolName }) : t('chatWidgets.mcpApp.frameTitle');
    const allow = permissionsAllowAttribute(trust.permissions);
    return html`<div class="shell" popover=${this.displayMode === 'fullscreen' ? 'manual' : nothing}>
      <div class="toolbar">
        <span class="origin" data-mcp-app-origin>${t('chatWidgets.mcpApp.fullscreenOrigin', { source: this._originLabel() })}</span>
        <cr-bar-button data-mcp-app-exit-fullscreen @click=${() => this._exitFullscreen()}>${t('chatWidgets.mcpApp.exitFullscreen')}</cr-bar-button>
      </div>
      <iframe
        class="frame"
        data-border=${source.prefersBorder ? 'true' : 'false'}
        sandbox=${SANDBOX_FLAGS}
        allow=${allow || nothing}
        referrerpolicy="no-referrer"
        title=${title}
        style=${`height:${this._height}px`}
        src=${this._proxyUrl}
      ></iframe>
      ${this._phase === 'loading' ? html`<p class="muted" role="status">${t('chatWidgets.mcpApp.loading')}</p>` : nothing}
      ${this._error ? html`<cr-alert tone="error" role="alert">${this._error}</cr-alert>` : nothing}
    </div>`;
  }
}

if (!customElements.get('cr-mcp-app')) customElements.define('cr-mcp-app', CrMcpApp);
export { CrMcpApp as default };
