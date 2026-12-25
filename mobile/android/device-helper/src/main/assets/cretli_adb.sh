#!/system/bin/sh
# Cretli device helper: TCP ADB only behind a verified firewall.
# Installed as /data/adb/service.d/99-cretli-adb.sh and, identically, in post-fs-data.d.
# Usage: [prepare | open <ipv4> | status | disable]; no argument = Magisk boot.
#
# Prefer security/INPUT. Android 9 netd also leaves mangle/PREROUTING alone,
# unlike raw/PREROUTING, mangle/INPUT and filter/INPUT.

PORT=5555
PORT_HEX=15B3
# The overrides exist for host tests; only root can set the environment of this script.
SERVICE="${CRETLI_SCRIPT:-/data/adb/service.d/99-cretli-adb.sh}"
EARLY="${CRETLI_EARLY_SCRIPT:-/data/adb/post-fs-data.d/99-cretli-adb.sh}"
STATE_DIR="${CRETLI_STATE_DIR:-/data/adb/cretli-adb}"
NET="${CRETLI_PROC_NET:-/proc/net}"
OPEN_SECONDS=60
LOCK="$STATE_DIR/lock"
DISABLED="$STATE_DIR/disabled"
PIDFILE="$STATE_DIR/pid"

# Only new connections are dropped, so established sessions survive the closing of the window.
BLOCK="! -i lo -p tcp -m tcp --dport $PORT --tcp-flags FIN,SYN,RST,ACK SYN -j DROP"

ipt() { bin=$1; shift; "$bin" -w -t security "$@" 2>/dev/null; }

# Every state change runs under one lock, shared by all invocations of this script.
# mksh marks fd 9 close-on-exec. Duplicate it to a different fd for flock
# only. The subshell keeps fd 9 locked until the callback returns.
with_lock() {
  (
    exec 9>"$LOCK" || exit 6
    flock -x 8 8>&9 || exit 6
    "$@"
  )
}

# Our DROP must precede everything except our own expiring accept rules.
verify_one() {
  ipt "$1" -C INPUT $BLOCK || return 1
  case "$(ipt "$1" -S INPUT | grep '^-A' | grep -v 'cretli_' | head -n 1)" in
    *"--dport $PORT "*"-j DROP") return 0 ;;
  esac
  return 1
}

apply_one() {
  verify_one "$1" && return 0
  ipt "$1" -I INPUT 1 $BLOCK || return 1
  verify_one "$1"
}

# Fall back only if the kernel actually lacks IPv6 security. A failed
# insert/check on an existing security table must not select another backend.
no_security6() {
  ipt ip6tables -S INPUT >/dev/null && return 1
  names=$(cat "$NET/ip6_tables_names" 2>/dev/null) || return 1
  echo "$names" | grep -qx security && return 1
  echo "$names" | grep -qx mangle && echo "$names" | grep -qx filter
}

# No source, interface or flag exceptions, including link-local and fragments
# reassembled at local delivery. The second hook also covers port translation.
V6="-p tcp -m tcp --dport $PORT -m comment --comment cretli_v6 -j DROP"
FALLBACK="$STATE_DIR/ipv6-fallback"
verify6() {
  ip6tables -w -t "$1" -C "$2" $V6 2>/dev/null || return 1
  rules=$(ip6tables -w -t "$1" -S "$2" 2>/dev/null) || return 1
  first=$(echo "$rules" | grep '^-A ' | head -n 1 | sed 's/"cretli_v6"/cretli_v6/')
  [ "$first" = "-A $2 $V6" ]
}

apply6() {
  verify6 "$1" "$2" && return 0
  ip6tables -w -t "$1" -I "$2" 1 $V6 2>/dev/null && verify6 "$1" "$2"
}

verify_fallback() { verify6 mangle PREROUTING && verify6 filter INPUT; }

# 1: protection incomplete. 2: restored after primary loss, shut TCP down.
protect() {
  using_fallback=0
  failed=0
  apply_one iptables || failed=1
  if apply_one ip6tables; then return "$failed"; fi
  no_security6 || return 1
  using_fallback=1
  lost=0
  if [ -f "$FALLBACK" ] && ! verify6 mangle PREROUTING; then lost=1; fi

  # Neither a stale marker nor a failure at one hook may prevent the other DROP.
  touch "$FALLBACK" || failed=1
  apply6 mangle PREROUTING || failed=1
  apply6 filter INPUT || failed=1
  verify_fallback || failed=1
  [ "$failed" = 0 ] || return 1

  # At post-fs-data the marker survives reboot but the rules never do.
  if [ "$lost" = 1 ] && [ "$1" != early ]; then
    tcp_port_unset || return 2
    port_state
    [ $? -eq 1 ] || return 2
  fi
  return 0
}

remove6() {
  while ip6tables -w -t "$1" -D "$2" $V6 2>/dev/null; do :; done
  rules=$(ip6tables -w -t "$1" -S "$2" 2>/dev/null) || return 1
  case "$rules" in *cretli_v6*) return 1 ;; esac
  return 0
}

# The kernel's view of the port: 0 something listens, 1 nothing does, 2 unknown (a table
# could not be read). Only 0 confirms an open port and only 1 a closed one.
port_state() {
  state=1
  for table in "$NET/tcp" "$NET/tcp6"; do
    rows=$(cat "$table" 2>/dev/null) || { state=2; continue; }
    echo "$rows" | grep -Eq ":$PORT_HEX [0-9A-F]+:[0-9A-F]+ 0A "
    case $? in
      0) return 0 ;;
      1) ;;
      *) state=2 ;;
    esac
  done
  return $state
}

wait_listening() {
  for _ in 1 2 3 4 5; do port_state && return 0; sleep 1; done
  return 1
}

wait_closed() {
  for _ in 1 2 3 4 5; do
    port_state
    [ $? -eq 1 ] && return 0
    sleep 1
  done
  return 1
}

restart_adbd() { stop adbd && start adbd; }

# persist.adb.tcp.port makes adbd listen at boot; it must be gone, not just overwritten.
persist_clear() {
  [ -z "$(getprop persist.adb.tcp.port)" ] && return 0
  setprop persist.adb.tcp.port ""
  [ -z "$(getprop persist.adb.tcp.port)" ]
}

tcp_port_unset() {
  case "$(getprop service.adb.tcp.port)" in ''|-1|0) return 0 ;; esac
  return 1
}

enable_tcp() {
  [ "$(getprop service.adb.tcp.port)" = "$PORT" ] && return 0
  setprop service.adb.tcp.port $PORT || return 1
  [ "$(getprop service.adb.tcp.port)" = "$PORT" ] || return 1
  restart_adbd || return 1
  wait_listening
}

# Succeeds only when nothing listens on the port any more.
disable_tcp() {
  persist_clear || return 1
  tcp_port_unset || setprop service.adb.tcp.port -1 || return 1
  tcp_port_unset || return 1
  port_state
  [ $? -eq 1 ] && return 0
  restart_adbd || return 1
  wait_closed
}

# Without protection TCP ADB goes off; stopping adbd altogether is the last resort.
shut() { disable_tcp || stop adbd; }

# Fail closed: TCP ADB is enabled only after both address families are verified.
secure() {
  if [ -f "$DISABLED" ]; then
    protect
    shut
    return 1
  fi
  if protect && persist_clear; then
    if [ "$using_fallback" = 1 ]; then
      verify_fallback && enable_tcp && verify_fallback && return 0
      protect
      shut
      return 1
    fi
    enable_tcp
  else
    shut
    return 1
  fi
}

accept_rule() {
  echo "-s $1/32 -p tcp -m tcp --dport $PORT -m time --datestop $(date -u -d "@$2" +%Y-%m-%dT%H:%M:%S) -m comment --comment cretli_$2 -j ACCEPT"
}

# purge [now]: removes accept rules that expired before `now`; without it, all of them.
purge() {
  ipt iptables -S INPUT |
    sed -n 's/^-A INPUT -s \([0-9.]*\)\/32 .*cretli_\([0-9]*\).*/\1 \2/p' |
    while read -r ip expires; do
      if [ -z "$1" ] || [ "$1" -ge "$expires" ]; then
        ipt iptables -D INPUT $(accept_rule "$ip" "$expires")
      fi
    done
}

valid_ip() {
  case "$1" in ''|*[!0-9.]*) return 1 ;; esac
  o='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  echo "$1" | grep -Eq "^($o\.){3}$o\$"
}

watchdog_pid() {
  [ -f "$PIDFILE" ] || return 1
  read -r pid < "$PIDFILE"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  grep -q "cretli" "/proc/$pid/cmdline" 2>/dev/null || return 1
  echo "$pid"
}

stop_watchdog() {
  pid=$(watchdog_pid) && kill "$pid" 2>/dev/null
  rm -f "$PIDFILE"
}

# post-fs-data: before adbd and netd. setprop deadlocks here, hence resetprop.
do_early() {
  [ -z "$(getprop persist.adb.tcp.port)" ] || resetprop -p --delete persist.adb.tcp.port
  protect early && return 0
  tcp_port_unset || resetprop -n service.adb.tcp.port -1
  return 1
}

# Preflight of an installation: nothing gets installed or enabled unless this succeeds.
do_prepare() {
  protect
  result=$?
  # A staged install can finish immediately after a confirmed shutdown.
  if [ "$result" = 2 ] && disable_tcp && verify_fallback; then result=0; fi
  if [ "$result" = 0 ] && persist_clear; then
    rm -f "$DISABLED"
    [ ! -e "$DISABLED" ] && return 0
  fi
  shut
  echo "error=unprotected"
  return 4
}

do_tick() {
  [ -f "$SERVICE" ] || return 0
  secure
  purge "$(date +%s)"
}

do_open() {
  if [ ! -f "$SERVICE" ] || [ -f "$DISABLED" ]; then echo "error=not_installed"; return 3; fi
  secure || { echo "error=firewall"; return 4; }
  port_state
  case $? in
    0) ;;
    1) restart_adbd && wait_listening || { echo "error=not_listening"; return 7; } ;;
    *) echo "error=port_unknown"; return 7 ;;
  esac
  now=$(date +%s)
  purge "$now"
  rule=$(accept_rule "$1" $((now + OPEN_SECONDS)))
  ipt iptables -I INPUT 1 $rule && ipt iptables -C INPUT $rule || { echo "error=firewall"; return 4; }
  if [ "$using_fallback" = 1 ] && ! verify_fallback; then
    protect
    shut
    purge
    echo "error=firewall"
    return 4
  fi
  echo "ok=open"
}

do_disable() {
  # First, so that a failed disable can never be undone by the watchdog or a later boot.
  : > "$DISABLED"
  [ ! -f "$FALLBACK" ] || protect
  # Rules and scripts are removed only once nothing listens on TCP.
  disable_tcp || { echo "error=tcp_still_on"; return 5; }
  stop_watchdog
  purge
  for bin in iptables ip6tables; do
    while ipt "$bin" -D INPUT $BLOCK; do :; done
    ipt "$bin" -C INPUT $BLOCK && { echo "error=rules_left"; return 5; }
  done
  if [ -f "$FALLBACK" ]; then
    remove6 mangle PREROUTING && remove6 filter INPUT && rm -f "$FALLBACK" || { echo "error=rules_left"; return 5; }
  fi
  rm -f "$SERVICE" "$EARLY"
  if [ -e "$SERVICE" ] || [ -e "$EARLY" ]; then echo "error=script_left"; return 5; fi
  echo "ok=disabled"
}

mkdir -p "$STATE_DIR" || exit 6

case "$1" in
  '')
    case "$0" in */post-fs-data.d/*) with_lock do_early; exit ;; esac
    stop_watchdog
    echo $$ > "$PIDFILE"
    until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 2; done
    while [ -f "$SERVICE" ]; do
      with_lock do_tick
      [ -n "$CRETLI_ONCE" ] && break
      sleep 5
    done
    ;;
  prepare) with_lock do_prepare ;;
  open)
    valid_ip "$2" || { echo "error=bad_address"; exit 2; }
    with_lock do_open "$2"
    ;;
  disable) with_lock do_disable ;;
  status)
    if verify_one iptables && { verify_one ip6tables || { no_security6 && verify_fallback; }; }; then echo "firewall=ok"; else echo "firewall=missing"; fi
    echo "tcp=$(getprop service.adb.tcp.port)"
    port_state
    case $? in
      0) echo "listening=yes" ;;
      1) echo "listening=no" ;;
      *) echo "listening=unknown" ;;
    esac
    if watchdog_pid >/dev/null; then echo "watchdog=running"; else echo "watchdog=stopped"; fi
    ;;
  *)
    echo "error=usage"
    exit 1
    ;;
esac
