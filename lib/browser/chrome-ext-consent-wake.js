/**
 * Resumes the chat that asked for a Chrome extension consent once the human answered its card,
 * so the agent retries without a follow-up message.
 */

/**
 * @param {{ chatId: string, consentId: string, approved: boolean, subject: string }} input
 */
export function wakeChatAfterChromeExtConsent({ chatId, consentId, approved, subject }) {
  const prompt = approved
    ? `The user approved ${subject} in the chat card. Retry the Chrome extension call now.`
    : `The user denied ${subject} in the chat card. Do not retry it; say what remains undone.`;
  const displayText = approved ? '✅' : '⛔';
  // Loaded on demand: the chat run service must not load with the consent registries.
  void import('../decisions/decision-chat-wake.js')
    .then(({ wakeChatWithHumanAnswer }) => wakeChatWithHumanAnswer({
      chatId, requestId: `chrome-ext-consent:${consentId}`, prompt, displayText: `${displayText} ${subject}`,
    }))
    .catch((error) => console.warn('[cretli] chrome ext consent wake failed', error?.message || String(error)));
}
