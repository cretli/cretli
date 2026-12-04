import { t } from '../i18n/index.js';
import '../components/ui/cr-dialog.js';
import '../components/ui/cr-bar-button.js';

/** Returns a confirmed target only; closing, Escape and backdrop all cancel. */
export function chooseMobileShare(payload, chats, origin, registerCancel) {
  return new Promise((resolve) => {
    const dialog = /** @type {import('../components/ui/cr-dialog.js').CrDialog} */ (document.createElement('cr-dialog'));
    dialog.heading = t('mobile.shareTitle');
    const body = document.createElement('div');
    body.className = 'cr-form';
    body.style.cssText = 'display:grid;gap:var(--cr-space-3);color:var(--cr-text)';
    const server = document.createElement('p');
    server.textContent = `${t('mobile.server')}: ${origin}`;
    const preview = document.createElement('p');
    preview.textContent = [payload.text, ...payload.files.map((file) => file.name)].filter(Boolean).join('\n');
    preview.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:12rem;overflow:auto';
    const label = document.createElement('label');
    label.textContent = t('mobile.shareChat');
    const select = document.createElement('select');
    select.setAttribute('aria-label', t('mobile.shareChat'));
    select.append(new Option(t('mobile.shareChooseChat'), ''));
    for (const chat of chats) select.append(new Option(chat.title || chat.id, chat.id));
    label.append(select);
    const hint = document.createElement('p');
    hint.textContent = t('mobile.shareConfirmHint');
    const confirm = /** @type {import('../components/ui/cr-bar-button.js').CrBarButton} */ (document.createElement('cr-bar-button'));
    confirm.slot = 'actions'; confirm.textContent = t('mobile.shareConfirm'); confirm.disabled = true;
    select.addEventListener('change', () => { confirm.disabled = !select.value; });
    const cancel = /** @type {import('../components/ui/cr-bar-button.js').CrBarButton} */ (document.createElement('cr-bar-button'));
    cancel.slot = 'actions'; cancel.textContent = t('mobile.shareCancel');
    let done = false;
    const finish = (value) => { if (done) return; done = true; dialog.remove(); resolve(value); };
    cancel.addEventListener('click', () => finish(null));
    confirm.addEventListener('click', () => { if (select.value) finish({ origin, chatId: select.value }); });
    dialog.addEventListener('cr-dialog-close', () => finish(null));
    body.append(server, preview, label, hint); dialog.append(body, cancel, confirm);
    document.body.append(dialog); dialog.show();
    registerCancel(() => finish(null));
  });
}
