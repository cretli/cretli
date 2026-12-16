import { LitElement, css, html, nothing } from 'lit';
import '../../../../components/ui/cr-bar-button.js';
import { t } from '../../../../i18n/index.js';
import { CHAT_WIDGET_PREFS_EVENT, getChatWidgetPendingBarEnabled } from '../../chatSettingsPrefs.js';
import { pendingActionsView } from './consentWidgetModel.js';

/** Widget frames come in bursts (create, history append, settle); one list read per burst. */
const REFRESH_DEBOUNCE_MS = 150;

/**
 * Light shortcut above the send bar: "N pending actions — go" while the chat has a live action
 * widget (a consent card) outside the visible part of the history. A click scrolls to the card.
 * The list comes from `GET /api/chat-widgets?chatId=`; visibility from an IntersectionObserver on
 * the `cr-chat-widget` hosts of this pane. Hidden when the Settings toggle is off.
 */
export class CrPendingActionsBar extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    _items: { state: true },
    _visibleIds: { state: true },
    _enabled: { state: true },
  };

  static styles = css`
    :host { display: block; }
    :host([hidden]) { display: none; }
    .bar {
      display: flex; align-items: center; justify-content: space-between; gap: var(--cr-space-2);
      margin: var(--cr-space-1) var(--chat-stream-inset-x, 0); padding: var(--cr-space-1) var(--cr-space-2);
      border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-sm);
      background: var(--cr-surface); color: var(--cr-text); font-size: var(--cr-font-size-sm);
    }
  `;

  constructor() {
    super();
    this.chatId = '';
    /** @type {Array<Record<string, any>>} */
    this._items = [];
    /** @type {Set<string>} */
    this._visibleIds = new Set();
    this._enabled = getChatWidgetPendingBarEnabled();
    /** @type {IntersectionObserver | null} */
    this._observer = null;
    /** @type {any} */
    this._timer = null;
    this._seq = 0;
    this._onWidgetEvent = (/** @type {any} */ event) => {
      if (event?.detail?.chatId === this.chatId) this._scheduleRefresh();
    };
    this._onPrefs = () => { this._enabled = getChatWidgetPendingBarEnabled(); this._syncHidden(); };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-chat-widget-changed', this._onWidgetEvent);
    window.addEventListener('cr-chat-widget-loaded', this._onWidgetEvent);
    window.addEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    if (typeof IntersectionObserver === 'function') {
      this._observer = new IntersectionObserver((entries) => {
        const next = new Set(this._visibleIds);
        for (const entry of entries) {
          const id = /** @type {HTMLElement} */ (entry.target).dataset?.widgetId || '';
          if (!id) continue;
          if (entry.isIntersecting) next.add(id);
          else next.delete(id);
        }
        this._visibleIds = next;
        this._syncHidden();
      });
    }
    this._syncHidden();
    this._scheduleRefresh();
  }

  disconnectedCallback() {
    window.removeEventListener('cr-chat-widget-changed', this._onWidgetEvent);
    window.removeEventListener('cr-chat-widget-loaded', this._onWidgetEvent);
    window.removeEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    this._observer?.disconnect();
    this._observer = null;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    super.disconnectedCallback();
  }

  _scheduleRefresh() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => { this._timer = null; void this.refresh(); }, REFRESH_DEBOUNCE_MS);
  }

  /** Card hosts of this chat in the pane the bar belongs to. */
  _hosts() {
    const root = this.parentElement;
    if (!root || !this.chatId) return [];
    return [...root.querySelectorAll('cr-chat-widget[data-widget-id]')]
      .filter((el) => /** @type {HTMLElement} */ (el).dataset.chatId === this.chatId || el.getAttribute('data-chat-id') === this.chatId);
  }

  async refresh() {
    if (!this.chatId || !this._enabled) { this._syncHidden(); return; }
    const seq = ++this._seq;
    try {
      const response = await fetch(`/api/chat-widgets?chatId=${encodeURIComponent(this.chatId)}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (seq !== this._seq) return;
      this._items = Array.isArray(body?.items) ? body.items : [];
    } catch {
      // Keep the last list; the next widget frame retries.
    }
    if (this._observer) {
      this._observer.disconnect();
      for (const host of this._hosts()) this._observer.observe(host);
    }
    this._syncHidden();
  }

  _view() {
    return pendingActionsView(this._items, this._visibleIds, this._enabled);
  }

  _syncHidden() {
    this.hidden = !this._view().visible;
  }

  _jump() {
    const { targetId } = this._view();
    const host = this._hosts().find((el) => /** @type {HTMLElement} */ (el).dataset.widgetId === targetId);
    host?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  render() {
    const view = this._view();
    if (!view.visible) return nothing;
    return html`<div class="bar" role="status" data-pending-actions-bar>
      <span>${t('chatWidgets.pending.count', { count: view.count })}</span>
      <cr-bar-button @click=${() => this._jump()}>${t('chatWidgets.pending.go')}</cr-bar-button>
    </div>`;
  }
}

if (!customElements.get('cr-pending-actions-bar')) customElements.define('cr-pending-actions-bar', CrPendingActionsBar);
