"""Privileged local broker. Fixed argv vectors, plus `shell` commands the owner approved."""
import hashlib
import json
import os
import re
import secrets
import select
import socket
import socketserver
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fido2.utils import websafe_decode
from fido2.server import Fido2Server
from fido2.webauthn import AttestedCredentialData, ResidentKeyRequirement, UserVerificationRequirement

sys.path.insert(0, str(Path(__file__).resolve().parent))
import update

BASE = Path('/var/lib/cretli-admin')
RUN = Path('/run/cretli-admin')
SITE = Path(__file__).resolve().with_name('site.json')
RUNNER = '/usr/local/lib/cretli-admin/broker.py'
SHELL_DIR = RUN / 'shell'
SHELL_TTL = 300
SHELL_LIMIT = 900
SHELL_OUTPUT = 65536
MAX_CREDENTIALS = 8
SHELL_DESCRIPTION = ('Polecenie powłoki jako root z pełnymi uprawnieniami. Żądanie mógł wysłać dowolny '
                     'proces Twojego konta, także agent.')
# The only fields accepted after `request`: a shell job never changes.
SHELL_FIELDS = {'phone-begin': {'op', 'token', 'keyId'},
                'phone-approve': {'op', 'token', 'signature'},
                'status': {'op', 'token'}, 'cancel': {'op', 'token'},
                'begin': {'op', 'token', 'embedded'}, 'approve': {'op', 'token', 'response'}}
ACTIONS = {
    'admin_update': ('Aktualizacja Cretli Admin zastąpi kod działający jako root i zrestartuje usługi Admin.', update.COMMAND),
    'swap_16g': ('Zwiększenie /swapfile z 512 MiB do 16 GiB. Zajmie dodatkowe 15,5 GiB.', ['/usr/local/lib/cretli-admin/swap-16g.sh']),
    'smart_970': ('Odczyt dziennika błędów Samsung 970 EVO 500 GB.', ['/usr/sbin/smartctl', '-l', 'error']),
    'thermald_restart': ('Ponowne uruchomienie usługi thermald.', ['/usr/bin/systemctl', 'restart', 'thermald.service']),
    'trim_root': ('TRIM wolnego miejsca na systemowym SSD.', ['/usr/sbin/fstrim', '-v', '/']),
    'install_sysbench': ('Instalacja sysbench i wymaganych zależności ze skonfigurowanych repozytoriów APT. Pakiety mogą uruchamiać skrypty administratora.', ['/usr/bin/systemctl', 'start', 'cretli-admin-sysbench.service']),
    'apt_clean': ('Usunięcie pobranych archiwów APT bez usuwania zainstalowanych pakietów.', ['/usr/bin/apt-get', 'clean']),
}
UV = UserVerificationRequirement.REQUIRED


def check_context(response, embedded, parent=None):
    client = json.loads(websafe_decode(response['response']['clientDataJSON']))
    if client.get('crossOrigin', False) is not embedded:
        raise ValueError()
    if embedded and (not parent or client.get('topOrigin') != parent):
        raise ValueError()
    if not embedded and 'topOrigin' in client:
        raise ValueError()


def smart_target(root=Path('/sys/class/nvme')):
    matches = [p for p in root.iterdir() if re.fullmatch(r'nvme[0-9]+', p.name)
               and (p / 'model').read_text().strip() == 'Samsung SSD 970 EVO 500GB']
    if len(matches) != 1:
        raise ValueError('missing-or-ambiguous-device')
    device = matches[0]
    serial = (device / 'serial').read_bytes().strip()
    if not serial:
        raise ValueError('missing-serial')
    return '/dev/' + device.name, hashlib.sha256(serial).hexdigest()


def execute(action, target=None):
    if action == 'admin_update':
        raise ValueError()
    argv = ACTIONS[action][1]
    if action == 'smart_970':
        if smart_target() != target:
            raise ValueError('device-changed')
        argv = [*argv, target[0]]
    proc = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True,
                          env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'}, cwd='/')
    return dict(code=proc.returncode, output=(proc.stdout + proc.stderr)[-8192:].decode(errors='replace'))


def shell_job(data):
    """Syntax only: the broker cannot see the user's /home or /tmp."""
    kind = 'script' if 'script' in data else 'command'
    text, cwd, cwd_id = data[kind], data['cwd'], data['cwd_id']
    if (type(text) is not str or not 1 <= len(text) <= (16384 if kind == 'script' else 4096) or
            not re.fullmatch(r'[\x20-\x7e\n\t]+', text)):
        raise ValueError()
    if (type(cwd) is not str or not 1 <= len(cwd) <= 1024 or not re.fullmatch(r'[\x20-\x7e]+', cwd) or
            not cwd.startswith('/') or '//' in cwd or os.path.normpath(cwd) != cwd):
        raise ValueError()
    if (type(cwd_id) is not list or len(cwd_id) != 2 or
            any(type(n) is not int or not 0 <= n < 2**64 for n in cwd_id)):
        raise ValueError()
    return dict(kind=kind, text=text, cwd=cwd, cwd_id=list(cwd_id),
                sha256=hashlib.sha256(text.encode()).hexdigest())


class SystemdUnit:
    """Transient unit: own cgroup, no broker sandbox, runtime limit."""

    def __init__(self, limit=SHELL_LIMIT):
        self.limit = limit

    def name(self, job_id):
        return f'cretli-admin-shell-{job_id}.service'

    def argv(self, job_id):
        return ['/usr/bin/systemd-run', '--quiet', '--no-block', '--collect', '--unit=' + self.name(job_id),
                f'--property=RuntimeMaxSec={self.limit}', '--property=KillMode=control-group',
                '--property=TimeoutStopSec=10', '/usr/bin/python3', '-IB', RUNNER, '--run-shell', job_id]

    def call(self, argv, **options):
        # English messages for unit_missing().
        return subprocess.run(argv, check=True, timeout=10, stdin=subprocess.DEVNULL,
                              env={'LC_ALL': 'C', 'PATH': '/usr/bin:/bin'}, **options)

    def start(self, job_id):
        self.call(self.argv(job_id))

    def stop(self, job_id):
        self.call(['/usr/bin/systemctl', 'stop', '--no-block', self.name(job_id)])

    def active(self, job_id):
        state = self.call(['/usr/bin/systemctl', 'show', '-p', 'ActiveState', '--value', self.name(job_id)],
                          capture_output=True).stdout.strip()
        return state not in (b'inactive', b'failed')


def unit_missing(error):
    """Other failures prove nothing about the unit."""
    stderr = error.stderr or b''
    return b'not loaded' in stderr or b'could not be found' in stderr


def open_cwd(cwd, cwd_id):
    """Open the shown path without following symlinks; check its identity."""
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open('/', flags)
    try:
        for name in filter(None, cwd.split('/')):
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        if [info.st_dev, info.st_ino] != cwd_id:
            raise ValueError('cwd-changed')
    except BaseException:
        os.close(fd)
        raise
    return fd


def collect(argv, fd):
    """Return code and output tail. Waits for the process: descendants may keep the pipe open."""
    env = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', 'HOME': '/root',
           'DEBIAN_FRONTEND': 'noninteractive'}
    proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            env=env, preexec_fn=lambda: os.fchdir(fd))
    pipe = proc.stdout.fileno()
    tail = bytearray()
    eof = False

    def read(wait):
        nonlocal eof
        if eof or not select.select([pipe], [], [], wait)[0]:
            return False
        chunk = os.read(pipe, SHELL_OUTPUT)
        eof = not chunk
        tail.extend(chunk)
        del tail[:-SHELL_OUTPUT]
        return not eof

    while proc.poll() is None:
        if eof:
            time.sleep(0.05)
        else:
            read(0.05)
    # Bounded drain: a descendant may keep writing.
    until = time.monotonic() + 0.5
    while time.monotonic() < until and read(0):
        pass
    proc.stdout.close()
    code = proc.returncode
    return (128 - code if code < 0 else code), tail.decode(errors='replace')


def run_shell(job_id, shell_dir=SHELL_DIR, out=None):
    """`--run-shell <id>`, inside the unit."""
    if not re.fullmatch('[a-f0-9]{24}', job_id):
        raise ValueError()
    job = json.loads((shell_dir / f'{job_id}.json').read_bytes())
    fd = None
    try:
        try:
            fd = open_cwd(job['cwd'], job['cwd_id'])
        except (OSError, ValueError):
            result = dict(code=126, output='', reason='cwd-changed')
        else:
            argv = ['/bin/bash', '--noprofile', '--norc']
            if job['kind'] == 'script':
                # Root's own copy of the approved text. /run is noexec, so bash reads it.
                copy = shell_dir / f'{job_id}.sh'
                update.atomic(copy, job['text'].encode(), 0o700)
                argv.append(str(copy))
            else:
                argv += ['-c', job['text']]
            code, output = collect(argv, fd)
            result = dict(code=code, output=output, reason='exit')
    except Exception:
        result = dict(code=126, output='', reason='failed')
    finally:
        if fd is not None:
            os.close(fd)
    update.atomic(shell_dir / f'{job_id}.result', json.dumps(result).encode())
    # The journal gets the outcome only, never the command output.
    print(json.dumps(dict(id=job_id, code=result['code'], reason=result['reason'])), file=out, flush=True)
    return result


def start_thread(target):
    threading.Thread(target=target, daemon=True).start()


class Broker:
    def __init__(self, base, origin, run=execute, parent=None, shell_dir=SHELL_DIR, unit=None,
                 spawn=start_thread):
        self.base, self.origin, self.run = base, origin, run
        self.parent = parent
        self.shell_dir, self.spawn = shell_dir, spawn
        self.unit = unit or SystemdUnit()
        self.shell_limit, self.shell_grace, self.shell_startup, self.shell_poll = SHELL_LIMIT, 60, 10, 0.5
        self.shell_recheck, self.live_unit = 15, None
        self.key = base / 'credential'
        self.keys_dir = base / 'credentials'
        self.code = base / 'pair'
        self.server = Fido2Server({'id': origin.split('/')[2].split(':')[0], 'name': 'Cretli Admin'},
                                  verify_origin=lambda value: value == origin)
        self.lock = threading.Lock()
        self.pending = {}
        self.probes = {}
        self.revoke_auth = None
        self.phone_auth = None
        self.phone_offer = None
        self.add_auth = None
        self.enroll = None

    def credentials(self):
        """Return all registered passkeys (legacy single `credential` plus `credentials/*.cred`)."""
        items, seen = [], set()
        paths = ([self.key] if self.key.exists() else []) + (
            sorted(self.keys_dir.glob('*.cred')) if self.keys_dir.is_dir() else [])
        for path in paths:
            cred = AttestedCredentialData(path.read_bytes())
            if cred.credential_id not in seen:
                seen.add(cred.credential_id)
                items.append(cred)
        return items

    def save_credential(self, credential, audit=False):
        """Persist a new passkey without overwriting existing ones."""
        raw = bytes(credential)
        if not self.key.exists() and not (self.keys_dir.is_dir() and any(self.keys_dir.glob('*.cred'))):
            with self.key.open('xb') as f:
                f.write(raw)
        else:
            self.keys_dir.mkdir(mode=0o700, exist_ok=True)
            name = hashlib.sha256(credential.credential_id).hexdigest()[:24] + '.cred'
            path = self.keys_dir / name
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f:
                f.write(raw)
        if audit:
            self.audit(dict(id=hashlib.sha256(credential.credential_id).hexdigest()[:24], chat='setup', action='passkey'), 'key-added')

    def audit(self, job, event):
        row = {k: job[k] for k in ('id', 'chat', 'action')}
        if 'phoneKey' in job:
            row['phoneKey'] = job['phoneKey']
        if 'digest' in job:
            row.update(version=job['version'], digest=job['digest'])
        if job['action'] == 'shell':
            row.update(sha256=job['sha256'], cwd=job['cwd'])
            if job['kind'] == 'command':
                row['command'] = job['text']
        with (self.base / 'audit.jsonl').open('a') as log:
            log.write(json.dumps(dict(row, event=event, time=int(time.time()))) + '\n')
            log.flush()
            os.fsync(log.fileno())

    def expire(self):
        for token, job in list(self.pending.items()):
            if job['expires'] <= time.monotonic() and job['status'] != 'running':
                if job['status'] == 'pending':
                    self.audit(job, 'expired')
                del self.pending[token]

    def shell_files(self, job_id):
        return [self.shell_dir / f'{job_id}.{suffix}' for suffix in ('json', 'sh', 'result')]

    def finish_shell(self, job, result):
        """Release the job. The caller holds self.lock."""
        job.update(status='done', result=result, expires=time.monotonic() + 180)
        for path in self.shell_files(job['id']):
            path.unlink(missing_ok=True)
        self.audit(job, 'exit:' + str(result['code']) if result['reason'] == 'exit' else result['reason'])

    def stop_unit(self, job_id):
        # Only the state query proves a unit is gone.
        try:
            self.unit.stop(job_id)
        except (OSError, subprocess.SubprocessError):
            pass

    def unit_state(self, job_id):
        """True: active. False: confirmed inactive or absent. None: unknown."""
        try:
            return bool(self.unit.active(job_id))
        except subprocess.CalledProcessError as error:
            return False if unit_missing(error) else None
        except (OSError, subprocess.SubprocessError):
            return None

    def watch_unit(self, job, started, uncertain):
        """`uncertain`: the start call failed, yet the unit may run."""
        job_id = job['id']
        result_path = self.shell_files(job_id)[2]

        def outcome(reason):
            if result_path.exists():
                return json.loads(result_path.read_bytes())
            if reason == 'timeout':
                return dict(code=124, output='', reason=reason)
            return dict(code=126, output='', reason='cancelled' if job.get('cancel') else reason)

        if uncertain:
            self.stop_unit(job_id)
        seen = False
        while uncertain or not result_path.exists():
            elapsed = time.monotonic() - started
            if elapsed >= self.shell_limit + self.shell_grace:
                self.stop_unit(job_id)
                return outcome('timeout')
            active = self.unit_state(job_id)
            seen = seen or active is True
            if active is not False and (uncertain or job.get('cancel')):
                self.stop_unit(job_id)
            # A unit never seen active may still be queued, so wait out the startup window.
            if active is False and (seen or elapsed >= self.shell_startup):
                return outcome('timeout' if elapsed >= self.shell_limit else 'failed')
            time.sleep(self.shell_poll)
        return outcome('failed')

    def release_unit(self, job_id):
        """Keep the execution lock until the unit is confirmed gone."""
        delay = self.shell_poll
        while self.unit_state(job_id) is not False:
            self.stop_unit(job_id)
            time.sleep(delay)
            delay = min(delay * 2, self.shell_recheck)
        for path in self.shell_files(job_id):
            path.unlink(missing_ok=True)
        self.live_unit = None

    def supervise(self, job):
        """Run an approved job outside the socket thread."""
        job_id = job['id']
        record = self.shell_files(job_id)[0]
        result = dict(code=126, output='', reason='failed')
        uncertain = False
        # Launch under the lock so cancel cannot slip past.
        with self.lock:
            if job['status'] != 'running':
                return
            if job.get('cancel'):
                self.finish_shell(job, dict(result, reason='cancelled'))
                return
            try:
                self.shell_dir.mkdir(mode=0o700, exist_ok=True)
                fields = ('kind', 'text', 'cwd', 'cwd_id')
                update.atomic(record, json.dumps({k: job[k] for k in fields}).encode())
            except Exception:
                self.finish_shell(job, result)
                return
            # Before the start: a RuntimeMaxSec kill reads as timeout.
            started = time.monotonic()
            self.live_unit = job_id
            try:
                self.unit.start(job_id)
            except Exception:
                uncertain = True
            job['launched'] = True
        try:
            result = self.watch_unit(job, started, uncertain)
        except Exception:
            # Unreadable result.
            pass
        finally:
            try:
                with self.lock:
                    self.finish_shell(job, result)
            finally:
                self.release_unit(job_id)

    def dispatch(self, web, data):
        with self.lock:
            self.expire()
            op = data['op']
            state = update.load_state(self.base)
            if not web and op == 'status' and state and secrets.compare_digest(
                    state['token'], update.ticket_hash(data['token'])):
                if time.time() > state.get('finished', time.time()) + 600:
                    raise ValueError()
                reply = dict(status=state['status'], result=state.get('result'))
                if state.get('approvalMethod') in ('phone', 'passkey'):
                    reply['approvalMethod'] = state['approvalMethod']
                return reply
            if state.get('status') == 'running':
                raise ValueError()
            offer = self.phone_offer
            if offer and time.monotonic() >= offer['expires']:
                offer = self.phone_offer = None
            if web and op == 'setup':
                creds = self.credentials()
                return dict(paired=bool(creds), count=len(creds), max=MAX_CREDENTIALS,
                            phones=sorted(p.stem for p in self.keys_dir.glob('*.phone')
                                          if re.fullmatch('[a-f0-9]{64}', p.stem) and p.is_file()),
                            phone=offer['fingerprint'] if offer else None,
                            pairing=self.code.exists() and time.time() - self.code.stat().st_mtime <= 600)
            if web and op == 'pair':
                embedded = data.get('embedded', False)
                if type(embedded) is not bool:
                    raise ValueError()
                creds = self.credentials()
                if len(creds) >= MAX_CREDENTIALS or time.time() - self.code.stat().st_mtime > 600 or not secrets.compare_digest(
                        self.code.read_text().strip(), data['code']):
                    raise ValueError()
                user = {'id': secrets.token_bytes(32), 'name': 'Właściciel', 'displayName': 'Właściciel Cretli Admin'}
                options, state = self.server.register_begin(
                    user, credentials=creds, user_verification=UV,
                    resident_key_requirement=ResidentKeyRequirement.REQUIRED)
                self.enroll = embedded, state, time.monotonic() + 90, hashlib.sha256(self.code.read_bytes()).digest()
                return dict(options)
            if web and op == 'register':
                embedded, state, expires, digest = self.enroll
                self.enroll = None
                creds = self.credentials()
                if len(creds) >= MAX_CREDENTIALS or time.monotonic() >= expires:
                    raise ValueError()
                if digest is not None and (time.time() - self.code.stat().st_mtime > 600 or
                        not secrets.compare_digest(digest, hashlib.sha256(self.code.read_bytes()).digest())):
                    raise ValueError()
                check_context(data['response'], embedded, self.parent)
                credential = self.server.register_complete(state, data['response']).credential_data
                if not credential or any(c.credential_id == credential.credential_id for c in creds):
                    raise ValueError()
                self.save_credential(credential, audit=bool(creds))
                if digest is not None:
                    self.code.unlink(missing_ok=True)
                return {'status': 'paired', 'count': len(creds) + 1}
            creds = self.credentials()
            if not creds:
                raise FileNotFoundError()
            if web and op == 'revoke-begin':
                kid = data['keyId']
                embedded = data.get('embedded', False)
                if type(embedded) is not bool or (embedded and not self.parent):
                    raise ValueError()
                if not re.fullmatch('[a-f0-9]{64}', kid) or not (self.keys_dir / (kid + '.phone')).is_file():
                    raise ValueError()
                challenge = hashlib.sha256(b'cretli-phone-revoke-v1' + secrets.token_bytes(32) + kid.encode()).digest()
                options, auth = self.server.authenticate_begin(creds, user_verification=UV, challenge=challenge)
                ref = secrets.token_hex(16)
                self.revoke_auth = ref, auth, time.monotonic() + 90, kid, embedded
                return dict(ref=ref, options=dict(options), keyId=kid)
            if web and op == 'revoke-finish':
                if not self.revoke_auth:
                    raise ValueError()
                ref, auth, expires, kid, embedded = self.revoke_auth
                if ref != data['ref'] or time.monotonic() >= expires:
                    raise ValueError()
                self.revoke_auth = None
                check_context(data['response'], embedded, self.parent)
                self.server.authenticate_complete(auth, creds, data['response'])
                (self.keys_dir / (kid + '.phone')).unlink()
                self.phone_auth = self.phone_offer = None
                for pending in self.pending.values():
                    if pending.get('phone', (None,))[0] == kid:
                        pending.pop('phone')
                self.audit(dict(id=kid, chat='setup', action='phone'), 'key-revoked')
                return dict(status='revoked')
            if web and op in ('phone-status', 'phone-cancel'):
                if op == 'phone-status' and re.fullmatch('[0-9a-f]{64}', data['keyId']) and (
                        self.keys_dir / (data['keyId'] + '.phone')).is_file():
                    return dict(status='paired')
                if not offer or not secrets.compare_digest(offer['ticket'], data['ticket']):
                    return dict(status='expired')
                if op == 'phone-cancel':
                    self.phone_offer = None
                    return dict(status='cancelled')
                return dict(status='pending')
            if web and op in ('phone-pair', 'phone-offer', 'phone-confirm'):
                embedded = op == 'phone-confirm'
                if embedded:
                    if not offer or data['fingerprint'] != offer['fingerprint'] or not self.parent:
                        raise ValueError()
                    raw = offer['raw']
                else:
                    raw = websafe_decode(data['key'])
                if len(raw) != 91:
                    raise ValueError()
                key = serialization.load_der_public_key(raw)
                if (not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1)
                        or key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo) != raw):
                    raise ValueError()
                fingerprint = hashlib.sha256(raw).hexdigest()
                if op == 'phone-offer':
                    if (self.keys_dir / (fingerprint + '.phone')).is_file():
                        return dict(status='paired')
                    if offer:
                        raise ValueError()
                    ticket = secrets.token_hex(32)
                    self.phone_offer = dict(ticket=ticket, fingerprint=fingerprint, raw=raw,
                                            expires=time.monotonic() + 120)
                    return dict(status='pending', ticket=ticket)
                challenge = hashlib.sha256(b'cretli-phone-pair-v1' + secrets.token_bytes(32) + raw).digest()
                options, state = self.server.authenticate_begin(creds, user_verification=UV, challenge=challenge)
                ref = secrets.token_hex(16)
                self.phone_auth = ref, state, time.monotonic() + 120, fingerprint, raw, offer if embedded else None
                return dict(ref=ref, options=dict(options), fingerprint=fingerprint)
            if web and op == 'phone-register':
                if not self.phone_auth:
                    raise ValueError()
                ref, state, expires, fingerprint, raw, pending = self.phone_auth
                if data['ref'] != ref or time.monotonic() >= expires:
                    raise ValueError()
                self.phone_auth = None
                if pending and pending is not offer:
                    raise ValueError()
                check_context(data['response'], bool(pending), self.parent)
                self.server.authenticate_complete(state, creds, data['response'])
                self.keys_dir.mkdir(mode=0o700, exist_ok=True)
                path = self.keys_dir / (fingerprint + '.phone')
                if not path.exists():
                    if len(list(self.keys_dir.glob('*.phone'))) >= MAX_CREDENTIALS:
                        raise ValueError()
                    with path.open('xb') as f:
                        f.write(raw)
                    self.audit(dict(id=fingerprint, chat='setup', action='phone'), 'key-added')
                if pending:
                    self.phone_offer = None
                return dict(status='paired')
            # Adding another passkey requires verifying an existing passkey with UV first.
            if web and op == 'add-begin':
                embedded = data.get('embedded', False)
                if type(embedded) is not bool or len(creds) >= MAX_CREDENTIALS:
                    raise ValueError()
                options, challenge = self.server.authenticate_begin(creds, user_verification=UV)
                ref = secrets.token_hex(16)
                self.add_auth = ref, embedded, challenge, time.monotonic() + 90
                return dict(ref=ref, options=dict(options))
            if web and op == 'add-verify':
                if not self.add_auth:
                    raise ValueError()
                ref, embedded, challenge, expires = self.add_auth
                self.add_auth = None
                if not secrets.compare_digest(ref, data.get('ref', '')) or time.monotonic() >= expires or len(creds) >= MAX_CREDENTIALS:
                    raise ValueError()
                check_context(data['response'], embedded, self.parent)
                self.server.authenticate_complete(challenge, creds, data['response'])
                user = {'id': secrets.token_bytes(32), 'name': 'Właściciel', 'displayName': 'Właściciel Cretli Admin'}
                options, state = self.server.register_begin(
                    user, credentials=creds, user_verification=UV,
                    resident_key_requirement=ResidentKeyRequirement.REQUIRED)
                self.enroll = embedded, state, time.monotonic() + 90, None
                return dict(options)
            # Test challenges never enter the command queue.
            if web and op == 'probe':
                now = time.monotonic()
                self.probes = {k: v for k, v in self.probes.items() if v[0] > now}
                if len(self.probes) >= 16:
                    raise ValueError()
                options, challenge = self.server.authenticate_begin(creds, user_verification=UV)
                ref = secrets.token_hex(16)
                self.probes[ref] = (now + 90, challenge)
                return dict(ref=ref, options=dict(options))
            if web and op == 'verify-probe':
                expires, challenge = self.probes.pop(data['ref'])
                check_context(data['response'], True, self.parent)
                self.server.authenticate_complete(challenge, creds, data['response'])
                if time.monotonic() >= expires:
                    raise ValueError()
                return dict(status='verified')
            if not web and op == 'request':
                is_update = data['action'] == 'admin_update'
                is_shell = data['action'] == 'shell'
                fields = {'op', 'action', 'chat'}
                if is_update:
                    fields.add('bundle')
                if is_shell:
                    fields |= {'cwd', 'cwd_id', 'script' if 'script' in data else 'command'}
                if set(data) != fields or any(
                        j['status'] in ('pending', 'running') and (is_update or j['action'] == 'admin_update')
                        for j in self.pending.values()):
                    raise ValueError()
                action, chat = data['action'], data['chat']
                if (action not in ACTIONS and not is_shell) or not re.fullmatch('[a-zA-Z0-9-]{1,128}', chat) or len(self.pending) >= 24:
                    raise ValueError()
                token = secrets.token_hex(32)
                job = dict(id=secrets.token_hex(12), action=action, chat=chat, status='pending',
                           expires=time.monotonic() + (SHELL_TTL if is_shell else 120))
                if is_shell:
                    job.update(shell_job(data), description=SHELL_DESCRIPTION)
                else:
                    job['description'] = ACTIONS[action][0]
                if is_update:
                    number, digest, _ = update.verify(data['bundle'], self.base)
                    job.update(version=number, digest=digest, bundle=data['bundle'])
                    job['description'] += f' Wersja {number}. Sprawdź SHA-256 wydania przed zgodą.\n{digest}'
                if action == 'smart_970':
                    job['target'] = smart_target()
                self.audit(job, 'requested')
                self.pending[token] = job
                reply = dict(token=token, origin=self.origin, description=job['description'], id=job['id'])
                if is_shell:
                    reply['sha256'] = job['sha256']
                return reply
            token = data['token']
            job = self.pending[token]
            is_shell = job['action'] == 'shell'
            if is_shell and not set(data) <= SHELL_FIELDS.get(op, set()):
                raise ValueError()
            if not web and op == 'status':
                reply = dict(status=job['status'], result=job.get('result'))
                if job['status'] in ('running', 'done'):
                    reply['approvalMethod'] = 'phone' if 'phoneKey' in job else 'passkey'
                return reply
            if is_shell and not web and op == 'cancel' and job['status'] == 'running':
                job['cancel'] = True
                if job.get('launched'):
                    self.stop_unit(job['id'])
                return {'status': 'cancelling'}
            if job['status'] != 'pending':
                raise ValueError()
            if not web and op == 'cancel':
                self.audit(job, 'cancelled')
                del self.pending[token]
                return {'status': 'cancelled'}
            argv = None if is_shell else ACTIONS[job['action']][1]
            if 'target' in job:
                argv = [*argv, job['target'][0]]
            if web and op == 'phone-begin':
                kid = data['keyId']
                if not re.fullmatch('[0-9a-f]{64}', kid) or not (self.keys_dir / (kid + '.phone')).is_file():
                    raise ValueError()
                payload = json.dumps(dict(purpose='cretli-admin-v1', nonce=secrets.token_hex(32),
                                          keyId=kid, id=job['id'], chat=job['chat'], action=job['action'],
                                          description=job['description'], cwd=job.get('cwd', '/'),
                                          sha256=job.get('sha256', ''), kind=job.get('kind', 'argv'),
                                          command=job['text'] if is_shell else ' '.join(argv)))
                job.pop('state', None)
                job['phone'] = kid, payload
                return dict(payload=payload)
            if web and op == 'begin':
                job.pop('phone', None)
                embedded = data.get('embedded', False)
                if type(embedded) is not bool:
                    raise ValueError()
                job['embedded'] = embedded
                binding = json.dumps([self.parent if embedded else None, job['id'], job['chat'], job['action'], argv, job.get('target'), job.get('digest'), job.get('sha256'), job.get('cwd'), token]).encode()
                challenge = hashlib.sha256(secrets.token_bytes(32) + binding).digest()
                options, job['state'] = self.server.authenticate_begin(creds, user_verification=UV, challenge=challenge)
                reply = dict(options=dict(options), description=job['description'], chat=job['chat'], id=job['id'])
                if is_shell:
                    reply.update(action='shell', cwd=job['cwd'], sha256=job['sha256'])
                    reply[job['kind']] = job['text']
                else:
                    reply['command'] = ' '.join(argv)
                return reply
            if (not web or op not in ('approve', 'phone-approve') or self.live_unit or
                    any(j['status'] == 'running' for j in self.pending.values())):
                raise ValueError()
            if op == 'phone-approve':
                if 'phone' not in job:
                    raise ValueError()
                kid, payload = job.pop('phone')
                raw = (self.keys_dir / (kid + '.phone')).read_bytes()
                if hashlib.sha256(raw).hexdigest() != kid:
                    raise ValueError()
                key = serialization.load_der_public_key(raw)
                key.verify(websafe_decode(data['signature']), payload.encode(), ec.ECDSA(hashes.SHA256()))
                job['phoneKey'] = kid
            else:
                challenge_state = job.pop('state')
                check_context(data['response'], job['embedded'], self.parent)
                self.server.authenticate_complete(challenge_state, creds, data['response'])
            if time.monotonic() >= job['expires']:
                raise ValueError()
            self.audit(job, 'approved')
            if job['action'] == 'admin_update':
                del self.pending[token]
                try:
                    update.schedule(self.base, job, token)
                except Exception:
                    self.audit(job, 'schedule-failed')
                    raise
                return dict(status='running')
            job['status'] = 'running'
            if is_shell:
                try:
                    self.spawn(lambda: self.supervise(job))
                except Exception:
                    # Nothing started: supervise() needs this lock.
                    self.finish_shell(job, dict(code=126, output='', reason='failed'))
                    return dict(status='done', code=126)
                return dict(status='running')
        try:
            result = self.run(job['action'], job.get('target'))
        except Exception:
            result = dict(code=-1, output='Nie udało się wykonać operacji.')
        with self.lock:
            job.update(status='done', result=result, expires=time.monotonic() + 180)
            self.audit(job, 'exit:' + str(result['code']))
        return dict(status='done', code=result['code'])


class LocalServer(socketserver.ThreadingUnixStreamServer):
    def verify_request(self, request, address):
        _, uid, _ = struct.unpack('3i', request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        return uid in (0, config['uid'], config['web'])

    def service_actions(self):
        with broker.lock:
            broker.expire()


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.request.settimeout(5)
        _, uid, _ = struct.unpack('3i', self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid == 0:
            if self.rfile.readline(128) == b'{"op":"health"}\n':
                self.wfile.write(b'{"ready":true}\n')
            return
        if uid not in (config['uid'], config['web']):
            return
        try:
            result = broker.dispatch(uid == config['web'], json.loads(self.rfile.readline(131073)))
        except Exception:
            result = {'error': 'refused'}
        self.wfile.write(json.dumps(result).encode() + b'\n')


def build(base=BASE, site=SITE):
    """Load the installed configuration; a missing or invalid site.json stops the start."""
    parent = update.load_site(site)['parent']
    config = json.loads((base / 'config.json').read_text())
    return config, Broker(base, config['origin'], parent=parent)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--run-shell'] and len(sys.argv) == 3:
        run_shell(sys.argv[2])
        sys.exit(0)
    config, broker = build()
    path = RUN / 'broker.sock'
    path.unlink(missing_ok=True)
    with LocalServer(str(path), Handler) as server:
        path.chmod(0o666)
        server.serve_forever()
