"""Fetch the pinned, unmodified LVGL dependency used by uVM. No project license selected."""
import hashlib
import pathlib
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
VERSION = "9.2.2"
SHA256 = "b3d33f7aad1360f588762208d0f563574392debbc28d9187bda86012909f2203"
DEST = ROOT / ".cache/vendor/lvgl"
ARCHIVE = DEST.parent / f"lvgl-v{VERSION}.zip"
FONTS = {
    "scripts/built_in_font/DejaVuSans.ttf": "DejaVuSans.ttf",
    "demos/multilang/assets/fonts/Montserrat-Bold.ttf": "Montserrat-Bold.ttf",
}


def main():
    ARCHIVE.parent.mkdir(parents=True, exist_ok=True)
    if not ARCHIVE.exists():
        print(f"Downloading official LVGL {VERSION}")
        with urllib.request.urlopen(f"https://codeload.github.com/lvgl/lvgl/zip/refs/tags/v{VERSION}", timeout=120) as response:
            ARCHIVE.write_bytes(response.read())
    if hashlib.sha256(ARCHIVE.read_bytes()).hexdigest() != SHA256:
        raise SystemExit(f"LVGL archive checksum mismatch: {ARCHIVE}")
    with zipfile.ZipFile(ARCHIVE) as archive:
        prefix = f"lvgl-{VERSION}/"
        for name in archive.namelist():
            relative = name.removeprefix(prefix)
            if name.endswith("/") or not name.startswith(prefix):
                continue
            if relative in FONTS:
                target = DEST / "fonts" / FONTS[relative]
            elif relative.startswith("src/") or relative in ("lvgl.h", "lv_version.h", "LICENCE.txt", "LICENSE.txt", "CMakeLists.txt", "lv_conf_template.h"):
                target = DEST / relative
            else:
                continue
            if not target.resolve().is_relative_to(DEST.resolve()):
                raise SystemExit("Invalid LVGL archive path")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(archive.read(name))
    (DEST / "uvm-source.sha256").write_text(SHA256 + "\n")
    print(f"LVGL {VERSION} ready: {DEST}")


if __name__ == "__main__":
    main()
