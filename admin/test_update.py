import base64
import json
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import test_broker
import update
from broker import Broker


class Updates(unittest.TestCase):
    def setUp(self):
        fixture = test_broker.Tests()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        self.sign = fixture.sign
        self.b = fixture.b
        self.base = self.b.base
        self.key = Ed25519PrivateKey.generate()
        (self.base / 'release.pub').write_bytes(self.key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
        self.lib = self.base / 'lib'
        self.lib.mkdir()
        for name in update.FILES:
            (self.lib / name).write_text('old')
        self.request = dict(op='request', action='admin_update', chat='test', bundle=self.bundle())

    def bundle(self, version=2, **extra):
        files = dict.fromkeys(update.FILES, 'new')
        files.update(extra)
        payload = json.dumps(dict(format='cretli-admin-1', version=version, files=files)).encode()
        return base64.b64encode(self.key.sign(payload) + payload).decode()

    def queue(self):
        with patch('update.subprocess.run') as start:
            ticket = self.b.dispatch(False, self.request)
            token = ticket['token']
            self.assertIn(update.verify(self.request['bundle'], self.base)[1], ticket['description'])
            self.assertEqual(self.b.dispatch(True, dict(op='begin', token=token))['description'], ticket['description'])
            with self.assertRaises(ValueError):
                self.b.dispatch(False, dict(op='request', action='trim_root', chat='test'))
            approval = self.sign(token)
            start.assert_not_called()
            self.assertEqual(self.b.dispatch(True, approval)['status'], 'running')
            start.assert_called_once_with(update.COMMAND, check=True, timeout=10)
            with self.assertRaises(ValueError):
                self.b.dispatch(True, approval)
        self.assertNotIn(token, (self.base / 'update.json').read_text())
        self.status = dict(op='status', token=token)

    def test_restart(self):
        self.queue()
        fresh = Broker(self.base, test_broker.ORIGIN)
        self.assertEqual(fresh.dispatch(False, self.status)['status'], 'running')
        self.assertEqual(fresh.dispatch(False, self.status).get('approvalMethod'), 'passkey')
        check = Mock()
        update.apply(self.base, self.lib, check)
        update.apply(self.base, self.lib, check)
        check.assert_called_once()
        self.assertEqual(fresh.dispatch(False, self.status)['result']['code'], 0)
        self.assertEqual(update.version(self.base), 2)
        for version in (1, 2):
            with self.assertRaises(ValueError):
                update.verify(self.bundle(version), self.base)
        for name in update.FILES:
            self.assertEqual((self.lib / name).read_text(), 'new')

    def test_rollback(self):
        self.queue()
        check = Mock(side_effect=[RuntimeError(), None])
        update.apply(self.base, self.lib, check)
        self.assertEqual(check.call_count, 2)
        self.assertEqual(update.version(self.base), 0)
        self.assertEqual(self.b.dispatch(False, self.status)['result']['code'], 1)
        for name in update.FILES:
            self.assertEqual((self.lib / name).read_text(), 'old')

    def test_current_release_fits_the_limit(self):
        # Built exactly like release.py: canonical JSON, Ed25519 signature prefix, base64.
        files = {name: (Path(__file__).parent / name).read_text(encoding='utf-8') for name in update.FILES}
        payload = json.dumps(dict(format='cretli-admin-1', version=2, files=files),
                             sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
        bundle = base64.b64encode(self.key.sign(payload) + payload).decode()
        self.assertLessEqual(len(bundle), update.LIMIT)
        self.assertEqual(update.verify(bundle, self.base)[0], 2)

    def test_health_check_uses_site_address(self):
        (self.lib / 'site.json').write_text(json.dumps(dict(parent='https://your-pc:3011', bind='192.0.2.10')))
        with patch('update.LIB', self.lib), patch('update.subprocess.run') as run, patch('update.socket.socket') as sock:
            sock.return_value.__enter__.return_value.makefile.return_value.readline.return_value = b'{"ready":true}'
            update.restart()
        self.assertIn('cretli-admin.local:9443:192.0.2.10', run.call_args_list[-1].args[0])

    def test_substitution(self):
        self.queue()
        (self.base / 'update.bundle').write_text(self.bundle(3))
        check = Mock()
        update.apply(self.base, self.lib, check)
        check.assert_not_called()
        self.assertEqual(self.b.dispatch(False, self.status)['result']['code'], 1)

    def test_invalid(self):
        for bundle in (self.bundle(**{'../bad': 'pass'}), self.bundle(True), self.bundle(0),
                       base64.b64encode(bytes(100)).decode(), 'x' * 60001):
            with self.assertRaises((ValueError, InvalidSignature)):
                self.b.dispatch(False, dict(self.request, bundle=bundle))
        self.assertFalse(self.b.pending)
