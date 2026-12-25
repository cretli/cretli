import { isQuietHoursActive } from '../../lib/push-quiet-hours.js';
import { isChatMuted } from '../../lib/chat-mute.js';
import { resolveNotificationProfile } from '../../lib/push-preferences.js';

/** Only a server-relative chat action can become a native navigation target. */
export function mobileNotificationChat(item, origin) {
  const path = typeof item?.actionUrl === 'string' ? item.actionUrl : '';
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\s]/.test(path)) return '';
  try {
    const url = new URL(path, origin);
    const chat = url.searchParams.get('chat') || '';
    return url.origin === origin && /^[a-zA-Z0-9_-]{1,128}$/.test(chat) ? chat : '';
  } catch { return ''; }
}

/** Serialized, origin-scoped recovery. Snapshot revisions do not identify occurrences:
 * read/dismiss updates advance the revision without creating a new notification ID.
 * Keep ID tombstones across those revisions and server revision resets.
 */
export function createMobileNotificationRecovery({ origin, bridge, persistence, preferences, endpoint, fetchList, adminAlerts = false, now = () => new Date() }) {
  const key = `mobile-${adminAlerts ? 'admin-' : ''}notifications-v1:${origin}`;
  let inFlight = null;
  let again = false;
  let stopped = false;
  async function recover() {
    if (stopped) return;
    const snapshot = await fetchList();
    if (stopped || snapshot?.ok !== true || !Array.isArray(snapshot.items) || !Number.isSafeInteger(snapshot.revision)) return;
    const saved = await persistence.get(key);
    const seen = new Map(Array.isArray(saved?.seen) ? saved.seen : []);
    const prefs = await preferences.load(await endpoint());
    const quiet = await preferences.loadQuietHours();
    const muted = await preferences.loadChatMuteRecord();
    for (const item of snapshot.items) {
      if (stopped) return;
      if (!item?.id || seen.has(item.id)) continue;
      const chatId = mobileNotificationChat(item, origin);
      const event = /^chat:(finished|question|permission|newChat):/.exec(item.fingerprint || '')?.[1];
      const allowed = prefs.enabled && (!event || prefs.events[event] !== false)
        && !item.readAt && !item.dismissedAt && !isChatMuted(muted, chatId);
      if (allowed && (!adminAlerts || item.expiresAt > now().getTime())) {
        const profile = resolveNotificationProfile(prefs, item);
        await bridge.showNotification({
          ...(adminAlerts ? { expiresAt: item.expiresAt } : {}),
          notificationId: item.id, revision: snapshot.revision, origin, chatId,
          title: String(item.title || '').slice(0, 160), body: String(item.body || '').slice(0, 700),
          silent: isQuietHoursActive(now(), quiet), vibratePreset: profile.pushVibrate,
        });
      }
      // Muted/denied events are consumed too: enabling later must not replay old alerts.
      seen.set(item.id, snapshot.revision);
      await persistence.set(key, { revision: snapshot.revision, seen: [...seen] });
    }
    // Retention is bounded by the server (500 rows / 90 days). Preserve extra
    // tombstones so dismissed or preference-filtered rows cannot reappear as new.
    await persistence.set(key, { revision: snapshot.revision, seen: [...seen].slice(-10000) });
    return snapshot;
  }
  return {
    recover() {
      if (inFlight) { again = true; return inFlight; }
      inFlight = (async () => {
        let snapshot;
        do { again = false; snapshot = await recover(); } while (again && !stopped);
        return snapshot;
      })().finally(() => { inFlight = null; });
      return inFlight;
    },
    dispose() { stopped = true; },
  };
}

/** Native replies are still checked against the current document's origin. */
export function mobileNotificationTarget(target, origin) {
  const suffix = /^[a-f0-9-]{36}$/.test(target?.adminConsent || '') ? '&adminConsent=' + target.adminConsent : '';
  return target?.origin === origin && /^[a-zA-Z0-9_-]{1,128}$/.test(target.chatId || '')
    ? `/?panel=chat&chat=${encodeURIComponent(target.chatId)}${suffix}` : '';
}
