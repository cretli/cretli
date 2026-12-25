import { t } from '../i18n/index.js';
import { createIndexedDbPersistence, createPushPreferencesStore } from '../features/pwa/pushPreferencesStore.js';
import { LEGACY_PUSH_ENABLED_STORAGE_KEY } from '../../lib/push-preferences.js';
import { readStorageValueWithAlias } from '../lib/storageKeyAlias.js';
import { createMobileNotificationRecovery, mobileNotificationTarget } from './mobileNotificationRecovery.js';

export const mobileNotificationPersistence = createIndexedDbPersistence();
export const mobileNotificationPreferences = createPushPreferencesStore(mobileNotificationPersistence, {
  readLegacyEnabled: () => {
    try { return readStorageValueWithAlias(globalThis.localStorage, LEGACY_PUSH_ENABLED_STORAGE_KEY, ''); }
    catch { return ''; }
  },
});

/** Resolve this WebView profile's real endpoint only; otherwise use the device key. */
export async function mobileNotificationEndpoint(nav = globalThis.navigator) {
  const registration = await nav?.serviceWorker?.getRegistration();
  const subscription = await registration?.pushManager?.getSubscription();
  return subscription?.endpoint || '';
}

export function initMobileNotifications(bridge, win = window, deps = {}) {
  const persistence = deps.persistence || mobileNotificationPersistence;
  const recovery = createMobileNotificationRecovery({
    origin: win.location.origin, bridge, persistence,
    preferences: deps.preferences || mobileNotificationPreferences, endpoint: deps.endpoint || (() => mobileNotificationEndpoint(win.navigator)),
    fetchList: deps.fetchList || (async () => {
      const response = await win.fetch('/api/notifications', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error(`notifications HTTP ${response.status}`);
      return response.json();
    }),
  });
  const alerts = bridge.supportsAdminPhone && createMobileNotificationRecovery({
    origin: win.location.origin, bridge, persistence, adminAlerts: true,
    preferences: deps.preferences || mobileNotificationPreferences, endpoint: deps.endpoint || (() => mobileNotificationEndpoint(win.navigator)),
    fetchList: async () => {
      const response = await win.fetch('/api/admin/history?alerts=1', {
        method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' },
      });
      if (!response.ok) return;
      const { items } = await response.json();
      if (!Array.isArray(items) || !items.length || !items.every(item =>
        /^[a-f0-9-]{36}$/.test(item.id) && /^[a-zA-Z0-9-]{1,128}$/.test(item.chatId || '') &&
        Number.isSafeInteger(item.expiresAt))) return;
      return { ok: true, revision: Date.now(), items: items.map(({ id, chatId, expiresAt }) => ({
        id: 'admin-' + id, expiresAt, category: 'chat', fingerprint: 'chat:permission:' + chatId + ':' + id,
        actionUrl: '/?panel=chat&chat=' + encodeURIComponent(chatId),
        title: t('settings.adminTitle'), body: t('settings.adminAlert'),
      })) };
    },
  });
  const checkAlerts = () => { if (alerts) void alerts.recover().catch(() => {}); };
  const timer = alerts && win.setInterval(checkAlerts, 15000);
  const ownership = persistence.set('mobile-native-notifications', true);
  let stopped = false;
  const refresh = () => { void ownership.then(() => recovery.recover()).catch(() => {}); };
  const resume = async () => {
    try {
      await ownership;
      await bridge.activate();
      checkAlerts();
      const target = await bridge.notificationTarget();
      if (stopped) return;
      if (typeof target?.chromeTicket === 'string' && /^[a-f0-9]{48}$/.test(target.chromeTicket)) {
        const { confirmChromePairing } = await import('./mobileChromePairing.js');
        if (!stopped) await confirmChromePairing(target.chromeTicket);
        return;
      }
      const url = mobileNotificationTarget(target, win.location.origin);
      if (url) {
        win.location.assign(url);
        return;
      }
    } catch { /* Authentication/network failure must not block the chat. */ }
    refresh();
  };
  const visible = () => { if (win.document.visibilityState === 'visible') void resume(); };
  win.addEventListener('online', resume);
  win.addEventListener('cretli-notifications-changed', refresh);
  win.document.addEventListener('visibilitychange', visible);
  // Only this WebView's origin/profile SW is suppressed, including after process death.
  void ownership.then(resume).catch(() => {});
  return () => {
    stopped = true;
    if (alerts) { win.clearInterval(timer); alerts.dispose(); }
    recovery.dispose();
    win.removeEventListener('online', resume);
    win.removeEventListener('cretli-notifications-changed', refresh);
    win.document.removeEventListener('visibilitychange', visible);
  };
}
