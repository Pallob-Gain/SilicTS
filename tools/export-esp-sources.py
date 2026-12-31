"""SilicTS local ESP source export. Project license not selected.

Check each submodule against the commit stored in its parent's tree. Export
only committed objects, never a working copy, .git directory or local config.
"""

import argparse
import json
from pathlib import Path
import re
import subprocess
import tempfile
import zipfile


def git(directory, *args, output=subprocess.PIPE):
    command = [
        "git", "--no-optional-locks", "--no-replace-objects",
        "-c", f"safe.directory={directory.as_posix()}", "-C", str(directory),
        *args,
    ]
    return subprocess.run(command, check=True, stdout=output, stderr=subprocess.PIPE).stdout


def inventory(root, pin):
    repos = []

    def visit(relative, expected):
        directory = root / relative
        item = {"path": relative.as_posix(), "pin": expected, "ok": False}
        repos.append(item)
        try:
            if not (directory / ".git").exists() or directory.resolve() != directory:
                item["error"] = "missing checkout or linked path"
                return
            head = git(directory, "rev-parse", "--verify", "HEAD").decode().strip()
            item["head"] = head
            if head != expected:
                item["error"] = "wrong HEAD"
                return
            # Inspect this repository only. Check staged gitlink changes as
            # well, then visit each submodule with its own safe.directory.
            changed = git(directory, "diff-index", "--cached", "--name-only", "-z",
                          "--ignore-submodules=none", head)
            changed += git(directory, "diff-files", "--name-only", "-z",
                           "--ignore-submodules=all")
            unknown = git(directory, "ls-files", "--others", "--exclude-standard", "-z")
            item["tracked"] = sorted(set(changed.decode().split("\0")) - {""})
            item["untracked"] = [
                p for p in unknown.decode().split("\0")
                if p and "__pycache__" not in Path(p).parts and not p.endswith((".pyc", ".pyo"))
            ]
            item["ok"] = not item["tracked"] and not item["untracked"]
            for entry in git(directory, "ls-tree", "-rz", head).split(b"\0"):
                if entry.startswith(b"160000 "):
                    mode, name = entry.split(b"\t", 1)
                    visit(relative / name.decode(), mode.split()[2].decode())
        except (OSError, subprocess.CalledProcessError, UnicodeError) as error:
            item["error"] = str(error)
            item["ok"] = False

    visit(Path("."), pin)
    return {"ok": all(repo["ok"] for repo in repos), "submodules": len(repos) - 1, "repositories": repos}


def export(directory, target, pin):
    # ZIP represents Git symlinks as plain files on Windows, like a checkout
    # with core.symlinks=false. No links into an existing tree are followed.
    with tempfile.TemporaryFile() as stream:
        git(directory, "archive", "--format=zip", "-0", pin, output=stream)
        with zipfile.ZipFile(stream) as archive:
            for name in archive.namelist():
                path = Path(name)
                if path.anchor or ":" in name or any(part.lower() in {"..", ".git"} for part in path.parts):
                    raise ValueError(f"Invalid archive entry: {name}")
            archive.extractall(target)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("pin")
    parser.add_argument("--inventory", action="store_true")
    args = parser.parse_args()
    if not re.fullmatch("[0-9a-f]{40}", args.pin):
        parser.error("A full pinned commit ID is required")
    source = args.source.resolve()
    result = inventory(source, args.pin)
    if args.inventory or not result["ok"]:
        print(json.dumps(result))
        return 0 if args.inventory else 1
    target = args.destination.resolve()
    if target.is_relative_to(source) or (target.exists() and any(target.iterdir())):
        parser.error("Use an empty destination outside the original checkout")
    target.mkdir(parents=True, exist_ok=True)
    for repo in result["repositories"]:
        export(source / repo["path"], target / repo["path"], repo["pin"])
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
