/** Desktop view: Lit templates rendered from the state of the tab or of the chat card. */
import { popoverClasses, renderFullscreenButton, renderPageScrollButton, renderRemoteDock, renderRemoteViewport, renderSessionButtons, renderZoomControls } from './remoteDock.js';
import { html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { AWAKE_STORAGE_KEY, loadSetting, saveSetting, MODIFIER_KEYS, ACTION_KEYS, FPS_OPTIONS, QUALITY_PRESETS, BACKGROUND_OPTIONS, MAX_CLIPBOARD, FORMATS } from './desktopPanelConstants.js';
import { acceptDisplays, fitPhone, installSecure, installVirtual, loadDisplays, setDisplay, setSecureEnabled } from './desktopPanelSetup.js';

/** @typedef {import('./desktopPanel.js').CrDesktopPanel} Panel The tab; the chat card offers the same members that the session view reads. */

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
 * @param {ReadonlyArray<string | number>} [options]
 */
export function renderFpsControl(p, options = FPS_OPTIONS) {
  return html`<cr-bar-select class="desktop-fps-select"
    aria-label=${t('desktop.fps')}
    title=${t('desktop.fps')}
    .value=${String(p.fps)}
    .options=${options.map((fps) => ({ value: String(fps), label: fps === 'auto' ? t('desktop.fpsAuto') : t('desktop.fpsValue', { fps }) }))}
    @cr-change=${(e) => p.setFps(e.detail.value)}></cr-bar-select>`;
}

/**
 * Only for a shared workspace with several monitors.
 * @param {Panel} p
 */
export function renderMonitorControl(p) {
  if (p.monitors.length < 2) return nothing;
  return html`<cr-bar-select class="desktop-monitor-select"
    aria-label=${t('desktop.monitor')}
    title=${t('desktop.monitor')}
    ?disabled=${p.displayBusy}
    .value=${p.monitor || 'all'}
    .options=${[{ value: 'all', label: t('desktop.monitorAll') }, ...p.monitors.map((m, index) => ({ value: m.id, label: t('desktop.monitorItem', { number: index + 1, name: m.id }) }))]}
    @cr-change=${(e) => p.setMonitor(e.detail.value === 'all' ? '' : e.detail.value)}></cr-bar-select>`;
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
  const linux = p.status?.platform === 'linux';
  if (typeof window !== 'undefined' && typeof /** @type {any} */ (window).VideoDecoder !== 'function') return t('desktop.formatNoDecoder');
  if (video?.available === false) {
    if (video.reason === 'ffmpeg-missing') return t(linux ? 'desktop.formatNoFfmpegLinux' : 'desktop.formatNoFfmpeg');
    return t(linux ? 'desktop.formatLinux' : 'desktop.formatNoEncoder');
  }
  if (p.videoActive) return t('desktop.formatActive', { encoder: p.videoEncoder || 'H.264' });
  return t(linux ? 'desktop.formatHintLinux' : 'desktop.formatHint');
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

/** On Linux "locked" also means that the portal stream ended; there are no UAC prompts. */
function stateLabel(p, state = p.connState) {
  return t(state === 'locked' && p.status?.platform === 'linux' ? 'desktop.state_lockedLinux' : `desktop.state_${state}`);
}

/**
 * Linux only: an owner-signed Cretli Admin unlock of the locked local screen, with its card inline.
 * The chat card (desktop widget) has no `requestUnlock` and shows nothing here.
 * @param {Panel} p
 */
export function renderUnlock(p) {
  if (p.connState !== 'locked' || p.status?.platform !== 'linux' || typeof p.requestUnlock !== 'function') return nothing;
  return html`<div class="desktop-unlock">
    ${p.unlock ? nothing : html`<cr-bar-button variant="primary" ?disabled=${p.unlockBusy} title=${t('desktop.ownerUnlockHint')}
      @click=${() => p.requestUnlock()}><span class="mdi mdi-lock-open-variant-outline" aria-hidden="true"></span>${t(p.unlockBusy ? 'desktop.ownerUnlockBusy' : 'desktop.ownerUnlock')}</cr-bar-button>
    <p class="cr-hint">${t('desktop.ownerUnlockHint')}</p>`}
    ${p.unlock ? html`<cr-chat-widget .chatId=${p.unlock.chatId} .widgetId=${p.unlock.widgetId}></cr-chat-widget>` : nothing}
  </div>`;
}

/**
 * @param {Panel} p
 */
export function renderStatus(p) {
  const state = p.connState || 'live';
  const stats = p.stats;
  return html`<div class="desktop-status" role="status" data-state=${state}>
    <span class="desktop-status-dot" aria-hidden="true"></span>
    <span>${stateLabel(p, state)}</span>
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
  if (p.hasAttribute?.('secure-input')) return html`<div class="desktop-text-row">
    <cr-bar-input class="desktop-text-input" type="password" autocomplete="off" aria-label=${t('handoff.masked')}
      placeholder=${t('handoff.masked')} @keydown=${e => { if (e.key === 'Enter') p.sendTextInput(); }}></cr-bar-input>
    <cr-bar-button @click=${() => p.sendTextInput()}>${t('handoff.type')}</cr-bar-button>
  </div>`;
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
  const nextMode = p.gestures.mode === 'mouse' ? 'touchpad' : 'mouse';
  const pointer = html`<cr-icon-button aria-label=${t(p.gestures.mode === 'mouse' ? 'desktop.mouse' : 'desktop.touchpad')}
        title=${t(p.gestures.mode === 'mouse' ? 'desktop.mouse' : 'desktop.touchpad')}
        @click=${() => p.switchPointerMode(nextMode)}>
        <span class=${`mdi ${p.gestures.mode === 'mouse' ? 'mdi-mouse' : 'mdi-gesture-tap'}`}></span>
      </cr-icon-button>`;
  const popover = html`${p.toolsOpen && !p.dockCollapsed ? html`<div class=${popoverClasses(p)}>
      <div class="desktop-fs-popover-row">${renderModeControl(p)}${renderMonitorControl(p)}</div>
      <div class="desktop-fs-popover-row">${renderZoomControls(p)}${renderFpsControl(p)}${renderQualityControl(p)}${p.format ? renderFormatControl(p) : nothing}</div>
      ${renderStatus(p)}
      ${p.control ? html`<div class="desktop-fs-popover-row">${renderMouseActions(p)}</div>` : nothing}
    </div>` : nothing}`;
  return renderRemoteDock(p, pointer, popover);
}

/**
 * Human text for a desktop error code; the logic uses it for notices too.
 *
 * @param {string} code
 */
export function desktopErrorText(code) {
  const known = ['session-replaced', 'video-unavailable', 'video-display-unsupported', 'video-failed', 'video-decoder-unsupported', 'video-decoder-failed', 'desktop-unavailable', 'helper-unavailable', 'helper-missing', 'helper-timeout', 'helper-exited', 'desktop-busy', 'network', 'session-expired', 'clipboard-failed', 'control-disabled', 'secure-not-installed', 'consent-required', 'desktop-unsupported', 'unlock-unavailable', 'unlock-chat-required', 'admin-unavailable'];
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
    ${p.status?.platform === 'linux' ? html`<cr-checkbox ?disabled=${Boolean(p.session) || p.busy}
      .checked=${loadSetting(AWAKE_STORAGE_KEY, ['on', 'off'], 'on') === 'on'}
      @cr-change=${e => saveSetting(AWAKE_STORAGE_KEY, e.detail.checked ? 'on' : 'off')}>${t('desktop.preventIdle')}</cr-checkbox>` : nothing}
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

/** The computer's own pointer can only be hidden on Linux. @param {Panel} p */
function renderCursorButton(p) {
  if (p.status?.platform !== 'linux') return nothing;
  return html`<cr-icon-button ?data-active=${p.hideCursor} aria-pressed=${p.hideCursor} ?disabled=${p.busy}
    aria-label=${t('desktop.hideCursor')} title=${t('desktop.hideCursorHint')} @click=${() => p.toggleCursor()}>
    <span class="mdi mdi-mouse-off"></span>
  </cr-icon-button>`;
}

/**
 * Toolbar, picture, status and input of a running session: the same in the tab and in the chat card.
 * @param {Panel} p
 * @param {{ tools?: unknown, marks?: unknown }} [extra] Card-only tools (crop) and marks over the picture.
 */
export function renderDesktopSession(p, { tools = nothing, marks = nothing } = {}) {
  const overlay = p.connState && p.connState !== 'live' ? html`<div class="desktop-overlay" data-state=${p.connState}>${stateLabel(p)}${p.connState === 'locked' && !p.secureActive ? html`<small>${t(p.status?.platform === 'linux' ? 'desktop.lockedHintLinux' : 'desktop.lockedHint')}</small>` : nothing}</div>` : nothing;
  return html`<section class=${`desktop-session${p.filled ? ' filled' : ''}`} popover=${p.filled ? 'manual' : nothing}>
    ${renderFullscreenDock(p)}
    <div class="desktop-toolbar" role="group" aria-label=${t('desktop.navigation')}>
      ${renderModeControl(p)}
      <span class="desktop-divider" aria-hidden="true"></span>
      ${renderZoomControls(p)}
      <span class="desktop-divider" aria-hidden="true"></span>
      ${renderFpsControl(p)}
      ${renderMonitorControl(p)}
      ${tools}
      <span class="desktop-spacer"></span>
      ${renderCursorButton(p)}
      ${renderPageScrollButton(p)}
      ${renderFullscreenButton(p)}
    </div>
    ${p.hasPicture ? renderRemoteViewport(p, {
      label: t('desktop.screen'), aspect: p.aspect, overlay,
      onKey: (e, down) => p.key(e, down), onFocusOut: () => p.releasePhysical(),
      content: html`<canvas class="desktop-canvas" role="img" aria-label=${t('desktop.screen')}></canvas>
        ${p.control ? html`<span class="desktop-cursor" style=${`left:${p.gestures.cursor.x * 100}%;top:${p.gestures.cursor.y * 100}%`}></span>` : nothing}${marks}`,
    }) : nothing}
    ${renderStatus(p)}
    ${renderUnlock(p)}
    ${renderBottomDock(p)}
    <p class="cr-hint desktop-hint">${t(!p.control || p.pageScroll ? 'desktop.pageScrollHint' : p.gestures.mode === 'touchpad' ? 'desktop.touchpadHint' : 'desktop.mouseHint')}</p>
  </section>`;
}

/**
 * @param {Panel} p
 */
export function renderDesktopPanel(p) {
  return html`<section class="desktop-panel" aria-label=${t('desktop.tab')}>
    <div class="desktop-header">
      <h3 class="cr-section-title">${t('desktop.tab')}</h3>
      <span class="desktop-spacer"></span>
      ${renderSessionButtons({
        connected: Boolean(p.session), control: p.control,
        connectLabel: t(p.session ? 'desktop.stop' : 'desktop.start'),
        connectDisabled: p.busy || !p.status?.enabled || !p.status?.supported,
        onConnect: () => (p.session ? p.stop() : p.start()),
        controlDisabled: p.busy, onControl: () => p.toggleControl(),
      })}
    </div>
    <cr-desktop-agent-banner></cr-desktop-agent-banner>
    <p class="cr-hint">${t('desktop.intro')}</p>
    ${p.status && (!p.status.enabled || !p.status.supported) ? html`<p class="cr-hint">${t(p.status.supported ? 'desktop.disabled' : 'desktop.unsupported')}</p>` : nothing}
    ${p.error ? html`<p role="alert" class="cr-status" data-tone="error">${desktopErrorText(p.error)}</p>` : nothing}
    ${p.notice ? html`<p role="status" class="cr-status" data-tone="success">${p.notice}</p>` : nothing}
    ${!p.session && p.connState ? html`<p role="status" class="cr-hint">${stateLabel(p)}</p>${renderUnlock(p)}` : nothing}
    ${p.session ? renderDesktopSession(p) : nothing}
    ${connectionSettings(p)}
    ${p.status?.platform !== 'linux' && p.status?.enabled && p.status?.supported ? secureSettings(p) : nothing}
    ${p.status?.platform !== 'linux' && p.session ? displaySettings(p) : nothing}
  </section>`;
}
