import { t } from '../i18n/index.js';
import { navigateSpa } from '../app/appShell/spaNavigationBridge.js';
import { crAlert, crConfirm } from '../lib/crDialogs.js';
import { approveChromeQr, state } from '../features/settings/chromeExtModel.js';

let prompting = false;

// On cold start the initial route can still restore the last chat.
export async function openChromePairingSettings(win = window) {
  if (!(/** @type {any} */ (win)).__crAppBootReady) {
    await new Promise(resolve => win.addEventListener('cr-app-boot-ready', resolve, { once: true }));
  }
  await navigateSpa({ panel: 'settings', settingsTab: 'workspace-browser' }, { explicit: true });
  const doc = win.document;
  const selector = '#settings-panel.active[data-active-settings-tab="workspace-browser"]';
  const panel = doc.querySelector(selector);
  if (!panel) return false;
  if (panel.getAttribute('data-scope-filter') === 'global') {
    const all = doc.querySelector('#sidebar-settings-scope button[value="all"]');
    if (all instanceof HTMLElement) all.click();
  }
  await new Promise(resolve => win.requestAnimationFrame(resolve));
  const card = doc.querySelector(selector + ' .chrome-ext-settings-root');
  if (!card) return false;
  card.scrollIntoView({ block: 'start', behavior: 'instant' });
  return true;
}

export async function confirmChromePairing(ticket) {
  if (prompting || !/^[a-f0-9]{48}$/.test(ticket)) return;
  prompting = true;
  try {
    if (!await openChromePairingSettings()) return;
    const suffix = ticket.slice(-6).toUpperCase();
    if (!await crConfirm(t('settings.chromeQrConfirm', { suffix }), {
      heading: t('settings.chromeExtTitle'), confirmLabel: t('settings.chromeExtPair'),
    })) return;
    await approveChromeQr(ticket);
    await crAlert(state.message);
  } finally {
    prompting = false;
  }
}
