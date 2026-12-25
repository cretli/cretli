import { t } from '../../../i18n/index.js';

// Existing hosts upgrade in place when the first card loads the renderers.
export function ensureChatWidget(host) {
  if (typeof customElements === 'undefined' || customElements.get('cr-chat-widget')) return;
  void import('./cr-chat-widget.js').catch(() => {
    host.textContent = t('chatWidgets.unavailable');
  });
}

/**
 * History mounts oldest first. Start a cold read just before the card scrolls
 * into view so older messages cannot occupy all connections ahead of it.
 * @param {Element} host
 * @param {() => void} start
 */
export function whenWidgetNearViewport(host, start) {
  if (typeof IntersectionObserver !== 'function') {
    start();
    return () => {};
  }
  let active = true;
  const cancel = () => {
    active = false;
    observer.disconnect();
  };
  const observer = new IntersectionObserver((entries) => {
    if (!active || !entries.some((entry) => entry.isIntersecting)) return;
    cancel();
    start();
  }, { rootMargin: '400px 0px' });
  observer.observe(host);
  return cancel;
}
