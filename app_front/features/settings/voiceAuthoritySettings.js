/**
 * Settings → Voice → Voice authority (also exposed under MCP operator → Internal operator grants)
 * (ADR docs/operator-internal-decision.md §10, owner amendment 2026-11-11).
 *
 * Opt-in, off by default and revocable. The voice passphrase is derived here with
 * PBKDF2 (`lib/voice/voice-decision-policy.js`); only the salted hash goes to the
 * human-only `/api/voice/authority` route, never the passphrase itself. The server
 * audits every change and every voice resolution attempt.
 */

import { t, getCurrentLang } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { deriveVoicePassphrase, VOICE_PASSPHRASE_MIN_CHARS } from '../../../lib/voice/voice-decision-policy.js';

export const VOICE_AUTHORITY_URL = '/api/voice/authority';

const state = { data: null, busy: false };

async function api(options = {}) {
  const headers = { Accept: 'application/json', 'Accept-Language': getCurrentLang() };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await cretliApiFetch(VOICE_AUTHORITY_URL, { method: options.method || 'GET', headers, credentials: 'include', body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'class') node.className = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child != null) node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  return node;
}

/** @param {HTMLElement} container @param {string} message @param {string} tone */
function setStatus(container, message, tone) {
  const node = container.querySelector('[data-voice-authority-status]');
  if (!node) return;
  node.textContent = message;
  node.setAttribute('data-tone', tone);
}

/** @param {HTMLElement} container */
function render(container) {
  const data = state.data;
  if (!data) {
    container.replaceChildren(el('p', { class: 'cr-hint' }, [t('settings.voiceAuthority.loading')]));
    return;
  }
  const disabled = state.busy ? { disabled: '' } : {};
  container.replaceChildren(
    el('h3', { class: 'cr-section-title' }, [t('settings.voiceAuthority.title')]),
    el('div', { class: 'cr-card cr-settings-card cr-form' }, [
      el('cr-checkbox', {
        'data-voice-authority-toggle': '1',
        ...(data.enabled ? { checked: '' } : {}),
        ...(data.passphraseSet ? disabled : { disabled: '' }),
      }, [t('settings.voiceAuthority.enable')]),
      el('p', { class: 'cr-hint' }, [t('settings.voiceAuthority.hint')]),
      el('p', { class: 'cr-hint' }, [t('settings.voiceAuthority.touchOnly')]),
      el('div', { class: 'cr-field' }, [
        el('span', { class: 'cr-field-label' }, [data.passphraseSet ? t('settings.voiceAuthority.passphraseChange') : t('settings.voiceAuthority.passphraseSet')]),
        el('div', { class: 'cr-row' }, [
          el('cr-bar-input', { type: 'password', autocomplete: 'off', 'data-voice-authority-passphrase': '1', ...disabled }),
          el('cr-bar-button', { variant: 'primary', 'data-voice-authority-save': '1', ...disabled }, [t('settings.voiceAuthority.save')]),
        ]),
        el('span', { class: 'cr-hint' }, [t('settings.voiceAuthority.passphraseHint', { min: VOICE_PASSPHRASE_MIN_CHARS })]),
      ]),
      data.passphraseSet
        ? el('div', { class: 'cr-row' }, [el('cr-bar-button', { variant: 'danger', 'data-voice-authority-clear': '1', ...disabled }, [t('settings.voiceAuthority.clear')])])
        : null,
      el('p', { class: 'cr-status', 'data-voice-authority-status': '1', 'aria-live': 'polite' }),
    ]),
  );
}

/** @param {HTMLElement} container */
async function load(container) {
  const result = await api();
  if (!result.json?.ok) {
    container.replaceChildren(el('p', { class: 'cr-status', 'data-tone': 'error' }, [t('settings.voiceAuthority.loadFailed')]));
    return;
  }
  state.data = { enabled: result.json.enabled === true, passphraseSet: result.json.passphraseSet === true };
  render(container);
}

/**
 * @param {HTMLElement} container
 * @param {Record<string, unknown>} body
 */
async function save(container, body) {
  if (state.busy) return;
  state.busy = true;
  const result = await api({ method: 'POST', body });
  state.busy = false;
  await load(container);
  if (!result.json?.ok) {
    const key = result.json?.error === 'passphrase_required' ? 'settings.voiceAuthority.needPassphrase' : 'settings.voiceAuthority.saveFailed';
    setStatus(container, t(key), 'error');
    return;
  }
  setStatus(container, t('settings.voiceAuthority.saved'), 'success');
}

/**
 * Renders the block into `container` and wires its events once.
 *
 * @param {HTMLElement} container
 */
export function mountVoiceAuthority(container) {
  if (container.dataset.voiceAuthorityBound !== '1') {
    container.dataset.voiceAuthorityBound = '1';
    container.addEventListener('cr-change', (event) => {
      const target = event.target instanceof Element ? event.target.closest('[data-voice-authority-toggle]') : null;
      if (!target) return;
      void save(container, { enabled: /** @type {any} */ (event).detail?.checked === true });
    });
    container.addEventListener('click', async (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-voice-authority-clear]')) {
        void save(container, { passphrase: null });
        return;
      }
      if (!target?.closest('[data-voice-authority-save]')) return;
      const input = /** @type {any} */ (container.querySelector('[data-voice-authority-passphrase]'));
      const value = String(input?.value || '');
      let record;
      try {
        record = await deriveVoicePassphrase(value);
      } catch {
        setStatus(container, t('settings.voiceAuthority.passphraseTooShort', { min: VOICE_PASSPHRASE_MIN_CHARS }), 'error');
        return;
      }
      if (input) input.value = '';
      void save(container, { passphrase: record });
    });
  }
  render(container);
  void load(container);
}
