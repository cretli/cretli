import { strings } from './generated/strings.js';

const lang = navigator.language.toLowerCase().startsWith('pl') ? 'pl' : 'en';
const t = (key) => strings[lang][key] || strings.en[key];
document.documentElement.lang = lang;
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
for (const node of document.querySelectorAll('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder);
const plugin = window.Capacitor?.Plugins?.CretliBootstrap;
const server = document.querySelector('#server');
const status = document.querySelector('#status');
let current = {};
function render(state) {
  current = state;
  server.value = state.server || '';
  const key = Object.hasOwn(strings.en, state.status) ? state.status : 'nativeError';
  // MediaStore may rename the saved certificate, so the instruction names the real file.
  const file = state.status === 'pairInstall' && state.pairFile ? ` ${t('pairFile').replace('{file}', () => state.pairFile)}` : '';
  status.textContent = state.status ? t(key) + file : '';
  const progress = ['connecting', 'pairDownloading', 'pairInstall', 'pairVerifying', 'pairSigningIn'];
  status.dataset.error = String(Boolean(state.status && !progress.includes(state.status)));
  const pairing = Boolean(state.pair);
  document.querySelector('#pair-continue').hidden = state.pair !== 'install';
  document.querySelector('#pair-cancel').hidden = !pairing || state.pair === 'verify';
  document.querySelector('#pair-scan').disabled = pairing;
  document.querySelector('#pair-paste').disabled = pairing;
  document.querySelector('#retry').hidden = !state.server || state.status === 'connecting';
  document.querySelector('#configure').hidden = !state.status;
  document.querySelector('#back').hidden = !state.canReturn;
  document.querySelector('button[type="submit"]').disabled = state.status === 'connecting';
}
async function run(action, args) {
  try { render(await plugin[action](args)); }
  catch { status.textContent = t('nativeError'); status.dataset.error = 'true'; }
}
document.querySelector('form').addEventListener('submit', (event) => {
  event.preventDefault();
  void run('connect', { server: server.value });
});
document.querySelector('#retry').addEventListener('click', () => void run('retry'));
document.querySelector('#configure').addEventListener('click', () => {
  render({ ...current, status: '' });
  server.focus();
  server.select();
});
document.querySelector('#back').addEventListener('click', () => void run('returnToServer'));
document.querySelector('#pair-scan').addEventListener('click', () => void run('pairScan'));
document.querySelector('#pair-paste').addEventListener('click', () => {
  const form = document.querySelector('#pair-form');
  form.hidden = !form.hidden;
  if (!form.hidden) document.querySelector('#pair-code').focus();
});
document.querySelector('#pair-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const field = document.querySelector('#pair-code');
  const payload = field.value;
  // The code is never kept in the page after it is handed to native code.
  field.value = '';
  document.querySelector('#pair-form').hidden = true;
  void run('pairSubmit', { payload });
});
document.querySelector('#pair-continue').addEventListener('click', () => void run('pairContinue'));
document.querySelector('#pair-cancel').addEventListener('click', () => void run('pairCancel'));
window.addEventListener('cretli-mobile-state', (event) => render(event.detail));
void run('getState');
