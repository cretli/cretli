/** Android live view shared by Devices → Android and the chat card; looks and works like the Desktop view. */
import { html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { AndroidLiveState } from './androidLive.js';
import { renderActionGlow, renderActionMarks } from './androidLiveActions.js';
import { RemoteDockHost, popoverClasses, renderFullscreenButton, renderPageScrollButton, renderRemoteDock, renderRemoteViewport, renderSessionButtons, renderZoomControls } from './remoteDock.js';

/** @type {ReadonlyArray<[number, string, string]>} */
const NAV_KEYS = Object.freeze([[4, 'back', 'mdi-arrow-left'], [3, 'home', 'mdi-circle-outline'], [187, 'recent', 'mdi-square-outline']]);
/** @type {ReadonlyArray<[number, string, string]>} */
const HARDWARE_KEYS = Object.freeze([[25, 'volumeDown', 'mdi-volume-minus'], [24, 'volumeUp', 'mdi-volume-plus'], [26, 'power', 'mdi-power']]);

/** Owns one live view; watching never reserves the device, every input needs explicit control. */
export class AndroidViewHost extends RemoteDockHost {
  constructor() {
    super();
    this.live = new AndroidLiveState({ request: cretliApiFetch, changed: () => this.requestUpdate() });
    this.live.mode = 'observe';
    this.live.bounds = () => this.viewportBounds();
    this.gestures = this.live.gestures;
    /** A single screenshot shown while no live view runs. */
    this.still = ''; this.stillAspect = 0;
  }
  updated(changed) {
    super.updated(changed);
    if (!this.control && this.keyboard) this.keyboard = false;
  }
  get control() { return this.live.control; }
  get busy() { return this.live.connecting || Boolean(this.live.busy); }
  toggleLive() {
    const v = this.live;
    if (v.connected || v.connecting) v.disconnect();
    else { v.mode = 'observe'; void v.connect(); }
  }
  /** Giving control back keeps the picture, as on the desktop. */
  toggleControl() {
    if (this.busy) return;
    if (this.control) void this.live.observe(this.live.serial);
    else void this.live.requestControl();
  }
  async toggleKeyboard() {
    this.keyboard = !this.keyboard;
    await this.updateComplete;
    if (this.keyboard) /** @type {HTMLElement | null} */ (this.querySelector('.desktop-text-input'))?.focus();
  }
  key(code) { void this.live.sendInput({ type: 'key', code }); }
  sendText() {
    const input = /** @type {HTMLInputElement | null} */ (this.querySelector('.desktop-text-input'));
    if (input?.value) { this.live.sendText(input.value); input.value = ''; }
  }
}

const iconButton = (label, icon, action, active = false) => html`<cr-icon-button ?data-active=${active} aria-label=${t(label)} title=${t(label)} @click=${action}><span class=${`mdi ${icon}`}></span></cr-icon-button>`;

/** @param {AndroidViewHost} p @param {{ disabled?: boolean }} [o] */
export function renderAndroidButtons(p, { disabled = false } = {}) {
  const v = p.live;
  return renderSessionButtons({
    connected: v.connected || v.connecting, control: v.control, icon: 'mdi-cellphone',
    connectLabel: t(v.connected ? 'android.disconnect' : v.connecting ? 'android.cancelConnect' : 'android.connect'),
    connectDisabled: disabled, onConnect: () => p.toggleLive(),
    showControl: Boolean(v.serial), controlDisabled: disabled || p.busy, onControl: () => p.toggleControl(),
    controlLabel: v.control ? '' : t('androidLiveCard.takeControl'),
  });
}

/** @param {AndroidViewHost} p */
function renderPictureControls(p) {
  const v = p.live;
  return html`<cr-bar-select class="desktop-fps-select" aria-label=${t('desktop.fps')} title=${t('desktop.fps')} .value=${String(v.fps)}
      .options=${v.fpsOptions.map((fps) => ({ value: String(fps), label: t('desktop.fpsValue', { fps }) }))} @cr-change=${(e) => { v.fps = Number(e.detail.value); p.requestUpdate(); }}></cr-bar-select>
    <cr-bar-select class="desktop-quality-select" aria-label=${t('android.quality')} title=${t('android.quality')} .value=${v.quality}
      .options=${['low', 'medium', 'high'].map((q) => ({ value: q, label: t(`android.quality_${q}`) }))} @cr-change=${(e) => v.setQuality(e.detail.value)}></cr-bar-select>
    ${iconButton('androidLiveAction.demo', 'mdi-presentation-play', () => { v.actions.setDemo(!v.actions.demo); v.showActions(); }, v.actions.demo)}`;
}

/** @param {AndroidViewHost} p */
function renderAndroidStatus(p) {
  const v = p.live;
  if (!v.connected && !v.connecting) return nothing;
  const state = v.connecting || !v.image ? 'connecting' : 'live';
  return html`<div class="desktop-status" role="status" data-state=${state}>
    <span class="desktop-status-dot" aria-hidden="true"></span>
    <span>${t(v.connecting ? 'android.connecting' : `desktop.state_${state}`)}</span>
    ${state === 'live' ? html`<span class="desktop-status-stats">${t('android.liveStatus', { fps: v.fpsActual, rtt: v.rtt, size: v.width && v.height ? `${v.width}×${v.height}` : '—' })}</span>` : nothing}
  </div>`;
}

/** @param {AndroidViewHost} p */
function renderHardwareKeys(p) {
  return html`<div class="desktop-toolbar-group" role="group" aria-label=${t('android.navigation')}>
    ${HARDWARE_KEYS.map(([code, label, icon]) => iconButton(`android.${label}`, icon, () => p.key(code)))}
    ${p.live.serial.startsWith('emulator-') ? html`<cr-icon-button data-android-rotate aria-label=${t('android.rotate')} title=${t('android.rotate')} @click=${() => p.live.rotateEmulator()}><span class="mdi mdi-screen-rotation"></span></cr-icon-button>` : nothing}
  </div>`;
}

/** Back, Home and Recent stay within reach in full screen too; the rest moves to the tools popover. @param {AndroidViewHost} p */
function renderAndroidInput(p) {
  if (!p.control) return nothing;
  return html`<div class="desktop-bottom-dock">
    <div class="android-nav" role="group" aria-label=${t('android.navigation')}>
      ${NAV_KEYS.map(([code, label, icon]) => iconButton(`android.${label}`, icon, () => p.key(code)))}
      ${p.isFullscreen ? nothing : html`<span class="desktop-divider" aria-hidden="true"></span>${renderHardwareKeys(p)}
        <span class="desktop-divider" aria-hidden="true"></span>
        ${iconButton('desktop.keyboard', 'mdi-keyboard-outline', () => p.toggleKeyboard(), p.keyboard)}`}
    </div>
    ${p.keyboard ? html`<div class="desktop-text-row">
      <cr-bar-input class="desktop-text-input" aria-label=${t('android.text')} placeholder=${t('android.text')} maxlength="512"
        @keydown=${(e) => { if (e.keyCode === 13) { e.preventDefault(); p.sendText(); } }}></cr-bar-input>
      <cr-icon-button data-active aria-label=${t('android.send')} title=${t('android.send')} @click=${() => p.sendText()}><span class="mdi mdi-send"></span></cr-icon-button>
      <cr-bar-button @click=${() => p.key(66)}>${t('android.enter')}</cr-bar-button>
      ${iconButton('android.backspace', 'mdi-backspace-outline', () => p.key(67))}
      <cr-bar-button @click=${() => p.key(61)}>${t('android.tabAction')}</cr-bar-button>
    </div>` : nothing}
  </div>`;
}

/**
 * Toolbar, picture, status and input; nothing while there is neither a live view nor a screenshot.
 * @param {AndroidViewHost} p
 */
export function renderAndroidSession(p) {
  const v = p.live, image = v.image || (v.connected || v.connecting ? '' : p.still);
  if (!v.connected && !v.connecting && !image) return nothing;
  const alt = t('android.screenAlt', { serial: v.serial });
  const aspect = (v.image ? v.aspect : p.stillAspect) || v.aspect || 0.5625;
  const actions = v.image ? v.actions.view(v.now(), v.width > v.height ? 'landscape' : 'portrait') : null;
  const popover = p.toolsOpen && !p.dockCollapsed ? html`<div class=${popoverClasses(p)}>
    <div class="desktop-fs-popover-row">${renderZoomControls(p, t('android.zoom'))}</div>
    <div class="desktop-fs-popover-row">${renderPictureControls(p)}</div>
    ${renderAndroidStatus(p)}
    ${v.control ? html`<div class="desktop-fs-popover-row">${renderHardwareKeys(p)}</div>` : nothing}
  </div>` : nothing;
  return html`<section class=${`desktop-session android-session${p.filled ? ' filled' : ''}${p.keyboard ? ' typing' : ''}`} popover=${p.filled ? 'manual' : nothing}>
    ${renderRemoteDock(p, nothing, popover)}
    <div class="desktop-toolbar" role="group" aria-label=${t('android.zoom')}>
      ${renderZoomControls(p, t('android.zoom'))}
      <span class="desktop-divider" aria-hidden="true"></span>
      ${renderPictureControls(p)}
      <span class="desktop-spacer"></span>
      ${renderPageScrollButton(p)}
      ${renderFullscreenButton(p)}
    </div>
    ${renderRemoteViewport(p, {
      label: alt, aspect,
      content: image ? html`<img src=${image} alt=${alt} draggable="false"
        @load=${(e) => { const ratio = e.target.naturalWidth / e.target.naturalHeight; if (!v.image && ratio && ratio !== p.stillAspect) { p.stillAspect = ratio; p.requestUpdate(); } }}>${actions ? renderActionMarks(actions, { aspect, demo: v.actions.demo }) : nothing}` : nothing,
      overlay: image ? (actions ? renderActionGlow(actions, { demo: v.actions.demo }) : nothing) : html`<div class="desktop-overlay">${t('android.waitingFrame')}</div>`,
    })}
    ${renderAndroidStatus(p)}
    ${renderAndroidInput(p)}
  </section>`;
}
