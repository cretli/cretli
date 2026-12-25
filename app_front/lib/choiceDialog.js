import { choiceListStyles } from './choiceList.styles.js';
import '../components/ui/cr-bar-button.js';
import '../components/ui/cr-checkbox.js';
import '../components/ui/cr-dialog.js';

const STYLE_ID = 'cr-choice-dialog-styles';

/**
 * @typedef {object} ChoiceOption
 * @property {string} value
 * @property {string} label
 * @property {string} [hint]
 * @property {'primary' | 'danger' | 'secondary'} [variant]
 */

/**
 * @typedef {object} ChoiceDialogParams
 * @property {string} heading
 * @property {string} [body]
 * @property {ChoiceOption[]} options
 * @property {string} [cancelLabel]
 * @property {string} [checkboxLabel]
 * @property {string} [checkboxHint]
 * @property {boolean} [checkboxChecked]
 */

/**
 * @typedef {object} ChoiceDialogResult
 * @property {string} value
 * @property {boolean} [checked]
 */

function ensureChoiceDialogStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .cr-choice-dialog-body {
      margin: 0 0 var(--cr-space-3);
      color: var(--cr-text-muted);
      font-size: 0.85rem;
      line-height: 1.4;
    }
    ${choiceListStyles.cssText}
    .cr-choice-dialog > [slot='actions'] {
      display: flex;
      justify-content: flex-end;
      gap: var(--cr-space-2);
    }
    .cr-choice-checkbox {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.2rem;
      margin: 0 0 var(--cr-space-3);
      padding: var(--cr-space-2) 0 0;
    }
    .cr-choice-checkbox-hint {
      margin: 0 0 0 calc(16px + var(--cr-space-2));
      color: var(--cr-text-muted);
      font-size: 0.78rem;
      line-height: 1.35;
    }
  `;
  document.head.appendChild(style);
}

function createChoiceItem(option, onPick) {
  const value = String(option?.value || '').trim();
  if (!value) return null;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'cr-choice-item';
  button.setAttribute('role', 'option');
  if (option.variant) button.dataset.variant = option.variant;
  const label = document.createElement('span');
  label.className = 'cr-choice-item-label';
  label.textContent = String(option.label || value);
  button.appendChild(label);
  if (option.hint) {
    const hint = document.createElement('span');
    hint.className = 'cr-choice-item-hint';
    hint.textContent = String(option.hint);
    button.appendChild(hint);
  }
  button.dataset.value = value;
  const pick = (event) => {
    event.preventDefault();
    event.stopPropagation();
    onPick(value);
  };
  button.addEventListener('pointerdown', pick);
  button.addEventListener('click', pick);
  return button;
}

/**
 * Show a modal with a clickable list of choices.
 * Resolves to the selected option value, or `{ value, checked }` when a
 * checkbox is shown. Cancel resolves to null.
 *
 * @param {ChoiceDialogParams} params
 * @returns {Promise<string | ChoiceDialogResult | null>}
 */
export function showChoiceDialog(params) {
  const heading = String(params?.heading || '');
  const body = String(params?.body || '');
  const options = Array.isArray(params?.options) ? params.options : [];
  const cancelLabel = String(params?.cancelLabel || '');
  const checkboxLabel = String(params?.checkboxLabel || '').trim();
  const checkboxHint = String(params?.checkboxHint || '').trim();
  const hasCheckbox = Boolean(checkboxLabel);
  return new Promise((resolve) => {
    ensureChoiceDialogStyles();
    let isSettled = false;
    const dialog = document.createElement('cr-dialog');
    dialog.className = 'cr-choice-dialog';
    dialog.heading = heading;
    const bodyWrap = document.createElement('div');
    if (body) {
      const bodyEl = document.createElement('p');
      bodyEl.className = 'cr-choice-dialog-body';
      bodyEl.textContent = body;
      bodyWrap.appendChild(bodyEl);
    }
    /** @type {HTMLElement & { checked?: boolean } | null} */
    let checkboxEl = null;
    if (hasCheckbox) {
      const checkboxWrap = document.createElement('div');
      checkboxWrap.className = 'cr-choice-checkbox';
      checkboxEl = document.createElement('cr-checkbox');
      checkboxEl.checked = params.checkboxChecked !== false;
      checkboxEl.ariaLabel = checkboxLabel;
      const checkboxText = document.createElement('span');
      checkboxText.textContent = checkboxLabel;
      checkboxEl.appendChild(checkboxText);
      checkboxWrap.appendChild(checkboxEl);
      if (checkboxHint) {
        const hint = document.createElement('p');
        hint.className = 'cr-choice-checkbox-hint';
        hint.textContent = checkboxHint;
        checkboxWrap.appendChild(hint);
      }
      bodyWrap.appendChild(checkboxWrap);
    }
    const list = document.createElement('div');
    list.className = 'cr-choice-list';
    list.setAttribute('role', 'listbox');
    const finish = (value) => {
      if (isSettled) return;
      isSettled = true;
      dialog.removeEventListener('cr-dialog-close', onClose);
      window.setTimeout(() => {
        if (dialog.open) dialog.hide();
        dialog.remove();
        resolve(value);
      }, 0);
    };
    const finishWithValue = (value) => {
      if (!hasCheckbox) {
        finish(value);
        return;
      }
      finish({
        value,
        checked: checkboxEl?.checked === true,
      });
    };
    const onClose = () => finish(null);
    for (const option of options) {
      const item = createChoiceItem(option, finishWithValue);
      if (item) list.appendChild(item);
    }
    bodyWrap.appendChild(list);
    dialog.setAttribute('no-backdrop-close', '');
    dialog.appendChild(bodyWrap);
    if (cancelLabel) {
      const actions = document.createElement('div');
      actions.slot = 'actions';
      const cancelBtn = document.createElement('cr-bar-button');
      cancelBtn.textContent = cancelLabel;
      cancelBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
      });
      actions.appendChild(cancelBtn);
      dialog.appendChild(actions);
    }
    dialog.addEventListener('cr-dialog-close', onClose);
    document.body.appendChild(dialog);
    dialog.show();
    list.querySelector('.cr-choice-item')?.focus();
  });
}
