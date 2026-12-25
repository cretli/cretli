/**
 * App toast about a decision whose card is not on the screen.
 *
 * @param {string} message
 * @param {string} [tone]
 * @param {{ durationMs?: number, actionLabel?: string, onAction?: () => void }} [options]
 */
export function showDecisionToast(message, tone = 'info', options = {}) {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(new CustomEvent('cretli:toast', {
    detail: { message, tone, durationMs: tone === 'error' ? 10_000 : 4000, ...options },
  }));
}
