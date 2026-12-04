import { LitElement, css, html, nothing, render } from 'lit';
import { t } from '../../../i18n/index.js';
import { resolveWidgetState } from './widgetState.js';
import { renderTodoWidget } from './todo/index.js';
import { renderAppWidget } from './app/index.js';
import { renderDecisionWidget } from './decision/index.js';
import { renderUsageWidget } from './usage/index.js';
import { renderConsentWidget } from './consent/index.js';
import { renderSettingsWidget, renderSettingsWidgetLight } from './settings/index.js';
import { renderArchiveWidget } from './archive/index.js';
import { resolvedWidgetView } from './consent/consentWidgetModel.js';
import { CHAT_WIDGET_PREFS_EVENT, getChatWidgetResolvedStyle } from '../chatSettingsPrefs.js';
import { onWidgetResync } from './widgetResync.js';

/** Built-in renderers by widget type; unknown types fall back to an unavailable card. */
const renderers = new Map([
  ['todo', renderTodoWidget],
  ['app', renderAppWidget],
  ['decision', renderDecisionWidget],
  ['usage', renderUsageWidget],
  ['consent', renderConsentWidget],
  ['settings', renderSettingsWidget],
  ['archive', renderArchiveWidget],
]);

/**
 * Types with a part rendered into the host's light DOM (slotted as `light`): content that relies on
 * the global stylesheet, such as an embedded Settings section, which the shadow root would isolate.
 */
const lightRenderers = new Map([
  ['settings', renderSettingsWidgetLight],
]);

/**
 * Live types whose inner element re-reads server state on demand (`refresh()`); their live card
 * gets a refresh button on its top border.
 */
const REFRESHABLE_TYPES = new Set(['todo', 'app', 'decision']);
const REFRESHABLE_SELECTOR = 'cr-todo-widget, cr-app-widget, cr-decision-widget';
/**
 * Types that guard their own actions once settled (they render read-only), so the frame does not
 * make their content inert: a settled decision keeps its screenshots, details and links usable.
 */
const SELF_READONLY_TYPES = new Set(['decision']);
/** The spinner stays at least this long so a fast re-read still reads as "done". */
const REFRESH_MIN_SPIN_MS = 400;
/** mdi-refresh, inline so the shadow root needs no icon font. */
const REFRESH_ICON_PATH = 'M17.65,6.35C16.2,4.9 14.21,4 12,4A8,8 0 0,0 4,12A8,8 0 0,0 12,20C15.73,20 18.84,17.45 19.73,14H17.65C16.83,16.33 14.61,18 12,18A6,6 0 0,1 6,12A6,6 0 0,1 12,6C13.66,6 15.14,6.69 16.22,7.78L13,11H20V4L17.65,6.35Z';

export function registerChatWidgetRenderer(type, renderer) {
  if (typeof type !== 'string' || typeof renderer !== 'function') throw new TypeError('Invalid chat widget renderer');
  renderers.set(type, renderer);
}

export class CrChatWidget extends LitElement {
  static properties = {
    widgetId: { type: String, attribute: 'data-widget-id' },
    todoId: { type: String, attribute: 'data-todo-id' },
    chatId: { type: String, attribute: 'data-chat-id' },
    item: { state: true },
    error: { state: true },
    resolvedStyle: { state: true },
    _refreshing: { state: true },
  };

  static styles = css`
    :host { display: block; margin: var(--cr-space-2) 0; min-width: 0; }
    :host([hidden]) { display: none; }
    .card {
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-lg);
      background: var(--cr-surface);
      color: var(--cr-text);
      padding: var(--cr-space-3);
      min-width: 0;
    }
    .card[data-state='done'], .card[data-state='expired'] {
      background: var(--cr-surface-muted, var(--cr-surface));
      color: var(--cr-text-muted);
    }
    .content[inert] { opacity: 0.6; pointer-events: none; user-select: none; }
    :host([data-refreshable]) { margin-top: var(--cr-space-3); }
    .card[data-refreshable] { position: relative; padding-top: calc(var(--cr-space-3) + 0.35rem); }
    .refresh {
      position: absolute; top: 0; right: var(--cr-space-3); transform: translateY(-50%);
      display: inline-flex; align-items: center; justify-content: center;
      width: 1.5rem; height: 1.5rem; padding: 0;
      border: 1px solid var(--cr-border-strong); border-radius: 999px;
      background: var(--cr-surface); color: var(--cr-text-muted); cursor: pointer;
    }
    /* Larger touch target without a larger icon on the border. */
    .refresh::after { content: ''; position: absolute; inset: -0.4rem; }
    .refresh:hover:not([disabled]) { color: var(--cr-text); border-color: var(--cr-accent); }
    .refresh:focus-visible { outline: none; border-color: var(--cr-accent); color: var(--cr-accent); }
    .refresh[disabled] { cursor: default; }
    .refresh svg { width: 0.95rem; height: 0.95rem; fill: currentColor; }
    .refresh[data-busy] { color: var(--cr-accent); }
    .refresh[data-busy] svg { animation: cr-widget-spin 0.8s linear infinite; }
    @keyframes cr-widget-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .refresh[data-busy] svg { animation: none; } }
    .status {
      display: inline-flex; align-items: center;
      padding: 0.08rem var(--cr-space-2);
      border: 1px solid var(--cr-border-strong);
      border-radius: 999px;
      font-size: var(--cr-font-size-xs);
      color: var(--cr-text-muted);
      line-height: 1.4;
    }
    .card:not([data-resolved='true']) > .status { margin-bottom: var(--cr-space-2); }
    .muted { color: var(--cr-text-muted); }
    .widget-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--cr-space-2); margin-bottom: var(--cr-space-2); min-width: 0; }
    .card[data-resolved-style='compact'] { padding: var(--cr-space-2) var(--cr-space-3); }
    .card[data-resolved='true'] .content[inert] { opacity: 0.85; }
    .card[data-resolved-style='expanded'] .result {
      margin-top: var(--cr-space-2);
      padding-top: var(--cr-space-2);
      border-top: 1px solid var(--cr-border-strong);
    }
    .result { display: flex; flex-direction: column; gap: var(--cr-space-1); min-width: 0; }
    .result-main { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--cr-space-2); min-width: 0; }
    .result-title { color: var(--cr-text); font-weight: 600; font-size: var(--cr-font-size-sm); overflow-wrap: anywhere; }
    .result-decision {
      display: inline-flex; align-items: center;
      padding: 0.1rem var(--cr-space-2);
      border-radius: 999px;
      font-size: var(--cr-font-size-xs);
      font-weight: 600;
      background: var(--cr-success-bg, rgba(78, 201, 176, 0.14));
      color: var(--cr-success);
      border: 1px solid var(--cr-success);
    }
    .result[data-decision='deny'] .result-decision {
      background: var(--cr-error-bg, rgba(244, 135, 113, 0.12));
      color: var(--cr-error);
      border-color: var(--cr-error);
    }
    .result[data-decision='timeout'] .result-decision,
    .result[data-decision='unavailable'] .result-decision {
      background: var(--cr-bg);
      color: var(--cr-text-muted);
      border-color: var(--cr-border-strong);
    }
    .result-meta {
      display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-2);
      font-size: var(--cr-font-size-xs); color: var(--cr-text-muted);
      min-width: 0;
    }
    .result .summary {
      font-family: var(--cr-font-mono);
      padding: 0.05rem var(--cr-space-1);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-bg);
      border: 1px solid var(--cr-border-strong);
      color: var(--cr-text);
      overflow-wrap: anywhere;
    }
    .result time { margin-left: auto; color: var(--cr-text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
  `;

  constructor() {
    super();
    /** @type {string} */
    this.widgetId = '';
    /** @type {string} */
    this.todoId = '';
    /** @type {string} */
    this.chatId = '';
    /** @type {any} */
    this.item = null;
    /** @type {string} */
    this.error = '';
    /** @type {(event: any) => void} */
    this._onChanged = () => {};
    this.resolvedStyle = getChatWidgetResolvedStyle();
    this._onPrefs = () => { this.resolvedStyle = getChatWidgetResolvedStyle(); };
    /** @type {HTMLElement | null} light-DOM container of `lightRenderers` types */
    this._lightRoot = null;
    this._refreshing = false;
    /** @type {(() => void) | null} */
    this._stopResync = null;
  }

  connectedCallback() {
    super.connectedCallback();
    this._onChanged = (event) => {
      if (event.detail?.widgetId === this.widgetId && event.detail?.chatId === this.chatId) void this.load();
    };
    window.addEventListener('cr-chat-widget-changed', this._onChanged);
    window.addEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    // A missed `cr-chat-widget-changed` frame (socket gap, sleeping page) would leave a settled
    // card looking live; re-read the widget state on resync.
    this._stopResync = onWidgetResync(() => { if (this.widgetId) void this.load(); });
    void this.load();
  }

  updated() {
    this._syncLight();
    this.toggleAttribute('data-refreshable', this._isRefreshable());
  }

  /** A live, unsettled card of a type that can re-read its data. */
  _isRefreshable() {
    if (!this.item || this.error || !REFRESHABLE_TYPES.has(this.item.type)) return false;
    return resolveWidgetState(this.item.state).interactive && !resolvedWidgetView(this.item);
  }

  /**
   * Refresh button: re-read the widget state, then the inner widget's own data. Socket frames keep
   * the card current; this covers a gap they missed.
   */
  async _onRefresh() {
    if (this._refreshing) return;
    this._refreshing = true;
    const startedAt = Date.now();
    try {
      await this.load();
      await this.updateComplete;
      const inner = /** @type {any} */ (this.shadowRoot?.querySelector(REFRESHABLE_SELECTOR));
      if (typeof inner?.refresh === 'function') await inner.refresh();
      else if (typeof inner?.load === 'function') await inner.load();
    } catch {
      // Each widget shows its own load error; the button only stops spinning.
    } finally {
      const rest = REFRESH_MIN_SPIN_MS - (Date.now() - startedAt);
      if (rest > 0) await new Promise((resolve) => setTimeout(resolve, rest));
      this._refreshing = false;
    }
  }

  _renderRefreshButton() {
    const label = t(this._refreshing ? 'chatWidgets.refreshing' : 'chatWidgets.refresh');
    return html`<button type="button" class="refresh" data-action="widget-refresh" title=${label} aria-label=${label}
      ?disabled=${this._refreshing} ?data-busy=${this._refreshing} aria-busy=${this._refreshing ? 'true' : 'false'}
      @click=${() => { void this._onRefresh(); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d=${REFRESH_ICON_PATH}></path></svg></button>`;
  }

  /** Renders (or clears) the light-DOM part; it follows the card's interactive state. */
  _syncLight() {
    const renderer = this.item && !this.error ? lightRenderers.get(this.item.type) : null;
    if (!renderer) {
      if (this._lightRoot) {
        render(nothing, this._lightRoot);
        this._lightRoot.remove();
        this._lightRoot = null;
      }
      return;
    }
    if (!this._lightRoot) {
      this._lightRoot = document.createElement('div');
      this._lightRoot.slot = 'light';
      this.append(this._lightRoot);
    }
    this._lightRoot.inert = !resolveWidgetState(this.item.state).interactive;
    render(renderer(this.item), this._lightRoot);
  }

  disconnectedCallback() {
    window.removeEventListener('cr-chat-widget-changed', this._onChanged);
    window.removeEventListener(CHAT_WIDGET_PREFS_EVENT, this._onPrefs);
    this._stopResync?.();
    this._stopResync = null;
    super.disconnectedCallback();
  }

  async load() {
    if (this.todoId) {
      // A `cretli-ref todo=` line is presentation-only: a live single card, no server instance.
      this.item = { type: 'todo', id: this.todoId, chatId: this.chatId, state: 'live', props: { todo_ids: [this.todoId], mode: 'card' } };
      this.error = '';
      return;
    }
    if (!this.widgetId || !this.chatId) return;
    try {
      const response = await fetch(`/api/chat-widgets/${encodeURIComponent(this.widgetId)}?chatId=${encodeURIComponent(this.chatId)}`);
      const body = await response.json();
      if (!response.ok) throw new Error(body?.code || 'widget_unavailable');
      this.item = body.item;
      this.error = '';
      this._hideDuplicateTodoRefs();
      // Lets the pending-actions shortcut track this card without scanning the stream.
      window.dispatchEvent(new CustomEvent('cr-chat-widget-loaded', {
        detail: { widgetId: this.widgetId, chatId: this.chatId, type: String(body.item?.type || ''), state: String(body.item?.state || '') },
      }));
    } catch (error) {
      this.item = null;
      this.error = String(error?.message || 'widget_unavailable');
    }
  }

  /**
   * An agent may follow a `cretli-widget id=` marker with a `cretli-ref todo=` line for the same
   * todo; both render a card. Once this server widget is known to show those todos, the
   * presentation-only ref cards next to it (same rendered message) are hidden.
   */
  _hideDuplicateTodoRefs() {
    if (this.item?.type !== 'todo') return;
    const ids = Array.isArray(this.item.props?.todo_ids) ? this.item.props.todo_ids.map(String) : [];
    const scope = this.parentElement;
    if (!ids.length || !scope) return;
    for (const host of scope.querySelectorAll('cr-chat-widget[data-todo-id]')) {
      if (host instanceof HTMLElement && host !== this && ids.includes(String(host.getAttribute('data-todo-id') || ''))) host.hidden = true;
    }
  }

  render() {
    if (this.error) return html`<article class="card"><strong>${t('chatWidgets.unavailable')}</strong><div class="muted">${this.error}</div></article>`;
    if (!this.item) return html`<article class="card muted">${t('chatWidgets.loading')}</article>`;
    const view = resolveWidgetState(this.item.state);
    const status = view.interactive ? '' : html`<span class="status" role="status">${t(view.labelKey)}</span>`;
    const renderer = renderers.get(this.item.type);
    if (!renderer) {
      return html`<article class="card" data-state=${view.state}>${status}<strong>${t('chatWidgets.unavailable')}</strong><div class="muted">${t('chatWidgets.fallback', { type: this.item.type, id: this.item.id })}</div></article>`;
    }
    const resolved = resolvedWidgetView(this.item);
    if (resolved) {
      // A settled card stays in the history as a readable result: the server-recorded outcome,
      // either alone (compact) or under the inert card content (expanded).
      const result = this._renderResult(resolved, status);
      if (this.resolvedStyle !== 'expanded') {
        return html`<article class="card" data-state=${view.state} data-resolved="true" data-resolved-style="compact">${result}</article>`;
      }
      return html`<article class="card" data-state=${view.state} data-resolved="true" data-resolved-style="expanded"><div class="content" inert aria-disabled="true">${renderer(this.item)}</div>${result}</article>`;
    }
    // Non-live widgets stay readable but inert: no pointer events, no focus, hidden from assistive
    // actions. Self-guarding types render read-only themselves and stay reachable.
    const refreshable = this._isRefreshable();
    const inert = !view.interactive && !SELF_READONLY_TYPES.has(this.item.type);
    return html`<article class="card" data-state=${view.state} ?data-refreshable=${refreshable}>${refreshable ? this._renderRefreshButton() : nothing}${status}<div class="content" ?inert=${inert} aria-disabled=${inert ? 'true' : 'false'}>${renderer(this.item)}</div></article>`;
  }

  /**
   * @param {NonNullable<ReturnType<typeof resolvedWidgetView>>} resolved
   * @param {unknown} status
   */
  _renderResult(resolved, status) {
    const kind = typeof this.item?.props?.kind === 'string' ? this.item.props.kind : '';
    const title = this.item?.type === 'consent' && kind ? t(`chatWidgets.consent.title.${kind}`) : '';
    const date = resolved.decidedAt ? new Date(resolved.decidedAt) : null;
    const when = date && Number.isFinite(date.getTime()) ? date.toLocaleString() : '';
    return html`<div class="result" data-widget-result data-decision=${resolved.decision}>
      <div class="result-main">
        ${title && this.resolvedStyle !== 'expanded' ? html`<span class="result-title">${title}</span>` : nothing}
        <strong class="result-decision">${t(resolved.labelKey)}</strong>
      </div>
      <div class="result-meta">
        ${resolved.summary ? html`<span class="summary">${resolved.summary}</span>` : nothing}
        ${status}
        ${when ? html`<time datetime=${resolved.decidedAt}>${when}</time>` : nothing}
      </div>
    </div>`;
  }
}

if (!customElements.get('cr-chat-widget')) customElements.define('cr-chat-widget', CrChatWidget);
export { CrChatWidget as default };
