import { cardBody, cardContentStyles } from '../../../../components/ui/cr-card.js';
import '../../../../components/ui/cr-alert.js';
import { LitElement, css } from 'lit';
import { t } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import '../../../../components/ui/cr-bar-button.js';
import { renderAppWidgetBody } from './appWidgetView.js';
import { onWidgetResync } from '../widgetResync.js';
import './cr-app-embed.js';

/** `appsChanged` frames come in bursts (starting, started, status); one re-read per burst. */
const CHANGE_DEBOUNCE_MS = 150;

/**
 * Live `app` chat widget: the status of one registry app in the chat's workspace. It re-reads the
 * status on `cretli:apps-changed` (raised by the chat socket for every `appsChanged` /
 * `portExposuresChanged` frame) and after its own action; there is no polling. Start / Stop /
 * Restart are human clicks on the same REST routes as the Apps panel (`POST /api/apps/:id/<action>`,
 * scoped by the chat id); loading the widget never changes the app.
 */
export class CrAppWidget extends LitElement {
  static properties = {
    appId: { type: String, attribute: 'app-id' },
    chatId: { type: String, attribute: 'chat-id' },
    view: { type: String },
    widgetId: { type: String, attribute: 'widget-id' },
    widgetState: { type: String, attribute: 'widget-state' },
    _report: { state: true },
    _loadError: { state: true },
    _busyAction: { state: true },
    _error: { state: true },
  };

  static styles = css`
    ${cardContentStyles}
    :host { display: block; min-width: 0; font-size: var(--cr-font-size-md, 0.85rem); }
    .app-card { ${cardBody} }
    .ports { display: flex; flex-direction: column; gap: var(--cr-space-1); margin: 0; padding: 0; list-style: none; }
    .ports li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-1) var(--cr-space-2); min-width: 0; }
    .port { font-family: var(--cr-font-mono); color: var(--cr-text); }
    a { color: var(--cr-accent); overflow-wrap: anywhere; }
    .note { margin-bottom: var(--cr-space-2); }
  `;

  constructor() {
    super();
    this.appId = '';
    this.chatId = '';
    this.view = 'status';
    this.widgetId = '';
    this.widgetState = '';
    /** @type {Record<string, any> | null} */
    this._report = null;
    this._loadError = false;
    this._busyAction = '';
    this._error = '';
    this._loadSeq = 0;
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._expiryTimer = null;
    /** @type {any} */
    this._changeTimer = null;
    this._onChanged = () => {
      if (this._changeTimer) clearTimeout(this._changeTimer);
      this._changeTimer = setTimeout(() => { this._changeTimer = null; void this.load(); }, CHANGE_DEBOUNCE_MS);
    };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cretli:apps-changed', this._onChanged);
    this._stopResync = onWidgetResync(this._onChanged);
    // The embedded frame found the app stopped: re-read the status so Start shows.
    this.addEventListener('cr-app-embed-stopped', this._onChanged);
    void this.load();
  }

  disconnectedCallback() {
    window.removeEventListener('cretli:apps-changed', this._onChanged);
    this._stopResync?.();
    this._stopResync = null;
    this.removeEventListener('cr-app-embed-stopped', this._onChanged);
    if (this._changeTimer) clearTimeout(this._changeTimer);
    this._changeTimer = null;
    ++this._loadSeq;
    if (this._expiryTimer) clearTimeout(this._expiryTimer);
    super.disconnectedCallback();
  }

  /** The app registry of the chat's own workspace, resolved by the server from the chat id. */
  _scoped(path) {
    return `${path}${path.includes('?') ? '&' : '?'}chatId=${encodeURIComponent(this.chatId)}`;
  }

  /** Manual refresh (the card's refresh button). */
  refresh() {
    return this.load();
  }

  async load() {
    if (!this.chatId) { this._loadError = true; return; }
    const seq = ++this._loadSeq;
    try {
      const response = await cretliApiFetch(this._scoped('/api/apps/status'), { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (seq !== this._loadSeq) return;
      if (!response.ok || body?.ok === false) throw new Error(String(body?.error || 'apps_status_unavailable'));
      this._report = body;
      this._loadError = false;
      const ports = body.apps?.find(app => app.id === this.appId)?.ports || [];
      if (!body.lanHost || !ports.some(p => p.listening && ['http', 'api'].includes(p.role))) return;
      // The exposure ledger can be slow or unavailable. Keep local controls usable.
      const shares = await cretliApiFetch(this._scoped('/api/port-exposures'), { cache: 'no-store' })
        .then(res => res.ok ? res.json() : null).catch(() => null);
      if (seq !== this._loadSeq || !Array.isArray(shares?.exposures)) return;
      const now = Date.now();
      const exposures = shares.exposures.filter(e => e.state === 'active' && Date.parse(e.expiresAt) > now
        && ports.some(p => p.port === e.port));
      if (!exposures.length) return;
      this._report = { ...body, exposures };
      if (this._expiryTimer) clearTimeout(this._expiryTimer);
      const next = Math.min(...exposures.map(e => Date.parse(e.expiresAt)));
      this._expiryTimer = setTimeout(this._onChanged, next - now + 50);
    } catch {
      if (seq === this._loadSeq) this._loadError = true;
    }
  }

  /** @param {import('./appWidgetView.js').AppWidgetAction} action */
  async _onAction(action) {
    if (this._busyAction || !['start', 'stop', 'restart'].includes(action)) return;
    this._busyAction = action;
    this._error = '';
    try {
      const response = await cretliApiFetch(this._scoped(`/api/apps/${encodeURIComponent(this.appId)}/${action}`), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body?.ok === false) this._error = String(body?.message || body?.error || t('chatWidgets.app.actionError'));
      // A restarted app gets a fresh proxy instance.
      else if (action === 'restart') /** @type {any} */ (this.renderRoot?.querySelector('cr-app-embed'))?.reload?.();
    } catch {
      this._error = t('chatWidgets.app.actionError');
    } finally {
      this._busyAction = '';
      // The `appsChanged` frames refresh the status as well; this read covers a missed frame.
      void this.load();
    }
  }

  render() {
    return renderAppWidgetBody({
      report: this._report,
      appId: this.appId,
      view: this.view,
      loadError: this._loadError,
      ctx: {
        busyAction: this._busyAction,
        error: this._error,
        onAction: (action) => { void this._onAction(action); },
        widgetId: this.widgetId,
        chatId: this.chatId,
        live: this.widgetState === 'live',
      },
    });
  }
}

if (!customElements.get('cr-app-widget')) customElements.define('cr-app-widget', CrAppWidget);
