#!/usr/bin/env bash
# Install the cretli-fw root helper for the current user and turn ufw on.
#
#   sudo bash scripts/linux-firewall/install.sh [extra-source-cidr ...]   (for example a VPN subnet)
#   sudo bash scripts/linux-firewall/install.sh --uninstall
#
# Trade-off: the sudoers rule lets every process of that user call the helper without a password,
# including processes that bypass Cretli's consent cards.
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "Run with sudo." >&2; exit 1; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
bin=/usr/local/sbin/cretli-fw
sudoers=/etc/sudoers.d/cretli-fw
conf=/etc/cretli-fw.conf

if [[ ${1:-} == --uninstall ]]; then
  rm -f "$sudoers" "$bin" "$conf"
  echo "Removed. ufw and its rules are left as they are."
  exit 0
fi

user=${SUDO_USER:-}
[[ $user =~ ^[a-z_][a-z0-9_-]*$ && $user != root ]] || { echo "Run through sudo from your own account." >&2; exit 1; }
command -v ufw >/dev/null || apt-get install -y ufw

install -o root -g root -m 0755 "$here/cretli-fw" "$bin"
# Updating the helper without new sources must preserve existing VPN access.
if (( $# )) || [[ ! -f $conf ]]; then
  printf 'ALLOW_SOURCES="%s"\n' "$*" > "$conf"
fi
chmod 0644 "$conf"

tmp=$(mktemp)
printf '%s ALL=(root) NOPASSWD: %s\n' "$user" "$bin" > "$tmp"
visudo -cf "$tmp" >/dev/null
install -o root -g root -m 0440 "$tmp" "$sudoers"
rm -f "$tmp"

# Keep remote access working once ufw denies incoming traffic: SSH, RDP and Cretli stay
# reachable from private networks (LAN and VPN).
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
  for port in 22 3011 3389; do ufw allow from "$net" to any port "$port" proto tcp >/dev/null; done
done
ufw --force enable
ufw status
echo "Installed. Cretli can now open and close app ports."
