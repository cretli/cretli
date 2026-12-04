import '../components/ui/cr-bar-button.js';
import '../components/ui/cr-bar-textarea.js';
import '../components/ui/cr-dialog.js';
import { t } from '../i18n/index.js';

/**
 * Promise-based replacements for window.alert / confirm / prompt built on
 * <cr-dialog>. Native dialogs show the page origin as their title (an IP on a
 * phone), ignore the theme and block the event loop, so app code uses these.
 */

const STYLE_ID = 'cr-dialogs-styles';

/** A modal needs a document with a body; headless callers (SSR, unit tests) do not have one. */
function hasDom() {
  return typeof document !== 'undefined' && Boolean(document.body)
    && typeof document.createElement === 'function';
}

/**
 * Without a DOM fall back to the native dialog when the host provides one.
 *
 * @param {'alert' | 'confirm' | 'prompt'} name
 * @returns {((...args: any[]) => any) | null}
 */
function nativeDialog(name) {
  const fn = typeof window !== 'undefined' ? /** @type {any} */ (window)[name] : null;
  return typeof fn === 'function' ? fn.bind(window) : null;
}

function ensureStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .cr-dialogs-message {
      margin: 0 0 var(--cr-space-3);
      color: var(--cr-text);
      font-size: 0.9rem;
      line-height: 1.45;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .cr-dialogs-field {
      display: block;
      margin: 0 0 var(--cr-space-3);
    }
    .cr-dialogs > [slot='actions'] {
      display: flex;
      justify-content: flex-end;
      gap: var(--cr-space-2);
    }
  `;
  document.head.appendChild(style);
}

/**
 * @param {string} label
 * @param {'primary' | 'danger' | 'secondary'} variant
 * @param {() => void} onClick
 */
function actionButton(label, variant, onClick) {
  const button = document.createElement('cr-bar-button');
  button.setAttribute('variant', variant);
  button.textContent = label;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

/**
 * @template T
 * @param {{
 *   heading?: string,
 *   message?: string,
 *   field?: HTMLElement | null,
 *   buttons: Array<{ label: string, variant: 'primary' | 'danger' | 'secondary', value: () => T }>,
 *   dismissValue: () => T,
 *   onEnter?: (() => T) | null,
 *   withoutDom: () => T,
 * }} spec
 * @returns {Promise<T>}
 */
function openDialog(spec) {
  if (!hasDom()) return Promise.resolve(spec.withoutDom());
  ensureStyles();
  return new Promise((resolve) => {
    const dialog = /** @type {HTMLElement & { heading: string, show: () => void, hide: () => void, open: boolean }} */ (
      document.createElement('cr-dialog')
    );
    dialog.className = 'cr-dialogs';
    dialog.heading = String(spec.heading || '');
    let settled = false;
    /** @param {() => T} pick */
    const finish = (pick) => {
      if (settled) return;
      settled = true;
      const value = pick();
      document.removeEventListener('keydown', onKeyDown, true);
      if (dialog.open) dialog.hide();
      dialog.remove();
      resolve(value);
    };
    /** @param {KeyboardEvent} event */
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(spec.dismissValue);
        return;
      }
      if (event.key === 'Enter' && spec.onEnter && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        finish(spec.onEnter);
      }
    };
    const body = document.createElement('div');
    if (spec.message) {
      const p = document.createElement('p');
      p.className = 'cr-dialogs-message';
      p.textContent = String(spec.message);
      body.appendChild(p);
    }
    if (spec.field) body.appendChild(spec.field);
    dialog.appendChild(body);
    const actions = document.createElement('div');
    actions.slot = 'actions';
    for (const btn of spec.buttons) {
      actions.appendChild(actionButton(btn.label, btn.variant, () => finish(btn.value)));
    }
    dialog.appendChild(actions);
    dialog.addEventListener('cr-dialog-close', () => finish(spec.dismissValue));
    document.addEventListener('keydown', onKeyDown, true);
    document.body.appendChild(dialog);
    dialog.show();
    const focusTarget = spec.field || actions.lastElementChild;
    window.setTimeout(() => /** @type {HTMLElement | null} */ (focusTarget)?.focus?.(), 0);
  });
}

/**
 * Show an informational or error message. Resolves when it is dismissed.
 *
 * @param {unknown} message
 * @param {{ heading?: string }} [opts]
 * @returns {Promise<void>}
 */
export function crAlert(message, opts = {}) {
  return openDialog({
    heading: opts.heading || '',
    message: String(message ?? ''),
    buttons: [{ label: t('common.ok'), variant: 'primary', value: () => undefined }],
    dismissValue: () => undefined,
    onEnter: () => undefined,
    withoutDom: () => { nativeDialog('alert')?.(String(message ?? '')); },
  });
}

/**
 * Ask for a yes/no decision. Resolves true only when the confirm button is used.
 *
 * @param {unknown} message
 * @param {{ heading?: string, confirmLabel?: string, cancelLabel?: string, danger?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
export function crConfirm(message, opts = {}) {
  return openDialog({
    heading: opts.heading || '',
    message: String(message ?? ''),
    buttons: [
      { label: opts.cancelLabel || t('common.cancel'), variant: 'secondary', value: () => false },
      {
        label: opts.confirmLabel || t('common.confirm'),
        variant: opts.danger ? 'danger' : 'primary',
        value: () => true,
      },
    ],
    dismissValue: () => false,
    withoutDom: () => Boolean(nativeDialog('confirm')?.(String(message ?? ''))),
  });
}

/**
 * Ask for a line of text. Resolves to the entered text (possibly empty), or
 * null when the dialog is cancelled, like window.prompt.
 *
 * @param {unknown} message
 * @param {{ heading?: string, defaultValue?: string, placeholder?: string, confirmLabel?: string }} [opts]
 * @returns {Promise<string | null>}
 */
export function crPrompt(message, opts = {}) {
  if (!hasDom()) {
    const native = nativeDialog('prompt');
    return Promise.resolve(native ? native(String(message ?? ''), String(opts.defaultValue || '')) ?? null : null);
  }
  const field = /** @type {HTMLElement & { value: string, rows: number, placeholder: string }} */ (
    document.createElement('cr-bar-textarea')
  );
  field.className = 'cr-dialogs-field';
  field.value = String(opts.defaultValue || '');
  field.rows = 3;
  field.placeholder = String(opts.placeholder || '');
  field.setAttribute('aria-label', String(message ?? ''));
  return openDialog({
    heading: opts.heading || '',
    message: String(message ?? ''),
    field,
    buttons: [
      { label: t('common.cancel'), variant: 'secondary', value: () => null },
      { label: opts.confirmLabel || t('common.ok'), variant: 'primary', value: () => String(field.value || '') },
    ],
    dismissValue: () => null,
    withoutDom: () => null,
  });
}
