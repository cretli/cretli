/**
 * Pure state handling for chat widget instances, kept DOM-free so it can be unit tested in node.
 * @param {string | undefined} state instance state: live | done | expired
 * @returns {{ state: 'live' | 'done' | 'expired', interactive: boolean, labelKey: string }}
 */
export function resolveWidgetState(state) {
  if (state === 'done') return { state: 'done', interactive: false, labelKey: 'chatWidgets.stateDone' };
  if (state === 'expired') return { state: 'expired', interactive: false, labelKey: 'chatWidgets.stateExpired' };
  return { state: 'live', interactive: true, labelKey: '' };
}
