import { errorText } from '../browserErrors.js';

/** Close a Browser tab and release any Web preview lease bound to it. */
export function createCloseBrowserTab({ state, api, resetScrollInputCoalesce, releaseLease, reloadTabs, setStatus }) {
  return async function closeTab(tabId) {
    if (!state.sessionId || !tabId) return;
    const sessionId = state.sessionId;
    if (state.tabId === tabId) resetScrollInputCoalesce();
    try {
      await api(`/sessions/${encodeURIComponent(sessionId)}/tabs/${encodeURIComponent(tabId)}`, { method: 'DELETE' });
      await releaseLease(tabId, sessionId);
      if (state.sessionId === sessionId && state.tabId === tabId) state.tabId = '';
      await reloadTabs();
    } catch (err) {
      setStatus(errorText(err), 'error');
    }
  };
}
