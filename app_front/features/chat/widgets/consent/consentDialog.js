/** Answer a consent card without scrolling to it: the same live card in a dialog with its buttons always in view. */
import { t } from '../../../../i18n/index.js';
import '../../../../components/ui/cr-dialog.js';
import './cr-consent-widget.js';
import { canOpenConsentDialog, consentTitleKey } from './consentWidgetModel.js';
import { readWidgetInstance } from '../widgetRead.js';
import { onWidgetResync } from '../widgetResync.js';

/** @type {Map<string, HTMLElement>} open dialogs by widget id */
const open = new Map();

/**
 * The dialog owns its card, so a repaint of the chat history cannot close it. It closes when the
 * consent is settled here, on another device or by its timeout.
 *
 * @param {{ chatId: string, widgetId: string, item?: Record<string, any> | null }} options
 * @returns {Promise<boolean>} false when this card cannot be answered in a dialog
 */
export async function openConsentDialog({ chatId, widgetId, item = null }) {
  if (open.has(widgetId)) return true;
  const read = () => readWidgetInstance(`widget:${chatId}:${widgetId}`, widgetId, chatId, true);
  if (!item) {
    try { item = await read(); } catch { return false; }
  }
  if (!canOpenConsentDialog(item)) return false;
  if (open.has(widgetId)) return true;

  const dialog = /** @type {any} */ (document.createElement('cr-dialog'));
  dialog.className = 'consent-dialog';
  dialog.size = 'form';
  dialog.setAttribute('size', 'form');
  dialog.heading = t(consentTitleKey(item));
  dialog.closable = true;
  dialog.closeLabel = t('decisions.close');
  const card = /** @type {any} */ (document.createElement('cr-consent-widget'));
  card.dialog = true;
  card.item = item;
  dialog.append(card);
  open.set(widgetId, dialog);

  let seq = 0;
  const refresh = async () => {
    const current = ++seq;
    let next;
    try { next = await read(); } catch { return; }
    if (current !== seq || !open.has(widgetId)) return;
    // Settled, or it moved on to a step that belongs to the card in the chat.
    if (canOpenConsentDialog(next)) card.item = next;
    else dialog.hide();
  };
  const onChanged = (event) => {
    if (event.detail?.chatId === chatId && event.detail.widgetId === widgetId) void refresh();
  };
  window.addEventListener('cr-chat-widget-changed', onChanged);
  const stopResync = onWidgetResync(() => { void refresh(); });
  dialog.addEventListener('cr-lock-open-chat', () => dialog.hide());
  dialog.addEventListener('cr-dialog-close', (event) => {
    if (event.target !== dialog) return;
    open.delete(widgetId);
    window.removeEventListener('cr-chat-widget-changed', onChanged);
    stopResync();
    dialog.remove();
  });
  document.body.append(dialog);
  dialog.show();
  return true;
}
