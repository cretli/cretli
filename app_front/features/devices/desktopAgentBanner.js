import { LitElement, html, nothing } from 'lit';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-icon-button.js';
import './desktop-agent-bar.scss';
import { apiFetchJson } from '../../core/api/runtime.js';
import { t } from '../../i18n/index.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { desktopAgentBannerView, formatRemaining } from './desktopAgentBannerModel.js';
import { announceDesktopTakeover } from './desktopTakeover.js';

const STATE_URL = '/api/desktop/agent/state';
const IDLE_POLL_MS = 5000;
const ACTIVE_POLL_MS = 1000;

/**
 * One poller for every banner on the page: a single request per tick, faster while an agent controls the computer.
 * @type {{ listeners: Set<(state: any) => void>, timer: any, last: any, busy: boolean }}
 */
const poller = { listeners: new Set(), timer: null, last: null, busy: false };

async function tick() {
  if (poller.busy || !poller.listeners.size) return;
  poller.busy = true;
  try {
    if (!document.hidden) {
      // The state of the agent is host-wide; each banner filters it by its own chat id.
      const body = await apiFetchJson(STATE_URL, undefined, 'getDesktopAgentState');
      poller.last = body;
      for (const listener of poller.listeners) listener(body);
    }
  } catch {
    // Keep the last state; the next tick retries.
  }
  poller.busy = false;
  schedule();
}

function schedule() {
  clearTimeout(poller.timer);
  poller.timer = null;
  if (!poller.listeners.size) return;
  poller.timer = setTimeout(() => { void tick(); }, poller.last?.active ? ACTIVE_POLL_MS : IDLE_POLL_MS);
}

/** @param {(state: any) => void} listener */
function subscribe(listener) {
  poller.listeners.add(listener);
  if (poller.last) listener(poller.last);
  void tick();
  return () => { poller.listeners.delete(listener); if (!poller.listeners.size) { clearTimeout(poller.timer); poller.timer = null; } };
}

/**
 * Minimal banner shown while an agent holds desktop consent: level, time and actions left, Stop,
 * Pause and Resume. Used in a chat (chat-id set) and in Remote desktop.
 */
export class CrDesktopAgentBanner extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    _state: { state: true },
    _busy: { state: true },
    _error: { state: true },
    _tick: { state: true },
    _watching: { state: true },
    _watchState: { state: true },
  };

  /** Light DOM: it is one more panel toolbar, and the view needs the browser's full screen. */
  createRenderRoot() { return this; }

  constructor() {
    super();
    this.chatId = '';
    /** @type {any} */
    this._state = null;
    this._busy = false;
    this._error = '';
    this._tick = 0;
    this._watching = false;
    this._watchState = '';
    /** @type {any} */
    this._view = null;
    /** @type {(() => void) | null} */
    this._unsubscribe = null;
    /** @type {any} */
    this._clock = null;
    this._receivedAt = 0;
    this._onState = (/** @type {any} */ body) => {
      this._receivedAt = Date.now();
      this._state = body;
      this.hidden = !desktopAgentBannerView(this._viewState()).visible;
    };
  }

  connectedCallback() {
    super.connectedCallback();
    this.hidden = true;
    this._unsubscribe = subscribe(this._onState);
    // Local countdown between polls.
    this._clock = setInterval(() => { this._tick++; }, 1000);
  }

  disconnectedCallback() {
    this._stopWatching();
    this._unsubscribe?.();
    this._unsubscribe = null;
    clearInterval(this._clock);
    this._clock = null;
    super.disconnectedCallback();
  }

  /** Banner of a chat shows only its own consent; the Devices panel (no chat id) shows any. */
  _viewState() {
    const state = this._state;
    if (!state?.consent) return state;
    if (this.chatId && state.consent.chatId !== this.chatId) return { ...state, consent: null, otherChat: true };
    return state;
  }

  /** Opens or closes the read-only view; closing it never touches the agent. */
  async toggleWatch() {
    if (this._watching) { this._stopWatching(); return; }
    this._watching = true;
    this._watchState = 'connecting';
    this._error = '';
    try {
      // Loaded on demand: most chats never watch a desktop.
      await import('./desktopAgentView.js');
    } catch (error) {
      if (!this._watching) return;
      this._error = t('desktop.agentObserveError', { error: /** @type {any} */ (error)?.message || 'load' });
      this._stopWatching('error');
      return;
    }
    // Closed, or opened a second time, while loading.
    if (!this._watching || this._view || !this.isConnected) return;
    const view = document.createElement('cr-desktop-agent-view');
    view.addEventListener('agent-view-state', (event) => {
      const { state, detail } = /** @type {CustomEvent} */ (event).detail;
      if (view !== this._view) return;
      this._watchState = state;
      if (state === 'error' && detail) this._error = t('desktop.agentObserveError', { error: detail });
      if (state === 'ended' || state === 'error') this._stopWatching(state);
    });
    view.addEventListener('agent-view-action', (event) => {
      const { action } = /** @type {CustomEvent} */ (event).detail;
      void (action === 'takeover' ? this._takeover() : this._act(action));
    });
    this._view = view;
    this._syncView();
    this.requestUpdate();
  }

  /** The controls the view repeats in full screen, where the banner is covered. */
  _syncView() {
    if (!this._view) return;
    const { canPause, canResume, canStop, canTakeover, paused } = desktopAgentBannerView(this._viewState());
    Object.assign(this._view, { busy: this._busy, paused, actions: { canPause, canResume, canStop, canTakeover } });
  }

  updated() {
    this.toggleAttribute('watching', this._watching);
    this._syncView();
    // The consent ended (or belongs to another chat): nothing is left to watch.
    if (this._watching && this._state && this.hidden) this._stopWatching();
  }

  /** @param {string} [finalState] */
  _stopWatching(finalState = '') {
    this._view?.remove();
    this._view = null;
    this._watching = false;
    this._watchState = finalState;
  }

  /** Take over: the server ends the consent and answers once the lock is off; then the owner's own session opens. */
  async _takeover() {
    if (this._busy) return;
    this._busy = true;
    this._error = '';
    try {
      const body = await apiFetchJson('/api/desktop/agent/takeover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, 'postDesktopAgenttakeover');
      this._stopWatching();
      this._onState(body);
      announceDesktopTakeover();
      // From a chat the owner's session lives in Remote desktop.
      if (this.chatId) navigateSpa({ panel: 'desktop' }, { explicit: true });
    } catch (err) {
      this._error = String(/** @type {any} */ (err)?.code || /** @type {any} */ (err)?.message || 'failed');
    }
    this._busy = false;
  }

  /** @param {'stop' | 'pause' | 'resume'} action */
  async _act(action) {
    if (this._busy) return;
    this._busy = true;
    this._error = '';
    try {
      const body = await apiFetchJson(`/api/desktop/agent/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, `postDesktopAgent${action}`);
      this._onState(body);
      if (action === 'stop') this._stopWatching();
    } catch (err) {
      this._error = String(/** @type {any} */ (err)?.code || /** @type {any} */ (err)?.message || 'failed');
    }
    this._busy = false;
  }

  render() {
    const view = desktopAgentBannerView(this._viewState());
    this.hidden = !view.visible;
    if (!view.visible) return nothing;
    const consent = this._state.consent;
    const remaining = Math.max(0, Number(consent.remainingMs) - (Date.now() - this._receivedAt));
    const title = t(view.suspended ? 'desktop.agentSuspended' : view.paused ? 'desktop.agentBarPaused' : view.releasing ? 'desktop.agentReleasing'
      : view.mode === 'control' ? 'desktop.agentBarControl' : 'desktop.agentBarView');
    const button = (action, label, icon, run, extra = {}) => html`<cr-icon-button data-action=${action} ?disabled=${extra.free ? false : this._busy}
      aria-pressed=${extra.pressed ?? nothing} aria-label=${t(label)} title=${t(extra.title || label)} @click=${run}><span class=${`mdi ${icon}`} aria-hidden="true"></span></cr-icon-button>`;
    return html`<div class="desktop-agent-bar panel-toolbar" role="status" data-desktop-agent-banner data-mode=${view.mode} data-paused=${view.paused ? 'true' : 'false'}>
        <span class="desktop-agent-dot" aria-hidden="true"></span>
        <span class="desktop-agent-title" title=${consent.relock ? t('desktop.relockAfter') : nothing}>${title}</span>
        <span class="desktop-agent-meta" title=${t('desktop.agentTime', { time: formatRemaining(remaining) })}>${formatRemaining(remaining)}</span>
        ${view.mode === 'control' ? html`<span class="desktop-agent-meta desktop-agent-wide">${t('desktop.agentActions', { count: consent.actionsLeft })}</span>` : nothing}
        <span class="desktop-agent-spacer"></span>
        ${view.canObserve ? button('observe', this._watching ? 'desktop.agentObserveHide' : 'desktop.agentObserve', 'mdi-eye-outline', () => { void this.toggleWatch(); }, { free: true, pressed: String(this._watching) }) : nothing}
        ${view.canTakeover ? button('takeover', 'desktop.agentTakeover', 'mdi-cursor-default-click', () => { void this._takeover(); }, { title: 'desktop.agentTakeoverNote' }) : nothing}
        ${view.canPause ? button('pause', 'desktop.agentPause', 'mdi-pause', () => { void this._act('pause'); }) : nothing}
        ${view.canResume ? button('resume', 'desktop.agentResume', 'mdi-play', () => { void this._act('resume'); }) : nothing}
        ${view.canStop ? html`<cr-bar-button variant="danger" ?disabled=${this._busy} data-action="stop" @click=${() => { void this._act('stop'); }}>${t('desktop.agentStop')}</cr-bar-button>` : nothing}
      </div>
      ${this._watching || this._error ? html`<div class="desktop-agent-watch" data-agent-watch data-watch-state=${this._watchState}>
        ${this._error ? html`<p class="cr-alert" data-tone="error" role="alert">${t('desktop.agentError', { error: this._error })}</p>` : nothing}
        ${this._watching ? this._view : nothing}
        ${this._watching && view.lockNote && view.mode === 'control' && !view.paused ? html`<p class="cr-hint">${t('desktop.agentLockShort')}</p>` : nothing}
      </div>` : nothing}`;
  }
}

/** Toolbar icon of the chat: shows that its agent uses this computer and opens the live view. */
export class CrDesktopAgentIndicator extends LitElement {
  static properties = { chatId: { type: String, attribute: 'chat-id' }, _state: { state: true } };

  constructor() {
    super();
    this.chatId = '';
    /** @type {any} */
    this._state = null;
    /** @type {(() => void) | null} */
    this._unsubscribe = null;
  }

  createRenderRoot() { return this; }

  connectedCallback() {
    super.connectedCallback();
    this._unsubscribe = subscribe((state) => { this._state = state; });
  }

  disconnectedCallback() {
    this._unsubscribe?.();
    this._unsubscribe = null;
    super.disconnectedCallback();
  }

  render() {
    const view = desktopAgentBannerView(this._state);
    const own = view.visible && Boolean(this.chatId) && this._state?.consent?.chatId === this.chatId;
    this.hidden = !own;
    if (!own) return nothing;
    const label = t(view.paused ? 'desktop.agentBarPaused' : view.mode === 'control' ? 'desktop.agentBarControl' : 'desktop.agentBarView');
    return html`<cr-icon-button data-desktop-agent-indicator data-paused=${String(view.paused)} aria-label=${label} title=${label}
      @click=${() => { void /** @type {any} */ (document.querySelector(`cr-desktop-agent-banner[chat-id="${CSS.escape(this.chatId)}"]`))?.toggleWatch(); }}>
      <span class="mdi mdi-monitor" aria-hidden="true"></span>
    </cr-icon-button>`;
  }
}

if (!customElements.get('cr-desktop-agent-indicator')) customElements.define('cr-desktop-agent-indicator', CrDesktopAgentIndicator);
if (!customElements.get('cr-desktop-agent-banner')) customElements.define('cr-desktop-agent-banner', CrDesktopAgentBanner);
