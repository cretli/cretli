import { html } from 'lit';
import { t } from '../../i18n/index.js';

/** @param {{ name: string, hint: string, busy: boolean, cancel: () => void, confirm: () => void }} options */
export function renderAndroidPermanentConfirm({ name, hint, busy, cancel, confirm }) {
  return html`<cr-dialog class="android-lab-permanent-confirm" open .heading=${t('androidLab.permanentConfirmTitle')} @cr-dialog-close=${cancel}>
    <div class="android-lab-consent-body" data-android-lab-permanent-confirm-dialog>
      <p>${t('androidLab.permanentConfirmText', { name })}</p>
      <p class="cr-status" data-tone="warning">${hint}</p>
    </div>
    <div slot="actions">
      <cr-bar-button @click=${cancel}>${t('androidLab.permanentCancel')}</cr-bar-button>
      <cr-bar-button data-android-lab-permanent-confirm variant="primary" ?disabled=${busy} @click=${confirm}>${t('androidLab.permanentConfirmAllow')}</cr-bar-button>
    </div>
  </cr-dialog>`;
}
