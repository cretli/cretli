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
  return s.connected ? 'settings.chromeExtStatusConnected' : 'settings.chromeExtStatusDisconnected';
}


/**
 * Runs one request, repaints and reports a failure inline.
 * @param {() => Promise<void>} action
 */
async function run(action) {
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
  });
}
export const pair = () => run(async () => { state.pairing = await request('/pairing', { method: 'POST' }, {}); });
export const unpair = () => run(async () => {
  adopt(await request('/install', { method: 'DELETE' }));
  state.pairing = null;
});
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
export const removeDomain = (domain) => run(async () => {
  await request(`/domains?domain=${encodeURIComponent(domain)}`, { method: 'DELETE' });
  adopt(await request('/status'));
});
