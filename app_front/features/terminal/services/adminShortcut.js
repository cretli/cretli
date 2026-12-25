import { ADMIN_ORIGIN } from '../../../lib/adminOrigin.js';
import { t } from '../../../i18n/index.js';

const streams = new WeakMap();

// Treat terminal output as untrusted. Never navigate automatically or forward a supplied URL.
export function adminShortcut(terminal, chunk) {
  const state = streams.get(terminal) || { tail: '' };
  if (typeof chunk !== 'string') {
    state.clear?.();
    streams.delete(terminal);
    return;
  }
  streams.set(terminal, state);
  const text = state.tail + chunk;
  state.tail = text.slice(-110);
  const prefix = ADMIN_ORIGIN + '/#';
  const start = text.lastIndexOf(prefix);
  if (start < 0 || !terminal.pane) return;
  const token = text.slice(start + prefix.length).match(/^([a-f0-9]{64})(?![a-zA-Z0-9])/u)?.[1];
  if (!token || token === state.token) return;
  state.tail = '';
  state.clear?.();
  state.token = token;
  const row = document.createElement('div');
  row.className = 'terminal-admin-request';
  const button = document.createElement('cr-bar-button');
  button.setAttribute('variant', 'primary');
  button.textContent = t('settings.adminTerminal');
  const countdown = document.createElement('span');
  countdown.className = 'cr-hint';
  const dismiss = document.createElement('cr-icon-button');
  dismiss.title = t('terminal.hideShortcut');
  dismiss.setAttribute('aria-label', dismiss.title);
  dismiss.textContent = '×';
  const until = Date.now() + 120000;
  button.addEventListener('click', () => {
    if (Date.now() >= until) return clear();
    window.open(prefix + token, '_blank', 'noopener,noreferrer');
  });
  dismiss.addEventListener('click', clear);
  row.append(button, countdown, dismiss);
  terminal.pane.prepend(row);
  terminal.adminPending = true;
  terminal.onStatus?.();
  terminal.refit?.();
  const timer = setInterval(tick, 1000);
  state.clear = clear;
  tick();
  function tick() {
    const seconds = Math.ceil((until - Date.now()) / 1000);
    if (seconds <= 0) return clear();
    countdown.textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  }
  function clear() {
    clearInterval(timer);
    row.remove();
    terminal.adminPending = false;
    terminal.onStatus?.();
    terminal.refit?.();
    delete state.clear;
    delete state.token;
  }
}
