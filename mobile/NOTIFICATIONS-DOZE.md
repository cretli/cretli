# Android notifications and sleep delivery decision

Decision date: 2026-11-27. Current client: Android 7/API 24 minimum,
compile/target API 36. This leaf implements local Android notifications from the
existing authenticated durable notification list. It adds no sleep-time push
transport, background service, boot receiver or periodic worker. Backend agents
continue on the Windows server independently of phone activity.

## What works now

Enable notifications on demand in Settings → App → Notifications. Android 13+
asks for `POST_NOTIFICATIONS`; denial, dismissal, revocation or disabling a
channel never blocks chat. On older versions, Android's notification settings
control delivery. Re-enable permission in system settings after a permanent
denial. Normal and quiet channels remain independently configurable there;
quiet hours select the channel with no sound/vibration, retaining a visible
notification. Android's Do Not Disturb and channel settings still apply.

Only this WebView profile's real Web Push endpoint (when present), otherwise the
existing device preference key, selects local preferences. There is no fabricated
subscription or use of another device's endpoint. Event opt-outs and chat mutes
suppress local alerts. Notification Center settings remain separate: the durable
API returns its existing server-filtered list; native delivery applies device
preferences to that list without changing it. The profile's service worker and
in-app signals suppress duplicate alerts; browser/PWA profiles on other devices
are unaffected.

Startup, foreground resume, network restoration and `notificationsChanged`
signals fetch `/api/notifications` using the normal authenticated session.
Existing online recovery restores sockets, current chat/history and chat-list
state. There is no client prompt replay. IDs persist per origin across list
revisions and process restarts; read/dismiss revision changes do not create new
occurrences. Native storage provides another ID guard if the process dies between
posting and saving the frontend cursor. A native claim is committed **before**
posting: a crash in that small window can lose an OS alert, while the durable
Notification Center item remains available. Atomic exactly-once delivery across
Android's notification manager and app storage is unavailable.

Notification taps use opaque, immutable PendingIntents backed by private saved
origin/chat records. Only an already configured origin can be selected. The
origin's own profile and `/api/auth-status` authentication boundary apply before
the frontend receives its chat target, on cold start and warm resume. User-supplied
Intent extras cannot supply a foreign origin or chat.

Catch-up is bounded by existing server retention (500 records / 90 days) and its
Notification Center filtering. Already read, dismissed, muted or permission-denied
items do not produce retroactive alerts when settings change. Clearing app storage
also clears local deduplication. Force-stop, system termination, loss of network,
or an unreachable/offline computer can prevent receipt until the user relaunches
and the server is reachable; force-stop may remove existing notifications.

## Why a sleeping WebView is not a transport

Doze suspends ordinary network access and defers jobs/synchronization to
maintenance windows; App Standby limits idle apps too. WebView JavaScript and a
WebSocket cannot guarantee continuous execution or connectivity, even if an
Activity or service existed. Resume reconciliation is therefore required for
all future transport options. See [Android Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby).

## Network scenarios and evaluated options

| Option | Requirements and constraints | Decision now |
| --- | --- | --- |
| Resume reconciliation | Only phone-to-server LAN/VPN reachability and valid HTTPS/authentication. Works without Internet when awake/reconnected. | Implemented; no sleep delivery promise. |
| FCM plus a relay/backend sender | Server needs outbound access to FCM; phone needs Google push services and Internet. A LAN-only server can send outward without exposing inbound access, but that requires a new authenticated sender/registration design. A relay adds an operator, trust, privacy and availability dependency. High priority is for time-sensitive, user-visible alerts and can be deprioritized; fetch authoritative state afterward. | Not implemented. Requires explicit Internet and provider consent. |
| UnifiedPush / self-hosted ntfy | Needs a distributor app, a reachable push server and application-server integration. Can be self-hosted on LAN/VPN if both sides can reach it. A VPN alone provides routing, not a wakeup guarantee. Distributor transport, battery settings and device restrictions need measurement; installing a distributor does not make an arbitrary socket Doze-proof. | Not implemented. Potential opt-in self-hosted alternative. |
| Android foreground service | Continuous socket waiting is not an indefinite `dataSync` operation. Android 14+ requires a truthful type and permissions; Android 12+ restricts background starts. `dataSync` on targets 35+ has a combined six-hour/24-hour timeout and cannot start from `BOOT_COMPLETED`. It needs a persistent user-visible service notification and termination handling. `shortService` is only about three minutes; `remoteMessaging` concerns transfer between devices, not a generic server event channel. Google Play requires declared, eligible, user-beneficial work. | No eligible indefinite keepalive service selected; no service or battery-exemption request added. |
| Periodic WorkManager polling | Minimum periodic interval is 15 minutes; constraints, Doze, standby and quotas can delay execution further. Requires reachable LAN/VPN when work actually runs and a separate secure native session design. It is not immediate push and cannot overcome force-stop. | Not implemented. Could be chosen for explicitly delay-tolerant refresh. |

Provider references: [FCM priority and deprioritization](https://firebase.google.com/docs/cloud-messaging/android-message-priority),
[UnifiedPush architecture](https://unifiedpush.org/developers/intro/),
[ntfy Android instant delivery](https://docs.ntfy.sh/subscribe/phone/#instant-delivery).
Service references: [allowed FGS types](https://developer.android.com/develop/background-work/services/fgs/service-types),
[FGS timeouts](https://developer.android.com/develop/background-work/services/fgs/timeout),
[background start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start),
[Google Play requirements](https://support.google.com/googleplay/android-developer/answer/13392821).
Polling reference: [WorkManager periodic scheduling](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work#schedule_periodic_work).

## Human decision gate before sleep-time push work

Keep resume-only delivery unless the owner explicitly selects an option and its
requirements. Choose between (1) Internet/Google-dependent FCM with an approved
sender or relay, (2) a reachable self-hosted UnifiedPush distributor/server with
measured device behavior, or (3) delayed polling, accepting non-real-time delivery.
For strictly Internet-free LAN use, FCM is excluded; resume-only remains the
default until an alternative is verified on supported devices.

Record supported Android versions/distribution channel, required latency,
LAN/VPN routing and Internet availability, provider ownership, payload privacy,
authentication/token lifecycle, duplicate ownership with PWA, battery expectations,
and force-stop behavior. Approve a separate design and endpoint contracts before
planning implementation. No option promises delivery when the phone is stopped
or the Windows server is offline.

## Verification boundaries

Node tests use a real mock HTTP list server and a mock native transport for
reconnect, ID/revision deduplication, endpoint/device opt-outs, mutes, quiet hours,
permission denial/revocation and origin-safe chat routing. Android instrumentation
checks real channels, visible quiet notifications, persisted native deduplication,
forged Intent rejection, Activity recreation and warm/cold origin/chat selection.

Before release, test the authenticated end-to-end flow on the minimum supported
Android version and representative current devices: create an event while screen
off/disconnected, force Doze with Android developer tools, change Wi-Fi/VPN,
relaunch after process termination, then verify one retained item and one local
alert on recovery, current chat/history catch-up and the correct server on tap.
Deny and revoke permission, then confirm chat remains usable. Force-stop must not
be presented as a background delivery guarantee. Automated mock tests and native
Intent tests do not by themselves prove the live server/Doze matrix.
