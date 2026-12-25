import { repeat } from 'lit/directives/repeat.js';
import { actionHeaderStyles } from '../actionHeaderStyles.js';
import { LitElement, css, html, nothing } from 'lit';
import '../../../../components/ui/cr-bar-button.js';
import { t } from '../../../../i18n/index.js';
import { CHAT_WIDGET_PREFS_EVENT, getChatWidgetPendingBarEnabled } from '../../chatSettingsPrefs.js';
import { onWidgetResync } from '../widgetResync.js';
import { ACTION_WIDGET_TYPES, canOpenConsentDialog, isPendingActionWidget, pendingActionsView } from './consentWidgetModel.js';

/** Widget frames come in bursts (create, history append, settle); one list read per burst. */
const REFRESH_DEBOUNCE_MS = 150;
const SKIPPED_KEY = 'cretli-skipped-action-notices';

function skippedNotices() {
  try {
    const ids = JSON.parse(localStorage.getItem(SKIPPED_KEY) || '[]');
    if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string').slice(-500));
  } catch { /* Storage may be disabled. */ }
  return new Set();
}

/** Pinned shortcut to live actions outside the visible transcript. */
export class CrPendingActionsBar extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    _items: { state: true },
    _visibleIds: { state: true },
    _enabled: { state: true },
  };

  static styles = [actionHeaderStyles, css`
    :host { display: block; min-width: 0; flex: none; }
    :host([hidden]) { display: none; }
    .list { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--cr-space-1); }
    .label { display: grid; min-width: 0; gap: var(--cr-space-1); }
    .context { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: var(--cr-font-size-xs); }
    .bar {
      touch-action: pan-y pinch-zoom;
      padding-block: var(--cr-space-1);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-md);
      font-size: var(--cr-font-size-sm);
    }
    .title { justify-self: start; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .count { color: var(--cr-text-muted); font-variant-numeric: tabular-nums; }
    cr-bar-button { flex: none; }
    [data-jump], [data-open] { margin-inline-start: auto; }
  `];

  constructor() {
    super();
    this.chatId = '';
    /** @type {Array<Record<string, any>>} */
    this._items = [];
    this._skipped = skippedNotices();
    /** @type {{x:number, y:number, id:string} | null} */
    this._touch = null;
    /** @type {Set<string>} */
    this._visibleIds = new Set();
    this._enabled = getChatWidgetPendingBarEnabled();
    /** @type {IntersectionObserver | null} */
    this._observer = null;
    /** @type {any} */
    this._timer = null;
    this._seq = 0;
    /** @type {(() => void) | null} */
    this._unsubscribeResync = null;
    this._onWidgetEvent = (/** @type {any} */ event) => {
      if (event?.detail?.chatId !== this.chatId) return;
      if (event.type === 'cr-chat-widget-loaded' && !ACTION_WIDGET_TYPES.includes(event.detail.type)) return;
      const { state, widgetId } = event.detail;
      if (state && state !== 'live' && widgetId) {
        // A confirmed outcome supersedes a pending list read, even if the next read fails.
        this._seq++;
        this._items = this._items.filter((item) => item.id !== widgetId);
        this._syncHidden();
      }
      this._scheduleRefresh();
    };
    this._onPrefs = () => {
      const wasEnabled = this._enabled;
      this._enabled = getChatWidgetPendingBarEnabled();
      if (!wasEnabled && this._enabled) this._scheduleRefresh();
      this._syncHidden();
    };
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-chat-widget-changed', this._onWidgetEvent);
    window.addEventListener('cr-chat-widget-loaded', this._onWidgetEvent);
    this._unsubscribeResync = onWidgetResync(() => this._scheduleRefresh());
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
    this._unsubscribeResync?.();
    this._unsubscribeResync = null;
    window.removeEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    this._observer?.disconnect();
    this._observer = null;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    this._seq++;
    super.disconnectedCallback();
  }

  _scheduleRefresh() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => { this._timer = null; void this.refresh(); }, REFRESH_DEBOUNCE_MS);
  }

  /** Card hosts of this chat in the pane the bar belongs to. */
  _hosts() {
    const root = this.closest('.sdk-rich-chat-mount');
    if (!root || !this.chatId) return [];
    return [...root.querySelectorAll('cr-chat-widget[data-widget-id]')]
      .filter((el) => /** @type {HTMLElement} */ (el).dataset.chatId === this.chatId || el.getAttribute('data-chat-id') === this.chatId);
  }

  async refresh() {
    if (!this.chatId || !this._enabled) { this._syncHidden(); return; }
    const seq = ++this._seq;
    try {
      const response = await fetch(`/api/chat-widgets?chatId=${encodeURIComponent(this.chatId)}&view=actions`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (seq !== this._seq) return;
      this._items = Array.isArray(body?.items) ? body.items : [];
    } catch {
      // Keep the last list; the next widget frame retries.
    }
    if (this._observer) {
      this._observer.disconnect();
      const pending = new Set(this._items.filter(isPendingActionWidget).map((item) => item.id));
      if (pending.size) {
        for (const host of this._hosts()) {
          if (pending.has(host.getAttribute('data-widget-id'))) this._observer.observe(host);
        }
      }
    }
    this._syncHidden();
  }

  _view() {
    const remaining = this._items.filter(item => !this._skipped.has(this.chatId + '/' + item.id));
    return pendingActionsView(remaining, this._visibleIds, this._enabled);
  }

  _skip(id) {
    // Only hide the shortcut locally. The original card still owns the decision.
    const ids = new Set([...skippedNotices(), ...this._skipped]);
    ids.add(this.chatId + '/' + id);
    this._skipped = new Set([...ids].slice(-500));
    try { localStorage.setItem(SKIPPED_KEY, JSON.stringify([...this._skipped])); }
    catch { /* Keep the in-memory choice. */ }
    this._syncHidden();
    this.requestUpdate();
  }

  _startSwipe(event, id) {
    const point = event.touches[0];
    this._touch = event.touches.length === 1 ? { x: point.clientX, y: point.clientY, id } : null;
  }

  _endSwipe(event, id) {
    const start = this._touch;
    this._touch = null;
    if (!start || start.id !== id || event.touches.length) return;
    const point = event.changedTouches[0];
    const distance = Math.abs(point.clientX - start.x);
    if (distance < 64 || distance < 2 * Math.abs(point.clientY - start.y)) return;
    // Suppress a synthetic tap when the swipe started on a button.
    event.preventDefault();
    this._skip(id);
  }

  _syncHidden() {
    this.hidden = !this._view().visible;
  }

  /** Answers the card in a dialog; a card that cannot open there is scrolled into view. */
  async _open(id) {
    const host = /** @type {any} */ (this._hosts().find((el) => el.getAttribute('data-widget-id') === id));
    const { openConsentDialog } = await import('./consentDialog.js');
    if (!await openConsentDialog({ chatId: this.chatId, widgetId: id, item: host?.item })) this._jump(id);
  }

  /** @param {string} id */
  _jump(id) {
    const host = this._hosts().find((el) => el.getAttribute('data-widget-id') === id);
    host?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
  }

  render() {
    const view = this._view();
    if (!view.visible) return nothing;
    const hosts = new Map(this._hosts().map((el) => [el.getAttribute('data-widget-id'), el]));
    const count = t('chatWidgets.pending.count', { count: view.count });
    return html`<div class="list" role="status" data-pending-actions-bar aria-label=${count}>
      ${repeat(view.targetIds, (id) => id, (id, index) => {
        const host = hosts.get(id);
        const card = host?.shadowRoot?.querySelector('cr-consent-widget, cr-secret-request-widget, cr-external-action-widget');
        const title = card?.shadowRoot?.querySelector('.head .title')?.textContent || count;
        const item = /** @type {any} */ (host)?.item;
        // A card not loaded yet is read when the button is used.
        const inDialog = item ? canOpenConsentDialog(item) : this._items.some((row) => row.id === id && row.type === 'consent');
        const context = item?.props?.kind === 'play_release'
          ? [item.consent?.packageName, item.consent?.versionCode].filter(Boolean).join(' · ') : '';
        return html`<div class="bar" data-target-id=${id}
          @touchstart=${event => this._startSwipe(event, id)}
          @touchcancel=${() => { this._touch = null; }}
          @touchend=${event => this._endSwipe(event, id)}>
          <div class="label">
            <span class="title" title=${title}>${title}</span>
            ${context ? html`<span class="context" title=${context}>${context}</span>` : nothing}
          </div>
          ${view.count > 1 ? html`<span class="count">${index + 1}/${view.count}</span>` : nothing}
          ${inDialog ? html`<cr-bar-button data-open @click=${() => { void this._open(id); }}>${t('chatWidgets.pending.answer')}</cr-bar-button>`
            : html`<cr-bar-button data-jump ?disabled=${!host} @click=${() => this._jump(id)}>${t('chatWidgets.pending.go')}</cr-bar-button>`}
          <cr-bar-button data-skip @click=${() => this._skip(id)}>${t('chatWidgets.pending.skip')}</cr-bar-button>
        </div>`;
      })}
    </div>`;
  }
}

if (!customElements.get('cr-pending-actions-bar')) customElements.define('cr-pending-actions-bar', CrPendingActionsBar);
