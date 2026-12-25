#!/usr/bin/env python3
"""Publish an allowlisted unpacked extension ZIP and update feed using stdlib only."""
import hashlib
import io
import json
from pathlib import Path
import re
import zipfile

ROOT = Path(__file__).resolve().parent.parent
FILES = (
    'manifest.json', 'human-login.js', 'service-worker.js', 'agent-tabs.js', 'content-script.js', 'page-read.js', 'domains.js',
    'fetch-document.js', 'lifecycle.js', 'updates.js', 'messaging.js', 'glow.js', 'agent-cursor.js', 'blob-hook.js', 'click-download.js', 'diagnostics.js',
    'advanced.js', 'recorder.html', 'recorder.js', 'theme.css', 'popup.html', 'popup.js', 'options.html', 'options.js',
    'phone-pair.js', 'qrcode.min.js', 'pair-qr.js', 'jsQR.min.js', 'jsQR.LICENSE.txt',
)
README = '''Cretli Chrome extension

INSTALL
1. Extract cretli-chrome into a permanent folder.
2. Open chrome://extensions and enable Developer mode.
3. Click Load unpacked and select the folder containing manifest.json.
4. In extension Options, open the Cretli server link in the same Chrome profile
   and check its HTTPS certificate. Click Show QR code for phone.
   In Cretli on your phone, open Settings > Interface > Browser > Scan QR
   from computer. Compare the six characters before confirming.
   Alternatively, generate a code in Cretli and enter it in Options.
5. Open the extension popup and click Check for updates; allow access to your
   Cretli server so the extension can check for releases every six hours.

UPDATE
Download the ZIP linked in the popup, close any active Cretli Chrome commands,
and extract its cretli-chrome folder OVER THE SAME installed folder.
Click Reload on the extension at chrome://extensions.
Do not remove the extension: reloading the same folder preserves pairing and
Chrome permissions. Chrome does not silently update unpacked extensions.
'''


def package(source, destination):
    manifest = json.loads((source / 'manifest.json').read_text())
    version = manifest['version']
    if not re.fullmatch(r'\d+(?:\.\d+){0,3}', version):
        raise ValueError('Invalid Chrome extension version')
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_DEFLATED) as output:
        for name in (*FILES, 'README.txt'):
            file = source / name
            if name != 'README.txt' and (file.is_symlink() or not file.is_file()):
                raise ValueError(f'Not a regular release file: {name}')
            data = README.encode() if name == 'README.txt' else file.read_bytes()
            entry = zipfile.ZipInfo('cretli-chrome/' + name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            entry.external_attr = 0o100644 << 16
            output.writestr(entry, data)
    data = archive.getvalue()
    digest = hashlib.sha256(data).hexdigest()
    destination.mkdir(parents=True, exist_ok=True)
    filename = f'cretli-chrome-{version}.zip'
    versioned = destination / filename
    if versioned.exists() and versioned.read_bytes() != data:
        raise ValueError('Release already exists with different content; bump manifest.version first')
    # Publish immutable bytes first, then the stable download, and the feed last.
    for name, content in ((filename, data), ('cretli-chrome.zip', data),
                          ('cretli-chrome-update.json', (json.dumps({
                              'version': version,
                              'downloadPath': '/extensions/' + filename,
                              'sha256': digest,
                          }, indent=2) + '\n').encode())):
        temporary = destination / (name + '.tmp')
        temporary.write_bytes(content)
        temporary.replace(destination / name)
    return version, digest


if __name__ == '__main__':
    version, digest = package(ROOT / 'extensions/cretli-chrome', ROOT / 'public/extensions')
    print(f'Published Cretli Chrome {version}: /extensions/cretli-chrome.zip (sha256 {digest})')
