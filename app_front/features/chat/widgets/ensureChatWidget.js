import { t } from '../../../i18n/index.js';

// Existing hosts upgrade in place when the first card loads the renderers.
export function ensureChatWidget(host) {
  if (typeof customElements === 'undefined' || customElements.get('cr-chat-widget')) return;
  void import('./cr-chat-widget.js').catch(() => {
    host.textContent = t('chatWidgets.unavailable');
  });
}
