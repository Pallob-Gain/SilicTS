"""Fetch the pinned, unmodified LVGL dependency used by uVM. No project license selected."""
import argparse
import hashlib
import json
import pathlib
import stat
import tempfile
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
PIN = json.loads(pathlib.Path(__file__).with_name("vendor.json").read_text(encoding="utf-8"))
VERSION = PIN["version"]
SHA256 = PIN["sha256"]
DEST = ROOT / ".cache/vendor/lvgl"
FONTS = {
    "scripts/built_in_font/DejaVuSans.ttf": "DejaVuSans.ttf",
    "demos/multilang/assets/fonts/Montserrat-Bold.ttf": "Montserrat-Bold.ttf",
}


def extract(archive_path, destination):
    with zipfile.ZipFile(archive_path) as archive:
        prefix = f"lvgl-{VERSION}/"
        for name in archive.namelist():
            relative = name.removeprefix(prefix)
            if name.endswith("/") or not name.startswith(prefix):
                continue
            if relative in FONTS:
                target = destination / "fonts" / FONTS[relative]
            elif relative.startswith("src/") or relative in ("lvgl.h", "lv_version.h", "LICENCE.txt", "LICENSE.txt", "CMakeLists.txt", "lv_conf_template.h"):
                target = destination / relative
            else:
                continue
            if not target.resolve().is_relative_to(destination.resolve()):
                raise SystemExit("Invalid LVGL archive path")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read(name))
    (destination / "uvm-source.sha256").write_text(SHA256 + "\n")


def verify_tree(directory):
    # Hash selected source paths and bytes, independent of timestamps and OS.
    # The source stamp alone cannot tell if files were added or replaced.
    files = {}

    def visit(path):
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise SystemExit(f"Invalid managed LVGL path: {path}")
        if stat.S_ISDIR(info.st_mode):
            for child in path.iterdir():
                visit(child)
        elif stat.S_ISREG(info.st_mode):
            name = path.relative_to(directory).as_posix()
            if name != "uvm-source.sha256":
                files[name] = hashlib.sha256(path.read_bytes()).digest()
        else:
            raise SystemExit(f"Invalid managed LVGL file: {path}")

    visit(directory)
    digest = hashlib.sha256()
    for name in sorted(files):
        digest.update(name.encode("utf-8") + b"\0" + files[name])
    if digest.hexdigest() != PIN["treeSha256"]:
        raise SystemExit(f"Managed LVGL source checksum mismatch: {directory}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--managed-destination", type=pathlib.Path)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    destination = args.managed_destination or DEST
    if args.managed_destination and destination.exists():
        verify_tree(destination)
        return
    archive = destination.parent / f"lvgl-v{VERSION}.zip"
    if not archive.exists() and args.offline:
        raise SystemExit("Missing pinned LVGL archive. Run firmware with --setup.")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        if not archive.exists():
            print(f"Downloading official LVGL {VERSION}")
            candidate = pathlib.Path(temporary, archive.name)
            with urllib.request.urlopen(f"https://codeload.github.com/lvgl/lvgl/zip/refs/tags/v{VERSION}", timeout=120) as response:
                candidate.write_bytes(response.read())
            if hashlib.sha256(candidate.read_bytes()).hexdigest() != SHA256:
                raise SystemExit("Downloaded LVGL archive checksum mismatch")
            try:
                candidate.rename(archive)
            except FileExistsError:
                pass  # A concurrent install won. Verify the published archive.
        if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
            raise SystemExit(f"LVGL archive checksum mismatch: {archive}")
        if args.managed_destination:
            staged = pathlib.Path(temporary, "lvgl")
            extract(archive, staged)
            verify_tree(staged)
            try:
                staged.rename(destination)
            except OSError:
                if not destination.exists():
                    raise
                verify_tree(destination)
        else:
            extract(archive, destination)
    print(f"LVGL {VERSION} ready: {destination}")


if __name__ == "__main__":
    main()
