import { errorText } from '../browserErrors.js';

/** Return the created tab identity; a failed request never selects an old tab. */
export function createBrowserTab({ state, api, resetScrollInputCoalesce, reloadTabs, setStatus }) {
  return async () => {
    if (!state.sessionId) return '';
    const sessionId = state.sessionId;
    try {
      const data = await api(`/sessions/${encodeURIComponent(sessionId)}/tabs`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      const tabId = String(data?.tab?.browserTabId || '');
      if (!tabId || state.sessionId !== sessionId) return '';
      resetScrollInputCoalesce();
      state.tabId = tabId;
      await reloadTabs();
      return tabId;
    } catch (error) {
      setStatus(errorText(error), 'error');
      return '';
    }
  };
}
