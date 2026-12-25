/**
 * Connecting an Android device from a `settings` chat widget (section `connection-devices`): the USB
 * helper installer and the Wireless debugging pairing wizard of Settings > Android.
 *
 * The device belongs to the workspace of the chat that shows the card, never to the one picked in
 * the header: the first request carries `chatId` and the server answers with that chat's folder.
 * Devices this project already has are listed too, so their projects can be changed from the chat.
 * Mounting only reads the fleet; installing, pairing and adding to the pool are the human's clicks.
 */
import { html, nothing, render } from 'lit';
import '../../components/ui/index.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { createAndroidLabApi } from '../../core/api/androidLab.js';
import { getMobileBridge } from '../../core/mobileBridge.js';
import { errorCodeLabel } from './androidLabModel.js';
import './androidDeviceProjects.js';
import './androidUsbHelper.js';
import './androidPairingWizard.js';

/** @param {string} code */
function describeError(code) {
  const { key, params } = errorCodeLabel(code);
  return t('androidLab.error', { code: `${t(key, params)} (${code})` });
}

/** Registry entries of a fleet reply. @param {Array<Record<string, any>> | undefined} rows @returns {Array<Record<string, any>>} */
const registered = (rows) => (rows || []).map((row) => row.device).filter((device) => device?.id);

/** @param {string} chatId @returns {Promise<{ workspace: string, devices: Array<Record<string, any>> }>} */
async function readChatFleet(chatId) {
  const response = await cretliApiFetch(`/api/devices/android/fleet?chatId=${encodeURIComponent(chatId)}`, { cache: 'no-store' });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.workspace) throw new Error(body.error || `HTTP ${response.status}`);
  return { workspace: String(body.workspace), devices: registered(body.devices) };
}

/**
 * Mount the card into `root`; returns the unmount function.
 *
 * @param {HTMLElement} root
 * @param {{ tab?: string, chatId?: string }} [options]
 * @returns {() => void}
 */
export function mountAndroidDevicesEmbed(root, options = {}) {
  const chatId = String(options.chatId || '').trim();
  /** @type {{ alive: boolean, busy: boolean, workspace: string, error: string, devices: Array<Record<string, any>> }} */
  const state = { alive: true, busy: false, workspace: '', error: '', devices: [] };

  const openPairing = () => /** @type {any} */ (root.querySelector('cr-android-pairing-wizard'))?.open?.();

  /** @param {Record<string, any> | null | undefined} device */
  const onConnected = (device) => {
    if (!device?.id) return;
    // The one just connected comes first.
    state.devices = [device, ...state.devices.filter((item) => item.id !== device.id)];
    draw();
  };

  /** @param {() => Promise<void>} work */
  const run = async (work) => {
    if (state.busy) return;
    state.busy = true; state.error = ''; draw();
    try { await work(); } catch (error) { state.error = /** @type {any} */ (error)?.code || /** @type {any} */ (error)?.message || String(error); }
    finally { state.busy = false; draw(); }
  };

  const load = () => run(async () => { Object.assign(state, await readChatFleet(chatId)); });

  /** @param {string} id @param {(device: Record<string, any>) => Record<string, any>} change */
  const replaceDevice = (id, change) => { state.devices = state.devices.map((item) => (item.id === id ? change(item) : item)); };

  /** @param {string} id @param {Record<string, any>} patch */
  const patchDevice = (id, patch) => run(async () => {
    const api = createAndroidLabApi({ workspaceFolder: state.workspace });
    let device;
    try { device = (await api.patchDevice(id, patch)).device; } catch (error) {
      // Changed elsewhere: show the current projects, so the next click starts from them.
      const current = registered((await api.fleet({ classify: false })).devices).find((item) => item.id === id);
      replaceDevice(id, (item) => current || { ...item, left: true });
      throw error;
    }
    replaceDevice(id, () => device);
  });

  /** @param {Record<string, any>} device */
  const renderDevice = (device) => {
    // The owner took this project off the list: every further call from here would be refused.
    if (device.left || device.projects?.length && !device.projects.includes(state.workspace)) return html`<p class="cr-status" role="status" data-android-embed-left>${t('androidUsb.embed.left', { name: device.name || device.id })}</p>`;
    return html`<div class="cr-form" data-android-embed-device=${device.id}>
      <p class="cr-status" data-tone="success" role="status">${t(device.testPool ? 'androidUsb.embed.inPool' : 'androidUsb.embed.connected', { name: device.name || device.id })}</p>
      ${device.testPool ? nothing : html`<cr-bar-button variant="primary" data-android-embed-pool ?disabled=${state.busy} @click=${() => void patchDevice(device.id, { testPool: true })}>${t('androidLab.pairing.addToPool')}</cr-bar-button>`}
      <cr-android-device-projects .projects=${device.projects || (device.workspace ? [device.workspace] : [])} .workspace=${state.workspace} ?disabled=${state.busy}
        @cr-android-projects-change=${(event) => void patchDevice(device.id, event.detail)}></cr-android-device-projects>
    </div>`;
  };

  function draw() {
    if (!state.alive) return;
    const hasUsb = Boolean(getMobileBridge()?.usbAdbStatus);
    render(html`<section class="cr-form" data-android-devices-embed aria-busy=${state.busy ? 'true' : 'false'}>
      ${state.error ? html`<cr-alert tone="error" role="alert">${describeError(state.error)}</cr-alert>` : nothing}
      ${state.workspace ? html`
        ${hasUsb
          ? html`<cr-android-usb-helper .workspace=${state.workspace} @cr-android-usb-registered=${(event) => onConnected(event.detail?.device)}></cr-android-usb-helper>`
          : html`<p class="cr-hint" data-android-embed-no-usb>${t('androidUsb.embed.openInApp')}</p>`}
        ${state.devices.map(renderDevice)}
        <p class="cr-hint">${t('androidUsb.embed.pairHint')}</p>
        <div class="cr-row"><cr-bar-button data-android-embed-pair @click=${openPairing}>${t('androidLab.pairDevice')}</cr-bar-button></div>
        <cr-android-pairing-wizard .workspace=${state.workspace} @cr-android-paired=${(event) => onConnected(event.detail?.device)}></cr-android-pairing-wizard>`
      : state.busy ? html`<p class="cr-hint" role="status">${t('chatWidgets.loading')}</p>`
        : html`<div class="cr-row"><cr-bar-button data-android-embed-retry @click=${() => void load()}>${t('androidUsb.retry')}</cr-bar-button></div>`}
    </section>`, root);
  }

  void load();
  return () => { state.alive = false; render(nothing, root); };
}
