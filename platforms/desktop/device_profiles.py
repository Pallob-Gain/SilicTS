"""uVM desktop preview configuration. Project license not yet selected.

Hardware IDs describe intended targets only; they do not enable emulation or
claim any device memory capacity. Display dimensions are independent of the MCU.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import tempfile


HARDWARE_PROFILES = {
    "esp32s3": "ESP32-S3 (target preview)",
    "desktop": "Generic desktop",
}
DISPLAY_PRESETS = (
    (240, 240),
    (320, 240),
    (480, 320),
    (480, 480),
    (800, 480),
    (1024, 600),
)
MAX_DIMENSION = 4096
MAX_SETTINGS_BYTES = 4096


def _dimension(value, label: str) -> int:
    if isinstance(value, str) and re.fullmatch(r"[0-9]+", value.strip()):
        # Bound the input before converting arbitrarily long strings to integers.
        if len(value.strip()) > 4:
            raise ValueError(f"{label} must be an integer from 1 to {MAX_DIMENSION}")
        value = int(value.strip())
    if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_DIMENSION:
        raise ValueError(f"{label} must be an integer from 1 to {MAX_DIMENSION}")
    return value


@dataclass(frozen=True)
class DeviceConfig:
    hardware: str = "esp32s3"
    width: int = 480
    height: int = 480

    def __post_init__(self):
        if not isinstance(self.hardware, str) or self.hardware not in HARDWARE_PROFILES:
            raise ValueError("Hardware must be esp32s3 or desktop")
        object.__setattr__(self, "width", _dimension(self.width, "Display width"))
        object.__setattr__(self, "height", _dimension(self.height, "Display height"))

    @property
    def framebuffer_bytes(self) -> int:
        """Size of one hypothetical full RGB565 buffer, not runtime RAM usage."""
        return self.width * self.height * 2


def validate_config(hardware, width, height) -> DeviceConfig:
    return DeviceConfig(hardware, width, height)


def parse_display(value: str) -> tuple[int, int]:
    if not isinstance(value, str):
        raise ValueError("Display must use WIDTHxHEIGHT, for example 800x480")
    match = re.fullmatch(r"\s*([0-9]{1,4})[xX]([0-9]{1,4})\s*", value)
    if match is None:
        raise ValueError("Display must use WIDTHxHEIGHT, for example 800x480")
    return _dimension(match[1], "Display width"), _dimension(match[2], "Display height")


def application_hardware(application: dict) -> str:
    """Read the compiled chip identity without substituting a preview target."""
    if not isinstance(application, dict):
        raise ValueError("Compiled application configuration must be an object")
    for key in ("target", "chip", "revision"):
        if not isinstance(application.get(key), str) or not application[key] or len(application[key]) > 256:
            raise ValueError(f"Compiled application requires a valid {key}")
    if application["chip"] not in HARDWARE_PROFILES:
        raise ValueError(f"Unsupported compiled chip: {application['chip']}")
    return application["chip"]


def application_device_config(application: dict) -> DeviceConfig | None:
    hardware = application_hardware(application)
    if "display" not in application:
        raise ValueError("Compiled application configuration requires display")
    display = application["display"]
    if display is None:
        return None
    if not isinstance(display, dict) or not isinstance(display.get("driver"), str) or not display["driver"]:
        raise ValueError("Compiled application display requires a driver")
    return validate_config(hardware, display.get("width"), display.get("height"))


def resolve_preview_config(application=None, saved=None, *, hardware=None, display=None):
    """CLI preview > explicit saved preview > compiled display > legacy default."""
    compiled = application_device_config(application) if application is not None else None
    if application is not None:
        locked = application_hardware(application)
        if hardware is not None and hardware != locked:
            raise ValueError(f"Package is compiled for {application['target']} ({locked}); --hardware cannot retarget it")
        if compiled is None:
            if display is not None:
                raise ValueError("This compiled application has no display; a preview cannot add one")
            return None, "no display"
        base = compiled
        source = "package default"
        if saved is not None:
            base = validate_config(locked, saved.width, saved.height)
            source = "saved preview"
    else:
        base = saved if saved is not None else DeviceConfig()
        source = "saved preview" if saved is not None else "legacy default"
    if display is not None:
        width, height = display
        source = "CLI preview"
    else:
        width, height = base.width, base.height
    return validate_config(hardware or base.hardware, width, height), source


def load_config(path: Path, *, application=None) -> DeviceConfig | None:
    path = Path(path)
    try:
        with path.open("rb") as stream:
            raw = stream.read(MAX_SETTINGS_BYTES + 1)
    except FileNotFoundError:
        return DeviceConfig() if application is None else None
    except OSError as error:
        raise ValueError(f"Cannot read simulator settings: {error}") from error
    if len(raw) > MAX_SETTINGS_BYTES:
        raise ValueError("Simulator settings exceed 4096 bytes")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeError) as error:
        raise ValueError("Simulator settings contain invalid JSON") from error
    if application is not None:
        hardware = application_hardware(application)
        # Legacy sidecars were implicit display defaults. They cannot override
        # dimensions that are now explicitly declared in compiled application code.
        if isinstance(value, dict) and type(value.get("version")) is int and value["version"] == 1:
            return None
        if not isinstance(value, dict) or set(value) != {"version", "application", "display", "previewOverride"}:
            raise ValueError("Application preview settings require version, application, display, and previewOverride")
        if type(value["version"]) is not int or value["version"] != 2 or value["previewOverride"] is not True:
            raise ValueError("Unsupported application preview settings version or override marker")
        identity = value["application"]
        if not isinstance(identity, dict) or set(identity) != {"target", "chip", "revision"} or any(not isinstance(item, str) for item in identity.values()):
            raise ValueError("Saved preview has an invalid application identity")
        expected = {key: application[key] for key in ("target", "chip", "revision")}
        if identity != expected:
            return None
        dimensions = value["display"]
        if not isinstance(dimensions, dict) or set(dimensions) != {"width", "height"}:
            raise ValueError("Saved preview requires display width and height")
        if type(dimensions["width"]) is not int or type(dimensions["height"]) is not int:
            raise ValueError("Saved display dimensions must be integers")
        return validate_config(hardware, dimensions["width"], dimensions["height"])
    if not isinstance(value, dict) or set(value) != {"version", "hardware", "width", "height"}:
        raise ValueError("Simulator settings require version, hardware, width, and height")
    if type(value["version"]) is not int or value["version"] != 1:
        raise ValueError("Unsupported simulator settings version")
    if type(value["width"]) is not int or type(value["height"]) is not int:
        raise ValueError("Saved display dimensions must be integers")
    return validate_config(value["hardware"], value["width"], value["height"])


def save_config(path: Path, config: DeviceConfig, *, application=None):
    path = Path(path)
    config = validate_config(config.hardware, config.width, config.height)
    value = {"version": 1, "hardware": config.hardware, "width": config.width, "height": config.height}
    if application is not None:
        hardware = application_hardware(application)
        if application_device_config(application) is None:
            raise ValueError("A display preview cannot be saved for an application without a display")
        if hardware != config.hardware:
            raise ValueError("A preview cannot change the compiled hardware target")
        value = {
            "version": 2,
            "application": {key: application[key] for key in ("target", "chip", "revision")},
            "display": {"width": config.width, "height": config.height},
            "previewOverride": True,
        }
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", newline="\n", dir=path.parent,
            prefix=f".{path.name}.", suffix=".tmp", delete=False,
        ) as stream:
            temporary = Path(stream.name)
            json.dump(value, stream, indent=2)
            stream.write("\n")
        os.replace(temporary, path)
    finally:
        if temporary is not None and temporary.exists():
            temporary.unlink()
