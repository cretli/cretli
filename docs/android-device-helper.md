# Android device helper (`mobile/android/device-helper`)

A small native app (`com.cretli.devicehelper`, minSdk 28, no Capacitor) installed on a
pool device. On Magisk devices its firewall restricts new connections to signed
windows. Without root it can enable Wireless Debugging on a signed request. This document is the contract between the two.

| Device | What a signed request does |
| --- | --- |
| Rooted (Magisk), API 28+ | Accepts new connections to TCP 5555 from the server address for 60 s |
| Not rooted, API 30+ | Turns Wireless Debugging on |
| Not rooted, API 28–29 | Nothing: `ERR unsupported` |

It does **not** encrypt ADB on 5555; ADB's own RSA authorization still applies.

## Build

```bash
cd mobile/android
./gradlew :device-helper:testDebugUnitTest :device-helper:assembleDebug
# APK: device-helper/build/outputs/apk/debug/device-helper-debug.apk
```

## Keep the screen on

The status screen has **Keep screen on**: *Off*, *While charging* (default) or *Always*. It
needs no server and no extra permission. While the helper is turned on, its service holds a
screen wake lock on an unlocked, lit screen. It never turns a screen on, leaves the lock
screen to its normal timeout, and the power button still turns the screen off. Any power
source counts as charging, also another phone. The device stays unlocked as long as the
screen is held. No Android setting changes, so turning the helper off or uninstalling it
restores the normal timeout.

The owner switch `keepAwake` in Cretli ([Android devices](android-devices.md)) is
independent and works without the helper, but only while the device is connected.

## Provisioning (adb shell, over a cable)

The server key is written only by `ProvisionProvider`, which accepts a call only from the
adb shell UID (2000) or root; every app UID is refused, even one granted `DUMP`. Nothing on
the network can set or replace it. A later `provision` from the shell replaces it.

```bash
PKG=com.cretli.devicehelper
URI=content://$PKG.provision
adb install device-helper-debug.apk
SERIAL=$(adb shell getprop ro.serialno | tr -d '\r')
adb shell content call --uri $URI --method provision \
  --extra "key:s:$SERVER_PUBLIC_KEY" --extra "serial:s:$SERIAL"
# expected: Result: Bundle[{result=provisioned}]  ("rejected: …" / "failed: …" otherwise;
# `content` exits 0 either way, so check the text)
adb shell am start -n $PKG/.StatusActivity          # starts the service
adb shell dumpsys deviceidle whitelist +$PKG        # keep it reachable in doze
# API 30+ without root only:
adb shell pm grant $PKG android.permission.WRITE_SECURE_SETTINGS
```

`SERVER_PUBLIC_KEY` is the base64 of the DER `SubjectPublicKeyInfo` of an EC **P-256**
(secp256r1) key
(Node: `publicKey.export({ type: 'spki', format: 'der' }).toString('base64')`).
`SERIAL` is the value the server must put into every signature for this device.

The mobile USB installer passes an additional `--extra usb:b:true` to `provision`.
This defers service startup. After checking the Doze exemption it calls
`content call --uri $URI --method usbSetup` as shell. Only `result=protected`
(verified preparation and both Magisk scripts copied) or `result=wireless`
(no su and no existing script) allows setup to continue. Only the latter needs
the secure settings grant on API 30+. Starting StatusActivity then starts the
regular service. After protected USB setup the service defers watchdog startup
for 30 seconds so `am start -W` can return before adbd restarts. The firewall
is already installed and the signed listener starts immediately. The USB host requests TCP 5555 last
unless already active. Wireless Debugging still requires pairing with the server.

**Exposure without root.** The USB installer also requests TCP 5555 on Android
11+ without root. This leaves an unencrypted port open until reboot, with only
ADB RSA authorization and no helper firewall or signed window. Use trusted Wi-Fi.
Restart the target to close this port. With Magisk use the disable and remove
action on the status screen instead. Installation errors before launch do not
request TCP but cannot close a previously enabled listener.

Remove the key: `adb shell content call --uri content://com.cretli.devicehelper.provision --method clear`.
This stops the listener but leaves the firewall script (port stays blocked).

## Wire protocol (version `DH1`)

- Transport: TCP to the device, port **38555**, server connects. The device sees the
  server's address as the connection source.
- Framing: ASCII lines terminated by `\n` (no `\r`), fields separated by one space.
- One challenge, one request, one reply per connection; then the device closes it.

```
device → DH1 CHALLENGE <nonce> <ttlSeconds>
server → DH1 OPEN <nonce> <serverAddress> <signature>
device → DH1 OK tcpip 5555 60      (connect within 60 s)
       | DH1 OK wireless           (find the port with `adb mdns services`)
       | DH1 ERR <code>
```

- `nonce`: 32 random bytes, base64url without padding (43 chars), new per connection,
  single use, valid `ttlSeconds` = 30 s. Any request line, valid or not, consumes it.
- `serverAddress`: canonical dotted-quad IPv4 (no leading zeros, not `0.x`, `127.x` or
  ≥ `224.x`). It must equal the source address the device sees; with NAT or several
  interfaces, sign the address used to reach this device. IPv6 is not supported.
- `signature`: standard base64 of the DER-encoded ECDSA signature, SHA-256, P-256
  (Node: `crypto.sign('sha256', payload, privateKey).toString('base64')`).
- Signed payload, UTF-8, every line including the last ends with `\n`:

```
cretli-device-helper/v1
open
<nonce>
<serial>
<serverAddress>
```

Limits: request line ≤ 512 bytes (without `\n`), 10 s to send it, 4 connections at once and
1 per source address (excess connections are closed without a greeting). After the request
the server must wait **at least 60 s** for the reply: up to 10 s for another operation to
finish (then `busy`) and two root commands of up to 20 s each.

| Code | Meaning |
| --- | --- |
| `bad_request` | Malformed line or address |
| `too_large` | Line over the limit |
| `nonce_invalid` | Not this connection's nonce, or already used |
| `nonce_expired` | Sent after the TTL |
| `not_provisioned` | No server key or serial on the device |
| `bad_signature` | Wrong key, serial, address or nonce signed |
| `source_mismatch` | Signed address differs from the connection source |
| `disabled` | Turned off on the status screen |
| `busy` | Another state change did not finish within 10 s |
| `firewall` | Rules could not be verified; the port stays closed |
| `open_failed` | Root command or setting failed, root grant lost, script not installed or nothing listening |
| `unsupported` | No root and API below 30 |
| `no_permission` | `WRITE_SECURE_SETTINGS` not granted |

## Server side

**Key.** `data/android-helper-key.json` (mode 0600), ECDSA P-256, created on first use and
never rewritten. No API returns the private half. It is a registry credential: only an
encrypted backup with secrets carries it. A damaged file gives `helper-key-unreadable`;
deleting it creates a new key, and every device has to be provisioned again.

**Installer endpoints** (owner browser session, a workspace scope such as
`?workspaceFolder=…`, CSRF header for `POST`; not available to MCP or widgets):

| Route | Result |
| --- | --- |
| `GET /api/devices/android/helper/public-key` | `{ publicKey, algorithm }` for `provision` |
| `GET /api/devices/android/helper/apk-info` | `{ packageName, size, sha256 }` |
| `GET /api/devices/android/helper/apk` | the APK, checksum in `X-Checksum-SHA256` |
| `POST /api/devices/android/fleet/:id/helper` | `{ enabled: true, serial }` marks the registered device, `{ enabled: false }` removes the mark |

**Artifact trust.** The default is a debuggable APK. The mobile installer checks
the size, SHA-256 and declared package name against metadata from the same
server. It does not inspect the APK package or pin its signing certificate.
A substituted artifact and matching metadata can therefore pass these checks.
Use a trusted server and verify the artifact and signer independently before
setting `CRETLI_DEVICE_HELPER_APK`. See [USB distribution limits](android-usb-adb-helper.md#google-play).

The APK is `mobile/android/device-helper/build/outputs/apk/debug/device-helper-debug.apk`
(see *Build*) or the file named by `CRETLI_DEVICE_HELPER_APK`; without it the APK routes
answer `404 helper-apk-missing`. `serial` must be the provisioned `ro.serialno` and match the
serial the fleet already knows (`409 device-mismatch`).

Installer order: register the device, mark it, then `POST …/fleet/:id/connect`. A
`register-tcpip` call for an unmarked device only tries a plain `adb connect`, which the
helper's firewall blocks.

**Connecting.** For a marked device every `adb connect` to an address that is not already
connected is preceded by the signed request. The signed address is the local address of
the helper connection, so NAT between server and device gives `helper-source-mismatch`.
After `OK wireless` the server looks up `adb-<serial>-…` with `adb mdns services` on the
same host, including names ending in ` (2)` or another numeric suffix. It leases all
matching TLS endpoints and tries them in order until `ro.serialno` matches. If none
works, it polls mDNS again (up to six lookups total). The server keeps the verified
port and must have been paired with the phone before. It never switches a marked phone to `adb tcpip` on its own (the owner's TCP ADB
switch still does). The same rules cover re-registration (`register-tcpip`) and address
update (`rebind`):

- **One operation per device**, holding a lease on every transport of the phone (registered
  address, 5555, all advertised TLS ports, stored addresses, USB and mDNS serials). If someone else
  holds one, also one that appears while the server waits for the device or mDNS, the
  result is `device-busy` and no `adb connect` or `disconnect` follows.
- **Identity.** `connected` is reported, and the entry changed, only after `ro.serialno`
  matches (`device-mismatch`, `helper-serial-unverified`). A refusal (`ERR`, bad or missing
  greeting) is final: there is no fallback to a plain `adb connect`.
- **Other projects.** Nothing is sent, and the mark is refused, when an entry of another
  project has the same serial or address (`helper-conflict`).
- **Pool and release.** Unless the owner asked (Devices panel: connect, reconnect,
  register, address update), the request goes only to a pool device with TCP ADB not
  switched off that is `personal: false` or has an open release (`device-not-in-pool`,
  `helper-tcpip-off`, `device-not-released`). This covers background recovery and the MCP
  `android_connect`.

**Recovery.** While the fleet is listed, offline marked devices that pass the pool and
release rule are connected in the background. After a failed attempt (no verified ADB
connection, whether the helper, mDNS or `adb` failed) the same address is left alone for
1 min, doubling up to 30 min; an explicit connect ignores the pause. A connect can take
over a minute when the device is slow to answer.

Connect states from the helper: `helper-unreachable`, `helper-timeout`, `helper-bad-reply`,
`helper-mdns-not-found`, `helper-key-unreadable`, `helper-unsupported-target`,
`helper-conflict`, `helper-serial-unverified`, `helper-tcpip-off`, `helper-error`, and
`helper-<code>` for the error codes above (`_` written as `-`).

## Magisk boot script

`src/main/assets/cretli_adb.sh`, installed (root, mode 700) twice with the same content:
`/data/adb/post-fs-data.d/99-cretli-adb.sh` and `/data/adb/service.d/99-cretli-adb.sh`.

**Firewall.** IPv4 requires the `security` table. For each family with this table,
the script blocks new TCP connections to port 5555 from outside loopback in
`security/INPUT`. Established sessions continue. A signed `open <ipv4>` adds an
exception for the server's IPv4 address for 60 seconds using `time --datestop`
(UTC wall clock) and a `comment` tag. The wire protocol is unchanged.

**IPv6 without the security table.** The script checks table availability and
`/proc/net/ip6_tables_names`. A rule error in an existing security table never
selects the fallback. The fallback requires the following rule in first position
in both `mangle/PREROUTING` and `filter/INPUT`.

```text
-p tcp -m tcp --dport 5555 -m comment --comment cretli_v6 -j DROP
```

The script verifies membership with `-C` and position with `-S`. The rules cover
link-local and global addresses, loopback and existing IPv6 sessions. The first
hook also blocks forwarded IPv6 traffic to this port. The second covers local
delivery after fragment reassembly and destination port translation.
Unverified protection fails preparation (`error=unprotected`) and opening
(`ERR firewall`). The read-only `status` check requires both rules. Removal
deletes the tagged rules only after confirming the listener has stopped.

[AOSP Android 9 netd initialization](https://android.googlesource.com/platform/system/netd/+/android-9.0.0_r1/server/Controllers.cpp#221)
flushes `filter/INPUT`, `raw/PREROUTING` and `mangle/INPUT`. It leaves the primary
`mangle/PREROUTING` rule in place. The watchdog restores the secondary rule.
Until then, traffic translated to port 5555 lacks the second layer of protection.
Vendor behaviour on MIUI remains unverified.

If the primary rule disappears or loses priority, the script remembers the loss
and attempts to restore and verify both rules before trying to shut down active
TCP ADB. Successful repairs remain in place even if property updates or stopping
`adbd` fail. The next watchdog pass can enable TCP again after verification.
If both rules disappear, exposure lasts until protection is restored or the
listener stops. The watchdog sleeps five seconds between passes. Scheduling,
lock contention and command execution add latency. There is no hard time bound
if the watchdog stops or both repair and shutdown fail.

**MI 6X probe.** Run in a root shell before installation with TCP ADB off.
Each chain should show the temporary DROP first, then no probe tag after
removal. The probe leaves netd running.

```sh
(
set -e
cat /proc/net/ip6_tables_names
ip6tables -w -t mangle -S PREROUTING
ip6tables -w -t filter -S INPUT
rule="-p tcp -m tcp --dport 5555 -m comment --comment cretli_probe_$$ -j DROP"
probe() {
  table=$1
  chain=$2
  ip6tables -w -t "$table" -I "$chain" 1 $rule
  trap 'ip6tables -w -t "$table" -D "$chain" $rule' EXIT
  ip6tables -w -t "$table" -C "$chain" $rule
  ip6tables -w -t "$table" -S "$chain" 1
  ip6tables -w -t "$table" -D "$chain" $rule
  trap - EXIT
  ip6tables -w -t "$table" -S "$chain"
}
probe mangle PREROUTING
probe filter INPUT
)
```

**Boot.**

1. Before adbd starts, post-fs-data attempts to delete `persist.adb.tcp.port`
   with `resetprop` and install and verify the blocks. The fallback marker
   survives reboot while kernel rules disappear. Even with this marker and a
   ROM preset of `service.adb.tcp.port=5555`, both IPv6 hooks are rebuilt.
   If protection fails, the script attempts to unset a preset TCP port with
   `resetprop -n` and reports failure. This phase cannot safely use `setprop`.
2. service.d, after `sys.boot_completed`: verifies both families, and only then sets
   `service.adb.tcp.port=5555` and restarts `adbd`. If the rules cannot be verified or the
   persistent property cannot be removed, TCP ADB is switched off (as a last resort `adbd`
   is stopped).
3. Every 5 s it repeats the verification and removes expired accept rules.

All state changes are serialized with `flock` on `/data/adb/cretli-adb/lock`. Whether the
port is closed is read from `/proc/net/tcp{,6}`, not from properties. If a table cannot be read
the state is unknown: neither an `open` nor a disable is confirmed, and the rules and
scripts stay.

**Installation.** The app does it when the service starts and root is available; **Magisk
asks once to grant root**, which someone must confirm on the device. It first runs
`prepare` from a staged copy (installs and verifies the rules before clearing the persistent port).
If it detects primary rule loss with TCP active, preparation also requires a confirmed shutdown.
If preparation fails, nothing is installed and the status screen shows `install failed`.
Manual install without the app:

```bash
adb push cretli_adb.sh /data/local/tmp/
adb shell "su -c 'sh /data/local/tmp/cretli_adb.sh prepare \
  && mkdir -p /data/adb/service.d /data/adb/post-fs-data.d \
  && cp /data/local/tmp/cretli_adb.sh /data/adb/post-fs-data.d/99-cretli-adb.sh \
  && cp /data/local/tmp/cretli_adb.sh /data/adb/service.d/99-cretli-adb.sh \
  && chmod 700 /data/adb/post-fs-data.d/99-cretli-adb.sh /data/adb/service.d/99-cretli-adb.sh'"
adb reboot
```

The outer double quotes matter: without them `adb shell` drops the single quotes and only
the first command runs as root.

**Removal.** **Disable and remove firewall script** on the status screen; it also turns
Wireless Debugging off. It blocks further enabling, switches TCP ADB off, confirms that
nothing listens and only then removes the rules and both scripts. If any step cannot be
confirmed (including a lost Magisk grant) the screen says the disable is **not complete**
and the firewall stays. Manually:

```bash
adb shell "su -c 'sh /data/adb/service.d/99-cretli-adb.sh disable'"
# expected: ok=disabled
```

Run this **before uninstalling** the app; uninstalling leaves the scripts, so the port stays
blocked with TCP ADB on. The restart of `adbd` drops current ADB sessions.

## Limits and unverified behaviour

- While the script is installed it re-enables TCP ADB after `adb usb` or `adb tcpip <other>`.
- Something with root that flushes the `security` table itself removes the protection until
  the next watchdog pass (5 s), or until reboot if the watchdog was killed.
- The window follows the wall clock: setting the clock back during it extends it until the
  watchdog, or the next open, removes the rule.
- Local apps can reach port 5555 over IPv4 loopback. ADB authorization still applies.
- Wireless Debugging stays on after the request; it uses its own pairing and TLS.
- Not yet tried on a device: IPv6 fallback on MIUI, Magisk `su`, `resetprop` and `flock` behaviour, the detached watchdog surviving
  `su` exit, `content call` provisioning, doze reachability, and whether Wireless Debugging
  can be enabled by the setting on untrusted networks.
