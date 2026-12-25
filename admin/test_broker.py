import hashlib
import io
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fido2 import cbor
from fido2.cose import ES256
from fido2.utils import websafe_encode as enc
import broker
import update
from fido2.webauthn import AttestedCredentialData
from broker import Broker, build, run_shell, smart_target, execute
from unittest.mock import patch

ORIGIN = 'https://cretli-admin.local:9443'
PARENT = 'https://your-pc:3011'
RP = hashlib.sha256(b'cretli-admin.local').digest()


def client_data(kind, options, origin=ORIGIN):
    return json.dumps({'type': 'webauthn.' + kind, 'challenge': options['publicKey']['challenge'], 'origin': origin}).encode()


class FakeUnit:
    """Stands in for systemd: records calls, never starts a process."""

    def __init__(self):
        self.started, self.stopped, self.running, self.on_start, self.on_stop = [], [], False, None, None

    def start(self, job_id):
        self.started.append(job_id)
        if self.on_start:
            self.on_start(job_id)

    def stop(self, job_id):
        self.stopped.append(job_id)
        if self.on_stop:
            self.on_stop(job_id)
        self.running = False

    def active(self, job_id):
        return self.running


class Tests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.runs = []
        self.units = FakeUnit()
        self.spawned = []
        self.b = Broker(Path(tmp.name), ORIGIN, lambda action, target: self.runs.append(action) or dict(code=0),
                        parent=PARENT, shell_dir=Path(tmp.name) / 'shell', unit=self.units,
                        spawn=self.spawned.append)
        self.b.shell_poll = 0.01
        self.b.code.write_text('pair-secret')
        self.key = ec.generate_private_key(ec.SECP256R1())
        with self.assertRaises(ValueError):
            self.b.dispatch(True, dict(op='pair', code='bad'))
        options = self.b.dispatch(True, dict(op='pair', code='pair-secret'))
        user = json.loads(json.dumps(options))['publicKey']['user']
        self.assertTrue(all(user.get(field) for field in ('id', 'name', 'displayName')))
        auth = RP + bytes([69]) + bytes(20) + b'\x00\x02id' + cbor.encode(ES256.from_cryptography_key(self.key.public_key()))
        att = cbor.encode({'fmt':'none','authData':auth,'attStmt':{}})
        response = dict(type='public-key',rawId=enc(b'id'),response=dict(
            clientDataJSON=enc(client_data('create',options)),attestationObject=enc(att)))
        self.b.dispatch(True, dict(op='register',response=response))
        self.assertFalse(self.b.code.exists())

    def request(self, action='trim_root'):
        return self.b.dispatch(False, dict(op='request', action=action, chat='test'))['token']

    def sign(self, token, flags=5, origin=ORIGIN, embedded=False, context=None):
        opts = self.b.dispatch(True, dict(op='begin',token=token,embedded=embedded))['options']
        data = client_data('get', opts, origin)
        if context:
            data = json.dumps({**json.loads(data), **context}).encode()
        auth = RP + bytes([flags]) + bytes(4)
        sig = self.key.sign(auth + hashlib.sha256(data).digest(),ec.ECDSA(hashes.SHA256()))
        return dict(op='approve',token=token,response=dict(type='public-key',rawId=enc(b'id'),response=dict(
            clientDataJSON=enc(data), authenticatorData=enc(auth),signature=enc(sig))))

    def test_embedded_phone_offer(self):
        raw = ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        kid = hashlib.sha256(raw).hexdigest()
        def send(op, **args):
            return self.b.dispatch(True, dict(op=op, **args))
        for case in ('cancel', 'expiry', 'wrong-origin', 'success'):
            ticket = send('phone-offer', key=enc(raw))['ticket']
            self.assertEqual(send('setup')['phone'], kid)
            self.assertEqual(send('phone-status', ticket=ticket, keyId=kid)['status'], 'pending')
            with self.assertRaises(ValueError):
                send('phone-offer', key=enc(raw))
            with self.assertRaises(ValueError):
                send('phone-confirm', fingerprint='0'*64)
            pair = send('phone-confirm', fingerprint=kid)
            client = json.loads(client_data('get', pair['options']))
            client.update(crossOrigin=True, topOrigin=ORIGIN if case == 'wrong-origin' else PARENT)
            data = json.dumps(client).encode()
            auth = RP + bytes([5]) + bytes(4)
            sig = self.key.sign(auth + hashlib.sha256(data).digest(), ec.ECDSA(hashes.SHA256()))
            response = dict(type='public-key', rawId=enc(b'id'), response=dict(
                clientDataJSON=enc(data), authenticatorData=enc(auth), signature=enc(sig)))
            if case == 'cancel':
                send('phone-cancel', ticket=ticket)
            if case == 'expiry':
                self.b.phone_offer['expires'] = 0
            if case == 'success':
                send('phone-register', ref=pair['ref'], response=response)
                self.assertEqual(send('phone-status', ticket=ticket, keyId=kid)['status'], 'paired')
                self.assertEqual(send('phone-offer', key=enc(raw))['status'], 'paired')
            with self.assertRaises(ValueError):
                send('phone-register', ref=pair['ref'], response=response)
            if case != 'success':
                self.assertFalse((self.b.keys_dir / (kid + '.phone')).exists())
                send('phone-cancel', ticket=ticket)
            self.assertIsNone(send('setup')['phone'])

    def test_phone_pair_review_and_revocation(self):
        phone = ec.generate_private_key(ec.SECP256R1())
        raw = phone.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        kid = hashlib.sha256(raw).hexdigest()
        token = self.request()
        begin = dict(op='phone-begin', token=token, keyId=kid)
        with self.assertRaises(ValueError):
            self.b.dispatch(True, begin)
        for flags in (1, 5):
            pair = self.b.dispatch(True, dict(op='phone-pair', key=enc(raw)))
            self.assertEqual(pair['fingerprint'], kid)
            data = client_data('get', pair['options'])
            auth = RP + bytes([flags]) + bytes(4)
            sig = self.key.sign(auth + hashlib.sha256(data).digest(), ec.ECDSA(hashes.SHA256()))
            msg = dict(op='phone-register', ref=pair['ref'], response=dict(type='public-key',
                       rawId=enc(b'id'), response=dict(clientDataJSON=enc(data),
                       authenticatorData=enc(auth), signature=enc(sig))))
            if flags == 1:
                with self.assertRaises(ValueError):
                    self.b.dispatch(True, msg)
            else:
                self.assertEqual(self.b.dispatch(True, msg)['status'], 'paired')
        self.assertEqual(self.runs, [])
        def approve(payload):
            signature = phone.sign(payload.encode(), ec.ECDSA(hashes.SHA256()))
            return dict(op='phone-approve', token=begin['token'], signature=enc(signature))
        payload = self.b.dispatch(True, begin)['payload']
        with self.assertRaises(InvalidSignature):
            self.b.dispatch(True, approve(payload + ' '))
        fresh = self.b.dispatch(True, begin)['payload']
        self.assertNotEqual(fresh, payload)
        with self.assertRaises(InvalidSignature):
            self.b.dispatch(True, approve(payload))
        msg = approve(self.b.dispatch(True, begin)['payload'])
        self.assertEqual(self.b.dispatch(True, msg)['status'], 'done')
        with self.assertRaises(ValueError):
            self.b.dispatch(True, msg)
        self.assertEqual(self.runs, ['trim_root'])
        cwd = self.b.base
        stat = cwd.stat()
        begin['token'] = self.b.dispatch(False, dict(op='request', action='shell', chat='test',
            command='echo ok', cwd=str(cwd), cwd_id=[stat.st_dev, stat.st_ino]))['token']
        payload = self.b.dispatch(True, begin)['payload']
        self.assertEqual(json.loads(payload)['command'], 'echo ok')
        self.assertEqual(json.loads(payload)['cwd'], str(cwd))
        self.assertEqual(self.b.dispatch(False, dict(op='status', token=token))['approvalMethod'], 'phone')
        self.assertEqual(self.b.dispatch(True, dict(op='setup'))['phones'], [kid])

        def revoke_response(flags):
            revoke = self.b.dispatch(True, dict(op='revoke-begin', keyId=kid))
            data = client_data('get', revoke['options'])
            auth = RP + bytes([flags]) + bytes(4)
            sig = self.key.sign(auth + hashlib.sha256(data).digest(), ec.ECDSA(hashes.SHA256()))
            return dict(op='revoke-finish', ref=revoke['ref'], response=dict(type='public-key',
                          rawId=enc(b'id'), response=dict(clientDataJSON=enc(data),
                          authenticatorData=enc(auth), signature=enc(sig))))

        with self.assertRaises(ValueError):
            self.b.dispatch(True, revoke_response(1))
        self.assertTrue((self.b.keys_dir / (kid + '.phone')).exists())
        finish = revoke_response(5)
        self.assertEqual(self.b.dispatch(True, finish)['status'], 'revoked')
        self.assertEqual(self.b.dispatch(True, dict(op='setup'))['phones'], [])
        with self.assertRaises(ValueError):
            self.b.dispatch(True, finish)
        with self.assertRaises(ValueError):
            self.b.dispatch(True, begin)
        with self.assertRaises(ValueError):
            self.b.dispatch(True, approve(payload))
        self.assertEqual(self.spawned, [])

    def test_probe_is_embedded_single_use_and_never_runs(self):
        self.assertTrue(self.b.dispatch(True, dict(op='setup'))['paired'])
        for parent in ('https://wrong.invalid', PARENT):
            probe = self.b.dispatch(True, dict(op='probe'))
            data = json.dumps({**json.loads(client_data('get', probe['options'])),
                               'crossOrigin': True, 'topOrigin': parent}).encode()
            auth = RP + bytes([5]) + bytes(4)
            sig = self.key.sign(auth + hashlib.sha256(data).digest(), ec.ECDSA(hashes.SHA256()))
            msg = dict(op='verify-probe', ref=probe['ref'], response=dict(type='public-key',
                       rawId=enc(b'id'), response=dict(clientDataJSON=enc(data),
                       authenticatorData=enc(auth), signature=enc(sig))))
            if parent == PARENT:
                self.assertEqual(self.b.dispatch(True, msg)['status'], 'verified')
            else:
                with self.assertRaises(ValueError):
                    self.b.dispatch(True, msg)
            with self.assertRaises(KeyError):
                self.b.dispatch(True, msg)
        self.assertEqual(self.runs, [])
        self.assertEqual(self.b.pending, {})

    def test_rotation_invalidates_open_registration(self):
        with tempfile.TemporaryDirectory() as tmp:
            fresh = Broker(Path(tmp), ORIGIN)
            fresh.code.write_text('first')
            fresh.dispatch(True, dict(op='pair', code='first'))
            fresh.code.write_text('second')
            with self.assertRaises(ValueError):
                fresh.dispatch(True, dict(op='register'))
            self.assertFalse(fresh.key.exists())
            with self.assertRaises(ValueError):
                fresh.dispatch(True, dict(op='pair', code='first'))
            self.assertIn('publicKey', fresh.dispatch(True, dict(op='pair', code='second')))

    def test_smart_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, model in [('nvme1', 'Lexar SSD NM790 4TB'), ('nvme3', 'Samsung SSD 970 EVO 500GB')]:
                (root / name).mkdir()
                (root / name / 'model').write_text(model)
                (root / name / 'serial').write_text('test')
            target = smart_target(root)
            self.assertEqual(target[0], '/dev/nvme3')
            (root / 'nvme3').rename(root / 'nvme0')
            self.assertEqual(smart_target(root)[0], '/dev/nvme0')
            with patch('broker.smart_target', return_value=smart_target(root)), patch('broker.subprocess.run') as run:
                with self.assertRaises(ValueError):
                    execute('smart_970', target)
                run.assert_not_called()
            (root / 'nvme1' / 'model').write_text('Samsung SSD 970 EVO 500GB')
            with self.assertRaises(ValueError):
                smart_target(root)
            with self.assertRaises(ValueError):
                smart_target(root / 'nvme0')

    def test_smart_display(self):
        with patch('broker.smart_target', return_value=('/dev/nvme3', 'digest')):
            token = self.request('smart_970')
            info = self.b.dispatch(True, dict(op='begin', token=token))
            self.assertEqual(info['command'], '/usr/sbin/smartctl -l error /dev/nvme3')

    def test_frame_context(self):
        token = self.request()
        valid = dict(crossOrigin=True, topOrigin=PARENT)
        for context in ({}, dict(crossOrigin=True), dict(valid, topOrigin=PARENT+'.invalid'),
                        dict(valid, crossOrigin=False)):
            with self.assertRaises(ValueError):
                self.b.dispatch(True, self.sign(token, embedded=True, context=context))
        with self.assertRaises(ValueError):
            self.b.dispatch(True, self.sign(token, context=valid))
        self.assertFalse(self.runs)
        self.b.dispatch(True, self.sign(token, embedded=True, context=valid))
        self.assertEqual(self.runs, ['trim_root'])

    def test_once(self):
        token = self.request()
        proof = self.sign(token)
        with self.assertRaises(ValueError):
            self.b.dispatch(False,proof)
        self.b.dispatch(True,proof)
        with self.assertRaises(ValueError):
            self.b.dispatch(True,proof)

    def test_multiple_credentials_add_via_existing_key_and_approve(self):
        self.assertEqual(self.b.dispatch(True, dict(op='setup'))['count'], 1)
        # Adding a key requires verifying an existing key with matching context first.
        begin = self.b.dispatch(True, dict(op='add-begin', embedded=False))
        data = client_data('get', begin['options'])
        auth = RP + bytes([5]) + bytes(4)
        sig = self.key.sign(auth + hashlib.sha256(data).digest(), ec.ECDSA(hashes.SHA256()))
        resp = dict(type='public-key', rawId=enc(b'id'), response=dict(
            clientDataJSON=enc(data), authenticatorData=enc(auth), signature=enc(sig)))
        reg = self.b.dispatch(True, dict(op='add-verify', ref=begin['ref'], response=resp))
        self.assertIn('publicKey', reg)
        self.assertEqual(len(reg['publicKey']['excludeCredentials']), 1)

        # Register a second key and verify both keys can approve requests.
        key2 = ec.generate_private_key(ec.SECP256R1())
        cred2 = AttestedCredentialData.create(bytes(16), b'id2', ES256.from_cryptography_key(key2.public_key()))
        fake_reg = type('Auth', (), {'credential_data': cred2})()
        reg_client = json.dumps({'type': 'webauthn.create', 'challenge': reg['publicKey']['challenge'],
                                 'origin': ORIGIN}).encode()
        with patch.object(self.b.server, 'register_complete', return_value=fake_reg):
            saved = self.b.dispatch(True, dict(op='register', response=dict(
                response=dict(clientDataJSON=enc(reg_client)))))
        self.assertEqual(saved, dict(status='paired', count=2))
        self.assertEqual(self.b.dispatch(True, dict(op='setup'))['count'], 2)

        # Approve a request using the second key.
        token = self.request()
        opts = self.b.dispatch(True, dict(op='begin', token=token, embedded=False))['options']
        self.assertEqual(len(opts['publicKey']['allowCredentials']), 2)
        d2 = client_data('get', opts)
        a2 = RP + bytes([5]) + bytes(4)
        s2 = key2.sign(a2 + hashlib.sha256(d2).digest(), ec.ECDSA(hashes.SHA256()))
        self.b.dispatch(True, dict(op='approve', token=token, response=dict(
            type='public-key', rawId=enc(b'id2'), response=dict(
                clientDataJSON=enc(d2), authenticatorData=enc(a2), signature=enc(s2)))))
        self.assertEqual(self.runs, ['trim_root'])

        # Wrong context on add-verify is rejected.
        b2 = self.b.dispatch(True, dict(op='add-begin', embedded=True))
        bad_data = json.dumps({**json.loads(client_data('get', b2['options'])),
                               'crossOrigin': True, 'topOrigin': 'https://evil.invalid'}).encode()
        bad_sig = self.key.sign(auth + hashlib.sha256(bad_data).digest(), ec.ECDSA(hashes.SHA256()))
        with self.assertRaises(ValueError):
            self.b.dispatch(True, dict(op='add-verify', ref=b2['ref'], response=dict(
                type='public-key', rawId=enc(b'id'), response=dict(
                    clientDataJSON=enc(bad_data), authenticatorData=enc(auth), signature=enc(bad_sig)))))
        self.assertEqual(self.runs,['trim_root'])
        self.assertEqual(self.b.dispatch(False,dict(op='status',token=token))['result']['code'],0)

    def test_rejections(self):
        token = self.request()
        other = self.request('swap_16g')
        self.sign(other)
        with self.assertRaises(ValueError):
            self.b.dispatch(True,dict(self.sign(token),token=other))
        for args in [dict(flags=1),dict(origin='https://example.org')]:
            with self.assertRaises(ValueError):
                self.b.dispatch(True,self.sign(token,**args))
        with self.assertRaises(ValueError):
            self.request('bash')
        proof = self.sign(token)
        self.b.dispatch(False,dict(op='cancel',token=token))
        with self.assertRaises(KeyError):
            self.b.dispatch(True,proof)
        proof = self.sign(other)
        self.b.pending[other]['expires'] = 0
        with self.assertRaises(KeyError):
            self.b.dispatch(True,proof)
        self.assertFalse(self.runs)


class Shell(unittest.TestCase):
    """The `shell` action and the `--run-shell` runner."""

    def setUp(self):
        fixture = Tests()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        self.sign, self.b, self.units, self.spawned = fixture.sign, fixture.b, fixture.units, fixture.spawned
        self.runs = fixture.runs
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(os.path.realpath(tmp.name))
        self.work = self.dir / 'work'
        self.work.mkdir()

    def message(self, **over):
        info = os.stat(self.work)
        data = dict(op='request', action='shell', chat='terminal-1', cwd=str(self.work),
                    cwd_id=[info.st_dev, info.st_ino])
        data.update(over)
        if 'script' not in data:
            data.setdefault('command', 'echo ok')
        return data

    def request(self, **over):
        return self.b.dispatch(False, self.message(**over))['token']

    def approve(self, token):
        self.assertEqual(self.b.dispatch(True, self.sign(token))['status'], 'running')

    def status(self, token):
        return self.b.dispatch(False, dict(op='status', token=token))

    def run_job(self, text, kind='command', cwd=None, out=None):
        shell_dir = self.dir / 'run'
        shell_dir.mkdir(exist_ok=True)
        info = os.stat(cwd or self.work)
        job = dict(kind=kind, text=text, cwd=str(cwd or self.work), cwd_id=[info.st_dev, info.st_ino])
        (shell_dir / ('a' * 24 + '.json')).write_text(json.dumps(job))
        return run_shell('a' * 24, shell_dir, out or io.StringIO())

    def test_web_account_cannot_request(self):
        with self.assertRaises(Exception):
            self.b.dispatch(True, self.message())
        self.assertEqual(self.b.pending, {})

    def test_request_validation(self):
        bad = [dict(command=text) for text in ('a\u202e', '\u05d0', '\u3164', 'a\x00', 'a\r', 'a\x1b', '', 'a' * 4097, 1)]
        bad += [dict(script='a' * 16385), dict(script='\u00f3'), dict(command='a', script='b'), dict(extra=1)]
        bad += [dict(cwd=cwd) for cwd in ('relative', '/a/../b', '/a//b', '//a', '/a/.', '/a/', '/a\nb', '/' + 'a' * 1024)]
        bad += [dict(cwd_id=value) for value in ([1], [1, 2, 3], [-1, 2], ['1', 2], [True, 2], [1.0, 2], 'x')]
        for over in bad:
            with self.subTest(over=over), self.assertRaises(ValueError):
                self.request(**over)
        self.assertEqual(self.b.pending, {})
        self.request(command='a' * 4096)
        self.request(script='a\tb\n' * 4096, cwd='/')

    def test_shown_content_is_what_runs(self):
        text = 'printf "%s\\n" hi\n\tid -u'
        ticket = self.b.dispatch(False, self.message(command=text))
        token = ticket['token']
        shown = self.b.dispatch(True, dict(op='begin', token=token))
        self.assertEqual(shown['command'], text)
        self.assertEqual(shown['cwd'], str(self.work))
        self.assertEqual(shown['sha256'], hashlib.sha256(text.encode()).hexdigest())
        self.assertEqual(ticket['sha256'], shown['sha256'])
        approval = self.sign(token)
        for message in (dict(approval, command='id'), dict(approval, cwd='/'), dict(approval, script='id')):
            with self.assertRaises(ValueError):
                self.b.dispatch(True, message)
        for extra in ('command', 'cwd', 'script'):
            with self.assertRaises(ValueError):
                self.b.dispatch(True, dict(op='begin', token=token, **{extra: 'x'}))
            with self.assertRaises(ValueError):
                self.b.dispatch(False, dict(op='cancel', token=token, **{extra: 'x'}))
        seen = []

        def unit_start(job_id):
            record = json.loads((self.b.shell_dir / f'{job_id}.json').read_text())
            seen.append(record)
            (self.b.shell_dir / f'{job_id}.result').write_text(
                json.dumps(dict(code=3, output='out', reason='exit')))
        self.units.on_start = unit_start
        self.b.dispatch(True, approval)
        self.spawned.pop()()
        self.assertEqual(hashlib.sha256(seen[0]['text'].encode()).hexdigest(), shown['sha256'])
        self.assertEqual(self.status(token), dict(status='done', approvalMethod='passkey', result=dict(code=3, output='out', reason='exit')))
        self.assertEqual(list(self.b.shell_dir.iterdir()), [])
        audit = [json.loads(line) for line in (self.b.base / 'audit.jsonl').read_text().splitlines()]
        self.assertEqual([row['event'] for row in audit], ['requested', 'approved', 'exit:3'])
        self.assertTrue(all(row['command'] == text and row['sha256'] == shown['sha256'] and
                            row['cwd'] == str(self.work) and row['chat'] == 'terminal-1' for row in audit))
        self.assertNotIn('out', [row.get('output') for row in audit])

    def test_script_audit_has_no_script_text(self):
        token = self.request(script='echo secret-marker')
        self.assertEqual(self.b.dispatch(True, dict(op='begin', token=token))['script'], 'echo secret-marker')
        self.assertNotIn('secret-marker', (self.b.base / 'audit.jsonl').read_text())

    def test_approve_is_single_use(self):
        token = self.request()
        approval = self.sign(token)
        self.b.dispatch(True, approval)
        with self.assertRaises(ValueError):
            self.b.dispatch(True, approval)
        self.assertEqual(len(self.spawned), 1)

    def test_approve_after_300_seconds(self):
        with patch('broker.time.monotonic', return_value=1000.0):
            token = self.request()
            approval = self.sign(token)
        with patch('broker.time.monotonic', return_value=1299.0):
            self.b.dispatch(False, dict(op='status', token=token))
        with patch('broker.time.monotonic', return_value=1300.0), self.assertRaises(KeyError):
            self.b.dispatch(True, approval)
        self.assertEqual(self.spawned, [])

    def test_embedded_begin_and_approve_enforces_top_origin(self):
        token = self.request()
        begin = self.b.dispatch(True, dict(op='begin', token=token, embedded=True))
        self.assertEqual(begin['action'], 'shell')
        self.assertEqual(begin['cwd'], str(self.work))
        for bad in (dict(crossOrigin=False), dict(crossOrigin=True), dict(crossOrigin=True, topOrigin='https://evil:3011')):
            t = self.request()
            with self.assertRaises(ValueError):
                self.b.dispatch(True, self.sign(t, embedded=True, context=bad))
        self.units.on_start = lambda job_id: (self.b.shell_dir / f'{job_id}.result').write_text(
            json.dumps(dict(code=0, output='ok', reason='exit')))
        valid = dict(crossOrigin=True, topOrigin=PARENT)
        self.assertEqual(self.b.dispatch(True, self.sign(token, embedded=True, context=valid)), dict(status='running'))
        self.spawned.pop()()
        self.assertEqual(self.status(token)['result']['code'], 0)

    def test_approve_returns_at_once_and_times_out(self):
        first, second = self.request(), self.request(command='id')
        self.units.running = True
        self.b.shell_limit, self.b.shell_grace = 0.05, 0.05
        self.approve(first)
        self.assertEqual(self.status(first)['status'], 'running')
        approval = self.sign(second)
        with self.assertRaises(ValueError):
            self.b.dispatch(True, approval)
        self.spawned.pop()()
        self.assertEqual(self.status(first)['result']['reason'], 'timeout')
        self.assertEqual(self.status(first)['result']['code'], 124)
        self.assertEqual(len(self.units.stopped), 1)
        self.approve(second)

    def test_unit_that_dies_without_result(self):
        token = self.request()
        self.b.shell_startup = 0.02
        self.approve(token)
        self.spawned.pop()()
        self.assertEqual(self.status(token)['result']['reason'], 'failed')

    def test_uncertain_start_keeps_the_job_until_the_unit_is_gone(self):
        first, second = self.request(), self.request(command='id')

        def timed_out(job_id):
            self.units.running = True
            raise subprocess.TimeoutExpired('systemd-run', 10)

        stop_fails = [True]

        def stop(job_id):
            if stop_fails[0]:
                raise subprocess.CalledProcessError(1, 'systemctl', stderr=b'Failed to connect to bus')

        self.units.on_start, self.units.on_stop = timed_out, stop
        self.approve(first)
        worker = threading.Thread(target=self.spawned.pop())
        worker.start()
        for _ in range(500):
            if len(self.units.stopped) >= 3:
                break
            time.sleep(0.01)
        self.assertGreaterEqual(len(self.units.stopped), 3)  # retried while the unit stays active
        self.assertEqual(self.status(first)['status'], 'running')
        with self.assertRaises(ValueError):
            self.b.dispatch(True, self.sign(second))
        stop_fails[0] = False
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(self.status(first)['result']['reason'], 'failed')
        self.units.on_start = None
        self.approve(second)

    def test_uncertain_start_with_unknown_state_is_held_until_the_cap(self):
        def broken(job_id):
            raise subprocess.CalledProcessError(1, 'systemd-run')

        def unknown(job_id):
            raise subprocess.CalledProcessError(1, 'systemctl', stderr=b'Failed to connect to bus')

        token = self.request()
        self.units.on_start, self.units.active = broken, unknown
        self.b.shell_startup, self.b.shell_limit, self.b.shell_grace = 0.01, 0.2, 0.05
        self.approve(token)
        started = time.monotonic()
        self.b.shell_recheck = 0.01
        second = self.request(command='id')
        worker = threading.Thread(target=self.spawned.pop(), daemon=True)
        worker.start()
        self.wait_for(lambda: self.status(token)['status'] == 'done')
        self.assertGreaterEqual(time.monotonic() - started, 0.25)
        self.assertEqual(self.status(token)['result']['reason'], 'timeout')
        self.assert_locked(second)
        self.units.active = lambda job_id: False
        worker.join(5)
        self.assertIsNone(self.b.live_unit)

    def test_missing_unit_finalizes_promptly(self):
        def missing(job_id):
            raise subprocess.CalledProcessError(1, 'systemctl', stderr=b'Unit x.service could not be found.')

        token = self.request()
        self.units.active = missing
        self.b.shell_startup = 0.02
        self.approve(token)
        started = time.monotonic()
        self.spawned.pop()()
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.status(token)['result']['reason'], 'failed')

    def test_failing_final_stop_keeps_the_timeout(self):
        def fail(job_id):
            raise subprocess.CalledProcessError(5, 'systemctl', stderr=b'Unit x.service not loaded.')

        token = self.request()
        self.units.running, self.units.on_stop = True, fail
        self.b.shell_limit, self.b.shell_grace, self.b.shell_recheck = 0.05, 0.02, 0.01
        second = self.request(command='id')
        self.approve(token)
        worker = threading.Thread(target=self.spawned.pop(), daemon=True)
        worker.start()
        self.wait_for(lambda: self.status(token)['status'] == 'done')
        result = self.status(token)['result']
        self.assertEqual((result['code'], result['reason']), (124, 'timeout'))
        self.assert_locked(second)
        self.units.running = False
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.approve(second)

    def test_live_unit_blocks_every_root_operation(self):
        def fail(job_id):
            raise subprocess.CalledProcessError(1, 'systemctl', stderr=b'Failed to connect to bus')

        token = self.request()
        self.units.running, self.units.on_stop = True, fail
        self.b.shell_limit, self.b.shell_grace, self.b.shell_recheck = 0.05, 0.02, 0.01
        self.approve(token)
        worker = threading.Thread(target=self.spawned.pop(), daemon=True)
        worker.start()
        self.wait_for(lambda: self.status(token)['status'] == 'done')

        def refused(data):
            job = self.b.dispatch(False, data)['token']  # requests stay allowed
            with self.assertRaises(ValueError):
                self.b.dispatch(True, self.sign(job))
            self.assertEqual(self.b.pending[job]['status'], 'pending')
            return job

        with patch('broker.update.verify', return_value=(2, 'digest', {})), patch('broker.update.schedule') as start:
            job = refused(dict(op='request', action='admin_update', chat='test', bundle='signed'))
            self.b.dispatch(False, dict(op='cancel', token=job))
            start.assert_not_called()
        job = refused(dict(op='request', action='apt_clean', chat='test'))
        self.assertEqual(self.runs, [])
        self.units.running = False
        worker.join(5)
        self.assertIsNone(self.b.live_unit)
        self.assertEqual(self.b.dispatch(True, self.sign(job))['status'], 'done')
        self.assertEqual(self.runs, ['apt_clean'])

    def test_cancel_with_failing_stop_reports_the_real_result(self):
        def fail(job_id):
            raise subprocess.CalledProcessError(1, 'systemctl', stderr=b'Failed to connect to bus')

        token = self.request()
        self.units.on_stop, self.units.active = fail, lambda job_id: fail(job_id)
        self.approve(token)
        worker = threading.Thread(target=self.spawned.pop(), daemon=True)
        worker.start()
        self.wait_for(lambda: self.units.started)
        self.assertEqual(self.b.dispatch(False, dict(op='cancel', token=token)), dict(status='cancelling'))
        self.wait_for(lambda: len(self.units.stopped) >= 3)  # retried while the state is unknown
        self.assertEqual(self.status(token)['status'], 'running')
        done = dict(code=0, output='finished', reason='exit')
        self.units.active = lambda job_id: False
        (self.b.shell_dir / f'{self.units.started[0]}.result').write_text(json.dumps(done))
        worker.join(5)
        self.assertEqual(self.status(token)['result'], done)
        self.assertIsNone(self.b.live_unit)

    def test_state_query_keeps_stderr_for_classification(self):
        error = subprocess.CalledProcessError(1, 'systemctl', stderr=b'Unit x could not be found.')
        with patch('broker.subprocess.run', side_effect=error) as run:
            self.b.unit = broker.SystemdUnit()
            self.assertIs(self.b.unit_state('a' * 24), False)
        self.assertTrue(run.call_args.kwargs['capture_output'] and run.call_args.kwargs['check'])

    def test_every_unit_call_uses_the_c_locale(self):
        unit = broker.SystemdUnit()
        with patch('broker.subprocess.run') as run:
            run.return_value.stdout = b'inactive\n'
            unit.start('a' * 24)
            unit.stop('a' * 24)
            self.assertFalse(unit.active('a' * 24))
        self.assertEqual(run.call_count, 3)
        for call in run.call_args_list:
            self.assertEqual(call.kwargs['env'], {'LC_ALL': 'C', 'PATH': '/usr/bin:/bin'})

    def test_spawn_failure_releases_the_job(self):
        first, second = self.request(), self.request(command='id')
        queued = []

        def refuse(target):
            queued.append(target)
            raise RuntimeError("can't start new thread")

        self.b.spawn = refuse
        self.assertEqual(self.b.dispatch(True, self.sign(first)), dict(status='done', code=126))
        self.assertEqual(self.status(first)['result']['reason'], 'failed')
        queued[0]()  # a thread that started anyway must not launch a released job
        self.assertEqual(self.units.started, [])
        self.b.spawn = self.spawned.append
        self.approve(second)

    def test_cwd_spaces_are_kept_exactly(self):
        token = self.request(cwd='/tmp/demo ')
        self.assertEqual(self.b.dispatch(True, dict(op='begin', token=token))['cwd'], '/tmp/demo ')

    def test_cancel_before_unit_start(self):
        token = self.request()
        self.approve(token)
        self.assertEqual(self.b.dispatch(False, dict(op='cancel', token=token))['status'], 'cancelling')
        self.spawned.pop()()
        self.assertEqual(self.units.started, [])
        self.assertEqual(self.status(token)['result']['reason'], 'cancelled')

    def wait_for(self, condition):
        for _ in range(500):
            if condition():
                return
            time.sleep(0.01)
        self.fail('timed out')

    def assert_locked(self, token):
        self.assertIsNotNone(self.b.live_unit)
        with self.assertRaises(ValueError):
            self.b.dispatch(True, self.sign(token))
        self.assertEqual(self.spawned, [])

    def test_cancel_running_unit(self):
        token = self.request()
        self.units.running = True
        self.approve(token)
        worker = threading.Thread(target=self.spawned.pop())
        worker.start()
        for _ in range(200):
            if self.units.started:
                break
            time.sleep(0.01)
        self.b.dispatch(False, dict(op='cancel', token=token))
        worker.join(5)
        self.assertFalse(worker.is_alive())
        self.assertEqual(set(self.units.stopped), set(self.units.started))
        self.assertEqual(self.status(token)['result']['reason'], 'cancelled')

    def test_unit_arguments(self):
        argv = broker.SystemdUnit().argv('a' * 24)
        self.assertEqual(argv[0], '/usr/bin/systemd-run')
        for item in ('--unit=cretli-admin-shell-' + 'a' * 24 + '.service', '--collect', '--no-block',
                     '--property=RuntimeMaxSec=900', '--property=KillMode=control-group'):
            self.assertIn(item, argv)
        self.assertEqual(argv[-2:], ['--run-shell', 'a' * 24])

    def test_update_in_progress_refuses_shell(self):
        update.save(self.b.base, dict(status='running', token='0' * 64))
        with self.assertRaises(ValueError):
            self.request()

    def test_run_shell_cwd_changes(self):
        marker = self.dir / 'ran'
        command = f'touch {marker}'
        real = self.dir / 'real'
        (real / 'sub').mkdir(parents=True)
        link = self.dir / 'link'
        link.symlink_to(real)

        def run(cwd, cwd_id):
            shell_dir = self.dir / 'run'
            shell_dir.mkdir(exist_ok=True)
            (shell_dir / ('a' * 24 + '.json')).write_text(
                json.dumps(dict(kind='command', text=command, cwd=str(cwd), cwd_id=cwd_id)))
            return run_shell('a' * 24, shell_dir, io.StringIO())

        def identity(path):
            info = os.stat(path)
            return [info.st_dev, info.st_ino]
        before = identity(self.work)
        self.work.rename(self.dir / 'old')
        self.work.mkdir()
        cases = [(self.dir / 'missing', before), (link, identity(real)), (link / 'sub', identity(real / 'sub')),
                 (self.work, before)]
        for cwd, cwd_id in cases:
            with self.subTest(cwd=cwd):
                result = run(cwd, cwd_id)
                self.assertEqual((result['code'], result['reason']), (126, 'cwd-changed'))
                self.assertFalse(marker.exists())
        self.assertEqual(run(self.work, identity(self.work))['code'], 0)
        self.assertTrue(marker.exists())

    def test_run_shell_environment_and_cwd(self):
        result = self.run_job('pwd; echo "$HOME $DEBIAN_FRONTEND"; cat; echo err >&2; exit 7')
        self.assertEqual(result['code'], 7)
        self.assertEqual(result['output'], f'{self.work}\n/root noninteractive\nerr\n')

    def test_run_shell_uses_the_approved_script(self):
        source = self.dir / 'user.sh'
        source.write_text('echo approved')
        token = self.request(script=source.read_text())
        records = []

        def unit_start(job_id):
            records.append(run_shell(job_id, self.b.shell_dir, io.StringIO()))
        self.units.on_start = unit_start
        source.write_text('echo replaced')
        self.approve(token)
        self.spawned.pop()()
        self.assertEqual(records[0]['output'], 'approved\n')
        self.assertEqual(self.status(token)['result']['output'], 'approved\n')
        self.assertEqual(list(self.b.shell_dir.iterdir()), [])

    def test_run_shell_output_tail_and_journal_line(self):
        out = io.StringIO()
        result = self.run_job('head -c 1048576 /dev/zero | tr "\\0" a; echo END', out=out)
        self.assertEqual(len(result['output']), 65536)
        self.assertTrue(result['output'].endswith('aEND\n'))
        self.assertEqual(out.getvalue(), json.dumps(dict(id='a' * 24, code=0, reason='exit')) + '\n')

    def test_run_shell_does_not_wait_for_descendants(self):
        started = time.monotonic()
        result = self.run_job('sleep 20 & echo $!; echo ok')
        self.addCleanup(os.kill, int(result['output'].split()[0]), 9)
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual(result['code'], 0)
        self.assertTrue(result['output'].endswith('ok\n'))

    def test_largest_messages_fit_the_transport_limits(self):
        cwd = '/' + '\\' * 1023
        compact = lambda value: len(json.dumps(value).encode()) + 1
        for text in ('"' * 16384, '\\' * 16384, '\n' * 16384):
            request = self.message(script=text, cwd=cwd, cwd_id=[2**64 - 1, 2**64 - 1], chat='a' * 128)
            token = self.b.dispatch(False, request)['token']
            shown = self.b.dispatch(True, dict(op='begin', token=token))
            self.assertEqual(shown['script'], text)
            self.assertLessEqual(compact(request), 65537)  # broker socket read
            self.assertLessEqual(compact(dict(op='begin', token=token, embedded=False)), 60000)  # gateway POST
            self.assertLessEqual(compact(shown), 65536)  # gateway reply read
            self.b.pending.clear()


class Startup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.site = self.base / 'site.json'
        (self.base / 'config.json').write_text(json.dumps(dict(uid=1, web=2, origin=ORIGIN)))

    def test_missing_or_invalid_site_stops_the_start(self):
        with self.assertRaises(OSError):
            build(self.base, self.site)
        good = dict(parent=PARENT, bind='192.0.2.10')
        for bad in ('{', '[]', '{}', dict(good, parent='http://your-pc:3011'), dict(good, parent=PARENT + '/'),
                    dict(good, parent="https://a' b"), dict(good, bind='your-pc'), dict(good, bind=5),
                    dict(good, extra=1)):
            self.site.write_text(bad if isinstance(bad, str) else json.dumps(bad))
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                build(self.base, self.site)

    def test_parent_comes_from_site(self):
        self.site.write_text(json.dumps(dict(parent='https://example.test:8443', bind='127.0.0.1')))
        config, started = build(self.base, self.site)
        self.assertEqual(config['web'], 2)
        self.assertEqual(started.parent, 'https://example.test:8443')
        response = lambda top: dict(response=dict(clientDataJSON=enc(json.dumps(
            dict(crossOrigin=True, topOrigin=top)).encode())))
        broker.check_context(response(started.parent), True, started.parent)
        for parent in (PARENT, None):
            with self.assertRaises(ValueError):
                broker.check_context(response(started.parent), True, parent)


if __name__ == '__main__':
    unittest.main()
