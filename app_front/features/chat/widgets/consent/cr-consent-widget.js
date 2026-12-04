import { LitElement, css, html, nothing } from 'lit';
import { apiFetchJson } from '../../../../core/api/runtime.js';
import { getCurrentLang, t } from '../../../../i18n/index.js';
import { consentAnswerRequest, consentWidgetView } from './consentWidgetModel.js';
import { decisionOptionStyles, renderDecisionOptions } from '../../../decisions/decisionOptions.js';
import { aiSummaryStyles } from '../../../decisions/aiSummary.js';
import { renderWidgetExplainPanel } from '../widgetExplainView.js';

/** Button labels per kind and decision. */
const DECISION_LABEL_KEYS = Object.freeze({
  port_expose: {
    once: 'chat.portExposeConsentOnce',
    session: 'chat.portExposeConsentSession',
    allow: 'chat.portExposeConsentAlways',
    deny: 'chat.portExposeConsentDeny',
  },
  browser_nav: { once: 'chat.browserConsentOnce', allow: 'chat.browserConsentAlways', deny: 'chat.browserConsentDeny' },
  // Cretli's own UI: the `allow` answer turns on the workspace allowSelfOrigin opt-in.
  browser_nav_self: { once: 'chat.browserConsentSelfOnce', allow: 'chat.browserConsentSelfAlways', deny: 'chat.browserConsentDeny' },
  device_run: { once: 'chat.deviceRunConsentOnce', deny: 'chat.deviceRunConsentDeny' },
});

/** Short secondary descriptions explaining the scope of each decision. */
const DECISION_HINT_KEYS = Object.freeze({
  port_expose: {
    once: 'chat.portExposeConsentOnceHint',
    session: 'chat.portExposeConsentSessionHint',
    allow: 'chat.portExposeConsentAlwaysHint',
    deny: 'chat.portExposeConsentDenyHint',
  },
  browser_nav_self: {
    once: 'chat.browserConsentSelfOnceHint',
    allow: 'chat.browserConsentSelfAlwaysHint',
  },
});

/**
 * Native renderer of the server-only `consent` widget. While live it shows the prompt data the
 * server attached to the instance and answers through the existing human REST routes (UI session
 * + CSRF via apiFetchJson); the server then settles the instance and broadcasts
 * `chatWidgetChanged`. A settled instance shows only the kind; the outcome line is drawn by
 * `cr-chat-widget` from the persisted `resolution`.
 */
export class CrConsentWidget extends LitElement {
  static properties = {
    item: { attribute: false },
    _busy: { state: true },
    _error: { state: true },
    _explain: { state: true },
  };

  static styles = [decisionOptionStyles, aiSummaryStyles, css`
    :host { display: block; min-width: 0; color: var(--cr-text); font-size: var(--cr-font-size-sm); }
    .head {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: var(--cr-space-2); margin-bottom: var(--cr-space-2); min-width: 0;
    }
    .explain-btn {
      display: inline-flex; align-items: center; justify-content: center;
      padding: 0.15rem var(--cr-space-2);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-bg);
      color: var(--cr-text-muted);
      font: inherit; font-size: var(--cr-font-size-xs);
      cursor: pointer;
      transition: color var(--cr-transition), border-color var(--cr-transition);
    }
    .explain-btn:hover { color: var(--cr-text); border-color: var(--cr-accent); }
    .explain-btn:focus-visible { outline: 2px solid var(--cr-accent); outline-offset: 2px; }
    .title { margin: 0; font-weight: 600; font-size: var(--cr-font-size-md); color: var(--cr-text); overflow-wrap: anywhere; }
    .text { margin: 0 0 var(--cr-space-2); line-height: 1.45; overflow-wrap: anywhere; }
    .meta {
      display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-1);
      margin: 0 0 var(--cr-space-2);
    }
    .pill {
      display: inline-flex; align-items: center;
      padding: 0.1rem var(--cr-space-2);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-bg);
      color: var(--cr-text-muted);
      font-size: var(--cr-font-size-xs);
      line-height: 1.4;
      max-width: 100%;
      overflow-wrap: anywhere;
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
      font-size: var(--cr-font-size-sm);
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .hint { margin: 0 0 var(--cr-space-2); color: var(--cr-text-muted); overflow-wrap: anywhere; }
    .hint--warn {
      padding: var(--cr-space-2) var(--cr-space-3);
      border-radius: var(--cr-radius-sm);
      border: 1px solid var(--cr-error);
      background: var(--cr-error-bg, rgba(244, 135, 113, 0.1));
      color: var(--cr-text);
    }
    .error { margin: var(--cr-space-2) 0 0; color: var(--cr-error); }
    .muted { color: var(--cr-text-muted); margin: 0; }
    .decision-options { margin: var(--cr-space-2) 0 0; }
    .decision-option { border-radius: var(--cr-radius-md); }
    .decision-option[data-option-id='deny']:hover:not([disabled]) { border-color: var(--cr-error); }
    .decision-option-effect { font-size: var(--cr-font-size-xs); line-height: 1.35; }
  `];

  constructor() {
    super();
    /** @type {Record<string, any> | null} */
    this.item = null;
    this._busy = false;
    this._error = false;
    /** @type {import('../widgetExplainView.js').WidgetExplainEntry | null} */
    this._explain = null;
  }

  async _toggleExplain() {
    const item = this.item || {};
    const widgetId = String(item.id || '');
    const chatId = String(item.chatId || '');
    if (!widgetId || !chatId) return;
    if (this._explain?.open && !this._explain.error && this._explain.ai?.status !== 'error') {
      this._explain = { ...this._explain, open: false };
      return;
    }
    this._explain = { open: true, loading: true, error: false, ai: null };
    try {
      const payload = await apiFetchJson(
        `/api/chat-widgets/${encodeURIComponent(widgetId)}/explain`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId, lang: getCurrentLang() }),
        },
        'postChatConsentExplain',
      );
      if (!payload?.ok) {
        this._explain = { open: true, loading: false, error: true, ai: null };
        return;
      }
      this._explain = { open: true, loading: false, error: false, ai: payload.ai || null };
    } catch {
      this._explain = { open: true, loading: false, error: true, ai: null };
    }
  }

  /** @param {string} decision */
  async _answer(decision) {
    const item = this.item || {};
    const view = consentWidgetView(item);
    const request = consentAnswerRequest(view.kind, view.consentId, String(item.chatId || ''), decision);
    if (!request || this._busy) return;
    this._busy = true;
    this._error = false;
    try {
      const payload = await apiFetchJson(request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
      }, 'postChatConsentWidget');
      if (payload?.ok === false) this._error = true;
    } catch {
      this._error = true;
    }
    this._busy = false;
    // The server settles the instance; re-read it now instead of waiting for the frame.
    if (!this._error) {
      window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', { detail: { widgetId: String(item.id || ''), chatId: String(item.chatId || '') } }));
    }
  }

  /** @param {ReturnType<typeof consentWidgetView>} view */
  _renderPrompt(view) {
    const data = view.data || {};
    if (view.kind === 'port_expose') {
      const minutes = data.ttlMs ? Math.max(1, Math.round(data.ttlMs / 60000)) : 0;
      return html`
        <p class="text">${t('chat.portExposeConsentText', { port: data.port ?? '' })}</p>
        <div class="meta">
          ${data.port ? html`<span class="pill pill--mono">port ${data.port}</span>` : nothing}
          ${minutes ? html`<span class="pill">${t('chat.portExposeConsentTtl', { minutes })}</span>` : nothing}
        </div>
        ${data.reason ? html`<p class="reason-box">${t('chat.portExposeConsentReason', { reason: data.reason })}</p>` : nothing}`;
    }
    if (view.kind === 'browser_nav' && data.self) {
      return html`
        <p class="text">${t('chat.browserConsentSelfText', { origin: data.origin || '' })}</p>
        <p class="hint hint--warn">${t('chat.browserConsentSelfWarn')}</p>
        ${data.origin ? html`<div class="meta"><span class="pill pill--mono">${data.origin}</span></div>` : nothing}`;
    }
    if (view.kind === 'browser_nav') {
      return html`
        <p class="text">${t('chat.browserConsentText', { origin: data.origin || '' })}</p>
        ${data.origin ? html`<div class="meta"><span class="pill pill--mono">${data.origin}</span></div>` : nothing}`;
    }
    if (view.kind === 'device_run') {
      return html`
        <p class="text">${t('chat.deviceRunConsentText', { path: data.scriptPath || '', hash: data.hash || '', device: data.deviceLabel || '' })}</p>
        <p class="hint hint--warn">${t('chat.deviceRunConsentUnsandboxed')}</p>`;
    }
    return html`<p class="text">${t('chatWidgets.consent.unsupported', { kind: view.kind })}</p>`;
  }

  render() {
    const item = this.item || {};
    const view = consentWidgetView(item);
    const title = html`<p class="title">${t(`chatWidgets.consent.title.${view.kind}`)}</p>`;
    if (item.state !== 'live') {
      // The outcome line (decision, summary, time) is drawn by cr-chat-widget from `resolution`.
      return html`<div data-consent-widget data-consent-kind=${view.kind} data-consent-state=${String(item.state || '')}>${title}</div>`;
    }
    if (view.missing) {
      return html`<div data-consent-widget data-consent-kind=${view.kind}>${title}<p class="muted">${item.consentError ? t('chatWidgets.consent.foreign') : t('chatWidgets.consent.unavailable')}</p></div>`;
    }
    const labelKind = view.kind === 'browser_nav' && view.data?.self ? 'browser_nav_self' : view.kind;
    const labels = /** @type {Record<string, string>} */ (DECISION_LABEL_KEYS[/** @type {keyof typeof DECISION_LABEL_KEYS} */ (labelKind)] || {});
    const hints = /** @type {Record<string, string>} */ (DECISION_HINT_KEYS[/** @type {keyof typeof DECISION_HINT_KEYS} */ (labelKind)] || {});
    const hintParams = { port: view.data?.port ?? '' };
    return html`<div role="group" data-consent-widget data-consent-kind=${view.kind} data-consent-state="live">
      <div class="head">
        ${title}
        <button type="button" class="explain-btn" data-action="explain" aria-expanded=${this._explain?.open ? 'true' : 'false'} @click=${() => { void this._toggleExplain(); }}>${t(this._explain?.open ? 'chatWidgets.explain.hide' : 'chatWidgets.explain.button')}</button>
      </div>
      ${this._renderPrompt(view)}
      ${renderDecisionOptions({
    // The same option buttons as decision cards. A consent prompt carries no server recommendation,
    // and the card must not nudge the human towards granting access, so every answer is secondary.
    options: view.decisions.map((decision) => ({
      id: decision,
      label: t(labels[decision] || `chatWidgets.resolution.${decision}`),
      ...(hints[decision] ? { effect: t(hints[decision], hintParams) } : {}),
    })),
    recommended: '',
    disabled: this._busy,
    onSelect: (decision) => this._answer(decision),
  })}
      ${this._error ? html`<p class="error" role="alert">${t('chatWidgets.consent.answerError')}</p>` : nothing}
      ${renderWidgetExplainPanel(this._explain, () => { void this._toggleExplain(); })}
    </div>`;
  }
}

if (!customElements.get('cr-consent-widget')) customElements.define('cr-consent-widget', CrConsentWidget);
