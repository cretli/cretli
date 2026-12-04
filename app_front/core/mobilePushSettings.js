import { t } from '../i18n/index.js';
import { mobileNotificationPreferences, mobileNotificationEndpoint } from './mobileNotifications.js';

/** Reuse the existing device/endpoint choices, independently of Notification Center. */
export async function readMobilePushState(bridge) {
  try {
    const { permission } = await bridge.notificationPermission();
    const endpoint = await mobileNotificationEndpoint();
    const prefs = await mobileNotificationPreferences.load(endpoint);
    return {
      state: permission === 'denied' ? 'blocked' : permission !== 'granted'
        ? 'permission-required' : prefs.enabled ? 'active' : 'inactive',
      permission, endpoint, supported: true,
    };
  } catch {
    return { state: 'inactive', permission: 'default', endpoint: '', supported: true };
  }
}

export async function setMobilePushEnabled(bridge, enabled) {
  try {
    if (enabled) {
      const { permission } = await bridge.requestNotificationPermission();
      if (permission !== 'granted') return {
        ok: false, state: 'blocked', message: t('pwa.pushPermissionDenied'),
      };
    }
    const endpoint = await mobileNotificationEndpoint();
    await mobileNotificationPreferences.save(endpoint, { enabled });
    return { ok: true, state: enabled ? 'active' : 'inactive', endpoint,
      message: t(enabled ? 'mobile.notificationsOn' : 'pwa.pushOff') };
  } catch {
    return { ok: false, state: 'inactive', message: t('mobile.nativeError') };
  }
}
