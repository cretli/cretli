"""Unprivileged HTTPS frontend for the independent confirmation screen."""
import http.server
import json
import os
import socket
import ssl
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import update

HOST = 'cretli-admin.local:9443'
ORIGIN = 'https://' + HOST
# Set by configure() from site.json; until then nothing may frame these pages.
PARENT = None
SITE = Path(__file__).resolve().with_name('site.json')
PAGE = Path(__file__).with_name('confirm.html').read_bytes()
SOCKET = '/run/cretli-admin/broker.sock'


class Page(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body, mime='application/json', status=200):
        self.send_response(status)
        self.send_header('Content-Type', mime + '; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        embedded = self.path in ('/embed', '/setup') and mime == 'text/html'
        ancestors = PARENT if embedded and PARENT else "'none'"
        if embedded and self.path == '/setup':
            self.send_header('Permissions-Policy', 'publickey-credentials-create=(self), publickey-credentials-get=(self)')
        elif embedded:
            self.send_header('Permissions-Policy', 'publickey-credentials-create=(), publickey-credentials-get=(self)')
        self.send_header('Content-Security-Policy', f"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors {ancestors}; base-uri 'none'; form-action 'none'")
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path not in ('/', '/embed', '/setup') or self.headers.get('Host') != HOST:
            return self.reply(b'{}', status=404)
        self.reply(PAGE, 'text/html')

    def do_POST(self):
        try:
            size = int(self.headers['Content-Length'])
            if not 0 < size <= 60000:
                raise ValueError()
            data = json.loads(self.rfile.read(size))
            if (self.path != '/confirm' or self.headers.get('Host') != HOST or
                    self.headers.get('Origin') != ORIGIN or self.headers.get('Content-Type') != 'application/json'):
                raise ValueError()
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(180)
                sock.connect(SOCKET)
                sock.sendall(json.dumps(data).encode() + b'\n')
                result = sock.makefile('rb').readline(65536)
                json.loads(result)
        except Exception:
            return self.reply(b'{"error":"unavailable"}', status=400)
        self.reply(result)


def configure(site=SITE):
    """Apply site.json to the CSP and the page; return the LAN address to bind."""
    global PARENT, PAGE
    values = update.load_site(site)
    PARENT = values['parent']
    PAGE = Path(__file__).with_name('confirm.html').read_bytes().replace(b'__CRETLI_PARENT_ORIGIN__', PARENT.encode())
    return values['bind']


class Server(http.server.ThreadingHTTPServer):
    def finish_request(self, request, address):
        request.settimeout(12)
        with ctx.wrap_socket(request, server_side=True) as tls:
            super().finish_request(tls, address)


if __name__ == '__main__':
    bind = configure()
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    creds = Path(os.environ['CREDENTIALS_DIRECTORY'])
    ctx.load_cert_chain(creds / 'cert', creds / 'key')
    Server((bind, 9443), Page).serve_forever()
