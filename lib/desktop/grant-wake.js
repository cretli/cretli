/**
 * Continues the chat after the owner granted desktop access. Signing an unlock can take longer than one agent
 * turn, so an idle chat gets a new turn; a busy one gets a queued message that its next `desktop_*` call drops.
 */

import { resolveCommunicationLanguage } from '../communication-language.js';

const requestIdOf = (consentId) => `desktop-grant:${consentId}`;
/** Loaded on use: the chat run service must not load with the tool catalog. */
const loadWake = () => import('../decisions/decision-chat-wake.js');

/**
 * @param {string} chatId
 * @param {string} consentId
 * @param {{ load?: () => Promise<any>, log?: { warn?: (message: string) => void } }} [deps]
 */
export async function wakeChatAfterDesktopGrant(chatId, consentId, { load = loadWake, log = console } = {}) {
  try {
    const { wakeChatWithHumanAnswer } = await load();
    const result = await wakeChatWithHumanAnswer({
      chatId, requestId: requestIdOf(consentId), displayText: resolveCommunicationLanguage() === 'pl' ? 'Zezwolono na dostęp do ekranu' : 'Screen access allowed',
      prompt: 'The owner granted the desktop access you requested. Check desktop_status first. If the consent is active, '
        + 'take a fresh desktop_screenshot and continue the task. If it has ended, do not request access again on your own.',
    });
    if (!result?.ok) log.warn?.(`[desktop] chat not resumed after grant: ${result?.error || result?.delivery}`);
    return result;
  } catch (err) {
    log.warn?.(`[desktop] chat not resumed after grant: ${/** @type {any} */ (err)?.code || err}`);
    return { ok: false };
  }
}

/**
 * @param {string} chatId
 * @param {string} consentId
 * @param {{ load?: () => Promise<any> }} [deps]
 * @returns {Promise<boolean>} whether a queued wake-up was dropped
 */
export async function consumeDesktopGrantWake(chatId, consentId, { load = loadWake } = {}) {
  const { consumeQueuedHumanAnswer } = await load();
  return consumeQueuedHumanAnswer({ requestId: requestIdOf(consentId), chatId });
}
