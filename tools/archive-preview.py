"""Check and archive a local SilicTS preview. Project license not selected.

Checks internal consistency only. This unsigned preview stays local.
"""
import argparse
import hashlib
import json
from pathlib import Path, PureWindowsPath
import re
import stat
import tempfile
import zipfile


MANIFEST = 'engine/preview.json'
REQUIRED = {
    'bin/silicts.exe', 'engine/node.exe', 'engine/tools/managed.mjs',
    'engine/bin/uvm-runtime.exe', 'engine/bin/uvm-simulator.exe',
    'engine/bin/gtk-4-1.dll', 'engine/compiler/index.mjs', 'engine/package.json',
    'engine/node_modules/typescript/lib/typescript.js', 'engine/sdk/aliases.d.ts',
    'engine/hardware/boards/desktop.json', 'engine/templates/touch-counter/src/main.ts',
    'engine/templates/touch-counter/src/app.tsx', 'engine/templates/hello/src/main.ts', 'notices/README.txt',
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_hash(stream):
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(block)
    return digest.hexdigest()


def archive_name(info):
    return 'SilicTS-local-win32-x64-' + info['digest'][:12] + '.zip'


def inventory(metadata):
    info = json.loads(metadata)
    files = info['files']
    encoded = json.dumps(files, ensure_ascii=False, separators=(',', ':')).encode()
    if (info['host'] != 'win32-x64' or info['protocolVersion'] != 1
            or not isinstance(files, list) or sha(encoded) != info['digest']
            or any(type(info[k]) is not int or info[k] < 1 for k in ('packageVersion', 'aotAbiVersion'))
            or not re.fullmatch(r'\d+\.\d+\.\d+(?:[-+][\w.+-]+)?', info['version'])):
        raise ValueError('Invalid Windows preview inventory')

    entries = {}
    names = set()
    for entry in files + [{'path': MANIFEST, 'sha256': sha(metadata), 'bytes': len(metadata)}]:
        name = entry['path']
        parts = name.split('/')
        if (not name or name.casefold() in names
                or any(not part or part.endswith((' ', '.')) or PureWindowsPath(part).is_reserved()
                       or re.search(r'[<>:"\\|?*\x00-\x1f]', part) for part in parts)
                or not re.fullmatch('[a-f0-9]{64}', entry['sha256'])
                or type(entry['bytes']) is not int or entry['bytes'] < 0):
            raise ValueError('Invalid preview entry ' + name)
        names.add(name.casefold())
        entries[name] = entry
    if any(str(p).replace('\\', '/').casefold() in names
           for name in names for p in PureWindowsPath(name).parents):
        raise ValueError('A preview file is also a directory')
    missing = REQUIRED.difference(entries)
    if missing:
        raise ValueError('Missing preview files ' + ', '.join(sorted(missing)))
    sizes = info['componentBytes'].values()
    if (any(type(n) is not int or n < 0 for n in sizes)
            or sum(sizes) != sum(entry['bytes'] for entry in files)):
        raise ValueError('Invalid component byte totals')
    return info, entries


def check(path):
    """Verify a staged ZIP independently of the build tree without extracting or running it."""
    with path.open('rb') as stream, zipfile.ZipFile(stream) as packed:
        if packed.getinfo(MANIFEST).file_size > 8 * 1024 * 1024:
            raise ValueError('Oversized preview inventory')
        info, entries = inventory(packed.read(MANIFEST))
        if path.name != archive_name(info) or packed.namelist() != list(entries):
            raise ValueError('Archive name or entries differ from inventory')
        for member in packed.infolist():
            entry = entries[member.filename]
            if (member.orig_filename != member.filename or member.file_size != entry['bytes']
                    or stat.S_IFMT(member.external_attr >> 16) not in (0, stat.S_IFREG)
                    or member.external_attr & 0x410):  # Windows directory or reparse point
                raise ValueError('Invalid archive member ' + member.filename)
            with packed.open(member) as data:
                if file_hash(data) != entry['sha256']:
                    raise ValueError('Archive verification failed at ' + member.filename)
        if (packed.getinfo('engine/package.json').file_size > 1024 * 1024
                or json.loads(packed.read('engine/package.json'))['version'] != info['version']):
            raise ValueError('Inconsistent package version')
        stream.seek(0)
        checksum = file_hash(stream)
        size = stream.tell()
    return {
        'schemaVersion': 1, 'signed': False, 'publishable': False,
        'host': info['host'], 'version': info['version'], 'packageVersion': info['packageVersion'],
        'aotAbiVersion': info['aotAbiVersion'], 'protocolVersion': info['protocolVersion'],
        'archive': path.name, 'bytes': size, 'sha256': checksum, 'inventorySha256': info['digest'],
        'entries': len(entries), 'unpackedBytes': sum(e['bytes'] for e in entries.values()),
    }


def stage_report(report, output):
    # Publish the pair together locally. Never replace an earlier report.
    if output.exists():
        raise FileExistsError('Select a new report directory instead of ' + str(output))
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent, prefix='report-') as temp:
        stage = Path(temp) / 'metadata'
        stage.mkdir()
        checksums = report['sha256'] + '  ' + report['archive'] + '\n'
        (stage / 'SHA256SUMS').write_bytes(checksums.encode())
        candidate = json.dumps(report, indent='\t') + '\n'
        (stage / 'release-candidate.json').write_bytes(candidate.encode())
        stage.rename(output)


def archive(directory):
    folder = directory / 'preview-win32-x64'
    info, entries = inventory((folder / MANIFEST).read_bytes())
    dest = directory / archive_name(info)
    with tempfile.TemporaryDirectory(dir=directory, prefix='archive-') as temp:
        candidate = Path(temp) / dest.name
        with zipfile.ZipFile(candidate, 'x') as output:
            for name, entry in entries.items():
                source = folder / name
                if source.resolve(strict=True) != source or sha(data := source.read_bytes()) != entry['sha256']:
                    raise ValueError('Missing or modified preview component ' + name)
                # Stable timestamps so an unchanged installation archives identically.
                output.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED, compresslevel=5)
        report = check(candidate)
        if dest.exists():
            with dest.open('rb') as current:
                if file_hash(current) != report['sha256']:
                    raise FileExistsError('A different archive already exists at ' + str(dest))
        else:
            candidate.rename(dest)
        return dest, report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', type=Path, metavar='ZIP', help='check a previously built archive')
    parser.add_argument('--output', type=Path, metavar='DIR', help='write unsigned metadata to a fresh folder')
    parser.add_argument('--installer', type=Path, metavar='DIR', help='rehearse the signed-release layout locally on Windows without publishing')
    args = parser.parse_args()
    try:
        if args.check:
            path, report = args.check, check(args.check)
        else:
            path, report = archive(Path(__file__).resolve().parents[1] / 'out')
        if args.output:
            stage_report(report, args.output)
        if args.installer:
            from installer.package import build_installer
            build_installer(path, report, args.installer.resolve())
    except (OSError, ValueError, KeyError, TypeError, AttributeError, zipfile.BadZipFile, RuntimeError) as error:
        parser.error(str(error))
    print(path, report['bytes'], 'bytes', report['entries'], 'entries verified')
    print('Archive SHA-256', report['sha256'])
    print('Unsigned local preview. Not approved for distribution.')


if __name__ == '__main__':
    main()
