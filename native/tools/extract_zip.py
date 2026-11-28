# uVM bounded library archive extractor. Project license not yet selected.
import pathlib
import stat
import sys
import zipfile

archive, destination = map(pathlib.Path, sys.argv[1:])
root = destination.resolve(strict=True)
with zipfile.ZipFile(archive) as source:
    entries = source.infolist()
    if len(entries) > 20000 or sum(item.file_size for item in entries) > 512 * 1024 * 1024:
        raise ValueError("Library archive exceeds extraction bounds")
    for item in entries:
        name = pathlib.PurePosixPath(item.filename)
        if name.is_absolute() or ".." in name.parts or "\\" in item.filename or ":" in item.filename:
            raise ValueError("Unsafe library archive path")
        if stat.S_ISLNK(item.external_attr >> 16) or item.file_size > 128 * 1024 * 1024:
            raise ValueError("Library archives cannot contain links or oversized files")
        target = (root / name).resolve()
        if root not in target.parents and target != root:
            raise ValueError("Library archive escapes extraction directory")
    source.extractall(root)
