"""Use only on a trusted signing machine."""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import tempfile
import hashlib

parser = argparse.ArgumentParser()
parser.add_argument('version', type=int)
parser.add_argument('key', type=Path)
args = parser.parse_args()
if not 0 < args.version < 2**53:
    parser.error('Nieprawidłowa wersja')
files = {}
for name in ('broker.py', 'gateway.py', 'confirm.html', 'swap-16g.sh'):
    path = Path(name)
    if path.is_symlink() or not path.is_file():
        parser.error(name)
    files[name] = path.read_text(encoding='utf-8')
payload = json.dumps(dict(format='cretli-admin-1',version=args.version,files=files),
                     sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
with tempfile.NamedTemporaryFile() as tmp:
    tmp.write(payload)
    tmp.flush()
    sig = subprocess.check_output(['openssl','pkeyutl','-sign','-rawin','-inkey',str(args.key),'-in',tmp.name])
bundle = base64.b64encode(sig + payload)
if len(sig) != 64 or len(bundle) > 96000:
    raise ValueError('invalid signature or package size')
with Path('release.signed').open('xb') as out:
    out.write(bundle)
print('Wersja', args.version, 'SHA-256', hashlib.sha256(payload).hexdigest())
