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
  browser_nav: { shared: 'chat.browserConsentShared', once: 'chat.browserConsentOnce', allow: 'chat.browserConsentAlways', deny: 'chat.browserConsentDeny' },
  // Cretli's own UI: the `allow` answer turns on the workspace allowSelfOrigin opt-in.
  browser_nav_self: { once: 'chat.browserConsentSelfOnce', allow: 'chat.browserConsentSelfAlways', deny: 'chat.browserConsentDeny' },
  chrome_ext_domain: {
    allow: 'chat.chromeExtDomainAllow',
    interact: 'chat.chromeExtDomainInteract',
    deny: 'chat.chromeExtDomainDeny',
  },
  chrome_ext_policy: {
    once: 'chat.chromeExtPolicyOnce',
    allow: 'chat.chromeExtPolicyAllow',
    deny: 'chat.chromeExtPolicyDeny',
  },
  chrome_ext_upload: { once: 'chat.chromeExtUploadOnce', deny: 'chat.chromeExtUploadDeny' },
  device_run: { once: 'chat.deviceRunConsentOnce', deny: 'chat.deviceRunConsentDeny' },
  android_test_run: { once: 'chat.androidTestConsentOnce', deny: 'chat.androidTestConsentDeny' },
  android_device_access: {
    once: 'chat.androidDeviceAccessOnce',
    session: 'chat.androidDeviceAccessSession',
    deny: 'chat.androidDeviceAccessDeny',
  },
  android_device_remove: { approve: 'chat.androidDeviceRemoveApprove', deny: 'chat.androidDeviceRemoveDeny' },
  android_device_adopt: { approve: 'chat.androidDeviceAdoptApprove', deny: 'chat.androidDeviceAdoptDeny' },
  play_release: { approve: 'chatWidgets.consent.play.approve', deny: 'chatWidgets.consent.play.deny' },
  widget_trust: { once: 'chatWidgets.consent.trust.once', allow: 'chatWidgets.consent.trust.allow', deny: 'chatWidgets.consent.trust.deny' },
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
  chrome_ext_domain: {
    allow: 'chat.chromeExtDomainAllowHint',
    interact: 'chat.chromeExtDomainInteractHint',
    deny: 'chat.chromeExtDomainDenyHint',
  },
  chrome_ext_policy: {
    once: 'chat.chromeExtPolicyOnceHint',
    allow: 'chat.chromeExtPolicyAllowHint',
    deny: 'chat.chromeExtPolicyDenyHint',
  },
  android_device_access: {
    once: 'chat.androidDeviceAccessOnceHint',
    session: 'chat.androidDeviceAccessSessionHint',
    deny: 'chat.androidDeviceAccessDenyHint',
  },
  android_device_remove: {
    approve: 'chat.androidDeviceRemoveApproveHint',
    deny: 'chat.androidDeviceRemoveDenyHint',
  },
  android_device_adopt: {
    approve: 'chat.androidDeviceAdoptApproveHint',
    deny: 'chat.androidDeviceAdoptDenyHint',
  },
});

/** Declared CSP lists of a `widget_trust` prompt and their labels. */
const TRUST_DOMAIN_LISTS = Object.freeze([
  ['connect', 'chatWidgets.consent.trust.connect'],
  ['resource', 'chatWidgets.consent.trust.resource'],
  ['frame', 'chatWidgets.consent.trust.frame'],
  ['baseUri', 'chatWidgets.consent.trust.baseUri'],
]);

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
    .mono { font-family: var(--cr-font-mono); overflow-wrap: anywhere; }
    .list { margin: 0 0 var(--cr-space-2); padding-left: var(--cr-space-4); }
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
    if (view.kind === 'chrome_ext_domain') {
      return html`
        <p class="text">${t('chat.chromeExtDomainText', { domain: data.domain || '' })}</p>
        <div class="meta">
          ${data.domain ? html`<span class="pill pill--mono">${data.domain}</span>` : nothing}
          ${data.toolName ? html`<span class="pill">${data.toolName}</span>` : nothing}
        </div>
        <p class="hint">${t('chat.chromeExtDomainHint')}</p>`;
    }
    if (view.kind === 'chrome_ext_policy') {
      return html`
        <p class="text">${t('chat.chromeExtPolicyText')}</p>
        ${data.toolName ? html`<div class="meta"><span class="pill">${data.toolName}</span></div>` : nothing}
        <p class="hint">${t('chat.chromeExtPolicyHint')}</p>`;
    }
    if (view.kind === 'chrome_ext_upload') {
      const files = Array.isArray(data.files) ? data.files : [];
      return html`
        <p class="text">${t('chat.chromeExtUploadText', { domain: data.domain || '' })}</p>
        <ul class="list">${files.map((file) => html`<li class="mono">${file.path} (${Math.max(1, Math.round(file.size / 1024))} KB)</li>`)}</ul>
        <p class="hint hint--warn">${t('chat.chromeExtUploadHint')}</p>`;
    }
    if (view.kind === 'device_run') {
      return html`
        <p class="text">${t('chat.deviceRunConsentText', { path: data.scriptPath || '', hash: data.hash || '', device: data.deviceLabel || '' })}</p>
        <p class="hint hint--warn">${t('chat.deviceRunConsentUnsandboxed')}</p>`;
    }
    if (view.kind === 'android_test_run') {
      const commands = Array.isArray(data.commands) ? data.commands : [];
      const devices = Array.isArray(data.devices) ? data.devices : [];
      const target = data.operationTarget;
      return html`
        <p class="text">${t('chat.androidTestConsentText', { suite: data.suite || '', path: data.configPath || '', workspace: data.workspace || '' })}</p>
        <p class="hint">${t('chat.androidTestConsentHash', { hash: data.hash || '' })}</p>
        ${commands.length ? html`<p class="hint">${t('chat.androidTestConsentCommands')}</p><pre class="reason-box">${commands.join('\n')}</pre>` : nothing}
        <p class="hint">${t('chat.androidTestConsentDevices', { devices: devices.map((d) => (d === 'pool' ? t('chat.androidTestConsentPool') : d)).join(', ') })}</p>
        ${target ? html`<p class="hint">${t('chat.androidTestConsentTarget', { module: target.moduleId, path: target.path })}</p>` : nothing}
        <p class="hint hint--warn">${t('chat.androidTestConsentUnsandboxed')}</p>`;
    }
    if (view.kind === 'android_device_access') {
      const device = data.deviceLabel || data.serial || '';
      const textKey = data.foreground ? 'chat.androidDeviceAccessBusyText' : 'chat.androidDeviceAccessText';
      return html`
        <p class="text">${t(textKey, { device, foreground: data.foreground || '' })}</p>
        <div class="meta">
          ${data.serial ? html`<span class="pill pill--mono">${data.serial}</span>` : nothing}
          ${data.foreground ? html`<span class="pill pill--mono">${data.foreground}</span>` : nothing}
          ${data.toolName ? html`<span class="pill">${data.toolName}</span>` : nothing}
        </div>
        <p class="hint">${t('chat.androidDeviceAccessHint')}</p>`;
    }
    if (view.kind === 'android_device_remove') {
      return html`
        <p class="text">${t('chat.androidDeviceRemoveText', { device: data.deviceLabel || data.serial || '' })}</p>
        <div class="meta">
          ${data.address ? html`<span class="pill pill--mono">${data.address}</span>` : nothing}
          ${data.state ? html`<span class="pill">${data.state}</span>` : nothing}
          ${data.toolName ? html`<span class="pill">${data.toolName}</span>` : nothing}
        </div>
        <p class="hint hint--warn">${t('chat.androidDeviceRemoveHint')}</p>`;
    }
    if (view.kind === 'android_device_adopt') {
      return html`
        <p class="text">${t('chat.androidDeviceAdoptText', { device: data.deviceLabel || data.serial || '' })}</p>
        <div class="meta">
          ${data.serial ? html`<span class="pill pill--mono">${data.serial}</span>` : nothing}
          ${data.otherWorkspace ? html`<span class="pill">${t('chat.androidDeviceAdoptFrom', { project: data.otherWorkspace.split('/').filter(Boolean).pop() || data.otherWorkspace })}</span>` : nothing}
          ${data.toolName ? html`<span class="pill">${data.toolName}</span>` : nothing}
        </div>
        <p class="hint">${t('chat.androidDeviceAdoptHint')}</p>`;
    }
    if (view.kind === 'widget_trust') return this._renderTrust(data);
    if (view.kind === 'play_release') return this._renderPlay(data);
    return html`<p class="text">${t('chatWidgets.consent.unsupported', { kind: view.kind })}</p>`;
  }

  /**
   * What a sandboxed widget asks for: its source, the external domains it may reach and the
   * device permissions. Values come from the server registry, never from the View.
   * @param {Record<string, any>} data
   */
  _renderTrust(data) {
    const domains = data.domains && typeof data.domains === 'object' ? data.domains : {};
    const permissions = Array.isArray(data.permissions) ? data.permissions : [];
    const source = data.label || data.serverId || '';
    const tools = Array.isArray(data.tools) ? data.tools : [];
    // Custom packages, their mutating tools and app widgets have their own lead and warning.
    const notice = ['custom_package', 'mutating_tools', 'app_backend'].includes(data.notice) ? data.notice : '';
    return html`
      <p class="text">${t(notice ? `chatWidgets.consent.trust.lead.${notice}` : 'chatWidgets.consent.trust.text', { source })}</p>
      ${data.resourceUri ? html`<p class="hint mono">${data.resourceUri}</p>` : nothing}
      ${notice ? html`<p class="hint" data-consent-trust-notice=${notice}>${t(`chatWidgets.consent.trust.notice.${notice}`)}</p>` : nothing}
      ${tools.length ? html`<p class="hint">${t('chatWidgets.consent.trust.tools')}</p><ul class="list" data-consent-trust-tools>${tools.map((/** @type {string} */ tool) => html`<li class="mono">${tool}</li>`)}</ul>` : nothing}
      ${data.changed ? html`<p class="hint">${t('chatWidgets.consent.trust.changed')}</p>` : nothing}
      ${TRUST_DOMAIN_LISTS.map(([key, label]) => (Array.isArray(domains[key]) && domains[key].length
    ? html`<p class="hint">${t(label)}</p><ul class="list">${domains[key].map((domain) => html`<li class="mono">${domain}</li>`)}</ul>`
    : nothing))}
      ${permissions.length ? html`<p class="hint">${t('chatWidgets.consent.trust.permissions', { list: permissions.map((name) => t(`chatWidgets.consent.trust.permission.${name}`)).join(', ') })}</p>` : nothing}`;
  }

  /**
   * One Google Play step: the exact values the approved call will use, from the server registry.
   * @param {Record<string, any>} data
   */
  _renderPlay(data) {
    const action = ['prepare', 'submit', 'publish_draft', 'reconcile', 'trust_folder'].includes(data.action) ? data.action : '';
    if (!action) return nothing;
    if (action === 'trust_folder') {
      return html`
        <p class="text" data-consent-play-action=${action}>${t('chatWidgets.consent.play.text.trust_folder')}</p>
        <p class="hint mono">${data.trustFolder}</p>
        <p class="hint">${t(data.worktrees ? 'chatWidgets.consent.play.trustWorktreesOn' : 'chatWidgets.consent.play.trustWorktreesOff')}</p>
        <p class="hint hint--warn">${t('devices.play.autoTrustHint')}</p>`;
    }
    const notes = Array.isArray(data.notes) ? data.notes : [];
    const publishes = action === 'submit' || action === 'publish_draft';
    return html`
      <p class="text" data-consent-play-action=${action}>${t(`chatWidgets.consent.play.text.${action}`)}</p>
      <div class="meta">
        ${data.packageName ? html`<span class="pill pill--mono">${data.packageName}</span>` : nothing}
        ${data.versionCode ? html`<span class="pill pill--mono">${[data.versionName, `(${data.versionCode})`].filter(Boolean).join(' ')}</span>` : nothing}
        ${data.track ? html`<span class="pill">${t(`chatWidgets.consent.play.track.${data.track}`)}</span>` : nothing}
        ${data.releaseState ? html`<span class="pill">${data.releaseState}</span>` : nothing}
      </div>
      ${data.buildFolder || data.folder ? html`<p class="hint mono">${data.buildFolder || data.folder}</p>` : nothing}
      ${data.autoBlocked === 'untrusted-build-folder' ? html`<p class="hint hint--warn" data-consent-play-auto-blocked>${t('chatWidgets.consent.play.autoUntrustedFolder')}</p>` : nothing}
      ${notes.map((/** @type {{ language: string, text: string }} */ note) => html`<p class="reason-box">${note.language}: ${note.text}</p>`)}
      ${data.hash ? html`<p class="hint mono">AAB SHA-256: ${data.hash}</p>` : nothing}
      ${Array.isArray(data.commits) ? data.commits.map((/** @type {{ repository: string, commit: string }} */ item) => html`<p class="hint mono">${t('chatWidgets.consent.play.commit', item)}</p>`) : nothing}
      ${data.fingerprint ? html`<p class="hint mono">${t('chatWidgets.consent.play.certificate', { fingerprint: data.fingerprint })}</p>
        <p class="hint">${t(data.certificateCompared ? 'chatWidgets.consent.play.certificateCompared' : 'chatWidgets.consent.play.certificateNotCompared')}</p>` : nothing}
      ${publishes && data.track === 'production' ? html`<p class="hint hint--warn">${t('chatWidgets.consent.play.productionWarn')}</p>` : nothing}`;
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
