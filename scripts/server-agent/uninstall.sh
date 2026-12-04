#!/bin/sh
# Remove Cretli audit access: the cretli-audit account (and its
# authorized_keys), the sudoers rule, the agent, the root helper and the
# bastion sshd drop-in when it still carries the Cretli marker. Operations
# (--with-ops) are removed too: the cretli-ops account, its sudoers rule, the
# cretli-ops wrapper, ops-helper/ops-exec, the APT files and the registry.
# BEGIN BIN
BIN_AWK=/usr/bin/awk
BIN_CP=/usr/bin/cp
BIN_GETENT=/usr/bin/getent
BIN_ID=/usr/bin/id
BIN_MKTEMP=/usr/bin/mktemp
BIN_RM=/usr/bin/rm
BIN_SSHD=/usr/sbin/sshd
BIN_SYSTEMCTL=/usr/bin/systemctl
BIN_USERDEL=/usr/sbin/userdel
SYSROOT=
# END BIN

PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
set -f
umask 022

ACCOUNT=cretli-audit
OPS_ACCOUNT=cretli-ops
AUDIT_JUMP_PATH=/etc/ssh/sshd_config.d/50-cretli-audit.conf

die() { printf 'cretli-audit uninstall: %s\n' "$1" >&2; exit 1; }

[ "$#" -eq 0 ] || die "usage: uninstall.sh"
[ "$("$BIN_ID" -u)" = 0 ] || die "run as root"

work=$("$BIN_MKTEMP" -d /tmp/cretli-uninstall.XXXXXXXXXX) || die "cannot create a temporary directory"
trap '"$BIN_RM" -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM

dropin=$SYSROOT$AUDIT_JUMP_PATH
if [ -f "$dropin" ] && [ ! -L "$dropin" ] \
  && "$BIN_AWK" 'NR == 1 { exit !/cretli-audit-managed/ }' "$dropin"; then
  "$BIN_CP" -p -- "$dropin" "$work/dropin.old" || die "cannot back up $AUDIT_JUMP_PATH"
  "$BIN_RM" -f -- "$dropin" || die "cannot remove $AUDIT_JUMP_PATH"
  if ! "$BIN_SSHD" -t </dev/null >/dev/null 2>&1; then
    "$BIN_CP" -p -- "$work/dropin.old" "$dropin"
    die "sshd -t failed without the drop-in; it was restored and nothing else was removed"
  fi
  "$BIN_SYSTEMCTL" try-reload-or-restart ssh.service </dev/null || printf '%s\n' 'warning: sshd reload failed' >&2
fi

# Sudoers rules first, so nothing can reach the helpers while they are removed.
"$BIN_RM" -f -- "$SYSROOT/etc/sudoers.d/cretli-agent" "$SYSROOT/etc/sudoers.d/cretli-ops" \
  "$SYSROOT/usr/local/bin/cretli-agent" "$SYSROOT/usr/local/bin/cretli-ops"
"$BIN_RM" -rf -- "$SYSROOT/usr/local/lib/cretli-agent" "$SYSROOT/etc/cretli-agent" \
  "$SYSROOT/var/lib/cretli-agent" "$SYSROOT/run/cretli-agent"
for account in "$OPS_ACCOUNT" "$ACCOUNT"; do
  if "$BIN_GETENT" passwd "$account" >/dev/null 2>&1; then
    "$BIN_USERDEL" -r "$account" || die "userdel failed; remove $account manually"
  fi
done
printf '%s\n' 'Removed Cretli audit access.'
