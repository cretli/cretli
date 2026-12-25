/** Settings card for the Crejt AI phone app: pairing codes that allow only chats, and the Claude accounts of each phone. */
import { html, render, nothing } from 'lit';
import { live } from 'lit/directives/live.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/index.js';

/** Mutable card state; exported for tests with a fake fetch. */
export const assistantState = {
  /** @type {{ id: string, label: string }[]} */ accounts: [],
  /** @type {{ id: string, name: string, createdAt: string, accounts: string[] }[]} */ phones: [],
  /** Accounts for the next code. */ chosen: [''],
  /** @type {{ code: string, expiresAt: string } | null} */ pairing: null,
  busy: false,
  error: '',
  /** @type {typeof cretliApiFetch} */ fetchImpl: (...args) => cretliApiFetch(...args),
};

/** @param {string} url @param {RequestInit} [init] */
async function request(url, init) {
  const response = await assistantState.fetchImpl(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.code === 'owner-session-required' ? t('settings.companionOwnerRequired') : t('settings.companionError'));
  }
  return data;
}

/** @param {() => Promise<void>} action */
async function run(action) {
  assistantState.busy = true;
  assistantState.error = '';
  paint();
  try {
    await action();
  } catch (err) {
    assistantState.error = err?.message || t('settings.companionError');
  } finally {
    assistantState.busy = false;
    paint();
  }
}

/** Usable Claude accounts; an empty id is the login of this computer. @param {any} listing */
export function claudeAccounts(listing) {
  const rows = (listing?.profiles || []).filter((row) => row.harness === 'claude');
  const host = rows.find((row) => row.id === 'legacy:claude')?.loginEmail;
  const others = listing?.enabled ? rows.filter((row) => row.usable && !String(row.id).startsWith('legacy:')) : [];
  return [
    { id: '', label: [host, t('settings.assistantHostAccount')].filter(Boolean).join(' – ') },
    ...others.map((row) => ({ id: row.id, label: row.label || row.id })),
  ];
}

export function refreshAssistantSettings() {
  return run(async () => {
    const [listing, paired] = await Promise.all([request('/api/integration-profiles'), request('/api/companion/devices')]);
    assistantState.accounts = claudeAccounts(listing);
    assistantState.phones = (paired.devices || []).filter((device) => device.accounts && !device.revoked);
  });
}

/** @param {string} url @param {string} method @param {object} body */
const sendJson = (url, method, body) => request(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

function createCode() {
  return run(async () => {
    const data = await sendJson('/api/companion/pairing-codes', 'POST', { purpose: 'assistant', profileIds: assistantState.chosen });
    assistantState.pairing = { code: data.code, expiresAt: data.expiresAt };
  });
}

/** @param {string[]} ids @param {string} id @param {boolean} on @returns {string[]} in the order of the list, without removed accounts */
function toggled(ids, id, on) {
  return assistantState.accounts.map((account) => account.id).filter((known) => (known === id ? on : ids.includes(known)));
}

function chooseForCode(id, on) {
  assistantState.chosen = toggled(assistantState.chosen, id, on);
  // The shown code belongs to the accounts chosen before.
  assistantState.pairing = null;
  paint();
}

/** @param {{ id: string, accounts: string[] }} phone @param {string} id @param {boolean} on */
export function changePhoneAccounts(phone, id, on) {
  return run(async () => {
    const profileIds = toggled(phone.accounts, id, on);
    if (!profileIds.length) throw new Error(t('settings.assistantNoAccount'));
    const { device } = await sendJson(`/api/companion/devices/${encodeURIComponent(phone.id)}/accounts`, 'PUT', { profileIds });
    assistantState.phones = assistantState.phones.map((row) => (row.id === device.id ? device : row));
  });
}

/** @param {string} title @param {string[]} chosen @param {(id: string, on: boolean) => void} onToggle */
function accountList(title, chosen, onToggle) {
  return html`<div class="cr-check-group" role="group" aria-label=${title}>
    <span>${title}</span>
    ${assistantState.accounts.map((account) => html`<cr-checkbox .checked=${live(chosen.includes(account.id))} ?disabled=${assistantState.busy}
      @change=${(event) => onToggle(account.id, event.target.checked)}>${account.label}</cr-checkbox>`)}
  </div>`;
}

function paint() {
  document.querySelectorAll('.assistant-settings-root').forEach((root) => {
    if (!(root instanceof HTMLElement)) return;
    const { phones, pairing, busy, error, chosen } = assistantState;
    render(html`
    <div class="cr-card cr-settings-card cr-form">
      <div class="cr-card-head"><h3 class="cr-section-title">${t('settings.assistantTitle')}</h3></div>
      <p class="cr-hint">${t('settings.assistantHint')}</p>
      ${phones.map((phone) => accountList(
        t('settings.assistantPhone', { name: phone.name, at: new Date(phone.createdAt).toLocaleString() }),
        phone.accounts, (id, on) => changePhoneAccounts(phone, id, on),
      ))}
      ${accountList(t('settings.assistantAccounts'), chosen, chooseForCode)}
      <div class="cr-row">
        <cr-bar-button data-role="assistant-pair" variant="primary" ?disabled=${busy || !chosen.length} @click=${createCode}>${t('settings.assistantPair')}</cr-bar-button>
      </div>
      ${pairing ? html`
        <p class="cr-meta-text">${t('settings.assistantAddress')} <code>${globalThis.location?.origin || ''}</code></p>
        <p class="cr-meta-text" data-role="assistant-pairing"><code>${pairing.code}</code></p>
        <p class="cr-hint">${t('settings.assistantExpires', { at: new Date(pairing.expiresAt).toLocaleString() })}</p>` : nothing}
      <p class="cr-status" role="status" data-tone=${error ? 'error' : nothing}>${error}</p>
    </div>`, root);
  });
}
