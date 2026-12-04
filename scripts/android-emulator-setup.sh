#!/usr/bin/env bash
set -euo pipefail

SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
SDKMANAGER="$SDK_ROOT/cmdline-tools/latest/bin/sdkmanager"
AVDMANAGER="$SDK_ROOT/cmdline-tools/latest/bin/avdmanager"
AVD_NAME="${1:-Cretli_API_35}"
SYSTEM_IMAGE="system-images;android-35;google_apis;x86_64"

if [[ ! -x "$SDKMANAGER" ]]; then
  echo "sdkmanager not found at $SDKMANAGER. Install Android command-line tools first." >&2
  exit 1
fi
"$SDKMANAGER" --sdk_root="$SDK_ROOT" --install emulator "$SYSTEM_IMAGE"
if ! "$AVDMANAGER" list avd --compact 2>/dev/null | grep -Fxq "$AVD_NAME"; then
  printf 'no\n' | "$AVDMANAGER" create avd --force --name "$AVD_NAME" --package "$SYSTEM_IMAGE" --device pixel_6
fi
if [[ ! -r /dev/kvm || ! -w /dev/kvm ]]; then
  echo "KVM is not accessible to this user. Ask an administrator to add the user to the kvm group, then log in again."
fi
printf 'AVD %s is ready in %s\n' "$AVD_NAME" "$SDK_ROOT"
