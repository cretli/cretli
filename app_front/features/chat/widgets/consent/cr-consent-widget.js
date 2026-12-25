import '../../../../components/ui/cr-tabs.js';
import '../../../../components/ui/cr-alert.js';
import '../../../../components/ui/cr-meter.js';
import '../../../../components/ui/cr-bar-button.js';
import '../../../../components/ui/cr-bar-select.js';
import '../../../../components/ui/cr-checkbox.js';
import { renderAndroidPermanentConfirm } from '../../../devices/androidPermanentConfirm.js';
import { actionHeaderStyles } from '../actionHeaderStyles.js';
import { LitElement, css, html, nothing } from 'lit';
import { BodyDialogHost } from '../bodyDialogHost.js';
import { getMobileBridge } from '../../../../core/mobileBridge.js';
import { apiFetchJson } from '../../../../core/api/runtime.js';
import { DESKTOP_LOCKED_KEY, answerErrorKey, answerFailureKey } from '../../../../core/api/answerError.js';
import { DesktopLockController, refreshDesktopAgentState } from '../../../devices/desktopAgentState.js';
import '../../../devices/desktopLockNotice.js';
import { consentAnswer, forgetConsentAnswer, onConsentAnswer, setConsentAnswer } from './consentAnswerState.js';
import { desktopDefaults, saveDesktopDefaults } from './desktopConsentDefaults.js';
import { getSettings } from '../../../../core/api/index.js';
import { getCurrentLang, t } from '../../../../i18n/index.js';
import { adminFrameAllowed, canOpenConsentDialog, consentAnswerRequest, consentTitleKey, consentWidgetView, expectUnlockCard, forgetUnlockCard, readAdminMethod, saveAdminMethod, takeUnlockCard } from './consentWidgetModel.js';
import { DECISION_HINT_KEYS, DECISION_LABEL_KEYS, TRUST_DOMAIN_LISTS } from './consentWidgetLabels.js';
import { decisionOptionStyles, renderDecisionOptions } from '../../../decisions/decisionOptions.js';
import { aiSummaryStyles } from '../../../decisions/aiSummary.js';
import { renderWidgetExplainPanel } from '../widgetExplainView.js';

/** Badge tone per Play track, so internal, closed, open and production releases look different on a card. */
const PLAY_TRACK_TONES = Object.freeze({ internal: 'info', alpha: 'plan', beta: 'status', production: 'warn' });

const ADMIN_FRAME_BLOCKED_KEY = 'cretli.adminFrameBlocked';

function isAdminFrameBlocked() {
  try { return sessionStorage.getItem(ADMIN_FRAME_BLOCKED_KEY) === '1'; }
  catch { return false; }
}

/** @param {string} parentOrigin configured on the server; empty disables the frame */
function supportsAdminFrame(parentOrigin) {
  const key = window.PublicKeyCredential;
  // WebView exposes the API even when the admin origin is not linked to the app.
  return !getMobileBridge() && !isAdminFrameBlocked() && window === window.top && window.isSecureContext &&
    adminFrameAllowed(parentOrigin, location.origin) &&
    !!(key?.parseRequestOptionsFromJSON && key?.parseCreationOptionsFromJSON && key.prototype?.toJSON);
}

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
    dialog: { type: Boolean, reflect: true },
    _permanentId: { state: true },
    _adminFrame: { state: true },
    _adminAnalysis: { state: true },
    _adminParentOrigin: { state: true },
    _access: { state: true },
    _explain: { state: true },
    _unlock: { state: true },
  };

  static styles = [actionHeaderStyles, decisionOptionStyles, aiSummaryStyles, css`
    :host { display: block; min-width: 0; color: var(--cr-text); font-size: var(--cr-font-size-sm); }
    .project { display: block; margin: 0 0 var(--cr-space-2); overflow-wrap: anywhere; }
    .text { margin: 0 0 var(--cr-space-2); line-height: 1.45; overflow-wrap: anywhere; }
    .meta {
      display: flex; flex-wrap: wrap; align-items: center; gap: var(--cr-space-1);
      margin: 0 0 var(--cr-space-2);
    }
    pre.reason-box { white-space: pre-wrap; }
    .reason-box {
      margin: 0 0 var(--cr-space-3);
      padding: var(--cr-space-2) var(--cr-space-3);
      border-radius: var(--cr-radius-sm);
      border: 1px solid var(--cr-border-strong);
      background: var(--cr-bg);
      color: var(--cr-text-muted);
      font-size: var(--cr-font-size-sm);
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .hint { margin: 0 0 var(--cr-space-2); color: var(--cr-text-muted); overflow-wrap: anywhere; }
    .hint--note { padding-inline-start: var(--cr-space-3); border-inline-start: 2px solid var(--cr-accent); color: var(--cr-text); line-height: 1.4; }
    .progress { display: flex; align-items: center; gap: var(--cr-space-2); margin: var(--cr-space-2) 0 0; }
    .progress::before {
      content: ''; flex: none; box-sizing: border-box; width: 1.1rem; height: 1.1rem; border-radius: 50%;
      border: 2px solid var(--cr-border-strong); border-top-color: var(--cr-accent);
      animation: consent-spin 0.8s linear infinite;
    }
    @keyframes consent-spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .progress::before { animation: none; } }
    .hint--warn {
      padding: var(--cr-space-2) var(--cr-space-3);
      border-radius: var(--cr-radius-sm);
      border: 1px solid var(--cr-error);
      background: var(--cr-error-bg, rgba(244, 135, 113, 0.1));
      color: var(--cr-text);
    }
    .admin-meta {
      display: flex; align-items: center; flex-wrap: wrap; gap: var(--cr-space-2);
      color: var(--cr-text-muted); font-size: var(--cr-font-size-xs); margin-bottom: var(--cr-space-2);
    }
    .review-tabs {
      display: flex; overflow-x: auto; gap: var(--cr-space-1); scrollbar-width: thin;
      border-bottom: 1px solid var(--cr-border-strong); margin-bottom: var(--cr-space-2);
    }
    .review-tabs button {
      display: flex; align-items: center; gap: var(--cr-space-2); flex: none; max-width: 75%;
      background: transparent; color: var(--cr-text-muted); font: inherit; cursor: pointer;
      padding: var(--cr-space-2); min-height: 2.75rem; border: 0; border-bottom: 2px solid transparent;
    }
    .review-tabs button[aria-selected=true] { border-color: var(--cr-accent); color: var(--cr-text); font-weight: 600; }
    .review-tabs button:focus-visible { outline: 2px solid var(--cr-accent); outline-offset: -2px; }
    .review-tabs span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .review-dot { display: inline-block; flex: none; width: .6rem; height: .6rem; border-radius: 50%; background: var(--cr-text-muted); }
    .review-dot[data-risk=low] { background: var(--cr-success); }
    .review-dot[data-risk=medium] { background: var(--cr-warn); }
    .review-dot[data-risk=high] { background: var(--cr-error); }
    .review-panel { overflow-wrap: anywhere; margin-bottom: var(--cr-space-2); }
    .review-panel p { margin: var(--cr-space-1) 0; line-height: 1.4; }
    .admin-meta time.urgent { color: var(--cr-warn); font-weight: 600; }
    .admin-meta time { margin-inline-start: auto; font-variant-numeric: tabular-nums; }
    [data-consent-kind="admin_run"] .hint { line-height: 1.4; }
    [data-consent-kind="admin_run"] .decision-options { grid-template-columns: minmax(0, 1fr) auto; }
    [data-consent-kind="admin_run"] .decision-option {
      min-height: 2.5rem; justify-content: center; align-items: center; text-align: center;
    }
    .admin-frame {
      display: block; width: 100%; height: 17rem; max-height: 65dvh; color-scheme: dark; box-sizing: border-box;
      border: 1px solid var(--cr-border-strong); border-radius: var(--cr-radius-md);
      margin-top: var(--cr-space-2);
    }
    :host-context(body.theme-light) .admin-frame,
    :host-context([data-theme="light"]) .admin-frame { color-scheme: light; }
    cr-alert { margin-top: var(--cr-space-2); }
    .muted { color: var(--cr-text-muted); margin: 0; }
    .decision-options { margin: var(--cr-space-2) 0 0; }
    .decision-option { border-radius: var(--cr-radius-md); }
    .decision-option[data-option-id='deny']:hover:not([disabled]) { border-color: var(--cr-error); }
    .decision-option-effect { font-size: var(--cr-font-size-xs); line-height: 1.35; }
    .mono { font-family: var(--cr-font-mono); overflow-wrap: anywhere; }
    .list { margin: 0 0 var(--cr-space-2); padding-left: var(--cr-space-4); }
    .agent-option { display: flex; gap: var(--cr-space-2); margin-block: var(--cr-space-2); line-height: 1.4; }
    .agent-options { margin: 0 0 var(--cr-space-2); }
    .agent-options [slot='meta'] { color: var(--cr-text-muted); font-size: var(--cr-font-size-xs); text-align: end; }
    [data-consent-kind="desktop_agent"] .decision-options { grid-template-columns: minmax(0, 1fr) auto; }
    [data-consent-kind="desktop_agent"] .decision-option { min-height: 2.75rem; justify-content: center; align-items: center; text-align: center; }
    .agent-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: var(--cr-space-2); margin: 0 0 var(--cr-space-2); }
    .agent-field { display: grid; gap: var(--cr-space-1); font-size: var(--cr-font-size-xs); color: var(--cr-text-muted); }
    .agent-field cr-bar-select { width: 100%; }
    .head-actions { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); margin-inline-start: auto; }
    cr-desktop-lock-notice { margin-top: var(--cr-space-2); }
    /* In the dialog only the content scrolls; the answers stay at its bottom edge. */
    :host([dialog]) .answers {
      position: sticky; bottom: 0; z-index: 1;
      max-height: 60dvh; overflow-y: auto; overscroll-behavior: contain;
      margin-top: var(--cr-space-3); padding-top: var(--cr-space-1);
      border-top: 1px solid var(--cr-border-subtle);
      background: var(--cr-overlay-panel-bg);
    }
    :host([dialog]) .answers .decision-options { grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr)); }
  `];

  constructor() {
    super();
    /** @type {Record<string, any> | null} */
    this.item = null;
    /** Shown in the answer dialog, with the answers fixed at the bottom. */
    this.dialog = false;
    this._lock = new DesktopLockController(this, () => this.item?.state === 'live', () => {
      if (this._error === DESKTOP_LOCKED_KEY) this._error = '';
    });
    /** @type {(() => void) | null} */
    this._stopAnswer = null;
    this._adminTheme = new MutationObserver(() => this._syncAdminTheme());
    this._resizeAdmin = (/** @type {MessageEvent} */ event) => {
      if (!this._adminFrame || event.origin !== 'https://cretli-admin.local:9443') return;
      const frame = this.renderRoot.querySelector('iframe.admin-frame');
      if (!(frame instanceof HTMLIFrameElement) || event.source !== frame.contentWindow) return;
      if (event.data?.type === 'cretli-admin-height' && Number.isFinite(event.data.height)) {
        frame.style.height = Math.min(1200, Math.max(100, Math.ceil(event.data.height) + 2)) + 'px';
      } else if (event.data?.type === 'cretli-admin-embed-ready') {
        this._syncAdminTheme();
        frame.contentWindow?.postMessage({ type: 'cretli-admin-ticket', ...this._adminFrame }, 'https://cretli-admin.local:9443');
      } else if (event.data?.type === 'cretli-admin-frame-unsupported') {
        try { sessionStorage.setItem(ADMIN_FRAME_BLOCKED_KEY, '1'); } catch { /* Storage may be restricted. */ }
        this.requestUpdate();
      }
    };
    /** @type {{ id: string, chat: string, ref: string, token: string } | null} */
    this._adminFrame = null;
    this._adminParentOrigin = '';
    this._adminParentRequested = false;
    this._permanentId = '';
    this._dialogHost = new BodyDialogHost();
    this._access = 'checking';
    /** @type {{ forId: string, stage: string, unlock?: { id: string, ref: string, expiresAt: number } } | null} answer that is ahead of the next card read */
    this._unlock = null;
    this._unlockPoll = 0;
    /** @type {import('../widgetExplainView.js').WidgetExplainEntry | null} */
    this._explain = null;
  }

  /** The answer belongs to the consent, not to this copy of its card. */
  get _answerId() { return String(this.item?.props?.consent_id || ''); }

  get _busy() { return consentAnswer(this._answerId).busy; }

  get _error() { return consentAnswer(this._answerId).error; }

  set _error(error) { setConsentAnswer(this._answerId, { error }); }

  /** Choices of the desktop agent card. */
  get _agent() { return consentAnswer(this._answerId).agent; }

  set _agent(agent) { setConsentAnswer(this._answerId, { agent }); }

  _openDialog() {
    const item = this.item;
    void import('./consentDialog.js').then((mod) => mod.openConsentDialog({
      chatId: String(item?.chatId || ''), widgetId: String(item?.id || ''), item,
    }));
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

  _syncAdminTheme() {
    const frame = this.renderRoot.querySelector('iframe.admin-frame');
    if (frame instanceof HTMLIFrameElement) {
      frame.contentWindow?.postMessage({ type: 'cretli-admin-theme',
        scheme: getComputedStyle(frame).colorScheme }, 'https://cretli-admin.local:9443');
    }
  }

  connectedCallback() {
    super.connectedCallback();
    this._stopAnswer = onConsentAnswer((id) => { if (id === this._answerId) this.requestUpdate(); });
    this.requestUpdate();
  }

  _accessKey = '';
  _accessTimer = 0;

  _watchAccess() {
    const view = consentWidgetView(this.item);
    const chatId = String(this.item?.chatId || '');
    const request = this.isConnected && this.item?.state === 'live' && view.kind === 'chrome_ext_domain' && view.data?.selfUrl
      ? consentAnswerRequest(view.kind, view.consentId, chatId, 'allow') : null;
    const key = request ? `${request.url}?chatId=${encodeURIComponent(chatId)}` : '';
    if (this._accessKey === key) return;
    this._accessKey = key;
    clearTimeout(this._accessTimer);
    this._access = 'checking';
    if (!key) return;
    const check = async () => {
      let access = 'unavailable';
      try {
        const result = await apiFetchJson(key, { cache: 'no-store' }, 'getChromeConsentAccess');
        if (result?.ok && ['available', 'confirm', 'setup', 'offline', 'stopped', 'mismatch', 'ready'].includes(result.access)) access = result.access;
      } catch { /* Keep refusal available during a disconnect. */ }
      if (this._accessKey !== key) return;
      this._access = access;
      this._accessTimer = window.setTimeout(check, access === 'unavailable' ? 15000 : 4000);
    };
    void check();
  }

  updated() {
    if (this.item?.props?.kind === 'admin_run' && this.item.state === 'live') {
      const url = new URL(window.location.href);
      if (url.searchParams.get('adminConsent') === this.item.props.consent_id && url.searchParams.get('chat') === this.item.chatId) {
        url.searchParams.delete('adminConsent');
        window.history.replaceState(window.history.state, '', url);
        this.scrollIntoView({ block: 'center' });
      }
    }
    this._openExpectedUnlock();
    this._pollUnlock();
    this._watchAccess();
    this._dialogHost.paint(this._permanentConfirm());
    clearTimeout(this._playTick);
    if (this.isConnected && this._playRemainingMs() > 0) {
      this._playTick = window.setTimeout(() => this.requestUpdate(), 100);
    }
  }

  /** Where a desktop consent on a locked screen stands: '' (not answered), preparing, sign or starting. */
  _unlockStage(view) {
    if (view.kind !== 'desktop_agent' || this.item?.state !== 'live' || !view.data) return { stage: '' };
    const local = this._unlock?.forId === view.consentId ? this._unlock : null;
    const read = view.data.stage ? view.data : null;
    return read && !(read.stage === 'preparing' && local?.unlock) ? read : local || { stage: '' };
  }

  /** The signature and the start of sharing happen on the server, so re-read the card until it settles. */
  _pollUnlock() {
    const active = this.isConnected && !!this._unlockStage(consentWidgetView(this.item)).stage;
    if (active === !!this._unlockPoll) return;
    clearInterval(this._unlockPoll);
    this._unlockPoll = active ? window.setInterval(() => {
      if (!document.hidden) this._announceChange();
    }, 2000) : 0;
  }

  _announceChange() {
    window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', { detail: { widgetId: String(this.item?.id || ''), chatId: String(this.item?.chatId || '') } }));
  }

  /**
   * The owner has just allowed desktop access in this page: open the signing step of the unlock card
   * without another click. The passkey signature itself stays a separate, explicit act.
   */
  _openExpectedUnlock() {
    const view = consentWidgetView(this.item);
    if (view.kind !== 'admin_run' || view.data?.purpose !== 'desktop_unlock' || this.item?.state !== 'live'
      || this._busy || this._adminFrame || this._adminExpired || !this.checkVisibility()) return;
    const app = !!getMobileBridge()?.supportsAdminPhone;
    // A separate tab needs a click of its own, or the browser blocks it.
    if (!app && !supportsAdminFrame(this._adminParentOrigin)) return;
    if (!takeUnlockCard(String(this.item.chatId || ''))) return;
    this.scrollIntoView({ block: 'center' });
    // The app cannot tell whether this phone is paired, so the first time the owner picks the method on the card.
    const method = app ? readAdminMethod() : 'browser';
    if (method) void this._answer(method === 'phone' ? 'phone' : 'once');
  }

  _permanentConfirm() {
    const view = consentWidgetView(this.item);
    if (view.kind !== 'android_device_access' || view.missing
      || !this._permanentId || this._permanentId !== view.consentId) return nothing;
    return renderAndroidPermanentConfirm({
      name: view.data?.deviceLabel || view.data?.serial,
      hint: t('chat.androidDeviceAccessPermanentHint'),
      busy: this._busy,
      cancel: () => { this._permanentId = ''; },
      confirm: () => {
        if (this._permanentId !== view.consentId || this.item?.props?.consent_id !== view.consentId || this.item?.state !== 'live') return;
        this._permanentId = '';
        void this._answer('permanent');
      },
    });
  }

  _playRemainingMs() {
    if (this.item?.state !== 'live') return 0;
    const { kind, data } = consentWidgetView(this.item);
    if (kind !== 'play_release' || !data?.autoAt) return 0;
    return Math.min(5000, Math.max(0, data.autoAt - Date.now()));
  }

  disconnectedCallback() {
    this._stopAnswer?.();
    this._stopAnswer = null;
    clearInterval(this._unlockPoll);
    this._unlockPoll = 0;
    this._accessKey = '';
    clearTimeout(this._accessTimer);
    this._permanentId = '';
    this._dialogHost.paint(nothing);
    clearTimeout(this._playTick);
    this._adminTheme.disconnect();
    window.removeEventListener('message', this._resizeAdmin);
    this._adminFrame = null;
    this._adminAnalysis = null;
    clearTimeout(this._adminTick);
    super.disconnectedCallback();
  }

  /** Read once per card, and only for Admin consents. Until it arrives the frame stays off. */
  async _loadAdminParent() {
    const view = consentWidgetView(this.item);
    if (this._adminParentRequested || (view.kind !== 'admin_run' && !view.data?.locked)) return;
    this._adminParentRequested = true;
    try {
      const settings = await getSettings();
      this._adminParentOrigin = String(settings?.adminParentOrigin || '');
    } catch {
      this._adminParentRequested = false;
    }
  }

  _loadAdminReview(view) {
    const id = view.consentId;
    const chatId = this.item.chatId;
    const lang = getCurrentLang();
    const pending = (async () => {
      let after = 0;
      while (true) {
        const result = await apiFetchJson('/api/admin/consents/' + encodeURIComponent(id) + '/review', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId, lang, after }),
        }, 'adminReview', { timeoutMs: 48000 }).catch(() => null);
        const state = this._adminAnalysis;
        if (state?.pending !== pending) return null;
        if (result?.ref !== view.data.ref || !result.analysis) {
          this._adminAnalysis = { ...state, loading: false, failed: true };
          return null;
        }
        this._adminAnalysis = { ...state, loading: false, data: result.analysis, result };
        if (!result.pending) return result;
        after = result.revision;
      }
    })();
    this._adminAnalysis = { id, loading: true, pending };
  }

  willUpdate() {
    if (this.item?.state !== 'live' || this.item?.props?.consent_id !== this._permanentId) this._permanentId = '';
    void this._loadAdminParent();
    const view = consentWidgetView(this.item);
    if (this.item && this.item.state !== 'live') forgetConsentAnswer(view.consentId);
    // Snapshot once so another card cannot change the values being approved.
    else if (view.kind === 'desktop_agent' && view.data && !this._agent) this._agent = desktopDefaults(view.data);
    clearTimeout(this._adminTick);
    const left = Number(view.data?.expiresAt) - Date.now();
    this._adminExpired = view.kind === 'admin_run' && view.data?.expiresAt > 0 && left <= 0;
    if (this._adminExpired) this._adminFrame = null;
    if (this.isConnected && !this._adminExpired && this.item?.state === 'live' && view.kind === 'admin_run' && view.data?.ref) {
      if (left > 0) this._adminTick = setTimeout(() => this.requestUpdate(), (left - 1) % 1000 + 1);
      // Cretli builds the unlock command itself, so there is nothing for a model to assess.
      if (this._adminAnalysis?.id !== view.consentId && view.data.purpose !== 'desktop_unlock') this._loadAdminReview(view);
    } else if (this._adminAnalysis) this._adminAnalysis = null;
    window.removeEventListener('message', this._resizeAdmin);
    const frame = this._adminFrame;
    if (frame && (this.item?.state !== 'live' || this.item?.chatId !== frame.chat ||
        this.item?.props?.consent_id !== frame.id)) this._adminFrame = null;
    if (this._adminFrame) window.addEventListener('message', this._resizeAdmin);
    else this._adminTheme.disconnect();
  }

  /** Current choice of the desktop agent card; defaults to the least access that was requested. */
  _agentChoice(view) {
    const choice = this._agent || {};
    return {
      level: choice.level || (view.data?.requestedLevel === 'view' ? 'view' : 'control'),
      minutes: Number(choice.minutes) || 15,
      actions: Number(choice.actions) || 200,
      ...(view.data?.askOnce && choice.remember ? { remember: true } : {}),
      ...(view.data?.canChooseSource ? { keepAwake: choice.keepAwake !== false } : {}),
      ...(view.data?.canChooseSource && choice.wireframe ? { wireframe: true } : {}),
      ...(view.data?.canChooseSource && choice.chooseSource ? { chooseSource: true } : {}),
      ...(view.data?.canChooseSource && choice.allMonitors ? { allMonitors: true } : {}),
    };
  }

  /** @param {string} decision @param {boolean} [separate] */
  async _answer(decision, separate = false) {
    const item = this.item || {};
    const view = consentWidgetView(item);
    const phone = view.kind === 'admin_run' && decision === 'phone';
    if (phone) decision = 'once';
    const connect = decision === 'connect' && view.kind === 'chrome_ext_domain' && view.data?.selfUrl;
    const extra = view.kind === 'desktop_agent' ? this._agentChoice(view) : {};
    const request = consentAnswerRequest(view.kind, view.consentId, String(item.chatId || ''), connect ? 'allow' : decision, extra);
    if (!request || this._busy || this._lock.locked) return;
    const answerId = view.consentId;
    const openAdmin = view.kind === 'admin_run' && decision === 'once';
    const inline = openAdmin && !separate && supportsAdminFrame(this._adminParentOrigin);
    const mobile = openAdmin && !inline ? getMobileBridge() : null;
    const tab = openAdmin && !inline && !mobile ? window.open('about:blank', '_blank') : null;
    if (tab) tab.opener = null;
    let failure = '';
    setConsentAnswer(answerId, { busy: true, error: '' });
    const unlockNext = view.kind === 'desktop_agent' && decision === 'grant' && view.data?.locked;
    // Before the request: the unlock card can arrive ahead of its response.
    if (unlockNext) expectUnlockCard(String(item.chatId || ''));
    try {
      const payload = await apiFetchJson(connect ? request.url + '/connect' : request.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(connect ? { chatId: request.body.chatId } : request.body),
      }, 'postChatConsentWidget');
      if (view.kind === 'desktop_agent' && decision === 'grant' && payload?.ok &&
          (payload.decision === 'grant' || payload.decision === 'pending')) {
        saveDesktopDefaults(view.data, extra);
        if (payload.decision === 'pending') {
          this._unlock = { forId: view.consentId, stage: payload.unlock ? 'sign' : 'preparing', unlock: payload.unlock };
        }
      }
      if (openAdmin && payload?.ok !== false) {
        if (!/^https:\/\/cretli-admin\.local:9443\/#([0-9a-f]{64})$/.test(payload?.url || '')) throw new Error();
        if (!this.isConnected || this.item?.props?.consent_id !== view.consentId ||
            this.item?.chatId !== item.chatId || this.item?.state !== 'live') throw new Error();
        if (inline) {
          this._adminFrame = { id: view.consentId, chat: String(item.chatId), ref: view.data?.ref,
            token: new URL(payload.url).hash.slice(1) };
        } else {
          if (phone && mobile?.supportsAdminPhone) {
            // Allow a cold local model to finish, but keep signing possible if it stalls.
            const review = mobile.supportsAdminProgress ? this._adminAnalysis?.result : await Promise.race([
              this._adminAnalysis?.pending,
              new Promise(resolve => setTimeout(() => resolve(null), 15000)),
            ]);
            if (!this.isConnected || this.item?.state !== 'live' || this.item.chatId !== item.chatId ||
                this.item.props?.consent_id !== view.consentId) throw new Error();
            await mobile.reviewAdmin(new URL(payload.url).hash.slice(1), view.data.ref, String(item.chatId), view.consentId, review, view.data.expiresAt);
          } else if (mobile) await mobile.openExternal(payload.url);
          else if (tab) tab.location.replace(payload.url);
          else throw new Error();
          this._adminFrame = null;
        }
      }
      if (payload?.ok === false) {
        tab?.close();
        failure = answerErrorKey(payload, 'chatWidgets.consent.answerError');
      }
    } catch (error) {
      tab?.close();
      failure = answerFailureKey(error, 'chatWidgets.consent.answerError');
    }
    if (unlockNext && failure) forgetUnlockCard(String(item.chatId || ''));
    setConsentAnswer(answerId, { busy: false, error: failure });
    // Replaces the refusal with the live notice, which goes away with the lock.
    if (failure === DESKTOP_LOCKED_KEY) void refreshDesktopAgentState();
    // The server settles the instance; re-read it now instead of waiting for the frame. A refusal or a
    // lost reply can also mean that the card is already settled.
    if (failure !== DESKTOP_LOCKED_KEY && !openAdmin && !connect) {
      window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', { detail: { widgetId: String(item.id || ''), chatId: String(item.chatId || '') } }));
    }
  }

  _renderAdminAnalysis(analysis) {
    const order = ['high', 'medium', 'unknown', 'low'];
    const rank = row => row.pending || row.unavailable ? order.length : order.indexOf(row.level);
    const rows = [...(analysis.reviews || [analysis])].sort((a, b) => rank(a) - rank(b));
    const state = this._adminAnalysis;
    const index = Math.max(0, rows.findIndex(row => row.model === state.selected));
    const current = rows[index];
    const duration = row => Number.isFinite(row.elapsedMs) ? ' · ' + (row.elapsedMs / 1000).toLocaleString(getCurrentLang(), { maximumFractionDigits: 2 }) + ' s' : '';
    const missing = current.pending || current.unavailable;
    const label = row => row.pending ? t('chat.adminAiLoading') : row.unavailable ? t('chat.adminAiMissing') : t('chat.adminAiRisk') + ' · ' + t('chat.adminAi_' + row.level);
    const dot = row => html`<i class="review-dot" aria-hidden="true" data-risk=${row.level || 'unknown'}></i>`;
    const shorten = value => {
      const chars = Array.from(value);
      return state.expanded || chars.length <= 140 ? value : chars.slice(0, 140).join('') + '…';
    };
    const long = !missing && [current.effect, current.risk].some(value => Array.from(value).length > 140);
    return html`
      ${analysis.summary ? html`<p role="status"><b>${dot({ level: analysis.summary })}
        ${t('chat.adminAiSummary_' + analysis.summary)}</b> · ${rows.filter(row => row.level).length}/${rows.length}</p>` : nothing}
      ${rows.length > 1 ? html`<cr-tabs transient class="review-tabs" aria-label=${t('chat.adminAiOpinions')}
        @cr-tabs-change=${event => {
          const next = Number(event.detail.value);
          if (next !== index) this._adminAnalysis = { ...state, selected: rows[next].model, expanded: false };
        }}>
        ${rows.map((row, i) => html`<button type="button" role="tab" data-tab=${i} id="review-tab-${i}"
          aria-controls="review-panel" aria-selected=${i === index} aria-label=${row.model + ' · ' + label(row) + duration(row)}
          title=${row.model + ' · ' + label(row) + duration(row)}>${dot(row)}<span>${row.model}</span></button>`)}
      </cr-tabs>` : nothing}
      <div class="review-panel" id="review-panel" role=${rows.length > 1 ? 'tabpanel' : 'status'}
        aria-labelledby=${rows.length > 1 ? 'review-tab-' + index : nothing}>
        <div class="hint">${t('chat.adminAiLabel')} · ${current.model}${duration(current)}</div>
        <p><b>${dot(current)} ${label(current)}</b>${missing ? nothing : ' — ' + shorten(current.risk)}</p>
        ${missing ? nothing : html`<p>${shorten(current.effect)}</p>`}
        ${long ? html`<cr-bar-button size="small" aria-expanded=${!!state.expanded}
          @click=${() => { this._adminAnalysis = { ...state, selected: current.model, expanded: !state.expanded }; }}>
          ${t(state.expanded ? 'chat.adminAiLess' : 'chat.adminAiMore')}</cr-bar-button>` : nothing}
      </div>`;
  }

  /** @param {ReturnType<typeof consentWidgetView>} view */
  _renderPrompt(view) {
    const data = view.data || {};
    if (view.kind === 'port_expose') {
      const minutes = data.ttlMs ? Math.max(1, Math.round(data.ttlMs / 60000)) : 0;
      return html`
        <p class="text">${t('chat.portExposeConsentText', { port: data.port ?? '' })}</p>
        <div class="meta">
          ${data.port ? html`<cr-badge outlined mono>port ${data.port}</cr-badge>` : nothing}
          ${minutes ? html`<cr-badge outlined>${t('chat.portExposeConsentTtl', { minutes })}</cr-badge>` : nothing}
        </div>
        ${data.reason ? html`<p class="reason-box">${t('chat.portExposeConsentReason', { reason: data.reason })}</p>` : nothing}`;
    }
    if (view.kind === 'browser_nav' && data.self) {
      return html`
        <p class="text">${t('chat.browserConsentSelfText', { origin: data.origin || '' })}</p>
        <p class="hint hint--warn">${t('chat.browserConsentSelfWarn')}</p>
        ${data.origin ? html`<div class="meta"><cr-badge outlined mono>${data.origin}</cr-badge></div>` : nothing}`;
    }
    if (view.kind === 'browser_nav') {
      return html`
        <p class="text">${t('chat.browserConsentText', { origin: data.origin || '' })}</p>
        ${data.origin ? html`<div class="meta"><cr-badge outlined mono>${data.origin}</cr-badge></div>` : nothing}`;
    }
    if (view.kind === 'chrome_ext_domain' && data.selfUrl) {
      return html`<p class="text">${t('chat.chromeExtLocalText')}</p>
        <p class="mono">${data.domain}</p>
        <a href=${data.selfUrl} target="_blank" rel="noopener noreferrer">${t('chat.chromeExtLocalOpen')}</a>
        <p class="hint" role="status">${t(`chat.chromeExtAccess_${this._access}`)}</p>
        ${['ready', 'available', 'confirm'].includes(this._access) ? nothing : html`<p class="hint">${t('chat.chromeExtLocalHint')}</p>`}`;
    }
    if (view.kind === 'chrome_ext_domain') {
      return html`
        <p class="text">${t('chat.chromeExtDomainText', { domain: data.domain || '' })}</p>
        <div class="meta">
          ${data.domain ? html`<cr-badge outlined mono>${data.domain}</cr-badge>` : nothing}
          ${data.toolName ? html`<cr-badge outlined>${data.toolName}</cr-badge>` : nothing}
        </div>
        <p class="hint">${t('chat.chromeExtDomainHint')}</p>`;
    }
    if (view.kind === 'chrome_ext_policy') {
      return html`
        <p class="text">${t('chat.chromeExtPolicyText')}</p>
        ${data.toolName ? html`<div class="meta"><cr-badge outlined>${data.toolName}</cr-badge></div>` : nothing}
        <p class="hint">${t('chat.chromeExtPolicyHint')}</p>`;
    }
    if (view.kind === 'desktop_agent') {
      const choice = this._agentChoice(view);
      const set = (/** @type {string} */ key) => (/** @type {CustomEvent} */ event) => {
        this._agent = { ...choice, [key]: event.detail.value };
      };
      const levels = Array.isArray(data.levels) ? data.levels : ['view', 'control'];
      const minutes = Array.isArray(data.minutes) ? data.minutes : [5, 15, 30];
      const actions = Array.isArray(data.actions) ? data.actions : [50, 200, 500];
      return html`
        ${data.workspaceLabel ? html`<strong class="project">${data.workspaceLabel}</strong>` : nothing}
        ${data.locked ? html`<p class="hint hint--note">${t('desktop.unlockHint')}</p>` : nothing}
        <p class="text">${t('desktop.agentCardText', { level: t(choice.level === 'view' ? 'desktop.agentLevelView' : 'desktop.agentLevelControl') })}</p>
        <div class="agent-form">
          <div class="agent-field">${t('desktop.agentCardLevel')}
            <cr-bar-select data-agent-field="level" aria-label=${t('desktop.agentCardLevel')} .value=${String(choice.level)} @cr-change=${set('level')}
              .options=${levels.map((level) => ({ value: level, label: t(level === 'view' ? 'desktop.agentLevelView' : 'desktop.agentLevelControl') }))}></cr-bar-select></div>
          <div class="agent-field">${t('desktop.agentCardMinutes')}
            <cr-bar-select data-agent-field="minutes" aria-label=${t('desktop.agentCardMinutes')} .value=${String(choice.minutes)} @cr-change=${set('minutes')}
              .options=${minutes.map((count) => ({ value: String(count), label: t('desktop.agentMinutes', { count }) }))}></cr-bar-select></div>
          <div class="agent-field">${t('desktop.agentCardActions')}
            <cr-bar-select data-agent-field="actions" aria-label=${t('desktop.agentCardActions')} .value=${String(choice.actions)} ?disabled=${choice.level === 'view'} @cr-change=${set('actions')}
              .options=${actions.map((count) => ({ value: String(count), label: t('desktop.agentActionsOption', { count }) }))}></cr-bar-select></div>
        </div>
        ${data.askOnce || data.canChooseSource ? html`<cr-collapsible class="agent-options" data-agent-options>
          <span slot="heading">${t('desktop.agentOptions')}</span>
          <span slot="meta">${[choice.remember && 'agentOptRemember', choice.keepAwake && 'agentOptAwake', choice.chooseSource && 'agentOptSource',
    data.canChooseSource && !choice.chooseSource && (choice.allMonitors ? 'agentOptAllMonitors' : 'agentOptMainMonitor'),
    choice.wireframe && 'agentOptWindow'].filter(Boolean).map((key) => t(`desktop.${key}`)).join(', ')}</span>
        ${data.askOnce ? html`<cr-checkbox class="agent-option" data-agent-field="remember"
          .checked=${Boolean(choice.remember)}
          @cr-change=${event => { this._agent = { ...choice, remember: event.detail.checked }; }}>${t('desktop.rememberProject')}</cr-checkbox>` : nothing}
        ${data.canChooseSource ? html`<cr-checkbox class="agent-option" data-agent-field="keepAwake"
          .checked=${choice.keepAwake !== false}
          @cr-change=${event => { this._agent = { ...choice, keepAwake: event.detail.checked }; }}>${t('desktop.preventIdle')}</cr-checkbox>` : nothing}
        ${data.canChooseSource ? html`<cr-checkbox class="agent-option" data-agent-field="chooseSource"
          .checked=${Boolean(choice.chooseSource)}
          @cr-change=${event => { this._agent = { ...choice, chooseSource: event.detail.checked }; }}>${t('desktop.agentChooseSource')}</cr-checkbox>` : nothing}
        ${data.canChooseSource ? html`<cr-checkbox class="agent-option" data-agent-field="allMonitors"
          .checked=${Boolean(choice.allMonitors)} ?disabled=${Boolean(choice.chooseSource)}
          @cr-change=${event => { this._agent = { ...choice, allMonitors: event.detail.checked }; }}>${t('desktop.agentAllMonitors')}</cr-checkbox>` : nothing}
        ${data.canChooseSource ? html`<cr-checkbox class="agent-option" data-agent-field="wireframe"
          .checked=${Boolean(choice.wireframe)}
          @cr-change=${event => { this._agent = { ...choice, wireframe: event.detail.checked }; }}>${t('desktop.agentWireframe')}</cr-checkbox>` : nothing}
        </cr-collapsible>` : nothing}
        ${data.canChooseSource ? html`<p class="hint" data-agent-portal-hint>${t('desktop.agentPortalHint')}</p>` : nothing}
        <p class="hint hint--warn">${t('desktop.agentCardWarn')}</p>`;
    }
    if (view.kind === 'chrome_ext_upload') {
      const files = Array.isArray(data.files) ? data.files : [];
      return html`
        <p class="text">${t('chat.chromeExtUploadText', { domain: data.domain || '' })}</p>
        <ul class="list">${files.map((file) => html`<li class="mono">${file.path} (${Math.max(1, Math.round(file.size / 1024))} KB)</li>`)}</ul>
        <p class="hint hint--warn">${t('chat.chromeExtUploadHint')}</p>`;
    }
    if (view.kind === 'admin_run') {
      const expires = Number(data.expiresAt);
      const seconds = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
      const clock = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      return html`
        ${data.purpose === 'desktop_unlock' ? html`<p class="text">${t('desktop.unlockSignHint')}</p>`
          : this._adminFrame ? nothing : html`<p class="text">${data.description}</p>`}
        <div class="admin-meta">
          <span class="mono">ID ${data.ref}</span>
          ${expires > 0 ? html`<time class=${seconds <= 30 ? 'urgent' : ''}
            title=${t('chat.adminUntil') + ' ' + new Date(expires).toLocaleTimeString(getCurrentLang())}>
            ${seconds ? html`<span role="status">${t(seconds <= 30 ? 'chat.adminSoon' : 'chat.adminLeft')}</span>
              <span role="timer">${clock}</span>` : html`<span role="status">${t('chat.adminExpired')}</span>`}
          </time>` : nothing}
        </div>
        ${this._adminAnalysis?.loading ? html`<p class="hint">${t('chat.adminAiLoading')}</p>`
          : this._adminAnalysis?.data ? this._renderAdminAnalysis(this._adminAnalysis.data) : nothing}
        ${!this._adminAnalysis?.failed ? nothing : html`<p class="hint">${t('chat.adminAiUnavailable')}
              <cr-bar-button size="small" @click=${() => this._loadAdminReview(consentWidgetView(this.item))}>${t('chatWidgets.explain.retry')}</cr-bar-button></p>`}
        ${this._adminFrame ? html`
          <iframe class="admin-frame" title=${t('chat.adminOpen')}
            src="https://cretli-admin.local:9443/embed" referrerpolicy="no-referrer"
            allow="publickey-credentials-get https://cretli-admin.local:9443; publickey-credentials-create 'none'"
            @load=${(/** @type {Event} */ event) => {
              const frame = /** @type {HTMLIFrameElement} */ (event.currentTarget);
              const ticket = this._adminFrame;
              if (ticket && ticket.id === view.consentId && frame.isConnected) {
                this._adminTheme.observe(document.documentElement, { attributeFilter: ['data-theme'] });
                this._adminTheme.observe(document.body, { attributeFilter: ['class'] });
                this._syncAdminTheme();
                frame.contentWindow?.postMessage({ type: 'cretli-admin-ticket', ...ticket }, 'https://cretli-admin.local:9443');
              }
            }}></iframe>
          ` : html`<p class="hint">${t(getMobileBridge()?.supportsAdminPhone ? 'chat.adminPhoneHint' : supportsAdminFrame(this._adminParentOrigin) ? 'chat.adminWarning' : 'chat.adminBrowserRequired')}</p>`}`;
    }
    if (view.kind === 'terminal_run') {
      return html`
        <p class="hint mono" dir="ltr">${data.cwd}</p>
        <pre class="reason-box mono" dir="ltr">${data.command}</pre>
        <p class="hint hint--warn">${t('chat.terminalRunWarning')}</p>`;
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
          ${data.serial ? html`<cr-badge outlined mono>${data.serial}</cr-badge>` : nothing}
          ${data.foreground ? html`<cr-badge outlined mono>${data.foreground}</cr-badge>` : nothing}
          ${data.toolName ? html`<cr-badge outlined>${data.toolName}</cr-badge>` : nothing}
        </div>
        <p class="hint">${t('chat.androidDeviceAccessHint')}</p>`;
    }
    if (view.kind === 'android_device_remove') {
      return html`
        <p class="text">${t('chat.androidDeviceRemoveText', { device: data.deviceLabel || data.serial || '' })}</p>
        <div class="meta">
          ${data.address ? html`<cr-badge outlined mono>${data.address}</cr-badge>` : nothing}
          ${data.state ? html`<cr-badge outlined>${data.state}</cr-badge>` : nothing}
          ${data.toolName ? html`<cr-badge outlined>${data.toolName}</cr-badge>` : nothing}
        </div>
        <p class="hint hint--warn">${t('chat.androidDeviceRemoveHint')}</p>`;
    }
    if (view.kind === 'android_device_adopt') {
      return html`
        <p class="text">${t('chat.androidDeviceAdoptText', { device: data.deviceLabel || data.serial || '' })}</p>
        <div class="meta">
          ${data.serial ? html`<cr-badge outlined mono>${data.serial}</cr-badge>` : nothing}
          ${data.otherWorkspace ? html`<cr-badge outlined>${t('chat.androidDeviceAdoptFrom', { project: data.otherWorkspace.split('/').filter(Boolean).pop() || data.otherWorkspace })}</cr-badge>` : nothing}
          ${data.toolName ? html`<cr-badge outlined>${data.toolName}</cr-badge>` : nothing}
        </div>
        <p class="hint">${t('chat.androidDeviceAdoptHint')}</p>`;
    }
    if (view.kind === 'android_avd_assign') {
      return html`
        <p class="text">${t('chat.androidAvdAssignText', { avd: data.avd || '', project: (data.workspace || '').split('/').filter(Boolean).pop() || '' })}</p>
        <div class="meta">
          ${data.avd ? html`<cr-badge outlined mono>${data.avd}</cr-badge>` : nothing}
          ${data.toolName ? html`<cr-badge outlined>${data.toolName}</cr-badge>` : nothing}
        </div>
        <p class="hint">${t('chat.androidAvdAssignHint')}</p>`;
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
    const action = ['prepare', 'submit', 'publish_draft', 'promote', 'reconcile', 'trust_folder', 'listing'].includes(data.action) ? data.action : '';
    if (!action) return nothing;
    if (action === 'listing') return this._renderPlayListing(data);
    if (action === 'trust_folder') {
      return html`
        <p class="text" data-consent-play-action=${action}>${t('chatWidgets.consent.play.text.trust_folder')}</p>
        ${data.folder ? html`<p class="hint">${t('chatWidgets.consent.play.trustProject', { folder: data.folder })}</p>` : nothing}
        <p class="hint mono">${data.trustFolder}</p>
        <p class="hint">${t(data.worktrees ? 'chatWidgets.consent.play.trustWorktreesOn' : 'chatWidgets.consent.play.trustWorktreesOff')}</p>
        <p class="hint hint--warn">${t('devices.play.autoTrustHint')}</p>`;
    }
    const notes = Array.isArray(data.notes) ? data.notes : [];
    const publishes = action === 'submit' || action === 'publish_draft';
    return html`
      <p class="text" data-consent-play-action=${action}>${t(`chatWidgets.consent.play.text.${action}`)}</p>
      <div class="meta">
        ${data.packageName ? html`<cr-badge outlined mono>${data.packageName}</cr-badge>` : nothing}
        ${data.versionCode ? html`<cr-badge outlined mono>${[data.versionName, `(${data.versionCode})`].filter(Boolean).join(' ')}</cr-badge>` : nothing}
        ${data.track ? html`<cr-badge tone=${PLAY_TRACK_TONES[data.track] || 'info'} data-consent-play-track=${data.track}>${t(`chatWidgets.consent.play.track.${data.track}`)}</cr-badge>` : nothing}
        ${data.releaseState ? html`<cr-badge outlined>${data.releaseState}</cr-badge>` : nothing}
      </div>
      ${data.replaces ? html`<p class="hint" data-consent-play-replaces>${t('chatWidgets.consent.play.replaces', { release: data.replaces })}</p>` : nothing}
      ${data.buildFolder || data.folder ? html`<p class="hint mono">${data.buildFolder || data.folder}</p>` : nothing}
      ${data.autoBlocked === 'untrusted-build-folder' ? html`<p class="hint hint--warn" data-consent-play-auto-blocked>${t(data.trustOffer?.length ? 'chatWidgets.consent.play.autoUntrustedOffer' : 'chatWidgets.consent.play.autoUntrustedFolder')}</p>
        ${data.trustOffer?.length
    ? data.trustOffer.map((/** @type {{ path: string, worktrees: boolean }} */ offer) => html`<p class="hint" data-consent-play-trust-offer><span class="mono">${offer.path}</span>${offer.worktrees ? html` ${t('devices.play.autoTrustWorktreesOn')}` : nothing}</p>`)
    : html`<p class="hint mono">${data.autoBlockedFolder}</p>`}` : nothing}
      ${notes.map((/** @type {{ language: string, text: string }} */ note) => html`<p class="reason-box"><strong class="title">${note.language}</strong> ${note.text}</p>`)}
      ${data.hash ? html`<p class="hint mono">AAB SHA-256: ${data.hash}</p>` : nothing}
      ${Array.isArray(data.commits) ? data.commits.map((/** @type {{ repository: string, commit: string }} */ item) => html`<p class="hint mono">${t('chatWidgets.consent.play.commit', item)}</p>`) : nothing}
      ${data.fingerprint ? html`<p class="hint mono">${t('chatWidgets.consent.play.certificate', { fingerprint: data.fingerprint })}</p>
        <p class="hint">${t(data.certificateCompared ? 'chatWidgets.consent.play.certificateCompared' : 'chatWidgets.consent.play.certificateNotCompared')}</p>` : nothing}
      ${publishes && data.track === 'production' ? html`<p class="hint hint--warn">${t('chatWidgets.consent.play.productionWarn')}</p>` : nothing}`;
  }

  /**
   * A store listing change: every new text and every file that replaces the current graphics.
   * @param {Record<string, any>} data
   */
  _renderPlayListing(data) {
    const texts = Array.isArray(data.texts) ? data.texts : [];
    const images = Array.isArray(data.images) ? data.images : [];
    return html`
      <p class="text" data-consent-play-action="listing">${t('chatWidgets.consent.play.text.listing')}</p>
      <div class="meta">
        <cr-badge outlined mono>${data.packageName}</cr-badge>
        <cr-badge tone="info">${data.language}</cr-badge>
      </div>
      ${data.newLanguage ? html`<p class="hint">${t('chatWidgets.consent.play.listing.newLanguage')}</p>` : nothing}
      ${texts.map((/** @type {{ field: string, text: string }} */ item) => html`<p class="reason-box"><strong class="title">${t(`chatWidgets.consent.play.listing.field.${item.field}`)}</strong> ${item.text}</p>`)}
      ${images.map((/** @type {{ type: string, replaces: number, files: Array<{ name: string, size: string }> }} */ group) => html`
        <p class="hint">${t('chatWidgets.consent.play.listing.group', { type: t(`chatWidgets.consent.play.listing.type.${group.type}`), count: group.files.length, replaces: group.replaces })}</p>
        <ol class="list">${group.files.map((file) => html`<li class="mono">${file.name} (${file.size})</li>`)}</ol>`)}
      <p class="hint hint--warn">${t('chatWidgets.consent.play.listing.warn')}</p>`;
  }

  /**
   * The signing step of the unlock, in place of the answered consent: the ordinary Admin card without a widget of its own.
   * @param {{ id: string, ref: string, expiresAt: number }} unlock
   */
  _renderUnlock(unlock) {
    return html`<cr-consent-widget data-unlock-step ._adminParentOrigin=${this._adminParentOrigin} .item=${{
      id: this.item?.id, chatId: this.item?.chatId, type: 'consent', state: 'live',
      props: { kind: 'admin_run', consent_id: unlock.id },
      consent: { purpose: 'desktop_unlock', ref: unlock.ref, expiresAt: unlock.expiresAt },
    }}></cr-consent-widget>`;
  }

  render() {
    const item = this.item || {};
    const view = consentWidgetView(item);
    const title = html`<p class="title">${t(consentTitleKey(item))}</p>`;
    if (item.state !== 'live') {
      // The outcome line (decision, summary, time) is drawn by cr-chat-widget from `resolution`.
      return html`<div data-consent-widget data-consent-kind=${view.kind} data-consent-state=${String(item.state || '')}>${title}</div>`;
    }
    if (view.missing) {
      return html`<div data-consent-widget data-consent-kind=${view.kind}>${title}<p class="muted">${item.consentError ? t('chatWidgets.consent.foreign') : t('chatWidgets.consent.unavailable')}</p></div>`;
    }
    const unlocking = this._unlockStage(view);
    if (unlocking.stage === 'sign' && unlocking.unlock) return this._renderUnlock(unlocking.unlock);
    if (unlocking.stage) {
      return html`<div role="group" data-consent-widget data-consent-kind=${view.kind} data-consent-state="live" data-unlock-stage=${unlocking.stage}>
        <div class="head">${title}</div>
        <p class="progress" role="status">${t(unlocking.stage === 'starting' ? 'desktop.unlockStarting' : 'desktop.ownerUnlockBusy')}</p>
        ${unlocking.stage === 'starting' ? html`<p class="hint">${t('desktop.agentPortalHint')}</p>` : nothing}
      </div>`;
    }
    const labelKind = view.kind === 'browser_nav' && view.data?.self ? 'browser_nav_self' : view.kind;
    const labels = /** @type {Record<string, string>} */ (DECISION_LABEL_KEYS[/** @type {keyof typeof DECISION_LABEL_KEYS} */ (labelKind)] || {});
    const hints = /** @type {Record<string, string>} */ (DECISION_HINT_KEYS[/** @type {keyof typeof DECISION_HINT_KEYS} */ (labelKind)] || {});
    const remaining = this._playRemainingMs();
    const seconds = Math.ceil(remaining / 1000);
    const countdown = seconds ? t('devices.play.autoPrepareCountdown', { seconds }) : '';
    const hintParams = { port: view.data?.port ?? '' };
    const explain = view.kind === 'admin_run' ? nothing : html`<cr-bar-button size="small" data-action="explain" aria-expanded=${this._explain?.open ? 'true' : 'false'} @click=${() => { void this._toggleExplain(); }}>${t(this._explain?.open ? 'chatWidgets.explain.hide' : 'chatWidgets.explain.button')}</cr-bar-button>`;
    return html`<div role="group" data-consent-widget data-consent-kind=${view.kind} data-consent-state="live">
      ${this.dialog ? nothing : html`<div class="head">
        ${title}
        <div class="head-actions">
          ${explain}
          ${canOpenConsentDialog(item) ? html`<cr-bar-button size="small" data-action="open-dialog" title=${t('chatWidgets.consent.openDialogHint')} @click=${() => this._openDialog()}>${t('chatWidgets.consent.openDialog')}</cr-bar-button>` : nothing}
        </div>
      </div>`}
      ${this._renderPrompt(view)}
      ${remaining ? html`<cr-meter data-play-countdown size="lg" tone="accent" .value=${remaining / 50} .label=${countdown}></cr-meter>` : nothing}
      ${view.kind === 'play_release' && view.data?.action === 'prepare' && view.data.track === 'internal' && !view.data.autoAt && !view.data.autoBlocked
        ? html`<p class="hint" data-play-manual>${t('devices.play.autoPrepareManual')}</p>` : nothing}
      ${this.dialog ? html`${explain}${renderWidgetExplainPanel(this._explain, () => { void this._toggleExplain(); })}` : nothing}
      <div class="answers">
      ${this._lock.locked ? html`<cr-desktop-lock-notice .lock=${this._lock.lock} chat-id=${String(item.chatId || '')}></cr-desktop-lock-notice>` : nothing}
      ${renderDecisionOptions({
    // The same option buttons as decision cards. A consent prompt carries no server recommendation,
    // and the card must not nudge the human towards granting access, so every answer is secondary.
    options: (view.kind === 'chrome_ext_domain' && view.data?.selfUrl && this._access !== 'ready'
      ? (this._access === 'available' ? ['connect', 'deny'] : ['deny']) : view.kind === 'admin_run' && getMobileBridge()?.supportsAdminPhone && view.decisions.includes('once')
        ? ['phone', ...view.decisions] : view.decisions).map((decision) => ({
      id: decision,
      label: decision === 'phone' ? t('chat.adminPhoneSign') : decision === 'connect' ? t('chat.chromeExtLocalConnect') : seconds && decision === 'approve' ? countdown :
        t(view.kind === 'chrome_ext_domain' && view.data?.selfUrl && decision === 'allow' ? 'chat.chromeExtLocalRetry' : view.kind === 'admin_run' && decision === 'once' && !supportsAdminFrame(this._adminParentOrigin) ? 'chat.adminBrowser' :
        this._adminFrame && decision === 'once' ? 'chat.adminTab' :
        view.kind === 'desktop_agent' && view.data?.locked && decision === 'grant' ? 'desktop.grantThenUnlock' :
        labels[decision] || `chatWidgets.resolution.${decision}`),
      ...(!(view.kind === 'chrome_ext_domain' && view.data?.selfUrl) && hints[decision] ? { effect: t(hints[decision], hintParams) } : {}),
    })),
    recommended: '',
    disabled: this._busy || this._adminExpired || this._lock.locked,
    onSelect: (decision) => {
      if (view.kind === 'admin_run' && (decision === 'phone' || decision === 'once') && getMobileBridge()?.supportsAdminPhone) {
        saveAdminMethod(decision === 'phone' ? 'phone' : 'browser');
      }
      if (view.kind === 'android_device_access' && decision === 'permanent') this._permanentId = view.consentId;
      else void this._answer(decision, !!this._adminFrame);
    },
  })}
      ${view.kind === 'desktop_agent' && this._busy ? html`<p class="progress" role="status">${t(view.data?.locked ? 'desktop.ownerUnlockBusy' : 'desktop.agentConnecting')}</p>` : nothing}
      ${this._error && !this._lock.locked ? html`<cr-alert tone="error" role="alert">${t(this._error)}</cr-alert>` : nothing}
      </div>
      ${this.dialog ? nothing : renderWidgetExplainPanel(this._explain, () => { void this._toggleExplain(); })}
    </div>`;
  }
}

if (!customElements.get('cr-consent-widget')) customElements.define('cr-consent-widget', CrConsentWidget);
