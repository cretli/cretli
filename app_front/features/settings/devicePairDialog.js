/**
 * Modal dialog (`cr-dialog`) that mints and displays a one-time QR payload
 * for pairing a new Cretli Android phone (origin + CA SHA-256 + login code).
 */
import { html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/index.js';
import { createQrSvgElement } from './devicePairQr.js';

const MINT_ENDPOINT = '/api/auth/device-pair';
const TICK_INTERVAL_MS = 1000;

/** @type {Record<string, string>} */
const ERROR_KEYS = Object.freeze({
  httpsDisabled: 'settings.devicePairHttpsDisabled',
  noCaInChain: 'settings.devicePairNoCaInChain',
  hostNotInCertificate: 'settings.devicePairHostNotInCertificate',
  'owner-session-required': 'settings.companionOwnerRequired',
  tooManyCodes: 'settings.devicePairRateLimited',
  rateLimited: 'settings.devicePairRateLimited',
});

/** Mutable dialog state; exported for unit tests with fake fetch and clock. */
export const devicePairDialogState = {
  open: false,
  busy: false,
  origin: '',
  expiresAt: '',
  qrPayload: '',
  /** @type {SVGElement | null} */ qrSvgNode: null,
  errorKey: '',
  expired: false,
  /** @type {typeof cretliApiFetch} */ fetchImpl: (...args) => cretliApiFetch(...args),
  /** @type {() => number} */ nowImpl: () => Date.now(),
  /** @type {(fn: () => void, ms: number) => any} */ setIntervalImpl: (fn, ms) => setInterval(fn, ms),
  /** @type {(id: any) => void} */ clearIntervalImpl: (id) => clearInterval(id),
  /** @type {() => void} */ onChange: () => {},
};

let generation = 0;
/** @type {any} */
let timerId = null;
let langListenerAttached = false;

function handleLangChanged() {
  if (!devicePairDialogState.open) return;
  if (devicePairDialogState.qrSvgNode) {
    devicePairDialogState.qrSvgNode.setAttribute('aria-label', t('settings.devicePairQrAlt'));
  }
  devicePairDialogState.onChange();
}

function attachLangListener() {
  if (langListenerAttached || typeof window === 'undefined' || !window.addEventListener) return;
  window.addEventListener('cr-lang-changed', handleLangChanged);
  langListenerAttached = true;
}

function detachLangListener() {
  if (!langListenerAttached || typeof window === 'undefined' || !window.removeEventListener) return;
  window.removeEventListener('cr-lang-changed', handleLangChanged);
  langListenerAttached = false;
}

function stopTimer() {
  if (timerId !== null) {
    devicePairDialogState.clearIntervalImpl(timerId);
    timerId = null;
  }
}

function clearSecretState() {
  devicePairDialogState.origin = '';
  devicePairDialogState.expiresAt = '';
  devicePairDialogState.qrPayload = '';
  devicePairDialogState.qrSvgNode = null;
  devicePairDialogState.expired = false;
}

/**
 * Format remaining TTL as `m:ss`, or return null when expired.
 * @param {string | number | null | undefined} expiresAt
 * @param {number} [now]
 * @returns {{ ms: number, label: string } | null}
 */
export function formatDevicePairRemaining(expiresAt, now = devicePairDialogState.nowImpl()) {
  const end = typeof expiresAt === 'number'
    ? expiresAt
    : (expiresAt ? Date.parse(String(expiresAt)) : NaN);
  if (!Number.isFinite(end) || end <= now) return null;
  const ms = end - now;
  const totalSec = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return { ms, label: `${minutes}:${String(seconds).padStart(2, '0')}` };
}

/**
 * Map a server error code to an i18n dictionary key.
 * @param {unknown} code
 * @returns {string}
 */
export function mapDevicePairErrorKey(code) {
  const key = typeof code === 'string' ? ERROR_KEYS[code] : '';
  return key || 'settings.devicePairError';
}

function tickCountdown() {
  if (!devicePairDialogState.open || !devicePairDialogState.expiresAt) {
    stopTimer();
    return;
  }
  const remaining = formatDevicePairRemaining(devicePairDialogState.expiresAt, devicePairDialogState.nowImpl());
  if (!remaining) {
    // Wipe the pairing payload as soon as TTL expires so a stale QR is never shown.
    devicePairDialogState.qrPayload = '';
    devicePairDialogState.qrSvgNode = null;
    devicePairDialogState.expired = true;
    stopTimer();
  }
  devicePairDialogState.onChange();
}

function startTimer() {
  stopTimer();
  timerId = devicePairDialogState.setIntervalImpl(tickCountdown, TICK_INTERVAL_MS);
}

/**
 * Request a fresh pairing QR payload from the server and render it locally.
 * Stale responses from closed or superseded generations are ignored.
 * @returns {Promise<void>}
 */
export async function regenerateDevicePairCode() {
  const reqGen = ++generation;
  stopTimer();
  clearSecretState();
  devicePairDialogState.busy = true;
  devicePairDialogState.errorKey = '';
  devicePairDialogState.onChange();
  try {
    const response = await devicePairDialogState.fetchImpl(MINT_ENDPOINT, { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (reqGen !== generation || !devicePairDialogState.open) return;
    if (!response.ok || data?.ok === false || typeof data?.qrPayload !== 'string' || !data.qrPayload) {
      devicePairDialogState.errorKey = mapDevicePairErrorKey(data?.code || data?.error);
      return;
    }
    const remaining = formatDevicePairRemaining(data.expiresAt, devicePairDialogState.nowImpl());
    if (!remaining) {
      devicePairDialogState.expired = true;
      return;
    }
    devicePairDialogState.origin = typeof data.origin === 'string' ? data.origin : '';
    devicePairDialogState.expiresAt = typeof data.expiresAt === 'string' ? data.expiresAt : '';
    devicePairDialogState.qrPayload = data.qrPayload;
    devicePairDialogState.qrSvgNode = typeof document !== 'undefined'
      ? createQrSvgElement(data.qrPayload, { ariaLabel: t('settings.devicePairQrAlt') })
      : null;
    devicePairDialogState.expired = false;
    startTimer();
  } catch {
    if (reqGen !== generation || !devicePairDialogState.open) return;
    devicePairDialogState.errorKey = 'settings.devicePairError';
  } finally {
    if (reqGen === generation) {
      devicePairDialogState.busy = false;
      devicePairDialogState.onChange();
    }
  }
}

/**
 * Open the pairing dialog and immediately mint a one-time QR code.
 * @param {{
 *   onChange?: () => void,
 *   fetchImpl?: typeof cretliApiFetch,
 * }} [options]
 * @returns {Promise<void>}
 */
export function openDevicePairDialog(options = {}) {
  if (typeof options.onChange === 'function') devicePairDialogState.onChange = options.onChange;
  if (typeof options.fetchImpl === 'function') devicePairDialogState.fetchImpl = options.fetchImpl;
  devicePairDialogState.open = true;
  attachLangListener();
  return regenerateDevicePairCode();
}

/** Close the pairing dialog, cancel in-flight updates, and erase the code from memory. */
export function closeDevicePairDialog() {
  generation += 1;
  stopTimer();
  detachLangListener();
  devicePairDialogState.open = false;
  devicePairDialogState.busy = false;
  devicePairDialogState.errorKey = '';
  clearSecretState();
  devicePairDialogState.onChange();
}

/** Reset dialog state and timers (for unit tests). */
export function __resetDevicePairDialogForTest() {
  generation += 1;
  stopTimer();
  detachLangListener();
  devicePairDialogState.open = false;
  devicePairDialogState.busy = false;
  devicePairDialogState.errorKey = '';
  clearSecretState();
  devicePairDialogState.fetchImpl = (...args) => cretliApiFetch(...args);
  devicePairDialogState.nowImpl = () => Date.now();
  devicePairDialogState.setIntervalImpl = (fn, ms) => setInterval(fn, ms);
  devicePairDialogState.clearIntervalImpl = (id) => clearInterval(id);
  devicePairDialogState.onChange = () => {};
}

/** Render the `<cr-dialog>` template for the device-pairing flow. */
export function renderDevicePairDialog() {
  const s = devicePairDialogState;
  const remaining = s.expiresAt ? formatDevicePairRemaining(s.expiresAt, s.nowImpl()) : null;
  const showQr = s.open && !s.busy && !s.errorKey && !s.expired && Boolean(s.qrPayload) && Boolean(remaining);
  return html`
    <cr-dialog
      data-role="device-pair-dialog"
      style="--cr-dialog-max-width: 26rem;"
      ?open=${s.open}
      .heading=${t('settings.devicePairTitle')}
      closable
      .closeLabel=${t('settings.devicePairClose')}
      @cr-dialog-close=${closeDevicePairDialog}>
      <div style="display:flex;flex-direction:column;gap:var(--cr-space-3);min-width:0;">
        <p class="cr-hint" style="margin:0;">${t('settings.devicePairIntro')}</p>
        <cr-alert data-role="device-pair-warning">${t('settings.devicePairWarning')}</cr-alert>
        ${s.busy ? html`<p class="cr-hint" role="status" style="margin:0;">${t('settings.devicePairLoading')}</p>` : nothing}
        ${s.errorKey ? html`<cr-alert tone="error" data-role="device-pair-error">${t(s.errorKey)}</cr-alert>` : nothing}
        ${showQr && s.qrSvgNode ? html`
          <div
            data-role="device-pair-qr"
            style="display:flex;justify-content:center;align-items:center;padding:var(--cr-space-3);border:1px solid var(--cr-border-strong);border-radius:var(--cr-radius-md);background:var(--cr-surface);overflow:hidden;">
            <div style="width:min(100%, 14rem);aspect-ratio:1/1;">${s.qrSvgNode}</div>
          </div>` : nothing}
        ${showQr && remaining ? html`
          <p class="cr-hint" role="timer" data-role="device-pair-countdown" style="margin:0;text-align:center;font-family:var(--cr-font-mono);">${t('settings.devicePairExpiresIn', { time: remaining.label })}</p>` : nothing}
        ${showQr && s.origin ? html`
          <p class="cr-meta-text" data-role="device-pair-origin" style="margin:0;text-align:center;overflow-wrap:anywhere;"><code>${s.origin}</code></p>` : nothing}
        ${s.expired && !s.busy && !s.errorKey ? html`
          <p class="cr-hint" role="status" data-role="device-pair-expired" style="margin:0;">${t('settings.devicePairExpired')}</p>` : nothing}
      </div>
      <div slot="actions">
        <cr-bar-button data-role="device-pair-close" @click=${closeDevicePairDialog}>${t('settings.devicePairClose')}</cr-bar-button>
        <cr-bar-button data-role="device-pair-regenerate" variant="primary" ?disabled=${s.busy} @click=${regenerateDevicePairCode}>${t('settings.devicePairRegenerate')}</cr-bar-button>
      </div>
    </cr-dialog>
  `;
}
