#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
unset OPENSSL_CONF OPENSSL_MODULES
cd -- "$(dirname -- "$0")"
usage() {
  echo 'Użycie: sudo ./install.sh --cretli-origin https://your-pc:3011 --lan-address ADRES_IPV4 [--add-key | --reset-pairing | --trust-release-key SHA256]' >&2
  exit 2
}
# Arguments are validated before the privilege check and before anything is written.
cretli_origin='' lan='' mode='' fingerprint=''
while (($#)); do
  case $1 in
    --cretli-origin) [[ $# -ge 2 && -z $cretli_origin ]] || usage; cretli_origin=$2; shift 2 ;;
    --lan-address) [[ $# -ge 2 && -z $lan ]] || usage; lan=$2; shift 2 ;;
    --add-key|--reset-pairing) [[ -z $mode ]] || usage; mode=$1; shift ;;
    --trust-release-key) [[ $# -ge 2 && -z $mode && $2 =~ ^[a-f0-9]{64}$ ]] || usage; mode=$1; fingerprint=$2; shift 2 ;;
    *) usage ;;
  esac
done
[[ $cretli_origin =~ ^https://[a-z0-9.-]+(:[0-9]{1,5})?$ ]] || usage
octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
[[ $lan =~ ^$octet\.$octet\.$octet\.$octet$ ]] || usage
[[ $EUID == 0 && -n ${SUDO_USER:-} && $SUDO_USER != root ]] || { echo 'Uruchom instalator przez sudo z konta właściciela.'; exit 1; }
uid=$(id -u -- "$SUDO_USER")
[[ $uid -gt 0 ]]
test -t 1 && test -t 0 || { echo 'Uruchom w lokalnej Konsoli.'; exit 1; }
ip -4 -o addr show | grep -qF " inet $lan/" || { echo "Adres $lan nie jest przypisany do tego komputera." >&2; exit 1; }
/usr/bin/python3 -I -c 'from fido2.server import Fido2Server; from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey' || { echo 'Zainstaluj python3-fido2 oraz avahi-utils.'; exit 1; }
test -x /usr/bin/avahi-publish-address
base=/var/lib/cretli-admin
lib=/usr/local/lib/cretli-admin
install -d -o root -g root -m700 "$base"
install -d -o root -g root -m755 "$lib"
stage=$(mktemp -d /run/cretli-install.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
install -m600 broker.py gateway.py confirm.html update.py cadmin.py swap-16g.sh cretli-admin{,-web,-mdns,-sysbench,-update}.service SHA256SUMS "$stage/"
if [[ $mode == --trust-release-key ]]; then
  install -m600 release.pub "$stage/"
fi
cd "$stage"
sha256sum -c SHA256SUMS
if [[ $mode == --trust-release-key ]]; then
  printf '%s  release.pub\n' "$fingerprint" | sha256sum -c -
  /usr/bin/python3 -I - <<'PYKEY'
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from pathlib import Path
data = Path('release.pub').read_bytes()
key = serialization.load_pem_public_key(data)
if not isinstance(key, Ed25519PublicKey) or key.public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo) != data:
    raise SystemExit('Wymagany publiczny klucz Ed25519 w formacie PEM.')
PYKEY
fi
exec 9>"$base/install.lock"
flock -n 9 || exit 1
state=$(systemctl show -p ActiveState --value cretli-admin-update.service)
if [[ $state != inactive && $state != failed ]]; then
  echo 'Poczekaj na zakończenie aktualizacji.'
  exit 1
fi
systemctl stop cretli-admin-web.service cretli-admin.service 2>/dev/null || {
  [[ ! -e /etc/systemd/system/cretli-admin.service ]] || exit 1
}
if [[ -e $base/update.json ]]; then
  mv -T "$base/update.json" "$base/update-$(date +%s%N).json"
fi
if [[ $mode == --trust-release-key ]]; then
  install -m600 release.pub "$base/"
fi
if [[ $mode == --reset-pairing ]]; then
  rm -f -- "$base/pair"
  revoked=false
  if [[ -e $base/credential ]]; then
    mv -T "$base/credential" "$base/revoked-$(date +%s%N)"
    revoked=true
  fi
  if [[ -d $base/credentials ]]; then
    mv -T "$base/credentials" "$base/revoked-dir-$(date +%s%N)"
    revoked=true
  fi
  if [[ $revoked == true ]]; then
    echo 'Poprzednie klucze zostały wycofane. Sprawdź dziennik operacji administratora.'
  fi
fi
if ! id cretli-admin-dns >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin cretli-admin-dns
fi
if ! id cretli-admin-web >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin cretli-admin-web
fi
web=$(id -u cretli-admin-web)
dns=$(id -u cretli-admin-dns)
[[ $web -gt 0 && $web -lt 1000 && $dns -gt 0 && $dns -lt 1000 && $dns != "$web" ]]
printf '{"uid":%s,"web":%s,"origin":"https://cretli-admin.local:9443"}\n' "$uid" "$web" > "$base/config.json"
printf '{"parent":"%s","bind":"%s"}\n' "$cretli_origin" "$lan" > site.json
printf 'CRETLI_ADMIN_LAN_ADDRESS=%s\n' "$lan" > mdns.env
install -m644 broker.py gateway.py confirm.html update.py site.json mdns.env "$lib/"
install -o root -g root -m755 cadmin.py /usr/local/bin/cadmin
install -m700 swap-16g.sh "$lib/"
install -m644 cretli-admin*.service /etc/systemd/system/
if [[ ! -s $base/server.key ]]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 370 -subj '/CN=Cretli Admin local CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout ca.key -out ca.crt
  openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -subj '/CN=cretli-admin.local' -keyout server.key -out server.csr
  printf '%s\n' 'subjectAltName=DNS:cretli-admin.local' 'basicConstraints=critical,CA:FALSE' 'extendedKeyUsage=serverAuth' 'keyUsage=critical,digitalSignature' > ext
  openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -extfile ext -out server.crt
  openssl verify -CAfile ca.crt -verify_hostname cretli-admin.local server.crt
  rm ca.key
  install -m644 ca.crt "$lib/cretli-admin-ca.crt"
  install -m600 server.crt server.key "$base/"
fi
systemctl daemon-reload
systemctl enable cretli-admin.service cretli-admin-web.service
systemctl restart cretli-admin.service cretli-admin-mdns.service cretli-admin-web.service
ready=false
for attempt in {1..10}; do
  if systemctl is-active --quiet cretli-admin-mdns.service &&
      timeout 3 getent ahostsv4 cretli-admin.local | awk -v lan="$lan" 'NR==1 {match_ip=($1==lan)} END {exit !match_ip}' &&
      curl -q --noproxy '*' -4 --max-time 4 --cacert "$lib/cretli-admin-ca.crt" -fs https://cretli-admin.local:9443/ >/dev/null &&
      systemctl is-active --quiet cretli-admin.service && [[ -S /run/cretli-admin/broker.sock ]]; then
    ready=true
    break
  fi
  sleep 1
done
if [[ $ready != true ]]; then
  echo 'Test mDNS lub HTTPS nie powiódł się. Nie utworzono kodu parowania.' >&2
  systemctl status cretli-admin{,-web,-mdns}.service --no-pager || true
  exit 1
fi
exec 9>&-
echo 'Nazwa cretli-admin.local i połączenie HTTPS działają.'
echo "Certyfikat do zaufanego importu na urządzeniu właściciela: $lib/cretli-admin-ca.crt"
openssl x509 -in "$lib/cretli-admin-ca.crt" -noout -fingerprint -sha256
if [[ $mode == --add-key || (! -e $base/credential && ! -d $base/credentials) ]]; then
  echo 'Po imporcie certyfikatu otwórz w Cretli Ustawienia → Połączenie → LAN → Administracja systemem. Po wygenerowaniu kodu wybierz „Sprawdź ponownie”.'
  read -r -p 'Naciśnij Enter, aby wyświetlić poufny kod parowania. Nie kopiuj go do czatu. ' _
  openssl rand -hex 16 > "$base/pair"
  printf '\033[?1049h\033[2J\033[H'
  trap 'printf "\033[?1049l"; rm -rf -- "$stage"' EXIT
  echo 'Kod ważny 10 minut. Wpisz go wyłącznie w ramce Cretli Admin lub na https://cretli-admin.local:9443/'
  cat "$base/pair"
  read -r -p 'Naciśnij Enter, aby ukryć kod. ' _
fi
