import { strings } from './generated/strings.js';

const lang = navigator.language.toLowerCase().startsWith('pl') ? 'pl' : 'en';
const t = (key) => strings[lang][key] || strings.en[key];
document.documentElement.lang = lang;
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
const plugin = window.Capacitor?.Plugins?.CretliBootstrap;
const server = document.querySelector('#server');
const status = document.querySelector('#status');
let current = {};
function render(state) {
  current = state;
  server.value = state.server || '';
  const key = Object.hasOwn(strings.en, state.status) ? state.status : 'nativeError';
  status.textContent = state.status ? t(key) : '';
  status.dataset.error = String(Boolean(state.status && state.status !== 'connecting'));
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
window.addEventListener('cretli-mobile-state', (event) => render(event.detail));
void run('getState');
