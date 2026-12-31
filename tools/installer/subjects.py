"""SilicTS Windows release subjects. Project license not selected."""
import hashlib
import json
from pathlib import Path
import re
import sys
import zipfile

# Keep the upstream Node runtime and vendor DLLs out of first-party signing.
# Derive the hashes from the delivered ZIP, not a second build directory.
BINARIES = (
    'bin/silicts.exe',
    'engine/bin/uvm-runtime.exe',
    'engine/bin/uvm-simulator.exe',
    'engine/target/release/uvm-aot.exe',
    'engine/bin/silicts-native.dll',
)


def checksum(stream):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(block)
    return digest.hexdigest()


def subjects(folder):
    manifest = (folder / 'release.json').read_bytes()
    release = json.loads(manifest)
    version = release['version']
    name = f'SilicTS-{version}-win32-x64.zip'
    if (not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version)
            or release['host'] != 'win32-x64' or release['archive'] != name):
        raise ValueError('Invalid Windows release name')
    result = {'release.json': hashlib.sha256(manifest).hexdigest()}
    with (folder / 'silicts-init.exe').open('rb') as installer:
        result['silicts-init.exe'] = checksum(installer)
    with (folder / name).open('rb') as stream:
        result[name] = checksum(stream)
        if stream.tell() != release['bytes'] or result[name] != release['sha256']:
            raise ValueError('ZIP differs from installer manifest')
        with zipfile.ZipFile(stream) as archive:
            names = archive.namelist()
            for path in BINARIES:
                if names.count(path) != 1 or not archive.getinfo(path).file_size:
                    raise ValueError(f'Expected one binary at {path}')
                with archive.open(path) as binary:
                    result[path] = checksum(binary)
    return ''.join(f'{digest}  {path}\n' for path, digest in result.items())


if __name__ == '__main__':
    directory = Path(sys.argv[1])
    checksums = subjects(directory)
    with (directory / 'SHA256SUMS').open('x', encoding='ascii', newline='\n') as report:
        report.write(checksums)
