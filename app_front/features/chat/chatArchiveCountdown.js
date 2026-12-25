/**
 * Archive countdown above the composer: the chat is archived when the bar runs
 * out or the user picks "archive now", unless they cancel first. It replaces both the confirm dialog and
 * the undo toast for archive actions started inside the open chat.
 */

import '../../components/ui/cr-countdown-bar.js';

export const ARCHIVE_COUNTDOWN_MS = 5000;

/**
 * @param {{
 *   pane: HTMLElement & { _sendBar?: any },
 *   title: string,
 *   subchats: number,
 *   t: (key: string, params?: Record<string, any>) => string,
 *   durationMs?: number,
 * }} input
 * @returns {Promise<boolean>} true to archive (time ran out or "now"), false when cancelled or already counting
 */
export function runChatArchiveCountdown({ pane, title, subchats, t, durationMs = ARCHIVE_COUNTDOWN_MS }) {
  if (pane.querySelector(':scope > .chat-archive-countdown')) return Promise.resolve(false);
  return new Promise((resolve) => {
    const host = document.createElement('div');
    host.className = 'chat-archive-countdown';
    const bar = document.createElement('cr-countdown-bar');
    bar.setAttribute('duration-ms', String(durationMs));
    bar.setAttribute('seconds-template', t('chat.archiveCountdown'));
    bar.setAttribute('action-label', t('chat.cancel'));
    bar.setAttribute('secondary-label', t('chatWidgets.archive.archiveNow'));
    // The whole fork subtree is archived, so the bar names the subchats that go with it.
    /** @type {any} */ (bar).summary = subchats > 0 ? t('chat.archiveCountdownFamily', { title, subchats }) : title;
    host.append(bar);

    const settle = (/** @type {boolean} */ archive) => {
      clearTimeout(timer);
      pane.removeEventListener('input', onInput);
      host.remove();
      resolve(archive);
    };
    // Typing a message means the chat is still needed.
    const onInput = (/** @type {Event} */ event) => {
      if (event.target instanceof Element && event.target.classList.contains('send-keys-input')) settle(false);
    };
    const timer = setTimeout(() => settle(true), durationMs);
    bar.addEventListener('cr-action', () => settle(false));
    bar.addEventListener('cr-secondary-action', () => settle(true));
    pane.addEventListener('input', onInput);

    const sendBarRoot = pane._sendBar?.root;
    pane.insertBefore(host, sendBarRoot?.parentNode === pane ? sendBarRoot : null);
  });
}
