/**
 * "Pair new phone" from a `settings` chat widget (section `connection-companion`): the same one-time
 * login QR as Settings > Companion. Mounting mints nothing: the code signs a phone in to the owner's
 * account, so it is requested by the human's click (owner-only route), drawn only in the dialog and
 * wiped when the dialog closes. It never reaches the widget props, the chat or the agent.
 */
import { html, nothing, render } from 'lit';
import '../../components/ui/index.js';
import { t } from '../../i18n/index.js';
import { BodyDialogHost } from '../chat/widgets/bodyDialogHost.js';
import { closeDevicePairDialog, devicePairDialogState, openDevicePairDialog, renderDevicePairDialog } from './devicePairDialog.js';

/**
 * Mount the card into `root`; returns the unmount function.
 *
 * @param {HTMLElement} root
 * @returns {() => void}
 */
export function mountDevicePairEmbed(root) {
  // Inside the card the dialog would open off screen in the chat history.
  const dialogs = new BodyDialogHost();
  const paintDialog = () => dialogs.paint(devicePairDialogState.open ? renderDevicePairDialog() : nothing);
  const open = () => { void openDevicePairDialog({ onChange: paintDialog }); };

  const draw = () => render(html`<section class="cr-form" data-device-pair-embed>
    <p class="cr-hint">${t('settings.devicePairIntro')}</p>
    <div class="cr-row"><cr-bar-button variant="primary" data-device-pair-embed-open @click=${open}>${t('settings.devicePairButton')}</cr-bar-button></div>
  </section>`, root);

  draw();
  window.addEventListener('cr-lang-changed', draw);
  return () => {
    window.removeEventListener('cr-lang-changed', draw);
    // The dialog state is shared with the Settings page: close only a dialog this card opened.
    if (devicePairDialogState.open && devicePairDialogState.onChange === paintDialog) closeDevicePairDialog();
    dialogs.paint(nothing);
    render(nothing, root);
  };
}
