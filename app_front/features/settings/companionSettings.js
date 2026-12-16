/** Settings card for the Cretli Android companion: pairing codes and paired phones. */
import { html, render, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { getMobileBridge } from '../../core/mobileBridge.js';
import '../../components/ui/index.js';

const BASE = '/api/companion';

/** Mutable card state; exported for tests with a fake fetch. */
export const companionState = {
  /** @type {any[]} */ devices: [],
  /** @type {{ code: string, expiresAt: string } | null} */ pairing: null,
  busy: false,
  message: '',
  messageTone: '',
  mobilePaired: false,
  /** @type {typeof cretliApiFetch} */ fetchImpl: (...args) => cretliApiFetch(...args),
};

/** @param {string} path @param {RequestInit} [init] */
async function request(path, init = {}) {
  const response = await companionState.fetchImpl(`${BASE}${path}`, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.code === 'owner-session-required' ? t('settings.companionOwnerRequired') : t('settings.companionError'));
  }
  return data;
}

function fmtDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

/** @param {() => Promise<void>} action */
async function run(action) {
  companionState.busy = true;
  companionState.message = '';
  companionState.messageTone = '';
  paint();
  try {
    await action();
  } catch (err) {
    companionState.message = err?.message || t('settings.companionError');
    companionState.messageTone = 'error';
  } finally {
    companionState.busy = false;
    paint();
  }
}

export function refreshCompanionSettings() {
  return run(async () => {
    companionState.devices = (await request('/devices')).devices || [];
    const bridge = getMobileBridge();
    if (bridge) companionState.mobilePaired = (await bridge.companionStatus()).paired === true;
  });
}

function createPairingCode() {
  return run(async () => {
    const data = await request('/pairing-codes', { method: 'POST' });
    companionState.pairing = { code: data.code, expiresAt: data.expiresAt };
    const bridge = getMobileBridge();
    if (bridge) {
      await bridge.pairCompanion(data.code);
      companionState.mobilePaired = true;
      companionState.message = t('settings.companionPaired');
      companionState.messageTone = 'success';
      companionState.devices = (await request('/devices')).devices || [];
    }
  });
}

function startBubble() {
  return run(async () => { await getMobileBridge()?.companionBubble(); companionState.message = t('settings.companionBubbleStarted'); companionState.messageTone = 'success'; });
}

function forgetPhone() {
  return run(async () => { await getMobileBridge()?.forgetCompanion(); companionState.mobilePaired = false; companionState.message = t('settings.companionForgotten'); companionState.messageTone = 'success'; });
}

/** @param {string} id */
function revokeDevice(id) {
  return run(async () => {
    await request(`/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
    companionState.devices = (await request('/devices')).devices || [];
  });
}

function paint() {
  document.querySelectorAll('.companion-settings-root').forEach((root) => {
    if (!(root instanceof HTMLElement)) return;
    const active = companionState.devices.filter((device) => !device.revoked);
    render(html`
    <div class="cr-card cr-settings-card cr-form">
      <div class="cr-card-head">
        <h3 class="cr-section-title">${t('settings.companionTitle')}</h3>
        <cr-bar-button data-role="companion-refresh" ?disabled=${companionState.busy} @click=${refreshCompanionSettings}>${t('settings.companionRefresh')}</cr-bar-button>
      </div>
      <p class="cr-hint">${t('settings.companionHint')}</p>
      <div class="cr-row">
        <cr-bar-button data-role="companion-pair" variant="primary" ?disabled=${companionState.busy} @click=${createPairingCode}>${t('settings.companionPair')}</cr-bar-button>
      </div>
      ${companionState.mobilePaired ? html`<div class="cr-row">
        <cr-bar-button data-role="companion-bubble" ?disabled=${companionState.busy} @click=${startBubble}>${t('settings.companionStartBubble')}</cr-bar-button>
        <cr-bar-button data-role="companion-forget" variant="danger" ?disabled=${companionState.busy} @click=${forgetPhone}>${t('settings.companionForgetPhone')}</cr-bar-button>
      </div>` : nothing}
      ${companionState.pairing ? html`
        <p class="cr-meta-text" data-role="companion-pairing"><code>${companionState.pairing.code}</code></p>
        <p class="cr-hint">${t('settings.companionPairingExpires', { at: fmtDate(companionState.pairing.expiresAt) })}</p>` : nothing}
      <ul class="cr-list" data-role="companion-devices">
        ${active.length ? active.map((device) => html`<li class="cr-list-item">
          <div class="cr-list-item-main">
            <strong>${device.name}</strong>
            <span class="cr-hint">${device.lastUsedAt
              ? t('settings.companionLastUsed', { at: fmtDate(device.lastUsedAt) })
              : t('settings.companionNeverUsed')}</span>
          </div>
          <cr-bar-button data-role="companion-revoke" variant="danger" ?disabled=${companionState.busy} @click=${() => revokeDevice(device.id)}>${t('settings.companionRevoke')}</cr-bar-button>
        </li>`) : html`<li class="cr-hint">${t('settings.companionNoDevices')}</li>`}
      </ul>
      <p class="cr-status" role="status" data-tone=${companionState.messageTone || nothing}>${companionState.message}</p>
    </div>`, root);
  });
}
