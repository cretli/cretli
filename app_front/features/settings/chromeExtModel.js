/** State and REST actions of the Cretli Chrome extension panel (no DOM, testable with a fake fetch). */
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

export const BASE = '/api/browser/chrome-ext';

/** Mutable panel state; `onChange` repaints after every transition. */
export const state = {
  /** @type {any} */ status: null,
  /** @type {any} */ pairing: null,
  /** @type {any[]} */ audit: [],
  domainDraft: '',
  /** @type {string[]} */ projectOrigins: [],
  sharingEnabled: false,
  /** @type {any} */ localInstall: null,
  installDirDraft: '',
  busy: false,
  message: '',
  messageTone: '',
  /** @type {() => void} */ onChange: () => {},
  /** @type {typeof cretliApiFetch} */ fetchImpl: (...args) => cretliApiFetch(...args),
};

/**
 * @param {string} path
 * @param {RequestInit} [init]
 * @param {unknown} [body]
 */
async function request(path, init = {}, body) {
  const response = await state.fetchImpl(`${BASE}${path}`, {
    ...init,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.code === 'human-required' ? t('settings.chromeExtHumanRequired') : (data?.error || t('settings.chromeExtError')));
  }
  return data;
}

export function fmtDate(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export function statusKey(s) {
  // The kill switch revokes the install, so a killed state is reported with paired:false; check it first.
  if (s?.killed) return 'settings.chromeExtStatusKilled';
  if (!s?.paired) return 'settings.chromeExtStatusUnpaired';
  if (s.stopped) return 'settings.chromeExtStatusStopped';
  return s.connected ? 'settings.chromeExtStatusConnected' : 'settings.chromeExtStatusDisconnected';
}

/**
 * Computes the local and remote WebSocket URLs to paste into the Chrome
 * extension Options page. Uses the server-reported loopback listener port when
 * running over HTTPS, or the main HTTP port when running without TLS.
 *
 * @param {any} status
 * @param {{ protocol?: string, host?: string, port?: string } | null} [loc]
 * @returns {{ localUrl: string | null, remoteUrl: string }}
 */
export function extensionUrls(status, loc = globalThis.location) {
  const protocol = String(loc?.protocol || 'https:');
  const host = String(loc?.host || 'localhost:3011');
  const port = String(loc?.port || '');
  const loopbackPort = Number.isInteger(status?.loopbackWsPort) && status.loopbackWsPort > 0
    ? status.loopbackWsPort
    : null;
  let localUrl = null;
  if (loopbackPort) {
    localUrl = `ws://localhost:${loopbackPort}/ws-chrome-ext`;
  } else if (protocol === 'http:') {
    localUrl = `ws://localhost${port ? `:${port}` : ''}/ws-chrome-ext`;
  }
  const remoteUrl = `wss://${host}/ws-chrome-ext`;
  return { localUrl, remoteUrl };
}


/**
 * Runs one request, repaints and reports a failure inline.
 * @param {() => Promise<void>} action
 */
export async function run(action) {
  state.busy = true; state.message = ''; state.messageTone = ''; state.onChange();
  try { await action(); }
  catch (err) { state.message = err?.message || t('settings.chromeExtError'); state.messageTone = 'error'; }
  finally { state.busy = false; state.onChange(); }
}

const adopt = (data) => { state.status = { ...state.status, ...data }; };

export async function refreshChromeExtSettings() {
  await run(async () => {
    adopt(await request('/status'));
    state.audit = (await request('/audit?limit=50')).entries || [];
    adoptLocalInstall(await request('/local-install'));
  });
}
export const pair = () => run(async () => {
  const pairing = await request('/pairing', { method: 'POST' }, {});
  state.pairing = pairing;
  const timer = setTimeout(() => {
    if (state.pairing !== pairing) return;
    state.pairing = null;
    state.onChange();
  }, pairing.ttlMs || 120000);
  /** @type {any} */ (timer).unref?.();
});
export const unpair = () => run(async () => {
  adopt(await request('/install', { method: 'DELETE' }));
  state.pairing = null;
});
export const setDiagnostics = (enabled) => run(async () => { adopt(await request('/diagnostics', { method: 'PUT' }, { enabled })); state.audit = (await request('/audit?limit=50')).entries || []; });
export const setKilled = (killed) => run(async () => { adopt(await request('/kill', { method: 'PUT' }, { killed })); });
export async function addDomain(domain) {
  const value = String(domain || '').trim();
  if (!value) return;
  await run(async () => {
    await request('/domains', { method: 'POST' }, { domain: value });
    state.domainDraft = '';
    adopt(await request('/status'));
  });
}
export const setInteract = (domain, interact) => run(async () => {
  await request('/domains/interact', { method: 'PUT' }, { domain, interact });
  adopt(await request('/status'));
});
export const removeDomain = (domain) => run(async () => {
  await request(`/domains?domain=${encodeURIComponent(domain)}`, { method: 'DELETE' });
  adopt(await request('/status'));
});

/** @param {any} data */
function adoptLocalInstall(data) {
  state.localInstall = data || null;
  state.installDirDraft = String(data?.installDir || '');
}

/** Message after a sync attempt; empty when nothing to report. @param {any} sync */
export function localInstallSyncMessage(sync) {
  if (!sync) return '';
  if (sync.ok) return t('settings.chromeExtInstallSynced', { version: sync.version || '' });
  return t('settings.chromeExtInstallSyncFailed', { code: sync.code || 'error' });
}

export const saveInstallDir = () => run(async () => {
  const data = await request('/local-install', { method: 'PUT' }, { dir: state.installDirDraft });
  adoptLocalInstall(data);
  state.message = localInstallSyncMessage(data.sync);
  state.messageTone = data.sync && !data.sync.ok ? 'error' : '';
});
export const syncInstallDir = () => run(async () => {
  const data = await request('/local-install/sync', { method: 'POST' }, {});
  adoptLocalInstall(data);
  state.message = localInstallSyncMessage(data.sync);
  state.messageTone = data.sync && !data.sync.ok ? 'error' : '';
});

/** Unknown/disconnected permission reports must not be presented as a denial. */
export function permissionKey(s) {
  const granted = s?.connected ? s?.extensionStatus?.webRequest : null;
  return granted === true ? 'settings.chromeExtPermissionGranted'
    : granted === false ? 'settings.chromeExtPermissionDenied' : 'settings.chromeExtUnknown';
}

export function updateKey(s) {
  const update = s?.connected ? s?.extensionStatus?.update : null;
  if (!update) return 'settings.chromeExtUpdateUnknown';
  if (update.failed) return 'settings.chromeExtUpdateFailed';
  if (!update.latestVersion) return 'settings.chromeExtUpdateUnknown';
  if (!update.available) return 'settings.chromeExtUpdateCurrent';
  return update.localInstall ? 'settings.chromeExtUpdateReload' : 'settings.chromeExtUpdateAvailable';
}

export const approveChromeQr = ticket => run(async () => {
  try {
    await request('/pairing/approve', { method: 'POST' }, { ticket });
  } catch (error) {
    if (error.message === 'invalid-qr') throw new Error(t('settings.chromeQrInvalid'));
    throw error;
  }
  state.pairing = null;
  state.message = t('settings.chromeQrApproved');
});
