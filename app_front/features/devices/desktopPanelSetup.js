/** Desktop panel: display resolution and secure-desktop setup actions. */

import { t } from '../../i18n/index.js';
import { MONITOR_STORAGE_KEY } from './desktopPanelConstants.js';
import { nearestDisplayMode } from './desktopDisplayModes.js';

/** @typedef {import("./desktopPanel.js").CrDesktopPanel} Panel */

/**
 * @param {Panel} p
 * @param {any} catalog
 */
export function acceptDisplays(p, catalog) {
  p.displays = Array.isArray(catalog?.displays) ? catalog.displays : [];
  p.restoreFailed = catalog?.restoreFailed === true;
  p.monitors = Array.isArray(catalog?.monitors) ? catalog.monitors : [];
  p.monitor = catalog?.monitor || '';
  if (!p.selectedDisplay()) p.displayDevice = p.displayOptions()[0]?.id || '';
  const display = p.selectedDisplay();
  p.displayMode = display ? `${display.width}x${display.height}` : '';
}

/**
 * @param {Panel} p
 * @param {any} [epoch]
 */
export async function loadDisplays(p, epoch = this.epoch) {
  const catalog = await p.enqueue('displays', { id: p.session });
  if (epoch !== p.epoch) return;
  acceptDisplays(p, catalog);
  // A reconnect starts a fresh helper that shows everything again.
  if (p.wantedMonitor && p.wantedMonitor !== p.monitor && p.monitors.some((m) => m.id === p.wantedMonitor)) await setMonitor(p, p.wantedMonitor, false);
}

/**
 * Show one monitor of the computer, or all of them for an empty id.
 *
 * @param {Panel} p
 * @param {string} monitor
 * @param {boolean} [reopen] False while connecting: the caller opens the stream itself.
 */
export async function setMonitor(p, monitor, reopen = true) {
  if (p.displayBusy) return;
  p.displayBusy = true;
  p.error = '';
  p.onBlur();
  if (reopen) {
    // A new epoch drops late pictures of the old monitor; pointer input waits for the new one.
    ++p.epoch;
    clearTimeout(p.timer);
    p.timer = null;
    p.closeStream();
  }
  const epoch = p.epoch;
  try {
    const catalog = await p.enqueue('monitor', { id: p.session, monitor });
    if (epoch !== p.epoch) return;
    p.wantedMonitor = monitor;
    try { localStorage.setItem(MONITOR_STORAGE_KEY, monitor); } catch { /* Ignore storage errors. */ }
    acceptDisplays(p, catalog);
    p.gestures.fit();
  } catch (err) {
    if (epoch === p.epoch) p.error = err.message;
  } finally {
    p.displayBusy = false;
    if (reopen && epoch === p.epoch && p.session && !p.paused) p.openStream(epoch);
  }
}

/**
 * @param {Panel} p
 * @param {any} [restore]
 */
export async function setDisplay(p, restore = false) {
  if (p.displayBusy) return;
  p.displayBusy = true;
  p.error = '';
  p.onBlur();
  const epoch = p.epoch;
  try {
    const [width, height] = p.displayMode.split('x').map(Number);
    const catalog = await p.enqueue(restore ? 'display/restore' : 'display', restore ? { id: p.session } : {
      id: p.session,
      selection: { target: p.displayTarget, device: p.displayDevice, width, height },
    });
    if (epoch === p.epoch) { acceptDisplays(p, catalog); p.gestures.fit(); }
  } catch (err) {
    if (epoch === p.epoch) p.error = err.message;
  } finally {
    p.displayBusy = false;
  }
}

/**
 * @param {Panel} p
 */
export async function installVirtual(p) {
  p.displayBusy = true;
  p.error = '';
  try {
    await p.request('virtual/install', {
      width: Math.max(320, Math.min(7680, Math.round(window.innerWidth))),
      height: Math.max(320, Math.min(7680, Math.round(window.innerHeight))),
    });
  } catch (err) {
    p.error = err.message;
  } finally {
    p.displayBusy = false;
  }
}

/**
 * @param {Panel} p
 */
export function fitPhone(p) {
  const mode = nearestDisplayMode(p.selectedDisplay()?.modes, window.innerWidth, window.innerHeight);
  if (mode) p.displayMode = `${mode.width}x${mode.height}`;
}

/**
 * Cretli-side switch: takes effect from the next connection.
 *
 * @param {Panel} p
 * @param {any} enabled
 */
export async function setSecureEnabled(p, enabled) {
  p.error = '';
  try {
    const result = await p.request('secure/enabled', { enabled });
    p.status = { ...p.status, secure: result.secure };
    p.notice = t(p.session ? 'desktop.secureSwitchReconnect' : enabled ? 'desktop.secureSwitchOn' : 'desktop.secureSwitchOff');
  } catch (err) {
    p.error = err.message;
  }
}

/**
 * Runs the elevated installer: Windows shows a UAC prompt on the PC, nothing happens without it.
 *
 * @param {Panel} p
 * @param {any} action
 */
export async function installSecure(p, action) {
  if (p.secureBusy) return;
  p.secureBusy = true;
  p.secureProgress = [];
  p.error = '';
  const poll = setInterval(() => {
    p.request('secure').then((info) => { if (p.secureBusy) p.secureProgress = info.lines || []; }).catch(() => {});
  }, 1500);
  try {
    const result = await p.request('secure/install', { action });
    if (result.state === 'success') p.notice = t(action === 'uninstall' ? 'desktop.secureRemoved' : p.session ? 'desktop.secureDoneReconnect' : 'desktop.secureDone');
    else if (result.state === 'cancelled') p.notice = t('desktop.secureCancelled');
    else p.error = result.message || result.error || 'desktop-failed';
  } catch (err) {
    p.error = err.message;
  } finally {
    clearInterval(poll);
    p.secureBusy = false;
    p.secureProgress = [];
    p.status = await p.request('status').catch(() => p.status);
  }
}
