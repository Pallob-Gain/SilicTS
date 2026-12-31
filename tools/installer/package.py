"""Build a local SilicTS release rehearsal."""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile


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
        manifest['archive'] = f'SilicTS-{version}-win32-x64.zip'
        metadata = stage / 'release.json'
        metadata.write_bytes((json.dumps(manifest, indent='\t') + '\n').encode())
        zip_path = stage / manifest['archive']
        shutil.copyfile(path, zip_path)
        env = dict(os.environ, SILICTS_RELEASE_MANIFEST=str(metadata.resolve()),
                   CARGO_TARGET_DIR=str(crate / 'target'))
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
    print('Unsigned rehearsal only. Do not publish these artifacts.', output)
