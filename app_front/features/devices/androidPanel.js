import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/index.js';
import { AndroidState } from './androidState.js';
import { AndroidLiveState } from './androidLive.js';
import './android-panel.scss';
import './playPanel.js';
import './androidLabPanel.js';

const NAV_KEYS = Object.freeze([{ key: 4, label: 'back' }, { key: 3, label: 'home' }, { key: 187, label: 'recent' }, { key: 24, label: 'volumeUp' }, { key: 25, label: 'volumeDown' }, { key: 26, label: 'power' }]);
class CrAndroidPanel extends LitElement {
  static properties = { workspace: { type: String } };
  constructor() {
    super(); this.workspace = '';
    const changed = () => this.requestUpdate();
    this.state = new AndroidState({ request: cretliApiFetch, changed });
    this.live = new AndroidLiveState({ request: cretliApiFetch, changed });
    this.live.mode = 'observe';
    this.live.bounds = () => this.querySelector('.android-viewport')?.getBoundingClientRect() || { left: 0, top: 0, width: 1, height: 1 };
    this.onLanguage = () => this.requestUpdate();
    this.onHidden = () => this.syncVisibility();
  }
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback(); window.addEventListener('cr-lang-changed', this.onLanguage);
    document.addEventListener('visibilitychange', this.onHidden);
    this.observer = new MutationObserver(this.onHidden);
    const panel = document.getElementById('devices-panel'); if (panel) this.observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
    this.live.startPolling(); this.countdownTimer = setInterval(() => { if (this.live.pollingVisible) this.requestUpdate(); }, 1000); requestAnimationFrame(() => this.syncVisibility());
  }
  disconnectedCallback() {
    clearInterval(this.countdownTimer); this.state.dispose(); this.live.dispose(); this.observer?.disconnect();
    document.removeEventListener('visibilitychange', this.onHidden); window.removeEventListener('cr-lang-changed', this.onLanguage); super.disconnectedCallback();
  }
  async loadWorkspace() {
    await Promise.all([this.state.setWorkspace(this.workspace), this.live.setWorkspace(this.workspace)]);
    if (this.workspace && !this.live.serial && this.state.serial) this.live.select(this.state.serial);
  }
  willUpdate(changed) { if (changed.has('workspace')) void this.loadWorkspace(); }
  syncVisibility() {
    const panel = document.getElementById('devices-panel');
    const visible = !document.hidden && (!panel || panel.classList.contains('active')) && this.isConnected && this.getClientRects().length > 0;
    this.live.setPollingVisible(visible);
    if (!visible) void this.live.stopLive();
  }
  get devices() {
    const all = [...this.state.devices];
    for (const device of this.live.running) if (!all.some(item => item.serial === device.serial)) all.unshift({ serial: device.serial, model: device.avd || device.serial });
    return all;
  }
  pick(serial) {
    const device = this.devices.find(item => item.serial === serial);
    this.state.select(serial, device); this.live.select(serial); this.live.mode = 'observe';
  }
  /** Tile "watch": the live view of the device in read-only observe mode. */
  observe(serial) {
    const device = this.devices.find(item => item.serial === serial) || { serial, model: serial };
    this.state.select(serial, device); void this.live.observe(serial);
    this.querySelector('.android-live')?.scrollIntoView?.({ block: 'nearest' });
  }
  key(code) { void this.live.sendInput({ type: 'key', code }); }
  pointer(event, action) {
    event.preventDefault(); const target = event.currentTarget;
    if (action === 'down') { target.focus(); target.setPointerCapture(event.pointerId); }
    this.live.gestures[action](event);
  }
  sendText() {
    const input = /** @type {HTMLInputElement | null} */ (this.querySelector('.android-text-input'));
    if (input?.value) { this.live.sendText(input.value); input.value = ''; }
  }
  renderHostDiagnostics(emulator) {
    const diag = emulator?.diagnostics;
    if (!diag) return nothing;
    const host = diag.host;
    const queues = diag.queues;
    const timings = diag.timings;
    const reuse = diag.reuse;
    const snapshots = diag.snapshots;
    const fmtMs = (series) => (series?.medianMs != null ? `${Math.round(series.medianMs)} ms` : '—');
    return html`<div class="android-host-diagnostics" data-android-host-diagnostics>
      ${host ? html`<p class="cr-hint" data-android-host-resources>${t('androidLiveCard.hostResources', { usedRam: host.usedRamMb, totalRam: host.totalRamMb, ramPercent: host.usedRamPercent, load1m: host.load1m, cpuCores: host.cpuCores })}</p>` : nothing}
      ${diag.memoryPressure?.underPressure ? html`<p class="cr-status" data-tone="warning" role="status" data-android-memory-pressure>${t('androidLiveCard.memoryPressureActive', { threshold: diag.memoryPressure.thresholdPercent })}</p>` : nothing}
      ${queues ? html`<p class="cr-hint" data-android-queues-status>${t('androidLiveCard.queuesStatus', {
        avdActive: queues.avd?.active ?? 0,
        avdMax: queues.avd?.maxConcurrency ?? 0,
        avdQueued: queues.avd?.queued ?? 0,
        gradleActive: queues.gradle?.active ?? 0,
        gradleMax: queues.gradle?.maxConcurrency ?? 0,
        gradleQueued: queues.gradle?.queued ?? 0,
        adbActive: queues.adb?.active ?? 0,
        adbMax: queues.adb?.maxTotal ?? 0,
        adbQueued: queues.adb?.queued ?? 0,
      })}</p>` : nothing}
      ${timings && reuse ? html`<p class="cr-hint" data-android-timings-summary>${t('androidLiveCard.timingsSummary', {
        coldMs: fmtMs(timings.coldStartMs),
        reusedMs: fmtMs(timings.reusedStartMs),
        shotMs: fmtMs(timings.timeToScreenshotMs),
        reuseRate: reuse.reuseRate ?? 0,
      })}</p>` : nothing}
      ${snapshots ? html`<p class="cr-hint" data-android-snapshots-summary>${t('androidLiveCard.snapshotsSummary', {
        state: t('androidPoolSettings.snapshotsUnavailable'),
      })}</p>` : nothing}
    </div>`;
  }
  render() {
    const s = this.state, v = this.live, devices = this.devices;
    const emulatorError = v.emulatorError;
    return html`<section class="android-panel" aria-label=${t('android.title')} aria-busy=${s.busy || v.emulatorBusy ? 'true' : 'false'}>
      <div class="devices-header"><h3 class="cr-section-title">${t('android.title')}</h3><span class="devices-spacer"></span>
        <cr-bar-button data-android-refresh ?disabled=${s.busy || v.emulatorBusy || !this.workspace} @click=${() => { void s.refresh(); void v.refreshEmulator(); /** @type {any} */ (this.querySelector('cr-android-lab'))?.state?.loadFleet(); }}>${t('devices.refresh')}</cr-bar-button></div>
      <p class="cr-hint">${t('android.intro')}</p>
      <p class="cr-hint">${t('android.project')}: <span class="android-project">${this.workspace || t('android.noWorkspace')}</span></p>
      ${s.error ? html`<p role="alert" class="cr-status" data-tone="error">${t('android.error', { code: s.error })}</p>` : nothing}
      <cr-android-lab .workspace=${this.workspace} @cr-android-observe=${e => this.observe(e.detail.serial)}></cr-android-lab>
      ${this.workspace ? html`<section class="android-emulator" aria-label=${t('android.emulatorTitle')}>
        <h4 class="cr-section-title">${t('android.emulatorTitle')}</h4>
        ${emulatorError ? html`<p role="alert" class="cr-status" data-tone="error">${t(emulatorError === 'kvm-denied' || emulatorError === 'emulator-missing' ? `android.${emulatorError}` : 'android.error', emulatorError === 'kvm-denied' || emulatorError === 'emulator-missing' ? {} : { code: emulatorError })}</p>` : nothing}
        ${v.emulator?.emulatorAvailable === false ? html`<p role="alert" class="cr-status" data-tone="error">${t('android.emulator-missing')}</p>` : nothing}
        ${v.emulator?.kvm?.available === false ? html`<p class="cr-hint">${t('android.kvmDenied')}</p><p class="cr-hint">${t('android.kvmHint')} <code>${t('android.setupScript')}</code></p>` : nothing}
        ${v.avds.length ? html`<div class="android-emulator-row"><cr-bar-select aria-label=${t('android.avd')} .value=${v.selectedAvd || v.avds[0]} .options=${v.avds.map(avd => ({ value: avd, label: avd }))} @cr-change=${e => { v.selectedAvd = e.detail.value; }}></cr-bar-select>
          <cr-bar-button variant="primary" ?disabled=${v.emulatorBusy || !v.emulator.kvm?.available} @click=${() => v.startEmulator(v.selectedAvd || v.avds[0])}>${t('android.startEmulator')}</cr-bar-button></div>` : html`<p class="cr-hint">${t('android.noAvds')}</p>`}
        <p class="cr-hint" data-android-pool-summary>${t('androidLiveCard.poolStatus', { starting: v.emulator?.starting || 0, occupied: v.emulator?.occupied || 0, max: v.emulator?.maxEmulators || 0, queued: v.emulator?.queue?.queued?.length || 0 })}</p>
        ${this.renderHostDiagnostics(v.emulator)}
        ${(v.emulator?.queue?.queued || []).map(entry => html`<p class="cr-hint" data-android-pool-queue>${t('androidLiveCard.queueEntry', { position: entry.compatiblePosition, module: entry.moduleId || '—', seconds: Math.max(0, Math.ceil((Date.parse(entry.deadlineAt) - Date.now()) / 1000)) })}</p>`)}
        ${v.running.map(device => html`<article class="cr-card" data-android-pool-device=${device.serial}>
          <div class="android-running"><span>${device.avd || device.serial} · ${device.ready ? t('android.ready') : t('android.booting')}</span>
            <cr-bar-button ?disabled=${v.emulatorBusy || Boolean(device.lease)} @click=${() => v.stopEmulator(device.serial)}>${t('android.stopEmulator')}</cr-bar-button></div>
          <p class="cr-hint">${t('androidLiveCard.moduleOwner', { module: device.moduleId || '—', owner: device.lease?.ownerType || '—' })}</p>
          <p class="cr-hint" role="timer">${t('androidLiveCard.deadlines', { release: device.lease ? Math.max(0, Math.ceil((Date.parse(device.lease.expiresAt) - Date.now()) / 1000)) : '—', idle: device.pinned || device.lease || !device.idleSince ? '—' : Math.max(0, Math.ceil((Date.parse(device.idleSince) + (v.emulator?.idleShutdownMs || 1800000) - Date.now()) / 1000)) })}</p>
          ${device.origin === 'managed' ? html`<cr-bar-button data-android-pool-pin ?disabled=${v.emulatorBusy} @click=${async () => { try { await v.call('emulator/pin', { serial: device.serial, pinned: !device.pinned }); await v.refreshEmulator(); } catch (error) { v.emulatorError = error.message; v.changedNow(); } }}>${t(device.pinned ? 'androidLiveCard.unpin' : 'androidLiveCard.pin')}</cr-bar-button>` : nothing}
          <details data-android-pool-diagnostics><summary>${t('androidLiveCard.diagnostics')}</summary><p class="cr-hint">${device.serial} · ${device.origin} · ${device.generation ?? '—'}</p><pre>${device.logs || t('androidLiveCard.noDiagnostics')}</pre></details>
        </article>`)}
      </section>` : nothing}
      ${this.workspace && !s.loaded ? html`<p role="status" class="cr-hint">${t('devices.loading')}</p>` : nothing}
      ${s.loaded && !devices.length && !s.error ? html`<p role="status" class="cr-hint" data-android-empty>${t('android.empty')}</p>` : nothing}
      <div class="cr-field"><label class="cr-field-label" for="android-device">${t('android.device')}</label>
        <cr-bar-select id="android-device" aria-label=${t('android.device')} .value=${v.serial}
          .options=${devices.map(d => ({ value: d.serial, label: `${d.model} · ${d.serial}` }))}
          ?disabled=${s.busy || !devices.length} @cr-change=${event => this.pick(event.detail.value)}></cr-bar-select></div>
      <div class="devices-actions"><cr-bar-button data-android-screenshot variant="primary" ?disabled=${s.busy || !v.serial || s.serial !== v.serial} @click=${() => s.screenshot()}>${t('android.screenshot')}</cr-bar-button></div>
      ${s.busy ? html`<p role="status" class="cr-status">${t('android.working')}</p>` : nothing}
      ${s.image ? html`<figure class="android-capture"><figcaption>${t('android.captured', { time: s.capturedAt, serial: s.serial })}</figcaption><img src=${s.image} alt=${t('android.screenAlt', { serial: s.serial })}></figure>` : nothing}
      <section class="android-live" aria-label=${t('android.liveTitle')}>
        <div class="android-live-toolbar"><h4 class="cr-section-title">${t('android.liveTitle')}</h4>
          <cr-bar-select aria-label=${t('desktop.fps')} .value=${String(v.fps)} .options=${v.fpsOptions.map(fps => ({ value: String(fps), label: t('desktop.fpsValue', { fps }) }))} @cr-change=${e => { v.fps = Number(e.detail.value); }}></cr-bar-select>
          <cr-bar-select aria-label=${t('android.quality')} .value=${v.quality} .options=${['low', 'medium', 'high'].map(q => ({ value: q, label: t(`android.quality_${q}`) }))} @cr-change=${e => v.setQuality(e.detail.value)}></cr-bar-select>
          <cr-bar-button variant=${v.connected || v.connecting ? 'danger' : 'primary'} ?disabled=${!v.serial && !v.connecting} @click=${() => { if (v.connected || v.connecting) v.disconnect(); else { v.mode = 'observe'; void v.connect(); } }}>${t(v.connected ? 'android.disconnect' : v.connecting ? 'android.cancelConnect' : 'android.connect')}</cr-bar-button>
          ${v.serial ? html`<cr-bar-button variant=${v.control ? 'primary' : ''} ?disabled=${v.connecting} @click=${() => v.control ? v.disconnect() : v.requestControl()}>${t(v.control ? 'android.controlOff' : 'androidLiveCard.takeControl')}</cr-bar-button>` : nothing}
          ${document.fullscreenEnabled && v.connected ? html`<cr-icon-button aria-label=${t(document.fullscreenElement ? 'desktop.exitFullscreen' : 'desktop.fullscreen')} @click=${() => document.fullscreenElement ? document.exitFullscreen() : [...this.querySelectorAll('section')].find(section => section.classList.contains('android-live'))?.requestFullscreen()}><span class=${`mdi ${document.fullscreenElement ? 'mdi-fullscreen-exit' : 'mdi-fullscreen'}`}></span></cr-icon-button>` : nothing}
        </div>
        ${v.error ? html`<p role="alert" class="cr-status" data-tone="error">${t(v.error === 'emulator-not-running' ? 'android.emulator-not-running' : v.error === 'text-unsupported' ? 'android.textUnsupported' : 'android.error', v.error === 'text-unsupported' ? {} : { code: v.error })}</p>` : nothing}
        ${v.mode === 'observe' ? html`<p class="cr-hint" data-android-observing>${t('androidLab.observing', { serial: v.serial })}</p>` : nothing}
        ${v.connecting ? html`<p role="status" class="cr-hint">${t('android.connecting')}</p>` : nothing}
        ${v.connected ? html`<p class="cr-hint" role="status">${t('android.liveStatus', { fps: v.fpsActual, rtt: v.rtt, size: v.width && v.height ? `${v.width}×${v.height}` : '—' })}</p>
          <div class="android-live-frame"><div class="android-viewport ${v.control ? 'control' : ''}" style=${`--android-aspect:${v.aspect || 0.5625}`} tabindex="0" aria-label=${t('android.screenAlt', { serial: v.serial })}
            @pointerdown=${e => this.pointer(e, 'down')} @pointermove=${e => this.pointer(e, 'move')} @pointerup=${e => this.pointer(e, 'up')} @pointercancel=${() => v.gestures.cancel()}
            @wheel=${e => { e.preventDefault(); if (e.ctrlKey) v.gestures.zoom(v.gestures.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX, e.clientY); else if (v.control) { v.gestures.cursor = v.gestures.normalize(e.clientX, e.clientY); v.gestures.emit('wheel', 0, -Math.sign(e.deltaY)); } }} @contextmenu=${e => e.preventDefault()}>
            ${v.image ? html`<img src=${v.image} alt=${t('android.screenAlt', { serial: v.serial })} draggable="false" style=${`transform:translate(${v.gestures.panX}px,${v.gestures.panY}px) scale(${v.gestures.scale})`}>` : html`<span>${t('android.waitingFrame')}</span>`}</div></div>
          <div class="android-zoom" role="group" aria-label=${t('android.zoom')}><cr-icon-button aria-label=${t('desktop.zoomOut')} @click=${() => v.gestures.zoom(v.gestures.scale / 1.3)}><span class="mdi mdi-magnify-minus-outline"></span></cr-icon-button><span>${Math.round(v.gestures.scale * 100)}%</span><cr-icon-button aria-label=${t('desktop.zoomIn')} @click=${() => v.gestures.zoom(v.gestures.scale * 1.3)}><span class="mdi mdi-magnify-plus-outline"></span></cr-icon-button><cr-icon-button aria-label=${t('desktop.fit')} @click=${() => v.gestures.fit()}><span class="mdi mdi-fit-to-screen-outline"></span></cr-icon-button></div>
          ${v.control ? html`<div class="android-nav" role="group" aria-label=${t('android.navigation')}>
            ${NAV_KEYS.map(item => html`<cr-bar-button @click=${() => this.key(item.key)}>${t(`android.${item.label}`)}</cr-bar-button>`)}
            ${v.serial.startsWith('emulator-') ? html`<cr-bar-button data-android-rotate @click=${() => v.rotateEmulator()}>${t('android.rotate')}</cr-bar-button>` : nothing}
          </div><div class="android-text-row"><cr-bar-input class="android-text-input" aria-label=${t('android.text')} placeholder=${t('android.text')} maxlength="512" @keydown=${e => { if (e.keyCode === 13) { e.preventDefault(); this.sendText(); } }}></cr-bar-input><cr-bar-button variant="primary" @click=${() => this.sendText()}>${t('android.send')}</cr-bar-button>
            ${[66, 67, 61].map((code, index) => html`<cr-bar-button @click=${() => this.key(code)}>${t(['android.enter', 'android.backspace', 'android.tabAction'][index])}</cr-bar-button>`)}</div>` : nothing}` : nothing}
      </section>
      <p class="cr-hint">${t('android.tasksHint')}</p><cr-play-panel mode="release" .workspace=${this.workspace}></cr-play-panel>
    </section>`;
  }
}
if (!customElements.get('cr-android-panel')) customElements.define('cr-android-panel', CrAndroidPanel);
export { CrAndroidPanel };
