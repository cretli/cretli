"""Fixed local release verifier and update worker. Never run package hooks."""
import base64
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

BASE = Path('/var/lib/cretli-admin')
LIB = Path('/usr/local/lib/cretli-admin')
FILES = ('broker.py', 'gateway.py', 'confirm.html', 'swap-16g.sh')
LIMIT = 96000
COMMAND = ['/usr/bin/systemctl', 'start', '--no-block', 'cretli-admin-update.service']


def load_site(path):
    """Public, non-secret values written by install.sh. No built-in defaults: fail when invalid."""
    site = json.loads(path.read_bytes())
    if not isinstance(site, dict) or set(site) != {'parent', 'bind'}:
        raise ValueError('invalid-site')
    parent, bind = site['parent'], site['bind']
    if type(parent) is not str or not re.fullmatch(r'https://[a-z0-9.-]+(:[0-9]{1,5})?', parent):
        raise ValueError('invalid-site')
    if type(bind) is not str or str(ipaddress.IPv4Address(bind)) != bind:
        raise ValueError('invalid-site')
    return site


def atomic(path, content, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(content)
        os.fchmod(out.fileno(), mode)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def version(base):
    path = base / 'release-number'
    return int(path.read_text()) if path.exists() else 0


def verify(bundle, base):
    if not isinstance(bundle, str) or len(bundle) > LIMIT:
        raise ValueError()
    key = serialization.load_pem_public_key((base / 'release.pub').read_bytes())
    if not isinstance(key, Ed25519PublicKey):
        raise ValueError()
    raw = base64.b64decode(bundle, validate=True)
    data = raw[64:]
    key.verify(raw[:64], data)
    obj = json.loads(data)
    if set(obj) != {'format', 'version', 'files'} or obj['format'] != 'cretli-admin-1':
        raise ValueError()
    number = obj['version']
    if type(number) is not int or not version(base) < number < 2**53:
        raise ValueError()
    if not isinstance(obj['files'], dict) or set(obj['files']) != set(FILES):
        raise ValueError()
    for name in FILES:
        content = obj['files'][name]
        if not isinstance(content, str) or not content or '\x00' in content:
            raise ValueError()
        if name.endswith('.py'):
            compile(content, name, 'exec')
    return number, hashlib.sha256(data).hexdigest(), obj['files']


def load_state(base):
    path = base / 'update.json'
    return json.loads(path.read_bytes()) if path.exists() else {}


def save(base, state):
    atomic(base / 'update.json', json.dumps(state).encode())


def ticket_hash(token):
    if not re.fullmatch('[a-f0-9]{64}', token):
        raise ValueError()
    return hashlib.sha256(token.encode()).hexdigest()


def schedule(base, job, token):
    with (base / 'install.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _schedule(base, job, token)


def _schedule(base, job, token):
    if load_state(base).get('status') == 'running':
        raise ValueError()
    number, digest, _ = verify(job['bundle'], base)
    if digest != job['digest']:
        raise ValueError()
    state = dict(status='running', approvalMethod='phone' if 'phoneKey' in job else 'passkey',
                 token=ticket_hash(token), version=number, digest=digest,
                 id=job['id'], chat=job['chat'], started=int(time.time()))
    atomic(base / 'update.bundle', job['bundle'].encode())
    save(base, state)
    try:
        subprocess.run(COMMAND,
                       check=True, timeout=10)
    except Exception:
        finish(base, state, 1, 'Nie udało się uruchomić aktualizacji.')
        raise


def finish(base, state, code, output):
    state.update(status='done', result=dict(code=code, output=output), finished=int(time.time()))
    with (base / 'audit.jsonl').open('a') as log:
        entry = {k: state[k] for k in ('id', 'chat', 'version', 'digest')}
        log.write(json.dumps(dict(entry, action='admin_update', event='exit:' + str(code), time=int(time.time()))) + '\n')
        log.flush()
        os.fsync(log.fileno())
    save(base, state)


def restart():
    bind = load_site(LIB / 'site.json')['bind']
    subprocess.run(['/usr/bin/systemctl', 'restart', 'cretli-admin.service', 'cretli-admin-web.service'],
                   check=True, timeout=40)
    for _ in range(15):
        try:
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(2)
                sock.connect('/run/cretli-admin/broker.sock')
                sock.sendall(b'{"op":"health"}\n')
                if json.loads(sock.makefile('rb').readline(128)) != {'ready': True}:
                    raise ValueError()
            subprocess.run(['/usr/bin/curl', '-q', '--noproxy', '*', '-fsS', '--max-time', '3',
                            '--resolve', f'cretli-admin.local:9443:{bind}',
                            '--cacert', str(LIB / 'cretli-admin-ca.crt'), 'https://cretli-admin.local:9443/'],
                           check=True, stdout=subprocess.DEVNULL)
            return
        except (OSError, ValueError, subprocess.SubprocessError):
            time.sleep(1)
    raise RuntimeError('health-check')


def apply(base=BASE, lib=LIB, check=restart):
    state = load_state(base)
    if state.get('status') != 'running':
        return
    backup = base / 'previous'
    changed = False
    try:
        if not 0 <= time.time() - state['started'] <= 60:
            raise ValueError()
        number, digest, files = verify((base / 'update.bundle').read_text(), base)
        if digest != state['digest'] or number != state['version']:
            raise ValueError()
        backup.mkdir(exist_ok=True, mode=0o700)
        for name in FILES:
            atomic(backup / name, (lib / name).read_bytes())
        changed = True
        for name in FILES:
            atomic(lib / name, files[name].encode(), 0o700 if name.endswith('.sh') else 0o644)
        check()
        atomic(base / 'release-number', str(number).encode())
    except Exception:
        if not changed:
            finish(base, state, 1, 'Odrzucono aktualizację przed instalacją.')
            return
        try:
            for name in FILES:
                atomic(lib / name, (backup / name).read_bytes(), 0o700 if name.endswith('.sh') else 0o644)
            check()
        except Exception:
            finish(base, state, 2, 'Nie potwierdzono przywrócenia. Sprawdź usługi w Konsoli.')
            raise
        finish(base, state, 1, 'Przywrócono poprzednie pliki po błędzie aktualizacji.')
        return
    finish(base, state, 0, f'Zainstalowano Cretli Admin {number}. Usługi odpowiadają.')


if __name__ == '__main__':
    apply()
