"""Build the SilicTS Windows installer and its versioned release payload. MIT."""

import hashlib

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile


GTK_SHA256 = 'd70b905047a590fa69b7c292c2cfa2281071a39a46a8e8e522cce8756b5370ef'


def split_release(path, destination, manifest, kit):
    """Keep the installed inventory intact but let the installer fetch GTK upstream."""
    with kit.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    if digest != GTK_SHA256:
        raise ValueError('Unexpected upstream GTK kit')
    files = []
    with (zipfile.ZipFile(path) as source, zipfile.ZipFile(kit) as gtk,
          zipfile.ZipFile(destination, 'x') as output):
        entries = {item.filename.replace(chr(92), '/').lower(): item for item in gtk.infolist()}
        if len(entries) != len(gtk.infolist()):
            raise ValueError('Ambiguous GTK archive')
        info = json.loads(source.read('engine/preview.json'))
        if info['componentBytes'].get('visualCpp', 0):
            raise ValueError('Windows runtime DLLs must come from Microsoft')
        if b'local testing only' in source.read('notices/README.txt') or 'notices/node-LICENSE' not in source.namelist():
            raise ValueError('Rebuild the distribution with public notices')
        for item in source.infolist():
            name = item.filename
            if re.search(r'/(msvcp|vcruntime|concrt)14[^/]*[.]dll$', name, re.I):
                raise ValueError('Unexpected MSVC runtime ' + name)
            upstream = entries.get(name.removeprefix('engine/').lower()) if name.startswith('engine/') else None
            if upstream and name.endswith('/loaders.cache'):
                # The local cache contains only the relocatable loader mapping.
                upstream = None
            if upstream:
                data = source.read(item)
                if data != gtk.read(upstream):
                    raise ValueError('Upstream GTK bytes differ for ' + name)
                files.append({'path': name, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
            else:
                if (name.lower().endswith('.dll') and name != 'engine/bin/silicts-native.dll'
                        or name.startswith(('engine/share/icons/', 'engine/share/glib-2.0/'))):
                    raise ValueError('Unexpected bundled third-party file ' + name)
                output.writestr(zipfile.ZipInfo(name), source.read(item), zipfile.ZIP_DEFLATED, compresslevel=5)
        if not any(item['path'] == 'engine/bin/gtk-4-1.dll' for item in files):
            raise ValueError('Missing upstream GTK runtime')
    manifest['gtk'] = {'bytes': kit.stat().st_size, 'sha256': digest, 'files': files}
    manifest['entries'] -= len(files)
    manifest['unpackedBytes'] -= sum(item['bytes'] for item in files)
    manifest['bytes'] = destination.stat().st_size
    with destination.open('rb') as stream:
        manifest['sha256'] = hashlib.file_digest(stream, 'sha256').hexdigest()


def build_installer(path, report, output):
    """Embed the checked ZIP's identity before the executable is signed."""
    if os.name != 'nt':
        raise ValueError('The SilicTS bootstrap currently builds on Windows x64')
    if output.exists():
        raise FileExistsError('Choose a new installer output directory')
    version = report['version']
    if not re.fullmatch(r'(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}', version):
        raise ValueError('Use a stable X.Y.Z version for the Windows release')
    crate = Path(__file__).resolve().parent
    # The bootstrap embeds this same notice. Check before building from an older ZIP.
    license_text = (crate.parents[1] / 'LICENSE').read_text(encoding='utf-8')
    with zipfile.ZipFile(path) as archive:
        preview_sha256 = hashlib.sha256(archive.read('engine/preview.json')).hexdigest()
        if ('engine/LICENSE' not in archive.namelist()
                or archive.read('engine/LICENSE').decode('utf-8').splitlines() != license_text.splitlines()):
            raise ValueError('Rebuild the Windows preview with the current SilicTS license')
    target = 'x86_64-pc-windows-msvc'
    cargo = ['cargo', 'build', '--locked', '--release', '--target', target]
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent, prefix='installer-') as temp:
        stage = Path(temp) / 'assets'
        stage.mkdir()
        # This manifest is a byte-for-byte part of the executable. Publish the
        # identical JSON for inspection. Never pick a ZIP by a mutable channel.
        manifest = {key: report[key] for key in (
            'schemaVersion', 'host', 'version', 'protocolVersion', 'packageVersion',
            'aotAbiVersion', 'bytes', 'unpackedBytes', 'entries', 'sha256', 'inventorySha256')}
        manifest['previewSha256'] = preview_sha256
        manifest['archive'] = f'SilicTS-{version}-win32-x64.zip'
        zip_path = stage / manifest['archive']
        public = os.environ.get('SILICTS_PUBLIC_RELEASE') == '1'
        if public:
            kit = Path(os.environ['SILICTS_GTK_ZIP']).resolve()
            split_release(path, zip_path, manifest, kit)
        else:
            shutil.copyfile(path, zip_path)
        metadata = stage / 'release.json'
        metadata.write_bytes((json.dumps(manifest, indent='\t') + '\n').encode())
        env = dict(os.environ, SILICTS_RELEASE_MANIFEST=str(metadata.resolve()),
                   CARGO_TARGET_DIR=str(crate / 'target'))
        if public:
            env['SILICTS_TEST_GTK_ZIP'] = str(kit)
            env['CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS'] = '-C target-feature=+crt-static'
        subprocess.run(cargo, cwd=crate, env=env, check=True)
        exe = stage / 'silicts-init.exe'
        shutil.copyfile(crate / 'target' / target / 'release' / exe.name, exe)
        subprocess.run([str(exe.resolve()), '--dry-run'], cwd=stage, check=True)
        notice = subprocess.check_output([str(exe.resolve()), '--license'], cwd=stage, text=True)
        if notice != license_text:
            raise ValueError('Installer license differs from the SilicTS license')
        # Test the exact archive through the installation path in a temporary
        # location. This test has no network or persistent PATH access.
        env['SILICTS_TEST_ZIP'] = str(zip_path.resolve())
        subprocess.run(['cargo', 'test', '--locked', '--release', '--target', target,
                        '--', '--ignored', '--exact', 'tests::staged_release_smoke'],
                       cwd=crate, env=env, check=True)
        stage.rename(output)
    print('Staged Windows candidate for signing.' if public else 'Unsigned local rehearsal.', output)
