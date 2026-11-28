"""uVM Windows serial-provider discovery. Project license not yet selected.

Discovery never opens a COM port or changes a driver. Pair identity comes from
com0com's documented setupc listing, not adjacent port numbers or driver names.
Only create_com0com_pair(), explicitly invoked by the setup CLI, mutates devices.
"""

import ctypes
import importlib
import os
from pathlib import Path
import re
import subprocess
import tempfile

try:
    import winreg
except ImportError:
    winreg = None


HOST_OS = os.name
PORT_PATTERN = re.compile(r"COM[1-9][0-9]{0,3}", re.IGNORECASE)
MAX_TOOL_OUTPUT = 1024 * 1024
SERIAL_MAP = r"HARDWARE\DEVICEMAP\SERIALCOMM"
COM_DATABASE = r"SYSTEM\CurrentControlSet\Control\COM Name Arbiter"
UNINSTALL_KEYS = (
    r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
    r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
)


class SerialSetupError(ValueError):
    """Discovery or an explicitly requested setup could not be completed."""


def normalize_port(value):
    if not isinstance(value, str) or not PORT_PATTERN.fullmatch(value):
        raise SerialSetupError("Port names must be COM1 through COM9999")
    return value.upper()


def _registry_values(path, *, missing_ok=True):
    if HOST_OS != "nt" or winreg is None:
        return {}
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, path) as key:
            count = winreg.QueryInfoKey(key)[1]
            return {name: value for name, value, _ in (winreg.EnumValue(key, index) for index in range(count))}
    except FileNotFoundError:
        if missing_ok:
            return {}
        raise SerialSetupError(f"Cannot inspect required Windows registry key: {path}") from None
    except OSError as error:
        raise SerialSetupError(f"Cannot inspect Windows serial configuration: {error}") from error


def list_windows_ports():
    """Return currently registered COM endpoints; these are NOT inferred pairs."""
    records = []
    for device, port in _registry_values(SERIAL_MAP).items():
        if isinstance(port, str) and PORT_PATTERN.fullmatch(port):
            records.append({"port": port.upper(), "device": device})
    return sorted(records, key=lambda item: int(item["port"][3:]))


def reserved_windows_ports():
    """Read the COM name reservation bitmap, including disconnected devices."""
    if HOST_OS != "nt":
        return set()
    values = _registry_values(COM_DATABASE, missing_ok=False)
    bitmap = values.get("ComDB")
    if not isinstance(bitmap, bytes) or len(bitmap) > 4096:
        raise SerialSetupError("Cannot read the Windows COM name reservation bitmap")
    return {
        f"COM{index * 8 + bit + 1}"
        for index, byte in enumerate(bitmap)
        for bit in range(8)
        if byte & (1 << bit)
    }


def _registered_com0com_locations():
    if HOST_OS != "nt" or winreg is None:
        return []
    locations = []
    for base in UNINSTALL_KEYS:
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, base) as key:
                count = winreg.QueryInfoKey(key)[0]
                names = [winreg.EnumKey(key, index) for index in range(count)]
            for name in names:
                values = _registry_values(base + "\\" + name)
                if "com0com" in str(values.get("DisplayName", "")).lower():
                    location = values.get("InstallLocation")
                    if isinstance(location, str) and location:
                        locations.append(Path(location))
        except FileNotFoundError:
            continue
        except OSError as error:
            raise SerialSetupError(f"Cannot inspect installed serial providers: {error}") from error
    return locations


def find_com0com_setupc():
    """Find only installed locations; never execute a setupc from PATH/cwd."""
    if HOST_OS != "nt":
        return None
    roots = [Path(os.environ[key]) / "com0com" for key in ("ProgramW6432", "ProgramFiles", "ProgramFiles(x86)") if os.environ.get(key)]
    roots.extend(_registered_com0com_locations())
    for root in roots:
        candidate = root / "setupc.exe"
        if candidate.is_absolute() and candidate.is_file():
            return str(candidate.resolve())
    return None


def _run_setupc(executable, arguments, *, timeout=5):
    # No shell, inherited stdin, implicit elevation, downloads, or installer.
    # Spool output to a file to bound the amount loaded into Python memory.
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if HOST_OS == "nt" else 0
    try:
        with tempfile.TemporaryFile() as output:
            result = subprocess.run(
                [executable, *arguments], stdin=subprocess.DEVNULL,
                stdout=output, stderr=subprocess.STDOUT, timeout=timeout,
                creationflags=flags, check=False,
            )
            if output.tell() > MAX_TOOL_OUTPUT:
                raise SerialSetupError("com0com returned too much diagnostic output")
            output.seek(0)
            message = output.read(MAX_TOOL_OUTPUT).decode("utf-8", errors="replace")
    except (OSError, subprocess.TimeoutExpired) as error:
        raise SerialSetupError(f"Cannot run the installed com0com utility: {error}") from error
    if result.returncode != 0:
        detail = message.strip()[:1000]
        raise SerialSetupError(f"com0com exited with status {result.returncode}: {detail}")
    return message


def parse_com0com_pairs(output):
    """Parse documented CNCA<n>/CNCB<n> pairs, rejecting ambiguous identities."""
    if not isinstance(output, str) or len(output) > MAX_TOOL_OUTPUT:
        raise SerialSetupError("Invalid com0com listing")
    endpoints = {}
    invalid = set()
    for line in output.splitlines():
        match = re.fullmatch(r"\s*CNC([AB])([0-9]{1,6})\s+(.+?)\s*", line, re.IGNORECASE)
        if not match:
            continue
        side, number, parameters = match.groups()
        key = (int(number), side.upper())
        if key in endpoints:
            invalid.add(key[0])
        options = {}
        for token in parameters.split(","):
            parts = token.strip().split("=", 1)
            if len(parts) != 2 or parts[0].lower() in options:
                invalid.add(key[0])
                continue
            options[parts[0].lower()] = parts[1]
        port = options.get("portname", "")
        if port.upper() == "COM#":
            port = options.get("realportname", "")
        endpoints[key] = port.upper() if PORT_PATTERN.fullmatch(port) else None
    pairs = []
    occurrences = {}
    for port in endpoints.values():
        if port:
            occurrences[port] = occurrences.get(port, 0) + 1
    for number in sorted({key[0] for key in endpoints}):
        left, right = endpoints.get((number, "A")), endpoints.get((number, "B"))
        if number not in invalid and left and right and left != right and occurrences[left] == occurrences[right] == 1:
            pairs.append({"simulator": left, "monitor": right, "provider": "com0com"})
    return pairs


def _com0com_pairs(setupc):
    return parse_com0com_pairs(_run_setupc(setupc, ["list"]))


def list_windows_pairs():
    """Only configured com0com pairs with BOTH endpoints currently present.

    Discovery failure returns no choices. The diagnostic command provides the
    reason. Other vendors' pairs remain explicitly entered by the user.
    """
    if HOST_OS != "nt":
        return []
    try:
        setupc = find_com0com_setupc()
        if not setupc:
            return []
        active = {record["port"] for record in list_windows_ports()}
        return [pair for pair in _com0com_pairs(setupc) if pair["simulator"] in active and pair["monitor"] in active]
    except SerialSetupError:
        return []


def _pyserial_status():
    try:
        serial = importlib.import_module("serial")
        available = callable(getattr(serial, "Serial", None))
        return {"available": available, "version": getattr(serial, "VERSION", None), "detail": "ready" if available else "Installed serial module is not pyserial"}
    except ImportError:
        return {"available": False, "version": None, "detail": "pyserial is not installed in this Python"}


def _installed_vcom_tools():
    tools = []
    for key in ("ProgramFiles", "ProgramFiles(x86)"):
        if not os.environ.get(key):
            continue
        root = Path(os.environ[key])
        for relative in (Path("VCOM") / "VcomConsole.exe", Path("USR-VCOM") / "USR-VCOM.exe"):
            candidate = root / relative
            if candidate.is_file():
                tools.append(str(candidate))
    return tools


def windows_serial_diagnostics():
    """Inventory only: never open endpoints, install, or configure anything."""
    report = {"platform": HOST_OS, "ports": [], "pairs": [], "providers": [], "pyserial": _pyserial_status(), "errors": []}
    if HOST_OS != "nt":
        return report
    try:
        report["ports"] = list_windows_ports()
        setupc = find_com0com_setupc()
        service = bool(_registry_values(r"SYSTEM\CurrentControlSet\Services\com0com"))
        provider = {"name": "com0com", "setupc": setupc, "driverRegistered": service, "status": "not-installed"}
        if setupc:
            provider["status"] = "utility-found"
            try:
                configured = _com0com_pairs(setupc)
                active = {item["port"] for item in report["ports"]}
                report["pairs"] = [pair for pair in configured if pair["simulator"] in active and pair["monitor"] in active]
                provider["configuredPairs"] = configured
                provider["status"] = "pair-available" if report["pairs"] else "no-active-pairs"
            except SerialSetupError as error:
                provider["status"] = "listing-failed"
                report["errors"].append(str(error))
        elif service:
            provider["status"] = "driver-registered-utility-missing"
        report["providers"].append(provider)
        eltima = _registry_values(r"SYSTEM\CurrentControlSet\Services\VSBC9")
        if eltima:
            report["providers"].append({"name": "Eltima VSBC9", "status": "driver-registered", "detail": "A driver alone does not establish a usable null-modem pair; vendor-managed pairs must be entered manually."})
        vcom = _installed_vcom_tools()
        if vcom:
            report["providers"].append({"name": "USR-VCOM", "status": "not-a-direct-pair-provider", "utilities": vcom, "detail": "Installed TCP-to-COM management tools are not used for direct pair discovery or creation."})
    except SerialSetupError as error:
        report["errors"].append(str(error))
    return report


def _pair_names(simulator, monitor):
    simulator, monitor = normalize_port(simulator), normalize_port(monitor)
    if simulator == monitor:
        raise SerialSetupError("Simulator and monitor must use different COM ports")
    return simulator, monitor


def pair_setup_plan(simulator="COM11", monitor="COM12"):
    simulator, monitor = _pair_names(simulator, monitor)
    report = windows_serial_diagnostics()
    command = f"python tools/serial_ports.py create-pair --simulator {simulator} --monitor {monitor}"
    return {
        "simulator": simulator, "monitor": monitor,
        "diagnostics": report,
        "steps": [
            "Choose a Windows-compatible signed virtual null-modem provider and verify its license and driver compatibility; uVM does not download or install drivers.",
            f"Use its management tool to create two unused COM endpoints, for example {simulator} and {monitor}. Existing pairs can be selected or entered manually.",
            f"For an already installed, working com0com provider only, explicitly run this command in an Administrator terminal: {command}",
            "Install pyserial in the simulator Python if missing: python -m pip install -r platforms/desktop/requirements.txt",
            f"Run the application with --serial UART1={simulator}:{monitor}; open {monitor} in PuTTY Serial with matching framing (normally 115200, 8N1, no flow control).",
        ],
        "notice": "Planning is read-only. Port names are examples, not reservations. Creation rechecks active and reserved names. No signing/security changes are supported.",
    }


def _is_admin():
    return HOST_OS == "nt" and bool(ctypes.windll.shell32.IsUserAnAdmin())


def create_com0com_pair(simulator, monitor):
    """Explicit setup operation. Never called by GUI discovery or normal launch.

    Persistent devices belong to the installed provider, not the app lifecycle.
    A failed/partial setup is reported without removing or renaming any device.
    """
    simulator, monitor = _pair_names(simulator, monitor)
    if HOST_OS != "nt":
        raise SerialSetupError("COM pair creation requires Windows")
    setupc = find_com0com_setupc()
    if not setupc or not _registry_values(r"SYSTEM\CurrentControlSet\Services\com0com"):
        raise SerialSetupError("An installed com0com driver and its setupc.exe are required; no driver will be installed")
    if not _is_admin():
        raise SerialSetupError("Creating a persistent COM pair requires an Administrator terminal; uVM does not elevate automatically")
    listing = _run_setupc(setupc, ["list"])
    occupied = reserved_windows_ports() | {record["port"] for record in list_windows_ports()}
    # Also reserve named orphan/inactive entries that are not a discoverable pair.
    occupied.update(match.upper() for match in re.findall(r"(?:^|[\s,])(?:RealPortName|PortName)=(COM[1-9][0-9]{0,3})(?=,|\s|$)", listing, re.IGNORECASE))
    conflicts = sorted({simulator, monitor} & occupied)
    if conflicts:
        raise SerialSetupError("COM names are already active, configured, or reserved: " + ", ".join(conflicts))
    try:
        _run_setupc(setupc, ["install", f"PortName={simulator}", f"PortName={monitor}"], timeout=30)
        pairs = _com0com_pairs(setupc)
        active = {record["port"] for record in list_windows_ports()}
        match = next((pair for pair in pairs if pair["simulator"] == simulator and pair["monitor"] == monitor), None)
        if match and simulator in active and monitor in active:
            return match
        raise SerialSetupError("The requested pair was not verified in both provider configuration and active Windows endpoints")
    except SerialSetupError as error:
        raise SerialSetupError(f"Pair setup did not verify successfully: {error}. Devices may have been created; inspect the provider before retrying. No automatic rollback was attempted.") from error
