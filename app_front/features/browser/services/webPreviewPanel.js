import { t } from '../../../i18n/index.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';

/** Bind Web preview leases to Browser tabs without owning Browser sessions. */
export function createWebPreviewPanel({ state, createSession, createTab, navigate, setStatus, request = cretliApiFetch,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
  dispatch = (leaseId) => window.dispatchEvent(new CustomEvent('cretli-web-preview-released', { detail: { leaseId } })) }) {
  const leases = new Map();
  let timer;
  const keyOf = (sessionId, tabId) => `${sessionId}\0${tabId}`;
  function forget(key, leaseId) {
    leases.delete(key);
    dispatch(leaseId);
    if (!leases.size && timer) { clearIntervalFn(timer); timer = null; }
  }
  async function heartbeat() {
    for (const [key, lease] of leases) {
      try {
        const response = await request(`/api/web/previews/${encodeURIComponent(lease.leaseId)}`);
        if (response.status === 404) forget(key, lease.leaseId);
      } catch { /* The server TTL bounds cleanup when the page loses its connection. */ }
    }
  }
  async function releaseKey(key) {
    const lease = leases.get(key);
    if (!lease) return;
    try {
      const response = await request(`/api/web/previews/${encodeURIComponent(lease.leaseId)}`, { method: 'DELETE' });
      if (!response.ok && response.status !== 404) throw new Error('release-failed');
    } catch {
      setStatus(t('projects.modules.webError'), 'error');
      return;
    }
    forget(key, lease.leaseId);
  }
  async function open(url, leaseId = '') {
    if (!state.initDone) throw new Error('browser-panel-unavailable');
    if (!state.sessionId) await createSession();
    if (!state.sessionId) throw new Error('browser-session-unavailable');
    const sessionId = state.sessionId;
    const tabId = await createTab();
    if (!tabId || state.sessionId !== sessionId || state.tabId !== tabId) throw new Error('browser-tab-unavailable');
    const opened = await navigate(url);
    if (!opened) throw new Error('browser-navigation-failed');
    if (leaseId) {
      const response = await request(`/api/web/previews/${encodeURIComponent(leaseId)}/binding`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, tabId }),
      });
      if (!response.ok) throw new Error('browser-preview-binding-failed');
      leases.set(keyOf(sessionId, tabId), { leaseId, sessionId, tabId });
      if (!timer) { timer = setIntervalFn(() => { void heartbeat(); }, 30_000); timer?.unref?.(); }
    }
  }
  return {
    open, heartbeat,
    releaseTab: (tabId, sessionId = state.sessionId) => releaseKey(keyOf(sessionId, tabId)),
    releaseSession: sessionId => Promise.all([...leases].filter(([, lease]) => lease.sessionId === sessionId).map(([key]) => releaseKey(key))),
    releaseAll: () => Promise.all([...leases.keys()].map(releaseKey)),
    dispose: () => { if (timer) clearIntervalFn(timer); timer = null; },
  };
}
