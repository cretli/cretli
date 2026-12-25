/** Account preferences of the harness/model pickers, shared by all devices. Both are on unless the user turned them off. */
import { SIDEBAR_PREFS_APPLIED_EVENT, publishSidebarPref } from '../sidebar/sidebarPrefsSync.js';
import { readLocalStorageSafe, writeLocalStorageSafe } from '../chat/chatLocalStorage.js';

const SPLIT_KEY = 'cretli-picker-split-accounts';
const BALANCE_KEY = 'cretli-picker-balance-accounts';
const ACCOUNT_PREFS_CHANGE_EVENT = 'cretli-picker-accounts-change';

/** @param {string} storageKey @param {string} prefKey @param {boolean} enabled */
function store(storageKey, prefKey, enabled) {
  writeLocalStorageSafe(storageKey, enabled ? '1' : '0', prefKey);
  publishSidebarPref(prefKey);
  document.dispatchEvent(new CustomEvent(ACCOUNT_PREFS_CHANGE_EVENT));
}

/** List every account of a harness separately. */
export function isSplitAccountsEnabled() { return readLocalStorageSafe(SPLIT_KEY, '1') !== '0'; }

/** @param {boolean} enabled */
export function setSplitAccountsEnabled(enabled) { store(SPLIT_KEY, 'pickerSplitAccounts', enabled); }

/** Put the least used account first and preselect it for a new chat. */
export function isBalanceAccountsEnabled() { return readLocalStorageSafe(BALANCE_KEY, '1') !== '0'; }

/** @param {boolean} enabled */
export function setBalanceAccountsEnabled(enabled) { store(BALANCE_KEY, 'pickerBalanceAccounts', enabled); }

/** @param {() => void} listener called after a change here or on another device */
export function onAccountPrefsChange(listener) {
  document.addEventListener(ACCOUNT_PREFS_CHANGE_EVENT, () => listener());
  window.addEventListener(SIDEBAR_PREFS_APPLIED_EVENT, (event) => {
    const keys = /** @type {CustomEvent<{ keys?: string[] }>} */ (event).detail?.keys || [];
    if (keys.includes('pickerSplitAccounts') || keys.includes('pickerBalanceAccounts')) listener();
  });
}
