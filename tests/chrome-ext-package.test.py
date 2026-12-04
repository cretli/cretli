"""Release archives contain only source files and cannot mutate a published version."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import sys
import unittest
import zipfile

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('packager', Path(__file__).resolve().parent.parent / 'scripts/package-chrome-extension.py')
packager = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packager)


class PackageTest(unittest.TestCase):
    def test_package(self):
        with tempfile.TemporaryDirectory() as temp:
            source, output = Path(temp) / 'source', Path(temp) / 'output'
            source.mkdir()
            for name in packager.FILES:
                (source / name).write_text('{}' if name == 'manifest.json' else name)
            (source / 'manifest.json').write_text('{"version":"0.2.0"}')
            (source / 'secret.env').write_text('never packaged')
            packager.package(source, output)
            data = (output / 'cretli-chrome.zip').read_bytes()
            release = json.loads((output / 'cretli-chrome-update.json').read_text())
            self.assertEqual(release['sha256'], hashlib.sha256(data).hexdigest())
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                self.assertEqual(set(archive.namelist()), {'cretli-chrome/' + name for name in (*packager.FILES, 'README.txt')})
                self.assertEqual(json.loads(archive.read('cretli-chrome/manifest.json'))['version'], release['version'])
            packager.package(source, output)
            self.assertEqual(data, (output / 'cretli-chrome.zip').read_bytes())
            (source / 'popup.js').write_text('changed')
            with self.assertRaisesRegex(ValueError, 'bump manifest.version'):
                packager.package(source, output)
            self.assertEqual(data, (output / 'cretli-chrome.zip').read_bytes())


if __name__ == '__main__':
    unittest.main()
