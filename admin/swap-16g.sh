#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
die() { printf '%s\n' "$1" >&2; exit 1; }
file=/swapfile
target=$((16 * 1024**3))
case ${1:-} in
  --check) ;;
  '') (( EUID == 0 )) || die 'Uruchom skrypt z sudo albo użyj opcji --check.' ;;
  *) die 'Dozwolony argument to --check.' ;;
esac
[[ -f $file && ! -L $file && $(stat -c '%u:%a:%h' "$file") == 0:600:1 ]] || die 'Nietypowy plik wymiany.'
[[ $(findmnt -no FSTYPE /) == ext4 ]] || die 'Wymagany system plików ext4.'
awk '$1=="/swapfile" && $3=="swap" {ok=1} END{exit !ok}' /etc/fstab || die 'Brak wpisu /swapfile w fstab.'
size=$(stat -c %s "$file")
active() { awk '$1=="/swapfile"{ok=1} END{exit !ok}' /proc/swaps; }
active || die 'Plik /swapfile nie jest aktywny.'
if (( size == target )); then swapon --show; exit 0; fi
(( size == 512 * 1024**2 )) || die 'Rozmiar pliku uległ zmianie. Sprawdź konfigurację.'
[[ $(cat /sys/power/resume) == 0:0 ]] && ! grep -Eq '(^| )resume(_offset)?=' /proc/cmdline || die 'Wykryto konfigurację hibernacji.'
(( $(df -B1 --output=avail / | tail -1) > target + 4*1024**3 )) || die 'Za mało miejsca na dysku.'
awk '/^MemAvailable:/{ok=$2>2097152} END{exit !ok}' /proc/meminfo || die 'Za mało dostępnej pamięci RAM.'
awk '$1=="/swapfile" && $4==0 {ok=1} END{exit !ok}' /proc/swaps || die 'Plik wymiany jest używany. Spróbuj przy mniejszym obciążeniu.'
if [[ ${1:-} == --check ]]; then
  echo 'Sprawdzenie zakończone. Można zwiększyć /swapfile z 512 MiB do 16 GiB.'
  exit 0
fi
exec 9>/run/kubuntu-swap-16g.lock
flock -n 9 || die 'Inna operacja jest w toku.'
[[ $(stat -c %s "$file") == "$size" ]] || die 'Rozmiar zmienił się podczas sprawdzania.'
tmp=$(mktemp /swapfile.new.XXXXXXXX)
cleanup() {
  if ! active; then
    if [[ $(stat -c %s "$file") == "$target" ]]; then
      mv --exchange --no-copy -T "$tmp" "$file" || return 1
    fi
    swapon "$file" || return 1
  fi
  rm -f -- "$tmp"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
dd if=/dev/zero of="$tmp" bs=16M count=1024 conv=fsync status=progress
mkswap "$tmp"
sync -f "$tmp"
swapoff "$file"
mv --exchange --no-copy -T "$tmp" "$file"
swapon "$file"
swapon --show
