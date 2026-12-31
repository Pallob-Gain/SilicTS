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
from unittest import mock


SCRIPT = Path(__file__).resolve().parents[1] / 'tools' / 'archive-preview.py'
preview = runpy.run_path(str(SCRIPT))
sys.path.insert(0, str(SCRIPT.parent / 'installer'))
import package as installer
import subjects as signing
import verify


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

    def candidate(self):
        # Include the third-party runtime in the ZIP, never as a separate
        # first-party attestation subject.
        for name in signing.BINARIES:
            self.files[name] = ('file ' + name).encode()
        path = self.pack(self.manifest())
        name = 'SilicTS-0.1.0-win32-x64.zip'
        data = path.read_bytes()
        release = dict(version='0.1.0', host='win32-x64', archive=name, bytes=len(data),
                       sha256=hashlib.sha256(data).hexdigest())
        path.rename(self.root / name)
        (self.root / 'release.json').write_text(json.dumps(release))
        (self.root / 'silicts-init.exe').write_bytes(b'installer')
        return self.root / name

    def test_windows_public_zip_preserves_inventory_and_only_delegates_exact_gtk_files(self):
        gtk = self.root / 'gtk.zip'
        cache = 'engine/lib/loaders.cache'
        self.files.update({'notices/node-LICENSE': b'notice', cache: b'local mapping'})
        with zipfile.ZipFile(gtk, 'w') as output:
            output.writestr('bin/GTK-4-1.dll', b'sample')
            output.writestr('lib/loaders.cache', b'build paths')
        source = self.pack(self.manifest())
        report = preview['check'](source)
        size = report['unpackedBytes']
        dest = self.root / 'public.zip'
        with self.assertRaisesRegex(ValueError, 'Unexpected upstream'):
            installer.split_release(source, dest, report, gtk)
        with mock.patch.object(installer, 'GTK_SHA256', hashlib.sha256(gtk.read_bytes()).hexdigest()):
            installer.split_release(source, dest, report, gtk)
            with zipfile.ZipFile(dest) as result:
                self.assertEqual(len(result.infolist()), report['entries'])
                self.assertEqual(result.read(cache), b'local mapping')
                self.assertEqual(json.loads(result.read('engine/preview.json')), self.manifest())
                self.assertNotIn('engine/bin/gtk-4-1.dll', result.namelist())
            self.assertEqual(report['sha256'], hashlib.sha256(dest.read_bytes()).hexdigest())
            self.assertEqual(report['unpackedBytes'], size - len(b'sample'))
            self.assertEqual(report['gtk']['files'][0]['path'], 'engine/bin/gtk-4-1.dll')
            self.files['engine/bin/gtk-4-1.dll'] = b'different'
            with self.assertRaisesRegex(ValueError, 'Upstream GTK bytes differ'):
                installer.split_release(self.pack(self.manifest()), self.root / 'other.zip', report, gtk)

    def test_signing_subjects_come_from_the_checked_download(self):
        archive = self.candidate()
        result = signing.subjects(self.root)
        expected = {**{key: self.files[key] for key in signing.BINARIES},
                    **{p.name: p.read_bytes() for p in self.root.iterdir()}}
        self.assertEqual(len(expected), 8)
        self.assertNotIn('engine/node.exe', result)
        self.assertEqual(sorted(result.splitlines()), sorted(
            hashlib.sha256(data).hexdigest() + '  ' + name for name, data in expected.items()))
        archive.write_bytes(archive.read_bytes() + b'changed')
        with self.assertRaisesRegex(ValueError, 'ZIP differs'):
            signing.subjects(self.root)

    def test_require_one_verified_statement_for_the_exact_release(self):
        self.candidate()
        commit = 'a' * 40
        files = []
        for line in signing.subjects(self.root).splitlines():
            digest, name = line.split('  ')
            files.append(dict(name=name, digest={'sha256': digest}))

        def response(*groups):
            return json.dumps([{'verificationResult': {'statement': {'subject': group}}}
                               for group in groups])

        with mock.patch('subprocess.check_output') as gh:
            gh.return_value = response(files[::-1])
            self.assertEqual(verify.verify(self.root, commit), signing.subjects(self.root))
            cmd = gh.call_args.args[0]
            for flag, expected in [('--repo', 'Pallob-Gain/SilicTS'),
                                   ('--signer-workflow', 'Pallob-Gain/SilicTS/.github/workflows/windows-release.yml'),
                                   ('--source-ref', 'refs/heads/main'), ('--source-digest', commit)]:
                self.assertEqual(cmd[cmd.index(flag) + 1], expected)
            self.assertIn('--deny-self-hosted-runners', cmd)
            gh.return_value = response(files[:4], files[4:])
            with self.assertRaisesRegex(ValueError, 'one signed build'):
                verify.verify(self.root, commit)
            gh.return_value = response(files)
            (self.root / 'silicts-init.exe').write_bytes(b'changed')
            with self.assertRaisesRegex(ValueError, 'one signed build'):
                verify.verify(self.root, commit)
            gh.side_effect = subprocess.CalledProcessError(1, cmd)
            gh.reset_mock()
            with self.assertRaises(subprocess.CalledProcessError):
                verify.verify(self.root, commit)
            # A failed main check must never retry with a dev signature.
            gh.assert_called_once_with(cmd)

    def test_development_verification_requires_an_explicit_branch(self):
        self.candidate()
        with mock.patch('subprocess.check_output', return_value='[]') as gh:
            for branch in ('release', 'managed_dev', 'refs/heads/dev', ''):
                with self.assertRaisesRegex(ValueError, 'Choose main'):
                    verify.verify(self.root, 'a' * 40, branch=branch)
            gh.assert_not_called()
            with self.assertRaisesRegex(ValueError, 'No matching GitHub attestation'):
                verify.verify(self.root, 'a' * 40, branch='dev')
            cmd = gh.call_args.args[0]
            self.assertEqual(cmd[cmd.index('--source-ref') + 1], 'refs/heads/dev')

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
