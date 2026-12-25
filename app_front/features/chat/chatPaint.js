import { probeEnd, probeStart } from '../../lib/perfProbe.js';

// Two frame callbacks bracket a paint opportunity, not a guarantee of screen presentation.
export function afterChatFrame(host, token) {
  if (!token || typeof requestAnimationFrame !== 'function') return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (host.isConnected && !document.hidden && host.getClientRects().length) probeEnd(token);
  }));
}

export function watchFirstChatContent(container, token) {
  const stream = container.querySelector('.sdk-rich-stream');
  if (!stream || typeof MutationObserver !== 'function') return;
  const observer = new MutationObserver(() => {
    if (!stream.firstElementChild) return;
    stop();
    afterChatFrame(stream, token);
  });
  const timer = setTimeout(stop, 30000);
  function stop() {
    clearTimeout(timer);
    observer.disconnect();
  }
  observer.observe(stream, { childList: true });
}

export { probeStart };
