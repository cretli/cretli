# APK publishing

An agent can publish an APK built in its chat workspace with `apk_publish`. Cretli validates the APK, records its metadata and signature certificate digest, and keeps an immutable snapshot. The returned tokenized link opens a mobile release list; Android downloads the selected package and asks for the system install confirmation.

## Requirements and flow

Install Android SDK build-tools so `aapt2` and `apksigner` are available under `ANDROID_HOME`, `ANDROID_SDK_ROOT`, or `~/Android/Sdk`. The source APK must be inside the calling workspace and no larger than 300 MiB. Cretli rejects invalid ZIP headers, missing metadata, and unverified signatures. It retains the five newest releases per package.

Use `apk_list` to inspect releases, `apk_unpublish` to remove one, and `apk_feed_rotate` to invalidate old links. Open the returned feed URL from a device on a private LAN or VPN. The endpoint is not available from public IP addresses.

## Which address the link uses

`apk_publish` prefers an address that a signed-in device on a private network (LAN or VPN) already used to open Cretli in the last seven days, with Android devices first; further ones are returned as `other_feed_urls`. This list is kept in memory, so it is empty right after a restart until a device connects again. Without it the link is built from the LAN host, and only when the server port looks reachable there.

## Security and errors

Feed tokens contain 256 random bits and are compared in constant time. URLs are bearer credentials: share them only with trusted devices and rotate them if exposed. Requests outside loopback, RFC1918, CGNAT, IPv6 ULA, and link-local ranges receive 404. Bad tokens also receive 404, with per-IP throttling. Downloads send `no-store` and support byte ranges.

Stable errors include `apk-path-outside-workspace`, `apk-extension-invalid`, `apk-too-large`, `apk-invalid-zip`, `apk-tools-missing`, `apk-tool-timeout`, `apk-metadata-invalid`, `apk-signature-invalid`, `apk-release-not-found`, and `lan-not-exposed`. If LAN publishing is unavailable, inspect `port_status` and `net_env` before sharing a link.

Example package names should use generic values such as `com.example.app`; hostnames should use `your-pc`.
