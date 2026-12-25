# Mobile USB ADB helper (`adb tcpip 5555`)

The Crejt Cretli Android app (`mobile/`) includes a native **USB ADB helper** that lets a host phone (for example, a Samsung phone with USB-C OTG) enable ADB over TCP/IP (`adb tcpip 5555`) on a second Android device connected by a USB cable — without needing a PC.

This is specifically designed for older Android targets such as **Android 9 / MIUI 11** (for example, Xiaomi Pad 4), which do not support Android 11+ Wireless Debugging QR/code pairing.

> **Android 11+ targets:** Devices running Android 11 or newer already support Wireless Debugging natively. Use **Settings → Android → Devices → Pair device** instead of a USB cable.

---

## Step-by-step usage

1. **One-time preparation on the target device (e.g. tablet on Android 9):**
   - Enable **Developer options** and turn on **USB debugging**.
   - Connect the target device to the same Wi-Fi network (or VPN) reachable by your Cretli server.
2. **Connect the cable:**
   - Open the **Crejt Cretli** mobile app on the host phone and go to **Settings → Android → Devices → Connect another phone via USB**.
   - Plug a **data-capable USB-C to USB-C (or USB-OTG)** cable between the host phone and the target device.
3. **Choose an action and grant USB permission on the host phone:**
   - Connecting a cable only detects the device. Select **Enable Wi-Fi ADB (5555)** for temporary access or **Install helper via USB** for the [device helper](android-device-helper.md). Do not enable plain ADB first when installing the firewall.
   - Android detects the ADB USB interface (`class 0xFF / subclass 0x42 / protocol 0x01`) and prompts to grant Cretli USB access. Accept the prompt.
4. **Approve the RSA key on the target device (first time only):**
   - The status card switches to *"Confirm the 'Allow USB debugging?' RSA prompt on the target device"*.
   - On the target tablet, check **"Always allow from this computer"** and tap **OK**.
   - Cretli stores its 2048-bit RSA keypair persistently in app-private storage (`filesDir/usb-adb/`, excluded from backup), so subsequent runs after a reboot do not ask again unless you revoke USB debugging authorizations.
5. **Installation and registration:**
   - For installation, the host downloads the public key, APK metadata and APK from the paired server over HTTPS. It checks size and SHA-256 before streaming the APK over USB. Confirm installation on the target, grant Magisk access when applicable and allow notifications. The app provisions the key and serial, exempts the helper from Doze and checks firewall setup or grants secure settings access before enabling TCP.
   - Without root, port 5555 stays open until reboot with RSA authorization only. Use trusted Wi-Fi. Pair the server with Wireless Debugging separately on Android 11+. Android 9 and 10 require Magisk for persistent access.
   - Cretli reads the target device's model, hardware serial, and private Wi-Fi IPv4 address (`ip route` / `wlan0`), then calls the ADB `tcpip:5555` service.
   - The helper displays the target's `IP:5555` address and automatically registers it with the Cretli server (`POST /api/devices/android/fleet/register-tcpip`), which runs `adb connect <ip>:5555` and adds/updates the device in the Android fleet.
   - After installation, Cretli marks the registered device with its provisioned serial and requests a server connection. Confirm the server RSA fingerprint if recognized.
   - Unplug once Wi-Fi ADB is enabled. Wait for the server connection confirmation before using the device in the Android panel and via `android_connect`.

---

## Limitations and troubleshooting

- **Re-enumeration is safe:** `tcpip:5555` restarts `adbd` and the target re-appears on USB. The helper first reads `service.adb.tcp.port` and skips `tcpip:` when it already equals the port, keeps the installation result across USB path changes, and keeps a "permission pending" guard so a single USB permission dialog is requested. A USB link drop right after `tcpip:` is treated as success (the IP was read earlier).
- **Private LAN only:** the phone accepts RFC1918 addresses only (no CGNAT/Tailscale `100.64/10`), matching the server's `registerTcpip` guard. The server never touches or widens an entry of another workspace; it creates one in the caller's workspace.
- **Reboot:** With Magisk the boot script verifies firewall protection before enabling TCP again. Without root a paired server can request Wireless Debugging after unlock. For plain temporary ADB the port resets on reboot. Reconnect the USB cable and tap **Enable Wi-Fi ADB (5555)**. With plain ADB, a matching USB description preserves the previous result only for the first 10 seconds after setup to allow adbd to restart. The button is available even during this interval once registration finishes and the target is attached. Later attachments return to device detection. No session starts automatically.
- **First RSA authorization is manual:** Android requires a human to confirm the RSA fingerprint on the target screen the first time a new host key connects.
- **Empty USB bus:** After about eight seconds the helper shows USB control instructions. On the phone running Cretli, open the USB notification and select **USB controlled by → This device**. If already selected, try **Connected device** on the other phone and authenticate if prompted. Return to Cretli and retry. Charging direction alone cannot confirm the USB data role.
- **Host phone stays the USB device (agent fix):** When both sides are phones, the one that supplies power usually becomes the USB host, and it may be the target instead of the Cretli phone (`dumpsys usb` shows the host phone as `ufp/sink/device`). If the host phone is itself connected to the Cretli server over ADB, an agent can switch it with `adb -s <host-phone> shell dumpsys usb set-port-roles port0 sink host` (verify `dfp/host` in `dumpsys usb`). Verified on a Samsung host with a Xiaomi Android 9 tablet: `sink host` works, `source host` reverted to device, `no-power host` is unsupported. Agents follow the `cretli-android-devices` skill.
- **USB detected without ADB:** Unlock the target, enable USB debugging and reconnect the data cable.
- **Saved address:** After an app restart the previous result is shown for manual reconnection. Clear it to start over. Clearing the result does not disable network ADB.
- **Charge-only cables do not work:** If the helper stays on *"Waiting for device"* or reports `no-adb-interface`, verify that USB debugging is enabled on the target and switch to a data-capable USB cable.
- **Target must be on Wi-Fi:** If the target has no private IPv4 address (`no-wifi`), connect it to Wi-Fi and tap **Retry**.
- **Server reachability:** If the host phone and target are on a different network than the Cretli server, the device is still registered in the fleet, and you can connect once the server can reach the target over LAN or VPN.
- **Play Store declarations:** The manifest declares `<uses-feature android:name="android.hardware.usb.host" android:required="false" />` so phones without USB Host can still install Cretli. Standard USB Host API usage (`UsbManager`) requires no special Google Play sensitive-permission declaration.

---

## Google Play

The installer is enabled by default for private builds. The host transfers an APK
to another device via ADB and never runs it locally. It uses neither the local
PackageInstaller nor ACTION_INSTALL_PACKAGE and does not request
[REQUEST_INSTALL_PACKAGES](https://support.google.com/googleplay/android-developer/answer/12085295).
However, [Device and Network Abuse](https://support.google.com/googleplay/android-developer/answer/9888379)
restricts executable downloads outside Play and gives no explicit exemption for
this USB transfer. Treat distribution with the installer enabled as high risk.

From `mobile/android`, run `./gradlew -PusbInstaller=false :app:bundleRelease`
for a store bundle or `./gradlew -PusbInstaller=false :app:assembleDebug` to test
the exclusion. This omits the downloader, installation commands and plugin
method, hides installation in the UI and retains plain USB ADB. This switch
alone does not guarantee Play approval.

## Out of scope

- Automatically switching the USB-C port role from the app itself (requires system/privileged permissions; over ADB from the server it works, see troubleshooting above).
- Remotely enabling Developer options or USB debugging.

---

## Architecture & library spike record

### ADB client library choice: `dev.mobile:dadb:1.2.10`

During implementation, two JVM/Android ADB client libraries were evaluated:

| Library | License | Distribution | Decision |
| --- | --- | --- | --- |
| **`dev.mobile:dadb:1.2.10`** | **Apache License 2.0** | **Maven Central** (`dev.mobile:dadb`) | **Selected.** Lightweight (`okio` + `kotlin-stdlib`), clean `AdbConnection` + `AdbKeyPair` API, no native `adb` binary needed, Apache-2.0 compatible with Cretli. |
| `MuntashirAkon/libadb-android` | GPL-3.0-or-later OR Apache-2.0 | JitPack only | Not selected. Focused on TCP/TLS/Conscrypt pairing rather than USB host bulk transport, and requires adding JitPack as a repository. |

### Implementation overview

- **Native Android (`mobile/android/app/src/main/java/com/cretli/mobile/`):**
  - `UsbAdbKeyStore.java` — generates and persists the 2048-bit RSA keypair (`adbkey.pk8` + `adbkey.pub`, owner-only permissions) in API 24+ compatible format for `dadb.AdbKeyPair`.
  - `UsbAdbSocket.java` — adapts `UsbDeviceConnection` bulk IN/OUT endpoints to a `Socket` for `dadb.AdbConnection`, splitting every outgoing 24-byte ADB header and payload into separate USB bulk OUT transfers (with ZLP handling) and signaling when `AUTH_RSAPUBLICKEY` is sent so the UI enters `waiting_rsa`.
  - `UsbAdbSession.java` & `UsbAdbIpParser.java` — authenticates over USB, reads model/serialno/private IPv4 before `adbd` restarts, then opens `tcpip:5555`.
  - `UsbAdbHelper.java`, `UsbAdbNoDeviceWatchdog.java` & `UsbAdbHelperPlugin.java` — `UsbManager` host controller, 8 s empty-bus timeout transitioning `waiting_device` → `no_usb_device` (with `usbPowerPlugged` via `ACTION_BATTERY_CHANGED` and optional system USB settings intent), `USB_DEVICE_ATTACHED` filter (`res/xml/usb_adb_device_filter.xml` for `0xFF/0x42/0x01`), Capacitor plugin `UsbAdbHelper`, and origin-scoped `cretliMobileTransport` commands (`usbAdbStatus`, `usbAdbInstall` (optional), `usbAdbStart`, `usbAdbRetry`, `usbAdbReset`, `usbAdbOpenUsbSettings`).
- **Server (`lib/android/fleet.js`, `lib/android/routes.js`):**
  - `POST /api/devices/android/fleet/register-tcpip` (owner browser session + CSRF + workspace scope + private-endpoint guard) connects `adb connect <host>:<port>` and registers or updates the device in the Android fleet without duplicating entries on DHCP IP changes.
- **Frontend (`app_front/features/devices/androidUsbHelper.js`, `androidUsbHelperState.js`):**
  - `<cr-android-usb-helper>` card rendered in Settings → Android → Devices when running in the Cretli Android app, using `--cr-*` tokens and `t('androidUsb.*')` (`pl`/`en`).
