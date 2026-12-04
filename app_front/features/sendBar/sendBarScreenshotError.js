/** Send bar: the modal that explains a failed screenshot or page capture. */
import { t } from '../../i18n/index.js';

/** @type {{ open: () => void, close: () => void } | null} */
let screenshotErrorModalApi = null;
/** @type {HTMLElement | null} */
let screenshotErrorTextEl = null;

function ensureScreenshotErrorModal() {
  if (typeof document === 'undefined') return null;
  if (screenshotErrorModalApi) return screenshotErrorModalApi;

  const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
  dialog.className = 'sendbar-error-modal';
  dialog.heading = t('sendBar.screenshotError');
  dialog.closable = true;
  dialog.closeLabel = t('common.close');
  const text = document.createElement('p');
  text.className = 'settings-hint sendbar-error-text';
  const actions = document.createElement('div');
  actions.slot = 'actions';
  actions.className = 'chat-settings-actions';
  const closeBtn = /** @type {any} */ (document.createElement('cr-bar-button'));
  closeBtn.setAttribute('variant', 'primary');
  closeBtn.className = 'sendbar-error-close-btn';
  closeBtn.textContent = 'OK';
  actions.append(closeBtn);
  dialog.append(text, actions);
  document.body.appendChild(dialog);
  screenshotErrorTextEl = text;
  screenshotErrorModalApi = {
    open: () => dialog.show(),
    close: () => dialog.hide(),
  };
  closeBtn.addEventListener('click', (/** @type {Event} */ e) => {
    e.preventDefault();
    screenshotErrorModalApi?.close();
  });
  return screenshotErrorModalApi;
}

export function showScreenshotError(errorPayload) {
  const modalMessage = formatScreenshotError(errorPayload);
  if (!modalMessage) return;
  const modalApi = ensureScreenshotErrorModal();
  if (!modalApi || !screenshotErrorTextEl) return;
  screenshotErrorTextEl.textContent = modalMessage;
  modalApi.open();
}

export function formatScreenshotError(errorPayload) {
  const errorText =
    typeof errorPayload === 'string'
      ? errorPayload
      : String(errorPayload?.error || '').trim();
  if (!errorText) return '';
  const debug = errorPayload && typeof errorPayload === 'object' ? errorPayload.debug : null;
  const prefix = t('sendBar.screenshotPrefix');
  if (!debug || typeof debug !== 'object') return prefix + errorText;

  const lines = [prefix + errorText, '', t('sendBar.diagnostics')];
  const orderedKeys = [
    'reason',
    'errorName',
    'errorMessage',
    'isSecureContext',
    'protocol',
    'origin',
    'host',
    'hasMediaDevices',
    'hasGetDisplayMedia',
    'documentHasFocus',
    'visibilityState',
  ];
  for (const key of orderedKeys) {
    if (!(key in debug)) continue;
    lines.push('- ' + key + ': ' + String(debug[key]));
  }
  return lines.join('\n');
}
