import contextlib
import io
import json
import os
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch

import cadmin

TOKEN = 'c' * 64


class FakeBroker:
    """Unix socket stand-in that answers one request line per connection."""

    def __init__(self, test, *statuses, refuse_request=False, cancel='cancelled'):
        tmp = tempfile.TemporaryDirectory()
        test.addCleanup(tmp.cleanup)
        self.path = os.path.join(tmp.name, 'broker.sock')
        self.seen = []
        self.statuses = list(statuses)
        self.refuse_request = refuse_request
        self.cancel = cancel
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind(self.path)
        self.server.listen()
        test.addCleanup(self.server.close)
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            with conn:
                data = json.loads(conn.makefile('rb').readline())
                self.seen.append(data)
                if data['op'] == 'request':
                    reply = dict(error='refused') if self.refuse_request else dict(
                        token=TOKEN, origin='https://cretli-admin.local:9443', id='abc', sha256='x')
                elif data['op'] == 'status':
                    reply = self.statuses.pop(0) if self.statuses else dict(error='refused')
                else:
                    reply = dict(error='refused') if self.cancel == 'refused' else dict(status=self.cancel)
                conn.sendall(json.dumps(reply).encode() + b'\n')


def done(code=0, reason='exit', output=''):
    return dict(status='done', result=dict(code=code, reason=reason, output=output))


class Cadmin(unittest.TestCase):
    def run_main(self, argv, broker, sleep=lambda _: None):
        out, err = io.StringIO(), io.StringIO()
        with patch('cadmin.SOCKET', broker.path), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cadmin.main(argv, sleep=sleep)
        return code, out.getvalue(), err.getvalue()

    def test_exit_code_and_output_follow_the_command(self):
        broker = FakeBroker(self, dict(status='pending'), dict(status='running'), done(5, output='hello\n'))
        code, out, err = self.run_main(['id -u; false'], broker)
        self.assertEqual((code, out), (5, 'hello\n'))
        request = broker.seen[0]
        info = os.stat(os.getcwd())
        self.assertEqual(request['command'], 'id -u; false')
        self.assertEqual(request['cwd'], os.path.realpath(os.getcwd()))
        self.assertEqual(request['cwd_id'], [info.st_dev, info.st_ino])
        self.assertRegex(request['chat'], r'^terminal-\d+$')
        self.assertEqual(set(request), {'op', 'action', 'chat', 'cwd', 'cwd_id', 'command'})
        self.assertIn('id -u; false', err)
        self.assertIn('https://cretli-admin.local:9443/#' + TOKEN, err)

    def test_several_arguments_are_quoted(self):
        broker = FakeBroker(self, done())
        self.run_main(['echo', 'a b', "c'd"], broker)
        self.assertEqual(broker.seen[0]['command'], 'echo \'a b\' \'c\'"\'"\'d\'')

    def test_script_file(self):
        with tempfile.NamedTemporaryFile('w', suffix='.sh') as script:
            script.write('echo one\necho two\n')
            script.flush()
            broker = FakeBroker(self, done())
            self.run_main(['--script', script.name], broker)
        self.assertEqual(broker.seen[0]['script'], 'echo one\necho two\n')

    def test_invalid_input_never_reaches_the_broker(self):
        broker = FakeBroker(self)
        for argv in ([], ['--script'], ['--bad'], ['echo \u0105'], ['a' * 4097], ['--script', '/does/not/exist']):
            self.assertEqual(self.run_main(argv, broker)[0], 2, argv)
        self.assertEqual(broker.seen, [])

    def test_failures_are_126_and_timeout_is_124(self):
        for statuses, expected in (((done(126, 'cwd-changed'),), 126), ((done(126, 'cancelled'),), 126),
                                   ((done(126, 'failed'),), 126), ((done(124, 'timeout'),), 124),
                                   ((), 126)):  # empty: the job was denied or has expired
            self.assertEqual(self.run_main(['true'], FakeBroker(self, *statuses))[0], expected, statuses)
        self.assertEqual(self.run_main(['true'], FakeBroker(self, refuse_request=True))[0], 126)

    def test_ctrl_c_sends_cancel(self):
        def interrupted(_):
            raise KeyboardInterrupt()
        broker = FakeBroker(self, dict(status='pending'))
        self.assertEqual(self.run_main(['true'], broker, sleep=interrupted)[0], 126)
        self.assertEqual(broker.seen[-1], dict(op='cancel', token=TOKEN))

    def test_after_cancelling_the_real_result_is_reported(self):
        def interrupt_once():
            calls = []

            def sleep(_):
                calls.append(1)
                if len(calls) == 1:
                    raise KeyboardInterrupt()
            return sleep

        for cancel, final, expected, output in (('cancelling', done(0, output='ran\n'), 0, 'ran\n'),
                                                ('cancelling', done(3), 3, ''),
                                                ('cancelling', done(126, 'cancelled'), 126, ''),
                                                ('cancelling', done(124, 'timeout'), 124, ''),
                                                ('refused', done(5), 5, '')):
            broker = FakeBroker(self, dict(status='running'), dict(status='running'), final, cancel=cancel)
            code, out, err = self.run_main(['true'], broker, sleep=interrupt_once())
            self.assertEqual((code, out), (expected, output), (cancel, final))
            if expected == 124:
                self.assertIn('zatrzymanie nie jest potwierdzone: polecenie może nadal działać', err)
                self.assertNotIn('przerwane', err)
            self.assertEqual([row['op'] for row in broker.seen], ['request', 'status', 'cancel', 'status', 'status'])

    def test_second_ctrl_c_stops_waiting_without_claiming_cancellation(self):
        def interrupted(_):
            raise KeyboardInterrupt()
        broker = FakeBroker(self, dict(status='running'), dict(status='running'), cancel='cancelling')
        code, _, err = self.run_main(['true'], broker, sleep=interrupted)
        self.assertEqual(code, 126)
        self.assertIn('może nadal działać', err)
        self.assertNotIn('cadmin: anulowano', err)


if __name__ == '__main__':
    unittest.main()
