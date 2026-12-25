---
name: cretli-android-devices
description: Connect, reconnect or update a physical Android device (phone, tablet, old Android 9 target) from a Cretli chat, including over a USB-C cable plugged into the user's phone running the Cretli app. Use when a fleet device is offline or tcpip-lost, when asked to install an APK on a tablet/phone, or when the user says the device is "connected by cable".
---

# Physical Android devices in Cretli

Cretli keeps an Android **fleet** (emulators + registered phones/tablets). Builtin
MCP tools (`android_fleet`, `android_connect`, `android_lease`, `android_install`,
`android_screenshot`, …; search your tool list for `android_fleet`) work on
registered **test-pool** devices over ADB-over-TCP (`<ip>:5555`).

## Yes, a USB-C cable works — even without a PC

A target that lost network ADB (state `tcpip-lost`: `connection refused` on 5555,
usually after a reboot) can be revived with **a cable between the target and a
phone that runs the Crejt Cretli Android app**. The app has a native USB ADB
helper: it speaks ADB over USB host mode, runs `tcpip:5555` on the target and
registers it with the server (`POST /api/devices/android/fleet/register-tcpip`).
Details: `docs/android-usb-adb-helper.md` in the Cretli repo.

## Recovery flow (do this before telling the user it is impossible)

1. `android_fleet` → find the device and its state (`offline` / `tcpip-lost`).
2. `android_connect { id }` → may already fix `offline` (tries LAN, then VPN
   addresses). If it stays `tcpip-lost`, the result carries a `next_step` hint.
3. Ask the user (as a Cretli card/widget, not prose) to plug a **data** USB-C
   cable between the target and their phone with the Cretli app, and to open
   **Settings → Android → Devices → Connect another phone via USB** if the
   helper does not start by itself. First time only: they confirm the RSA
   "Allow USB debugging?" prompt on the target.
4. **If nothing happens, the host phone is probably the USB *device*, not the
   host** (both sides are phones; whichever powers the other decides). If the
   host phone is itself in the fleet and connected, you can flip it yourself:

   ```bash
   ADB=~/Android/Sdk/platform-tools/adb
   $ADB -s <host-phone-serial> shell dumpsys usb            # look at port roles
   $ADB -s <host-phone-serial> shell dumpsys usb set-port-roles port0 sink host
   ```

   Want `data_role=host` (shown as `dfp/host`). Observed on a Samsung host
   with a Xiaomi tablet: `sink host` worked, `source host` flipped back to
   device, `no-power host` is unsupported. Port name is usually `port0`
   (check `dumpsys usb` output). Do not change the host phone's settings
   beyond this without asking. Without ADB to the host phone, ask the user to
   pick in the USB notification **"USB controlled by → This device"**.
5. Then `android_connect { id }` again (or wait a few seconds — the helper
   registers the device and the server runs `adb connect`).

## Working on a device the family uses

- Take `android_lease` before changing anything; release it when done.
  `android_install` fails with `lease-required` without it.
- A refused `android_screenshot` or action (`device-not-released`,
  `device-in-human-use`, `device-locked`) is the owner's protection. Never get
  around it with raw `adb`; follow the consent cards below, or ask the user to
  free, unlock or release the device.
- Personal devices: install only what the user asked for; never clear data,
  uninstall or change system settings without an explicit yes. Check
  `dumpsys package <pkg> | grep versionName` before and after an install.
- After a target reboot `tcpip 5555` is gone again — repeat the cable flow.

## Consent cards

The human answers these; a tool call never counts as approval.

- **Device access** (personal device not released, or busy in human use): the
  tool raises a card when the chat is open in Cretli. On `consent-pending` retry
  after the answer; `device-access-denied` means stop.
- **Device registered in another project** (`device-not-in-pool` naming that
  workspace): a registration card; `device-adopt-denied` means stop.
- **Removing a fleet entry**: `android_fleet_del { id }` always raises a card and
  needs an open chat (`consent-unavailable`); `device-remove-denied` means stop.

## Emulators: start errors

- `avd-unassigned` — the AVD has no project yet. Call `android_emu_start` (or
  `android_acquire`) from the chat: it shows an approval card that the user only
  clicks. Do not send the user to Settings and do not add a separate decision card.
  On `consent-pending` end the turn; the chat resumes after the answer. Never edit
  the registry or start the AVD by hand.
- `device-not-in-pool` — the AVD belongs to another project; use a different AVD.
- `emulator-assignment-uncertain` — the registry is corrupt or ownership cannot
  be proven; report it to the user.

## Limits

- First RSA authorization and enabling USB debugging on the target are manual.
- Private LAN addresses only (no CGNAT/Tailscale 100.64/10 registration).
- Charge-only cables never work.
