/** Desktop panel view: Lit templates rendered from the panel state. */
import { html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { MODIFIER_KEYS, ACTION_KEYS, FPS_OPTIONS, QUALITY_PRESETS, BACKGROUND_OPTIONS, MAX_CLIPBOARD, FORMATS } from './desktopPanelConstants.js';
import { acceptDisplays, fitPhone, installSecure, installVirtual, loadDisplays, setDisplay, setSecureEnabled } from './desktopPanelSetup.js';

/** @typedef {import('./desktopPanel.js').CrDesktopPanel} Panel */

/**
 * @param {Panel} p
 */
export function popoverClasses(p) {
  const session = p.querySelector('.desktop-session');
  const dock = p.querySelector('.desktop-fs-dock');
  if (!session || !dock) return 'desktop-fs-popover';
  const sRect = session.getBoundingClientRect();
  const dRect = dock.getBoundingClientRect();
  const above = (dRect.top - sRect.top) + dRect.height / 2 > sRect.height / 2;
  const left = (dRect.left - sRect.left) + dRect.width / 2 < sRect.width / 2;
  return `desktop-fs-popover${above ? ' open-above' : ''}${left ? ' align-left' : ''}`;
}

/**
 * @param {Panel} p
 */
export function renderModeControl(p) {
  return html`<cr-segmented-control .value=${p.gestures.mode}
    @cr-segmented-change=${(e) => p.switchPointerMode(e.detail.value)}
    aria-label=${t('desktop.mode')}>
    <button type="button" value="mouse" aria-pressed=${p.gestures.mode === 'mouse'} title=${t('desktop.mouse')}>
      <span class="mdi mdi-mouse"></span><span>${t('desktop.mouse')}</span>
    </button>
    <button type="button" value="touchpad" aria-pressed=${p.gestures.mode === 'touchpad'} title=${t('desktop.touchpad')}>
      <span class="mdi mdi-gesture-tap"></span><span>${t('desktop.touchpad')}</span>
    </button>
  </cr-segmented-control>`;
}

/**
 * @param {Panel} p
 */
export function renderFpsControl(p) {
  return html`<cr-bar-select class="desktop-fps-select"
    aria-label=${t('desktop.fps')}
    title=${t('desktop.fps')}
    .value=${String(p.fps)}
    .options=${FPS_OPTIONS.map((fps) => ({ value: String(fps), label: fps === 'auto' ? t('desktop.fpsAuto') : t('desktop.fpsValue', { fps }) }))}
    @cr-change=${(e) => p.setFps(e.detail.value)}></cr-bar-select>`;
}

/**
 * @param {Panel} p
 */
export function renderFormatControl(p) {
  return html`<cr-bar-select class="desktop-format-select"
    aria-label=${t('desktop.format')}
    title=${t('desktop.format')}
    .value=${p.format}
    .options=${FORMATS.map((value) => ({ value, label: t(`desktop.format_${value}`) }))}
    @cr-change=${(e) => p.setFormat(e.detail.value)}></cr-bar-select>`;
}

/**
 * @param {Panel} p
 */
export function formatHint(p) {
  const video = p.status?.video;
  if (typeof window !== 'undefined' && typeof /** @type {any} */ (window).VideoDecoder !== 'function') return t('desktop.formatNoDecoder');
  if (video?.available === false) return t(video.reason === 'ffmpeg-missing' ? 'desktop.formatNoFfmpeg' : 'desktop.formatNoEncoder');
  if (p.videoActive) return t('desktop.formatActive', { encoder: p.videoEncoder || 'H.264' });
  return t('desktop.formatHint');
}

/**
 * @param {Panel} p
 */
export function renderQualityControl(p) {
  return html`<cr-bar-select class="desktop-quality-select"
    aria-label=${t('desktop.quality')}
    title=${t('desktop.quality')}
    .value=${p.quality}
    .options=${Object.keys(QUALITY_PRESETS).map((value) => ({ value, label: t(`desktop.quality_${value}`) }))}
    @cr-change=${(e) => p.setQuality(e.detail.value)}></cr-bar-select>`;
}

/**
 * @param {Panel} p
 */
export function renderBackgroundControl(p) {
  return html`<cr-bar-select class="desktop-background-select"
    aria-label=${t('desktop.background')}
    title=${t('desktop.backgroundHint')}
    .value=${String(p.backgroundMinutes)}
    .options=${BACKGROUND_OPTIONS.map((minutes) => ({ value: String(minutes), label: minutes ? t('desktop.backgroundMinutes', { minutes }) : t('desktop.backgroundOff') }))}
    @cr-change=${(e) => p.setBackground(e.detail.value)}></cr-bar-select>`;
}

/**
 * @param {Panel} p
 */
export function renderStatus(p) {
  const state = p.connState || 'live';
  const stats = p.stats;
  return html`<div class="desktop-status" role="status" data-state=${state}>
    <span class="desktop-status-dot" aria-hidden="true"></span>
    <span>${t(`desktop.state_${state}`)}</span>
    ${p.secureDesktop && state === 'live' ? html`<span class="desktop-status-secure"><span class="mdi mdi-shield-lock-outline" aria-hidden="true"></span>${t('desktop.secureShown')}</span>` : nothing}
    ${state === 'live' && stats ? html`<span class="desktop-status-stats">${stats.idle
      ? t('desktop.statsIdle', { latency: stats.latency })
      : t('desktop.stats', { fps: stats.fps.toFixed(1), latency: stats.latency, rate: stats.rate })}</span>` : nothing}
    <cr-icon-button class="desktop-diag-toggle" ?data-active=${p.diagnostics} aria-pressed=${p.diagnostics}
      aria-label=${t('desktop.diagnostics')} title=${t('desktop.diagnostics')} @click=${() => { p.diagnostics = !p.diagnostics; }}>
      <span class="mdi mdi-chart-line"></span>
    </cr-icon-button>
    ${p.diagnostics ? html`<span class="desktop-status-diag">${diagnosticsText(p)}</span>` : nothing}
  </div>`;
}

/**
 * Where frames are lost: produced on the PC, sent, dropped, painted here, decoder backlog.
 * @param {Panel} p
 */
export function diagnosticsText(p) {
  const server = p.serverStats;
  const parts = [t('desktop.diagClient', {
    format: p.effectiveFormat() === 'h264' ? 'H.264' : 'JPEG',
    target: p.fps === 'auto' ? t('desktop.fpsAuto') : p.fps,
    gap: Math.round(p.lastMaxGap || 0),
  })];
  if (!window.isSecureContext) parts.push(t('desktop.diagInsecure'));
  if (server?.format === 'h264') {
    parts.push(t('desktop.diagVideo', { encoder: server.encoder, produced: (server.producedFps || 0).toFixed(1), sent: (server.sentFps || 0).toFixed(1), dropped: server.dropped || 0 }));
    parts.push(t('desktop.diagDecoder', { queue: p.decodeQueue || 0, skipped: p.skippedPaints || 0 }));
  } else if (server) {
    parts.push(t('desktop.diagJpeg', { sent: (server.sentFps || 0).toFixed(1), grab: server.grabMs || 0, encode: server.encodeMs || 0 }));
  } else {
    parts.push(t(p.stream ? 'desktop.diagWaiting' : 'desktop.diagPolling'));
  }
  return parts.join(' · ');
}

/**
 * @param {Panel} p
 */
export function renderZoomControls(p) {
  return html`<div class="desktop-toolbar-group" role="group" aria-label=${t('desktop.navigation')}>
    <cr-icon-button aria-label=${t('desktop.zoomOut')} title=${t('desktop.zoomOut')} @click=${() => p.gestures.zoom(p.gestures.scale / 1.3)}>
      <span class="mdi mdi-magnify-minus-outline"></span>
    </cr-icon-button>
    <span class="desktop-zoom" role="status">${Math.round(p.gestures.scale * 100)}%</span>
    <cr-icon-button aria-label=${t('desktop.zoomIn')} title=${t('desktop.zoomIn')} @click=${() => p.gestures.zoom(p.gestures.scale * 1.3)}>
      <span class="mdi mdi-magnify-plus-outline"></span>
    </cr-icon-button>
    <cr-icon-button aria-label=${t('desktop.fit')} title=${t('desktop.fit')} @click=${() => p.gestures.fit()}>
      <span class="mdi mdi-fit-to-screen-outline"></span>
    </cr-icon-button>
  </div>`;
}

/**
 * @param {Panel} p
 */
export function renderMouseActions(p) {
  return html`<div class="desktop-toolbar-group" role="group" aria-label=${t('desktop.input')}>
    <cr-icon-button aria-label=${t('desktop.leftClick')} title=${t('desktop.leftClick')} @click=${() => p.gestures.click()}>
      <span class="mdi mdi-mouse-left-click-outline"></span>
    </cr-icon-button>
    <cr-icon-button aria-label=${t('desktop.rightClick')} title=${t('desktop.rightClick')} @click=${() => p.gestures.click(2)}>
      <span class="mdi mdi-mouse-right-click-outline"></span>
    </cr-icon-button>
    <cr-icon-button ?data-active=${p.gestures.drag} aria-label=${t(p.gestures.drag ? 'desktop.drop' : 'desktop.drag')} title=${t(p.gestures.drag ? 'desktop.drop' : 'desktop.drag')} @click=${() => p.gestures.toggleDrag()}>
      <span class="mdi mdi-hand-back-right-outline"></span>
    </cr-icon-button>
    <cr-icon-button aria-label=${t('desktop.scrollUp')} title=${t('desktop.scrollUp')} @click=${() => p.gestures.emit('wheel', 0, 1)}>
      <span class="mdi mdi-arrow-up"></span>
    </cr-icon-button>
    <cr-icon-button aria-label=${t('desktop.scrollDown')} title=${t('desktop.scrollDown')} @click=${() => p.gestures.emit('wheel', 0, -1)}>
      <span class="mdi mdi-arrow-down"></span>
    </cr-icon-button>
  </div>`;
}

/**
 * @param {Panel} p
 */
export function renderBottomDock(p) {
  if (!p.control) return nothing;
  if (p.isFullscreen && !p.keyboard) return nothing;
  return html`<div class="desktop-bottom-dock">
    ${!p.isFullscreen ? html`<div class="desktop-toolbar">
      ${renderMouseActions(p)}
      <span class="desktop-divider" aria-hidden="true"></span>
      <cr-icon-button ?data-active=${p.keyboard} aria-label=${t('desktop.keyboard')} title=${t('desktop.keyboard')} @click=${() => p.toggleKeyboard()}>
        <span class="mdi mdi-keyboard-outline"></span>
      </cr-icon-button>
      <cr-icon-button aria-label=${t('desktop.pasteToPc')} title=${t('desktop.pasteToPc')} @click=${() => p.pasteFromPhone()}>
        <span class="mdi mdi-content-paste"></span>
      </cr-icon-button>
    </div>` : nothing}
    <div class="desktop-keys-strip" role="group" aria-label=${t('desktop.keys')}>
      ${MODIFIER_KEYS.map(([key, labelKey]) => html`<cr-bar-button
        variant=${p.modifiers.has(key) ? 'primary' : ''}
        aria-pressed=${p.modifiers.has(key)}
        @click=${() => p.modifier(key)}>${t(labelKey)}</cr-bar-button>`)}
      <span class="desktop-divider" aria-hidden="true"></span>
      ${ACTION_KEYS.map((item) => (item.icon
        ? html`<cr-icon-button aria-label=${t(item.labelKey)} title=${t(item.labelKey)} @click=${() => p.press(item.key)}>
            <span class=${`mdi ${item.icon}`}></span>
          </cr-icon-button>`
        : html`<cr-bar-button @click=${() => p.press(item.key)}>${t(item.labelKey)}</cr-bar-button>`))}
    </div>
    ${p.keyboard ? renderTextRow(p) : nothing}
  </div>`;
}

/**
 * @param {Panel} p
 */
export function renderTextRow(p) {
  const live = p.typingMode === 'live';
  return html`<div class="desktop-text-row">
    <cr-segmented-control .value=${p.typingMode} @cr-segmented-change=${(e) => p.setTypingMode(e.detail.value)} aria-label=${t('desktop.typingMode')}>
      <button type="button" value="live" aria-pressed=${live} title=${t('desktop.typingLiveHint')}><span class="mdi mdi-flash-outline"></span><span>${t('desktop.typingLive')}</span></button>
      <button type="button" value="buffer" aria-pressed=${!live} title=${t('desktop.typingBufferHint')}><span class="mdi mdi-text-box-edit-outline"></span><span>${t('desktop.typingBuffer')}</span></button>
    </cr-segmented-control>
    ${live
      ? html`<textarea class="desktop-live-input" rows="1" aria-label=${t('desktop.liveText')} placeholder=${t('desktop.liveText')}
          autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="enter"
          @input=${(e) => p.onLiveInput(e)} @keydown=${(e) => p.onLiveKeydown(e)} @paste=${(e) => p.onLivePaste(e)}
          @blur=${(e) => { e.target.value = ''; p.liveValue = ''; }}></textarea>`
      : html`<cr-bar-input class="desktop-text-input" aria-label=${t('desktop.text')} placeholder=${t('desktop.text')} maxlength=${String(MAX_CLIPBOARD)}
          @keydown=${(e) => { if (e.keyCode === 13) { e.preventDefault(); p.sendTextInput(); } }}></cr-bar-input>
        <cr-icon-button data-active aria-label=${t('desktop.send')} title=${t('desktop.send')} @click=${() => p.sendTextInput()}>
          <span class="mdi mdi-send"></span>
        </cr-icon-button>`}
    <cr-icon-button aria-label=${t('desktop.pasteToPc')} title=${t('desktop.pasteToPc')} @click=${() => p.pasteFromPhone()}>
      <span class="mdi mdi-content-paste"></span>
    </cr-icon-button>
    <cr-icon-button aria-label=${t('desktop.copyFromPc')} title=${t('desktop.copyFromPc')} @click=${() => p.copyFromPc()}>
      <span class="mdi mdi-content-copy"></span>
    </cr-icon-button>
    ${p.isFullscreen ? html`<cr-icon-button aria-label=${t('desktop.hideKeyboard')} title=${t('desktop.hideKeyboard')} @click=${() => { p.keyboard = false; }}>
      <span class="mdi mdi-chevron-down"></span>
    </cr-icon-button>` : nothing}
  </div>`;
}

/**
 * @param {Panel} p
 */
export function renderFullscreenDock(p) {
  const style = p.dockPos ? `left:${p.dockPos.x}px;top:${p.dockPos.y}px;right:auto;` : '';
  const nextMode = p.gestures.mode === 'mouse' ? 'touchpad' : 'mouse';
  return html`<div class=${`desktop-fs-dock${p.dockDragging ? ' dragging' : ''}${p.control ? ' control-on' : ''}`} style=${style}>
    <button type="button" class="desktop-dock-handle"
      aria-label=${t('desktop.dragBar')} title=${t('desktop.dragBar')}
      @pointerdown=${(e) => p.onDockPointerDown(e)}
      @pointermove=${(e) => p.onDockPointerMove(e)}
      @pointerup=${(e) => p.onDockPointerEnd(e)}
      @pointercancel=${(e) => p.onDockPointerEnd(e)}>
      <span class="mdi mdi-drag-vertical"></span>
    </button>
    ${p.dockCollapsed ? html`
      ${p.control ? html`<span class="desktop-dock-dot" aria-hidden="true"></span>` : nothing}
      <cr-icon-button aria-label=${t('desktop.expandBar')} title=${t('desktop.expandBar')} @click=${() => p.toggleDockCollapsed()}>
        <span class="mdi mdi-dots-horizontal"></span>
      </cr-icon-button>
    ` : html`
      <cr-icon-button ?data-active=${p.control} ?disabled=${p.busy}
        aria-label=${t(p.control ? 'desktop.controlOff' : 'desktop.controlOn')}
        title=${t(p.control ? 'desktop.controlOff' : 'desktop.controlOn')}
        @click=${() => p.toggleControl()}>
        <span class=${`mdi ${p.control ? 'mdi-cursor-default-click' : 'mdi-cursor-default-outline'}`}></span>
      </cr-icon-button>
      <cr-icon-button aria-label=${t(p.gestures.mode === 'mouse' ? 'desktop.mouse' : 'desktop.touchpad')}
        title=${t(p.gestures.mode === 'mouse' ? 'desktop.mouse' : 'desktop.touchpad')}
        @click=${() => p.switchPointerMode(nextMode)}>
        <span class=${`mdi ${p.gestures.mode === 'mouse' ? 'mdi-mouse' : 'mdi-gesture-tap'}`}></span>
      </cr-icon-button>
      ${p.control ? html`<cr-icon-button ?data-active=${p.keyboard}
        aria-label=${t(p.keyboard ? 'desktop.hideKeyboard' : 'desktop.keyboard')}
        title=${t(p.keyboard ? 'desktop.hideKeyboard' : 'desktop.keyboard')}
        @click=${() => p.toggleKeyboard()}>
        <span class="mdi mdi-keyboard-outline"></span>
      </cr-icon-button>` : nothing}
      <cr-icon-button ?data-active=${p.toolsOpen} aria-expanded=${p.toolsOpen}
        aria-label=${t('desktop.tools')} title=${t('desktop.tools')}
        @click=${() => { p.toolsOpen = !p.toolsOpen; }}>
        <span class="mdi mdi-tune-variant"></span>
      </cr-icon-button>
      <cr-icon-button aria-label=${t('desktop.collapseBar')} title=${t('desktop.collapseBar')} @click=${() => p.toggleDockCollapsed()}>
        <span class="mdi mdi-chevron-right"></span>
      </cr-icon-button>
      <cr-icon-button aria-label=${t('desktop.exitFullscreen')} title=${t('desktop.exitFullscreen')} @click=${() => p.fullscreen()}>
        <span class="mdi mdi-fullscreen-exit"></span>
      </cr-icon-button>
    `}
    ${p.toolsOpen && !p.dockCollapsed ? html`<div class=${popoverClasses(p)}>
      <div class="desktop-fs-popover-row">${renderModeControl(p)}</div>
      <div class="desktop-fs-popover-row">${renderZoomControls(p)}${renderFpsControl(p)}${renderQualityControl(p)}${renderFormatControl(p)}</div>
      ${renderStatus(p)}
      ${p.control ? html`<div class="desktop-fs-popover-row">${renderMouseActions(p)}</div>` : nothing}
    </div>` : nothing}
  </div>`;
}

/**
 * Human text for a desktop error code; the logic uses it for notices too.
 *
 * @param {string} code
 */
export function desktopErrorText(code) {
  const known = ['session-replaced', 'video-unavailable', 'video-display-unsupported', 'video-failed', 'video-decoder-unsupported', 'video-decoder-failed', 'desktop-unavailable', 'helper-unavailable', 'helper-missing', 'helper-timeout', 'helper-exited', 'desktop-busy', 'network', 'session-expired', 'clipboard-failed', 'control-disabled', 'secure-not-installed'];
  return known.includes(code) ? t(`desktop.err_${code.replace(/-/g, '_')}`) : t('desktop.error', { code });
}

/**
 * @param {Panel} p
 */
export function connectionSettings(p) {
  return html`<cr-collapsible><span slot="heading">${t('desktop.connectionTitle')}</span>
    <div class="desktop-display-form">
      <label class="desktop-setting"><span>${t('desktop.fps')}</span>${renderFpsControl(p)}</label>
      <label class="desktop-setting"><span>${t('desktop.format')}</span>${renderFormatControl(p)}</label>
      <label class="desktop-setting"><span>${t('desktop.quality')}</span>${renderQualityControl(p)}</label>
      <label class="desktop-setting"><span>${t('desktop.background')}</span>${renderBackgroundControl(p)}</label>
    </div>
    <p class="cr-hint">${t('desktop.connectionHint')}</p>
    <p class="cr-hint">${formatHint(p)}</p>
  </cr-collapsible>`;
}

/**
 * Optional SYSTEM service that makes UAC prompts and the lock screen visible and controllable.
 * @param {Panel} p
 */
export function secureSettings(p) {
  const info = p.status?.secure || {};
  const state = p.secureActive ? 'active' : !info.installed ? 'missing' : info.current === false ? 'outdated' : !info.enabled ? 'off' : 'installed';
  const action = (name, variant, label) => html`<cr-bar-button variant=${variant} ?disabled=${p.secureBusy} @click=${() => installSecure(p, name)}>${t(label)}</cr-bar-button>`;
  return html`<cr-collapsible><span slot="heading">${t('desktop.secureTitle')}</span>
    <p class="cr-hint">${t('desktop.secureIntro')}</p>
    <p role="status" class="cr-status" data-tone=${state === 'active' ? 'success' : state === 'outdated' ? 'error' : ''}>${t(`desktop.secure_${state}`)}</p>
    <p class="cr-hint">${t('desktop.secureRisk')}</p>
    ${info.installed ? html`<cr-checkbox .checked=${info.enabled === true} ?disabled=${p.secureBusy}
      @cr-change=${(e) => setSecureEnabled(p, e.detail.checked)}>${t('desktop.secureEnabled')}</cr-checkbox>` : nothing}
    <div class="desktop-display-form">
      ${state === 'missing' ? action('install', 'primary', 'desktop.secureInstall') : nothing}
      ${state === 'outdated' ? action('reinstall', 'primary', 'desktop.secureUpdate') : nothing}
      ${state === 'installed' || state === 'active' || state === 'off' ? action('reinstall', '', 'desktop.secureReinstall') : nothing}
      ${state !== 'missing' ? action('uninstall', 'danger', 'desktop.secureUninstall') : nothing}
    </div>
    ${p.secureBusy ? html`<p role="status" class="cr-hint">${t('desktop.secureWaiting')}</p>
      ${p.secureProgress?.length ? html`<pre class="desktop-secure-progress">${p.secureProgress.join('\n')}</pre>` : nothing}` : nothing}
  </cr-collapsible>`;
}

/**
 * @param {Panel} p
 */
export function displaySettings(p) {
  const display = p.selectedDisplay();
  return html`<cr-collapsible><span slot="heading">${t('desktop.resolutionTitle')}</span>
    <p class="cr-hint">${t('desktop.resolutionHint')}</p>
    <div class="desktop-display-form">
      <cr-bar-select aria-label=${t('desktop.displayTarget')} .value=${p.displayTarget}
        .options=${[{ value: 'primary', label: t('desktop.primaryDisplay') }, { value: 'virtual', label: t('desktop.virtualDisplay') }]}
        @cr-change=${(e) => { p.displayTarget = e.detail.value; p.displayDevice = ''; acceptDisplays(p, { displays: p.displays }); }}></cr-bar-select>
      ${p.displayTarget === 'virtual' && !p.displayOptions().length ? html`<p class="cr-hint">${t('desktop.virtualMissing')} <cr-bar-button ?disabled=${p.displayBusy} @click=${() => installVirtual(p)}>${t('desktop.installVirtual')}</cr-bar-button> <a href="/api/desktop/virtual/setup" download="install-cretli-display.ps1">${t('desktop.virtualSetup')}</a></p>` : nothing}
      ${p.displayOptions().length > 1 ? html`<cr-bar-select aria-label=${t('desktop.displayDevice')} .value=${p.displayDevice}
        .options=${p.displayOptions().map((d, index) => ({ value: d.id, label: `${t('desktop.virtualDisplay')} ${index + 1}` }))}
        @cr-change=${(e) => { p.displayDevice = e.detail.value; acceptDisplays(p, { displays: p.displays }); }}></cr-bar-select>` : nothing}
      ${display ? html`<cr-bar-select aria-label=${t('desktop.displayResolution')} .value=${p.displayMode}
        .options=${display.modes.map((m) => ({ value: `${m.width}x${m.height}`, label: `${m.width} × ${m.height}` }))}
        @cr-change=${(e) => { p.displayMode = e.detail.value; }}></cr-bar-select>
        <cr-bar-button ?disabled=${p.displayBusy} @click=${() => fitPhone(p)}>${t('desktop.matchPhone')}</cr-bar-button>
        <cr-bar-button variant="primary" ?disabled=${p.displayBusy || !p.displayMode} @click=${() => setDisplay(p)}>${t('desktop.applyResolution')}</cr-bar-button>` : nothing}
      <cr-icon-button ?disabled=${p.displayBusy} aria-label=${t('desktop.restoreResolution')} title=${t('desktop.restoreResolution')} @click=${() => setDisplay(p, true)}>
        <span class="mdi mdi-restore"></span>
      </cr-icon-button>
      <cr-icon-button ?disabled=${p.displayBusy} aria-label=${t('devices.refresh')} title=${t('devices.refresh')} @click=${() => loadDisplays(p).catch((err) => { p.error = err.message; })}>
        <span class="mdi mdi-refresh"></span>
      </cr-icon-button>
    </div>
    ${p.restoreFailed ? html`<p role="alert" class="cr-status" data-tone="error">${t('desktop.restoreFailed')}</p>` : nothing}
  </cr-collapsible>`;
}

/**
 * @param {Panel} p
 */
export function renderDesktopPanel(p) {
  return html`<section class="desktop-panel" aria-label=${t('desktop.tab')}>
    <div class="desktop-header">
      <h3 class="cr-section-title">${t('desktop.tab')}</h3>
      <span class="desktop-spacer"></span>
      <cr-bar-button variant=${p.session ? 'danger' : 'primary'} ?disabled=${p.busy || !p.status?.enabled || !p.status?.supported}
        @click=${() => (p.session ? p.stop() : p.start())}>
        <span class=${`mdi ${p.session ? 'mdi-power-plug-off' : 'mdi-monitor'}`}></span>
        ${t(p.session ? 'desktop.stop' : 'desktop.start')}
      </cr-bar-button>
      ${p.session ? html`<cr-bar-button variant=${p.control ? 'primary' : ''} ?disabled=${p.busy} @click=${() => p.toggleControl()}>
        <span class=${`mdi ${p.control ? 'mdi-cursor-default-click' : 'mdi-cursor-default-outline'}`}></span>
        ${t(p.control ? 'desktop.controlOff' : 'desktop.controlOn')}
      </cr-bar-button>` : nothing}
    </div>
    <p class="cr-hint">${t('desktop.intro')}</p>
    ${p.status && (!p.status.enabled || !p.status.supported) ? html`<p class="cr-hint">${t(p.status.supported ? 'desktop.disabled' : 'desktop.unsupported')}</p>` : nothing}
    ${p.error ? html`<p role="alert" class="cr-status" data-tone="error">${desktopErrorText(p.error)}</p>` : nothing}
    ${p.notice ? html`<p role="status" class="cr-status" data-tone="success">${p.notice}</p>` : nothing}
    ${!p.session && p.connState ? html`<p role="status" class="cr-hint">${t(`desktop.state_${p.connState}`)}</p>` : nothing}
    ${p.session ? html`<section class="desktop-session">
      ${renderFullscreenDock(p)}
      <div class="desktop-toolbar" role="group" aria-label=${t('desktop.navigation')}>
        ${renderModeControl(p)}
        <span class="desktop-divider" aria-hidden="true"></span>
        ${renderZoomControls(p)}
        <span class="desktop-divider" aria-hidden="true"></span>
        ${renderFpsControl(p)}
        <span class="desktop-spacer"></span>
        <cr-icon-button ?data-active=${p.pageScroll} aria-pressed=${p.pageScroll}
          aria-label=${t('desktop.pageScroll')} title=${t('desktop.pageScroll')}
          @click=${() => { p.onBlur(); p.pageScroll = !p.pageScroll; }}>
          <span class="mdi mdi-gesture-swipe-vertical"></span>
        </cr-icon-button>
        ${document.fullscreenEnabled ? html`<cr-icon-button aria-label=${t('desktop.fullscreen')} title=${t('desktop.fullscreen')} @click=${() => p.fullscreen()}>
          <span class="mdi mdi-fullscreen"></span>
        </cr-icon-button>` : nothing}
      </div>
      ${p.hasPicture ? html`<div class="desktop-preview"><div class=${`desktop-viewport ${p.control ? 'control' : ''} ${!p.isFullscreen && (!p.control || p.pageScroll) ? 'page-scroll' : ''}`}
        style=${`--desktop-aspect:${p.aspect}`} tabindex="0" aria-label=${t('desktop.screen')}
        @pointerdown=${(e) => p.pointer(e, 'down')} @pointerup=${(e) => p.pointer(e, 'up')} @pointermove=${(e) => p.pointer(e, 'move')}
        @pointercancel=${p.onBlur} @lostpointercapture=${(e) => { if (p.gestures.points.has(e.pointerId)) p.onBlur(); }}
        @wheel=${(e) => { if (!p.isFullscreen && (!p.control || p.pageScroll)) return; e.preventDefault(); if (e.ctrlKey || !p.control) p.gestures.zoom(p.gestures.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX, e.clientY); else { p.gestures.cursor = p.gestures.normalize(e.clientX, e.clientY); p.gestures.emit('wheel', 0, -Math.sign(e.deltaY)); } }}
        @contextmenu=${(e) => e.preventDefault()} @keydown=${(e) => p.key(e, true)} @keyup=${(e) => p.key(e, false)} @focusout=${() => p.releasePhysical()}>
        <div class="desktop-screen" style=${`transform:translate(${p.gestures.panX}px,${p.gestures.panY}px) scale(${p.gestures.scale})`}>
          <canvas class="desktop-canvas" role="img" aria-label=${t('desktop.screen')}></canvas>
          ${p.control ? html`<span class="desktop-cursor" style=${`left:${p.gestures.cursor.x * 100}%;top:${p.gestures.cursor.y * 100}%`}></span>` : nothing}
        </div>
        ${p.connState && p.connState !== 'live' ? html`<div class="desktop-overlay" data-state=${p.connState}>${t(`desktop.state_${p.connState}`)}${p.connState === 'locked' && !p.secureActive ? html`<small>${t('desktop.lockedHint')}</small>` : nothing}</div>` : nothing}
      </div></div>` : nothing}
      ${renderStatus(p)}
      ${renderBottomDock(p)}
      <p class="cr-hint desktop-hint">${t(!p.control || p.pageScroll ? 'desktop.pageScrollHint' : p.gestures.mode === 'touchpad' ? 'desktop.touchpadHint' : 'desktop.mouseHint')}</p>
    </section>` : nothing}
    ${connectionSettings(p)}
    ${p.status?.enabled && p.status?.supported ? secureSettings(p) : nothing}
    ${p.session ? displaySettings(p) : nothing}
  </section>`;
}
