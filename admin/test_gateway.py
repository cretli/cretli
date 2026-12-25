import http.client
import json
import tempfile
import threading
import unittest
from http.server import HTTPServer
from pathlib import Path

import gateway
from gateway import HOST, Page

PARENT = 'https://your-pc:3011'


def site(directory, **values):
    path = Path(directory) / 'site.json'
    path.write_text(json.dumps(dict(dict(parent=PARENT, bind='127.0.0.1'), **values)))
    return path


class FramePolicy(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = tmp.name
        saved = gateway.PARENT, gateway.PAGE
        self.addCleanup(lambda: (setattr(gateway, 'PARENT', saved[0]), setattr(gateway, 'PAGE', saved[1])))

    def test_missing_or_invalid_site_stops_the_start(self):
        with self.assertRaises(OSError):
            gateway.configure(Path(self.dir) / 'absent.json')
        for values in (dict(parent='https://your-pc:3011/path'), dict(bind='0.0.0'), dict(parent=None)):
            with self.assertRaises(ValueError):
                gateway.configure(site(self.dir, **values))

    def test_frame_policies(self):
        self.assertEqual(gateway.configure(site(self.dir)), '127.0.0.1')
        with HTTPServer(('127.0.0.1', 0), Page) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                for path, status, allowed in [('/', 200, "'none'"), ('/embed', 200, PARENT), ('/setup', 200, PARENT),
                                              ('/embed?token=bad', 404, "'none'")]:
                    conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                    conn.request('GET', path, headers={'Host': HOST})
                    response = conn.getresponse()
                    body = response.read()
                    if status == 200:
                        self.assertIn(f"const parentOrigin = '{PARENT}';".encode(), body)
                    conn.close()
                    self.assertEqual(response.status, status)
                    self.assertIn('frame-ancestors ' + allowed + ';', response.getheader('Content-Security-Policy'))
                    if path == '/setup':
                        self.assertIn('publickey-credentials-create=(self)', response.getheader('Permissions-Policy'))
                    if path == '/embed':
                        self.assertIn('publickey-credentials-create=()', response.getheader('Permissions-Policy'))
            finally:
                server.shutdown()
                thread.join()
