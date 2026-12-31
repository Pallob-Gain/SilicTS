"""SilicTS offline ESP-IDF environment migration. Project license not selected.

Run with the base Windows Python matching the trusted local IDF environment.
The old environment's RECORDs protect against accidental corruption, not a
malicious source. Install directly at the final path, never relocate a venv.
"""

import argparse
import base64
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tomllib
import venv

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = "index.crates.io-1949cf8c6b5b557f"
CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index"


def put(path, data):
    """Seed a missing file or verify the previous migration. Never overwrite."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with path.open("xb") as output:
            output.write(data)
    except FileExistsError:
        if path.read_bytes() != data:
            raise ValueError(f"Existing file differs, use a clean destination: {path}") from None


def seed_packages(source, target):
    # Regenerate RECORDs for the selected files so stale script paths and
    # direct_url metadata cannot leak into the new installation.
    count = 0
    for record in sorted(source.glob("*.dist-info/RECORD")):
        if record.parent.name.lower().startswith("pip-"):
            continue  # ensurepip supplies a clean pip for this Python.
        rows = io.StringIO(newline="")
        writer = csv.writer(rows)
        with record.open(encoding="utf-8", newline="") as stream:
            for name, digest, size in csv.reader(stream):
                relative = Path(name)
                if relative.anchor or ".." in relative.parts or ":" in name:
                    continue  # launchers, headers and scripts outside site-packages
                if relative.name.lower() in {"record", "direct_url.json"} or relative.suffix == ".pyc":
                    continue
                if not digest.startswith("sha256="):
                    raise ValueError(f"Missing SHA-256 for {name}")
                data = (source / relative).read_bytes()
                actual = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
                if digest != "sha256=" + actual or len(data) != int(size):
                    raise ValueError(f"Invalid Python package file: {name}")
                put(target / relative, data)
                writer.writerow((name, digest, size))
        relative = record.relative_to(source)
        writer.writerow((relative.as_posix(), "", ""))
        put(target / relative, rows.getvalue().encode())
        count += 1
    return count


def seed_python(source, tools):
    name = f"idf5.5_py{sys.version_info.major}.{sys.version_info.minor}_env"
    old = source / "tools" / "python_env" / name
    new = tools / "python_env" / name
    if not (old / "pyvenv.cfg").is_file():
        raise ValueError(f"No matching legacy environment at {old}. Use its base Python.")
    python = new / "Scripts" / "python.exe"
    if not python.is_file():
        if new.exists() and any(new.iterdir()):
            raise ValueError(f"Destination is not empty: {new}")
        venv.EnvBuilder(with_pip=True).create(new)
    elif not (new / "pyvenv.cfg").is_file():
        raise ValueError(f"Existing destination is not a virtual environment: {new}")
    put(new / "idf_version.txt", b"5.5")
    site = Path("Lib/site-packages")
    count = seed_packages(old / site, new / site)
    constraints = source / "tools" / "espidf.constraints.v5.5.txt"
    if constraints.is_file():
        put(tools / constraints.name, constraints.read_bytes())
    print(f"Seeded {count} Python distributions in {new}", flush=True)
    # Use modules rather than the previous venv's absolute-path launchers.
    for args in (["pip", "--isolated", "check"], ["esptool", "version"]):
        subprocess.run([python, "-I", "-B", "-m", *args], check=True)


def seed_cargo(source, cargo, sysroot):
    # Restrict both index and archives to public crates.io dependencies.
    # Cargo home also contains machine-local config, tokens and private repos.
    old = source / "cargo" / "registry"
    new = cargo / "registry"
    index = Path("index") / REGISTRY
    config = {"dl": "https://static.crates.io/crates", "api": "https://crates.io"}
    if json.loads((old / index / "config.json").read_bytes()) != config:
        raise ValueError("Expected the public crates.io registry")
    put(new / index / "config.json", (old / index / "config.json").read_bytes())
    seed_lock(ROOT / "platforms/esp32s3/Cargo.lock", old, new, index)
    # Cargo -Z build-std consults a separate lock, even with a vendored
    # sysroot. Some entries in it are only used by other Rust targets.
    seed_lock(sysroot / "lib/rustlib/src/rust/library/Cargo.lock", old, new, index, optional=True)


def seed_lock(lock, old, new, index, optional=False):
    count = 0
    for package in tomllib.loads(lock.read_text(encoding="utf-8"))["package"]:
        if "source" not in package:
            continue
        name, version = package["name"], package["version"]
        if package["source"] != CRATES_IO or not re.fullmatch(r"[\w-]+", name):
            raise ValueError(f"Expected a public crates.io package: {name}")
        if not re.fullmatch(r"[\w.+-]+", version):
            raise ValueError(f"Invalid version for {name}")
        archive = Path("cache") / REGISTRY / f"{name}-{version}.crate"
        n = name.lower()
        prefix = str(len(n)) if len(n) <= 2 else f"3/{n[0]}" if len(n) == 3 else f"{n[:2]}/{n[2:4]}"
        entry = index / ".cache" / prefix / n
        metadata = (old / entry).read_bytes()
        if b"\0" + version.encode() + b"\0" not in metadata:
            raise ValueError(f"Missing locked version in sparse index: {name} {version}")
        put(new / entry, metadata)
        # Cargo resolves the index for all targets, even where it does not need an archive.
        if optional and not (old / archive).exists():
            continue
        data = (old / archive).read_bytes()
        if hashlib.sha256(data).hexdigest() != package["checksum"]:
            raise ValueError(f"Invalid archive checksum: {archive.name}")
        put(new / archive, data)
        count += 1
    print(f"Seeded {count} locked crates in {new}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="legacy .cache/esp")
    parser.add_argument("idf_tools_path", type=Path)
    parser.add_argument("cargo_home", type=Path)
    parser.add_argument("sysroot", type=Path)
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    tools = args.idf_tools_path.resolve()
    cargo = args.cargo_home.resolve()
    if os.name != "nt" or sys.prefix != sys.base_prefix:
        parser.error("Use the matching Windows base Python outside a virtual environment")
    if tools.is_relative_to(source) or cargo.is_relative_to(source):
        parser.error("Destination directories must be outside the legacy ESP cache")
    seed_cargo(source, cargo, args.sysroot)
    seed_python(source, tools)


if __name__ == "__main__":
    main()
