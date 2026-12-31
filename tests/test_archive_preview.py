"""SilicTS local preview archive checks. Project license not selected."""
import hashlib
import json
from pathlib import Path
import runpy
import stat
import subprocess
import sys
import tempfile
import unittest
import zipfile


SCRIPT = Path(__file__).resolve().parents[1] / 'tools' / 'archive-preview.py'
preview = runpy.run_path(str(SCRIPT))


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.files = dict.fromkeys(preview['REQUIRED'], b'sample')
        self.files['engine/package.json'] = b'{"version":"0.1.0"}'

    def manifest(self):
        entries = [{'path': name, 'sha256': hashlib.sha256(data).hexdigest(), 'bytes': len(data)}
                   for name, data in sorted(self.files.items())]
        data = json.dumps(entries, separators=(',', ':')).encode()
        return {
            'version': '0.1.0', 'protocolVersion': 1, 'packageVersion': 40, 'aotAbiVersion': 10,
            'host': 'win32-x64', 'digest': hashlib.sha256(data).hexdigest(), 'files': entries,
            'componentBytes': {'test': sum(map(len, self.files.values()))},
        }

    def pack(self, info, symlink=False):
        path = self.root / ('SilicTS-local-win32-x64-' + info['digest'][:12] + '.zip')
        with zipfile.ZipFile(path, 'w') as output:
            for name, data in sorted(self.files.items()):
                item = zipfile.ZipInfo(name)
                if symlink and name == 'bin/silicts.exe':
                    item.external_attr = (stat.S_IFLNK | 0o777) << 16
                output.writestr(item, data)
            output.writestr('engine/preview.json', json.dumps(info))
        return path

    def test_build_then_check_without_build_tree(self):
        folder = self.root / 'preview-win32-x64'
        self.files['engine/preview.json'] = json.dumps(self.manifest()).encode()
        for name, data in self.files.items():
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_bytes(data)
        path, report = preview['archive'](self.root)
        self.assertEqual(preview['archive'](self.root), (path, report))
        folder.rename(self.root / 'moved')
        output = self.root / 'report'
        subprocess.run([sys.executable, '-B', SCRIPT, '--check', path, '--output', output],
                       check=True, capture_output=True)
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertEqual((output / 'SHA256SUMS').read_bytes(), f'{digest}  {path.name}\n'.encode())
        self.assertEqual(json.loads((output / 'release-candidate.json').read_bytes()), report)
        self.assertEqual(report['unpackedBytes'], sum(map(len, self.files.values())))
        self.assertEqual(report['sha256'], digest)
        self.assertIs(report['signed'], False)
        self.assertIs(report['publishable'], False)
        with self.assertRaises(FileExistsError):
            preview['stage_report'](report, output)

    def test_tampered_payload_does_not_stage(self):
        info = self.manifest()
        self.files['bin/silicts.exe'] = b'edited'
        output = self.root / 'report'
        result = subprocess.run([sys.executable, '-B', SCRIPT, '--check', self.pack(info),
                                 '--output', output], capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'Archive verification failed', result.stderr)
        self.assertFalse(output.exists())

    def test_invalid_inventory(self):
        info = self.manifest()
        for change in [{'host': 'other'}, {'digest': 'f' * 64}, {'version': '0.2.0'},
                       {'componentBytes': {'test': 0}}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                preview['check'](self.pack({**info, **change}))

    def test_extra_or_missing_files_and_symlinks(self):
        info = self.manifest()
        with self.assertRaises(ValueError):
            preview['check'](self.pack(info, symlink=True))
        self.files['extra.exe'] = b'unknown'
        with self.assertRaises(ValueError):
            preview['check'](self.pack(info))
        del self.files['bin/silicts.exe']
        with self.assertRaisesRegex(ValueError, 'Missing preview files'):
            preview['check'](self.pack(self.manifest()))

    def test_ambiguous_windows_paths(self):
        for name in ('../file', '/file', 'C:/file', 'a\\file', 'a//file', 'a/file.', 'a/aux.ini',
                     'bin', 'BIN/SILICTS.EXE', 'Engine/Preview.json', 'bin/one:two'):
            self.files[name] = b'x'
            with self.subTest(name=name), self.assertRaises(ValueError):
                preview['inventory'](json.dumps(self.manifest()).encode())
            del self.files[name]


if __name__ == '__main__':
    unittest.main()
