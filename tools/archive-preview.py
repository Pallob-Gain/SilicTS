"""Archive a verified local Windows preview. Project license not selected.

This is a build artifact for local testing. It is unsigned. No publication.
"""
import hashlib
import json
from pathlib import Path, PurePosixPath
import tempfile
import zipfile


def sha(data):
    return hashlib.sha256(data).hexdigest()


def archive(directory):
    folder = directory / 'preview-win32-x64'
    manifest = 'engine/preview.json'
    metadata = (folder / manifest).read_bytes()
    info = json.loads(metadata)
    encoded = json.dumps(info['files'], ensure_ascii=False, separators=(',', ':')).encode()
    if info['host'] != 'win32-x64' or sha(encoded) != info['digest']:
        raise ValueError('Invalid Windows preview inventory')
    dest = directory / ('SilicTS-local-win32-x64-' + info['digest'][:12] + '.zip')
    inventory = {}
    for entry in info['files'] + [{'path': manifest, 'sha256': sha(metadata)}]:
        name = entry['path']
        parts = PurePosixPath(name)
        if (not name or parts.is_absolute() or '..' in parts.parts or parts.as_posix() != name
                or ':' in name or '\\' in name or name in inventory):
            raise ValueError('Invalid preview path ' + name)
        inventory[name] = entry['sha256']

    with tempfile.TemporaryDirectory(dir=directory, prefix='archive-') as temp:
        candidate = Path(temp) / dest.name
        with zipfile.ZipFile(candidate, 'x') as output:
            for name, checksum in inventory.items():
                source = folder / name
                if source.resolve(strict=True) != source or sha(data := source.read_bytes()) != checksum:
                    raise ValueError('Missing or modified preview component ' + name)
                # Stable timestamps so an unchanged installation archives identically.
                output.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED, compresslevel=5)
        with zipfile.ZipFile(candidate) as packed:
            if packed.namelist() != list(inventory):
                raise ValueError('Archive entries differ from inventory')
            for name, checksum in inventory.items():
                if sha(packed.read(name)) != checksum:
                    raise ValueError('Archive verification failed at ' + name)
        checksum = sha(candidate.read_bytes())
        if dest.exists():
            if sha(dest.read_bytes()) != checksum:
                raise FileExistsError('A different archive already exists at ' + str(dest))
        else:
            candidate.rename(dest)
        print(dest, dest.stat().st_size, 'bytes', len(inventory), 'entries verified')
        print('Archive SHA-256', checksum)


if __name__ == '__main__':
    archive(Path(__file__).resolve().parents[1] / 'out')
