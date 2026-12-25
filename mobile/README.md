# Cretli Android client

This Capacitor 8 Android app loads the existing `app_front` from a user-selected
HTTPS Cretli server. The computer runs the backend, agents and projects; the
phone runs only the client. There is no second frontend bundle in the APK.
Only the small server-selection/error screen is bundled locally.

## Setup and APK

Use Node 22+, JDK 21 and Android SDK platform/build tools 36. Android Studio
2025.2.1 or newer can open the native project. Keep the server's frontend build
current using the normal repository workflow.

```sh
cd mobile
npm ci
npm run sync
# Set JAVA_HOME and ANDROID_HOME to your local JDK 21 and SDK installations.
npm run apk
# Optional: open Android Studio
npm run open
```

The debug APK is `android/app/build/outputs/apk/debug/app-debug.apk`.
Production distribution requires a signed release build using your own signing
key; never check signing keys or local SDK paths into Git. `npm run sync` must
precede a build after bootstrap or i18n changes. Generated assets, dependencies
and build outputs are ignored. The Gradle wrapper and Android project are
included. No root npm dependency or backend packaging is added.

## Connect and sign in

Start Cretli on the computer with authenticated LAN access and HTTPS enabled.
Enter an origin such as `https://your-pc:3011` in the Android app. Paths, query
parameters, fragments, credentials and HTTP endpoints are rejected. The app
remembers the address in private Android preferences. Sign in using the normal
server login page; the app does not copy passwords into native preferences.
Use the same server/account on Android, Windows and a LAN browser to access the
same chats and server state.

The computer must remain awake and reachable. Outside the LAN, connect through
a VPN that provides routing and DNS for the server; a VPN does not replace TLS
or authentication. Do not expose an unauthenticated server to the Internet.

## HTTPS and a private CA

The certificate must match the entered hostname through its Subject Alternative
Name, be in date and chain to a CA trusted by Android. Certificate and hostname
validation are never disabled. Both WebViews and native authentication probes
use Android's network security configuration: system CAs plus user-installed
CAs, with cleartext traffic and mixed content prohibited.

For a private LAN CA:

1. Create a private CA and issue a server certificate for the hostname used by
   the phone (for example `your-pc`). Configure the server with its certificate,
   key and intermediate chain. Keep the CA private key on the administrator's
   computer; never transfer it to the phone.
2. Transfer only the public CA certificate through a trusted channel and verify
   its fingerprint against the administrator's copy.
3. In Android Settings, find **Security → Encryption & credentials → Install a
   certificate → CA certificate** (names vary by device). Install the CA and
   accept Android's explicit trust confirmation. Enterprise policy may prevent
   user CA installation; use a managed or publicly trusted certificate then.
4. Ensure the phone resolves the hostname and can reach the HTTPS port. Reopen
   the app and retry. A bare self-signed leaf certificate is not a substitute
   for a correctly installed issuing CA and a matching hostname.
5. Remove the CA from Android's user credentials when it is no longer trusted.

### Pairing a new phone by QR (verified fingerprint)

Instead of transferring the CA by hand, a signed-in owner can open **Settings →
Pair new phone** in Cretli on an already trusted device. The QR code carries the
server origin, the SHA-256 fingerprint of the CA certificate and a one-time
sign-in code (valid for five minutes, single use). In the Android app choose
**Scan QR code** (or **Paste code** when Google Play services are unavailable):

1. The app strictly validates the payload (HTTPS origin only; no path, query,
   fragment or credentials).
2. It downloads `/api/tls/ca.pem` over a connection that trusts only a CA whose
   fingerprint equals the one in the QR. The chain is validated against that
   anchor (signatures and validity) and the hostname is checked normally. The
   downloaded PEM must again have the same fingerprint, otherwise nothing is
   installed. This pinning applies to this single request only; the WebViews
   and every other connection keep using Android's normal trust store.
3. The app saves the CA to Downloads and opens Android's certificate settings.
   The instruction shows the real file name (Android renames duplicates).
   Install it there (Android always asks you to confirm), return to the app and
   continue. On Android 11 and newer a failed save ends pairing without opening
   Settings; older versions receive the certificate directly.
4. The app connects with full TLS validation, redeems the one-time code and
   receives the session cookie. The code is held in memory only and is
   discarded after use, on any error, or when it expires. This last step cannot
   be cancelled; its network timeouts end it. Capacitor bridge logging is
   disabled (`loggingBehavior: none`), so a pasted code does not reach logcat.

Treat the QR code like a password until it is used or expires.

An invalid certificate shows a TLS-specific error with Retry and Change server.
An unreachable server or failed main document shows a connection error. Loading
has a 20-second limit; the local configuration screen remains available even
when the server cannot load. There is no certificate-acceptance button.

## Server switching and recovery

Use the persistent **Change server** button above the server UI. Returning to
an unchanged server preserves the current page. Connecting replaces the remote
WebView and cancels old callbacks; the stored address is updated only after
validation. Each canonical HTTPS origin has a separate, persistent WebView
profile, including different ports on the same hostname. Cookies, localStorage,
IndexedDB, service workers and cache belong to that profile, separate from the
bundled configuration screen. Switching back restores that server's own login
and drafts. Unsent work is not copied between servers; server-side agent runs
continue on the computer.

A current Android System WebView with `MULTI_PROFILE` and `WEB_MESSAGE_LISTENER`
is required. Missing support fails closed with an update message; sessions are
never silently put into a shared profile. Clearing the Android app's storage
removes the address and all local server profiles.

On resume and network availability, the native client sends a scoped resume
event. The shared frontend adapter maps it to the existing `online` recovery
handlers for sockets, chat-list synchronization and history revision catch-up.
The app does not replay prompts or keep a new native outgoing queue. After a connection error, returning to the app or restoring network connectivity
also retries the document; Retry remains available. TLS errors require an
explicit retry after correcting trust. Android does not promise a continuously live background
WebSocket. Native notification behavior, sleep limits and the explicit transport
decision gate are documented in [NOTIFICATIONS-DOZE.md](NOTIFICATIONS-DOZE.md).
## Share, files and voice

Android's **Share → Cretli** accepts text, images and files, including multiple
files. First select an HTTPS server in the native dialog. After sign-in, choose
a chat in the confirmation dialog, review the server address and content, and
press **Add to this chat**. The content is added to that chat's draft using the
normal attachment controls; press **Send** in the chat when ready. Nothing is
uploaded or sent before confirmation. Cancel, Back, Escape or closing the
confirmation dialog discards the share and removes its temporary files.

Only `content://` streams granted by the sender or system document picker are
read. The client validates MIME metadata, normalizes display names, bounds each
batch to eight files and 16 MB total, and copies bytes into private app cache.
It never requests all-files, external-storage, photo-library or camera access.
The attachment button uses Android's Storage Access Framework
`ACTION_OPEN_DOCUMENT`; cancelling the picker leaves the chat usable. File
copies are deleted on the next picker request, navigation, server switch or
Activity restart. Native share buffers are deleted after use, cancellation,
server switch, authenticated-session cookie change, navigation after binding,
or Activity restart. They are never persisted as an outgoing queue. Share again
after restarting the app. An initially signed-out server may bind the share to
its first successful login; an existing session cannot be replaced.

Native media callbacks require a short-lived authorization from the exact-origin
main-frame bridge and independently recheck `/api/auth-status` before returning
bytes or granting capture. Foreign origins and subframes cannot arm the native
picker or microphone. Callbacks from a replaced document are cancelled.

The microphone is requested only when recording starts. Android uses the
existing `MediaRecorder` → `/api/voice/transcribe` flow and inserts the transcript
into the current input. Permission denial/revocation shows translated feedback
and keeps text chat available; permission can be changed in Android app settings.
The recording is released when its track ends. No new voice API or Android
backend is introduced. QR pairing is outside this release's required scope.

Images and videos keep `/api/upload-screenshot` and `/api/upload-video` unchanged.
Generic documents use authenticated `POST /api/upload-file`: raw
`application/octet-stream` body, URI-encoded `X-Cretli-File-Name`, normal session
and CSRF headers, 16 MB maximum. Unsafe names/path separators are rejected;
storage uses a random UUID plus `.file.<extension>`, never the supplied path.
The response contains `ok`, `path`, `filename`, `name` and `bytes`. Generic
uploads participate in the existing retention/cleanup policy and are downloaded
through `/api/uploads/:filename` as attachments with `nosniff` and an octet-stream
content type. HTML and scripts are never served inline as active content.

## Security and compatibility boundaries

The local Capacitor WebView serves only bundled assets at its reserved
`https://localhost` origin. Remote documents cannot navigate into it. A separate
remote WebView has **no Capacitor/Cordova bridge or plugin registry**. It gets
only an AndroidX message listener scoped to the configured HTTPS origin.
Messages from child frames or another origin are refused. No legacy
`addJavascriptInterface` fallback is used for remote content.

Protocol 1 exposes activation, showing the native server selector, opening
an HTTP(S) URL in an external browser, reconnect, notification permission
status/request, local notification presentation and the saved notification tap target. Before every
operation, native code independently checks the selected profile's session
against the same origin's `/api/auth-status`, using normal certificate validation,
a bounded response and no redirects. Configuration changes and navigation
invalidate pending callbacks. The always-available native configuration button
does not need a server session.

External navigations with a user gesture and popup links open through Android's
browser, without the app bridge. Non-HTTP(S) schemes and credential-bearing URLs
are refused; foreign frame navigations and unsolicited redirects are blocked.
The selected server is trusted to serve the UI, including its same-origin
scripts: do not connect to an untrusted server. Authentication is not a defense
against malicious code already hosted on that trusted origin.

The UI, API and WebSocket code come from the same server release, so there is no
independent bundled API client version to synchronize. The minimal mobile
adapter uses a protocol-1 handshake; a mismatched protocol/origin/platform fails
closed. Use a server release containing `app_front/core/mobileBridge.js` for
native adapter hooks. An older UI may still display, but has no adapter hooks;
the native server selector and standard web lifecycle handlers remain available.
Existing authentication, voice, image/video and WebSocket contracts are unchanged; generic files add the endpoint described above.

## Verification

From the repository root:

```sh
# JAVA_HOME/bin should be on PATH for the native policy tests.
node --test tests/mobile-*.test.js
node tests/i18n-dictionaries.test.js
node tests/front-size-ratchet.test.js
```

With a connected test device, the app's instrumentation suite checks bootstrap
loading, HTTP rejection, saved configuration across Activity recreation, and
real WebView cookie/localStorage isolation:

```sh
cd mobile/android
./gradlew :app:lintDebug :app:connectedDebugAndroidTest
```

The instrumentation suite uses dedicated test profiles and restores the saved
server preference. It does not log in to a live Cretli server.

The Node tests execute the production Java policy through `javac`/`java` when a
JDK is available; those cases explicitly skip on hosts without a JDK. They also
exercise the frontend adapter, source wiring and Android configuration. They do
not replace device testing of login, matching chats across clients, CA trust,
background/resume, offline retry and session isolation. Run these flows on a
physical device before release. APK compilation alone does not prove them.

References: [Capacitor Android](https://capacitorjs.com/docs/android),
[AndroidX WebView profiles and messaging](https://developer.android.com/reference/androidx/webkit/WebViewCompat),
[Android network security configuration](https://developer.android.com/privacy-and-security/security-config).

## Physical-device checklist

Run on a real device with a trusted HTTPS server before release:

- Share text, a photo, a PDF/TXT and multiple files. Select the server and a
  different chat, confirm, then verify the draft and send it. Check the same
  chat on another client. Cancel at each dialog and verify that no upload or
  message appears.
- Open the attachment picker, choose a photo and a document, then cancel another
  selection. Verify uploads use the existing image/video or new generic route.
- Record voice after granting microphone permission; verify transcription.
  Deny permission, revoke it in Android settings, and repeat; typing and sending
  text must remain usable.
- Leave a share pending, log out/in, change server (also a different port),
  rotate/recreate the Activity, or force-stop/restart. No attachment may appear
  in another server/session; stale content must require a new share.
- Verify oversized batches and unavailable/revoked content URIs show an error,
  foreign origins/frames cannot request native media, and cache copies disappear
  after cancellation/restart. Check multiple-file uploads and existing drafts.

Automated checks from the repository root:

```sh
node --import ./tests/helpers/isolated-data-dir.js --test tests/mobile-*.test.js tests/uploads-file.test.js tests/uploads-video.test.js tests/voice-routes.test.js
node tests/i18n-dictionaries.test.js
node tests/i18n-harness-packs.test.js
mobile/android/gradlew -p mobile/android :app:assembleDebug :app:lintDebug :app:assembleDebugAndroidTest
# Requires an online device reported by adb devices:
mobile/android/gradlew -p mobile/android :app:connectedDebugAndroidTest
```

The share/media instrumentation suite exercises ContentResolver staging,
unsafe/oversized URI rejection, session binding and unauthorized audio capture.
It supplements the checklist; it does not prove a live authenticated end-to-end
share or actual microphone transcription without running those device flows.
