"""uVM serial endpoint controls. Project license not yet selected."""

import json
import re
import sys
import tkinter as tk
from tkinter import ttk

from serial_bridge import SerialBridge, MAX_TX_BYTES, parse_mapping

WINDOWS = sys.platform == "win32"
SETUP_GUIDE = "docs/serial-guide.md"


def validate_mappings(mappings):
    """Normalize selections and reserve both ends of each explicit COM pair."""
    normalized = {}
    claimed = set()
    for port, endpoint in mappings.items():
        if type(port) is not int or port not in range(3) or not isinstance(endpoint, str):
            raise ValueError("Invalid serial mapping")
        _, endpoint = parse_mapping(f"UART{port}={endpoint}")
        sides = endpoint.split(":") if endpoint.startswith("COM") else []
        if len(set(sides)) != len(sides):
            raise ValueError("Simulator and monitor COM ports must differ")
        if claimed.intersection(sides):
            raise ValueError("A COM port can connect to only one UART, including the monitor side")
        claimed.update(sides)
        normalized[port] = endpoint
    return normalized


class SerialPanel:
    def __init__(self, notebook, palette, mappings=None):
        self.palette = palette
        self.mappings = validate_mappings(mappings or {})
        self.rows = {}
        self.bridges = {}
        self.pending_tx = {}
        self.pairs = []
        self.pairs_loaded = False
        self.signature = None
        self.cursor = 0
        self.enabled = False
        self.tab = tk.Frame(notebook, background=palette["panel"])
        notebook.add(self.tab, text="Serial")
        tk.Label(
            self.tab, text=("Native serial is the default. Linux creates a PTY; Windows requires an existing virtual COM pair. "
                            "Open the monitor device below in your serial monitor. TCP is available only by selecting tcp:0 explicitly."),
            background=palette["panel"], foreground=palette["muted"], font=("Segoe UI", 9),
            wraplength=330, justify="left", anchor="w",
        ).pack(fill="x", padx=12, pady=(12, 8))
        self.refresh_button = ttk.Button(self.tab, text="Refresh virtual COM pairs", command=self.refresh_pairs)
        self.discovery_status = tk.StringVar(value="")
        if WINDOWS:
            self.refresh_button.pack(anchor="w", padx=12, pady=(0, 4))
            tk.Label(self.tab, textvariable=self.discovery_status, background=palette["panel"],
                     foreground=palette["muted"], wraplength=330, justify="left", anchor="w").pack(fill="x", padx=12, pady=(0, 8))
        scroll = tk.Frame(self.tab, background=palette["panel"])
        scroll.pack(fill="both", expand=True)
        self.canvas = tk.Canvas(scroll, background=palette["panel"], highlightthickness=0)
        scrollbar = ttk.Scrollbar(scroll, orient="vertical", command=self.canvas.yview)
        scrollbar.pack(side="right", fill="y")
        self.canvas.pack(fill="both", expand=True)
        self.canvas.configure(yscrollcommand=scrollbar.set)
        self.body = tk.Frame(self.canvas, background=palette["panel"])
        item = self.canvas.create_window(0, 0, window=self.body, anchor="nw")
        self.body.bind("<Configure>", lambda _event: self.canvas.configure(scrollregion=self.canvas.bbox("all")))
        self.canvas.bind("<Configure>", lambda event: self.canvas.itemconfigure(item, width=event.width))
        self.empty = tk.Label(self.body, text="No UART resources declared.\nUse uart.open(...) in your application.", background=palette["panel"], foreground=palette["muted"], justify="left")
        self.empty.pack(anchor="w", padx=12, pady=12)

    @staticmethod
    def prepare(snapshot):
        application = snapshot.get("application") or {}
        descriptors = application.get("uarts", [])
        if not isinstance(descriptors, list) or len(descriptors) > 3:
            raise ValueError("Invalid UART resources")
        ports = {}
        for descriptor in descriptors:
            if not isinstance(descriptor, dict):
                raise ValueError("Invalid UART descriptor")
            port = descriptor.get("port")
            pins = descriptor.get("pins")
            if type(port) is not int or port not in range(3) or port in ports or not isinstance(pins, dict):
                raise ValueError("Invalid or duplicate UART port")
            if any(type(pins.get(signal)) is not int or not 0 <= pins[signal] <= 63 for signal in ("tx", "rx")):
                raise ValueError("Invalid UART pins")
            if type(descriptor.get("baudRate")) is not int or not 1 <= descriptor["baudRate"] <= 5000000:
                raise ValueError("Invalid UART baud rate")
            if type(descriptor.get("dataBits")) is not int or descriptor["dataBits"] not in (5, 6, 7, 8) or descriptor.get("parity") not in ("none", "odd", "even"):
                raise ValueError("Invalid UART framing")
            if type(descriptor.get("stopBits")) is not int or descriptor["stopBits"] not in (1, 2):
                raise ValueError("Invalid UART stop bits")
            for callback in ("onReadable", "onData"):
                handler = descriptor.get(callback)
                if handler is not None and (type(handler) is not int or not 0 <= handler < 4096):
                    raise ValueError(f"Invalid UART {callback} callback")
            if descriptor.get("onReadable") is not None and descriptor.get("onData") is not None:
                raise ValueError("UART cannot declare both onReadable and onData callbacks")
            ports[port] = descriptor
        levels = snapshot.get("serial", [])
        if not isinstance(levels, list) or len(levels) > 3:
            raise ValueError("Invalid UART state")
        seen = set()
        for level in levels:
            if not isinstance(level, dict):
                raise ValueError("Invalid UART state entry")
            identifier = level.get("id")
            if type(identifier) is not int or not 0 <= identifier < len(descriptors) or identifier in seen:
                raise ValueError("Unknown or duplicate UART state")
            if type(level.get("port")) is not int or level["port"] != descriptors[identifier]["port"] or type(level.get("rxPending")) is not int or not 0 <= level["rxPending"] <= 4096:
                raise ValueError("UART state does not match its resource")
            seen.add(identifier)
        active = snapshot.get("disposed") is not True
        if (active and len(seen) != len(descriptors)) or (not active and seen):
            raise ValueError("UART resource states are incomplete")
        transmissions = snapshot.get("serialTx", [])
        if not isinstance(transmissions, list) or len(transmissions) > 3:
            raise ValueError("Invalid UART output")
        outputs = {}
        total = 0
        for transmission in transmissions:
            if not isinstance(transmission, dict):
                raise ValueError("Invalid UART output entry")
            port, data = transmission.get("port"), transmission.get("data")
            if type(port) is not int or port not in ports or port in outputs or not active:
                raise ValueError("Unknown or inactive UART output")
            if not isinstance(data, str) or not data or len(data) % 2 or len(data) > MAX_TX_BYTES * 2 or not re.fullmatch(r"[0-9a-fA-F]+", data):
                raise ValueError("UART output must be bounded hexadecimal bytes")
            outputs[port] = bytes.fromhex(data)
            total += len(outputs[port])
        if total > MAX_TX_BYTES:
            raise ValueError("UART output exceeds its command limit")
        return descriptors, outputs, active

    def apply(self, prepared, *, reset=False):
        descriptors, outputs, active = prepared
        signature = json.dumps(descriptors, sort_keys=True)
        if signature != self.signature:
            self.pause()
            self.rows.clear()
            self.pending_tx.clear()
            for widget in self.body.winfo_children():
                widget.destroy()
            if set(self.mappings) - {descriptor["port"] for descriptor in descriptors}:
                raise ValueError("Serial mapping refers to a UART not declared by this package")
            for descriptor in descriptors:
                self._row(descriptor)
            if not descriptors:
                tk.Label(self.body, text="No UART resources declared.\nUse uart.open(...) in your application.", background=self.palette["panel"], foreground=self.palette["muted"], justify="left").pack(anchor="w", padx=12, pady=12)
            self.signature = signature
            reset = True
        if not active:
            self.pause()
            return
        if reset:
            self.pause()
            for port in self.rows:
                self.connect(port)
        for port, data in outputs.items():
            if self.rows[port]["waiting_setup"]:
                pending = self.pending_tx[port]
                if len(data) > MAX_TX_BYTES - len(pending):
                    self.disconnect(port, "Pending UART output exceeded 65536 bytes; reset after setting up a serial pair")
                else:
                    pending.extend(data)
                    self._setup_status(port)
            elif port in self.bridges:
                try:
                    self.bridges[port].enqueue(data)
                except ValueError as error:
                    self.disconnect(port, str(error))

    def _row(self, descriptor):
        port = descriptor["port"]
        frame = tk.Frame(self.body, background=self.palette["panel"])
        frame.pack(fill="x", padx=12, pady=(0, 12))
        self.rows[port] = row = {"descriptor": descriptor, "error": None, "waiting_setup": False}
        self.pending_tx[port] = bytearray()
        title = f"UART{port} · {descriptor['baudRate']} baud · {descriptor['dataBits']}{descriptor['parity'][0].upper()}{descriptor['stopBits']}"
        tk.Label(frame, text=title, background=self.palette["panel"], foreground=self.palette["text"], font=("Segoe UI", 10, "bold"), anchor="w").pack(fill="x")
        tk.Label(frame, text=f"TX GPIO{descriptor['pins']['tx']} · RX GPIO{descriptor['pins']['rx']}", background=self.palette["panel"], foreground=self.palette["muted"], anchor="w").pack(fill="x")
        controls = tk.Frame(frame, background=self.palette["panel"])
        controls.pack(fill="x", pady=(5, 0))
        endpoint = self.mappings.get(port, "auto")
        row["mapping"] = tk.StringVar(value=endpoint)
        row["entry"] = ttk.Combobox(controls, textvariable=row["mapping"], width=15,
                                    values=self._choices())
        row["entry"].pack(side="left", fill="x", expand=True)
        row["connect"] = ttk.Button(controls, text="Connect", width=8, command=lambda: self.connect(port, from_entry=True))
        row["connect"].pack(side="left", padx=4)
        row["disconnect"] = ttk.Button(controls, text="Close", width=6, command=lambda: self.disconnect(port))
        row["disconnect"].pack(side="left")
        row["address"] = tk.StringVar(value="")
        row["simulator_address"] = tk.StringVar(value="")
        row["transport"] = tk.StringVar(value="Native serial")
        tk.Label(frame, textvariable=row["transport"], background=self.palette["panel"],
                 foreground=self.palette["text"], anchor="w").pack(fill="x", pady=(5, 0))
        tk.Label(frame, text="Simulator device", background=self.palette["panel"], foreground=self.palette["muted"], anchor="w").pack(fill="x")
        ttk.Entry(frame, textvariable=row["simulator_address"], state="readonly").pack(fill="x")
        tk.Label(frame, text="Monitor device — open this endpoint", background=self.palette["panel"], foreground=self.palette["muted"], anchor="w").pack(fill="x")
        ttk.Entry(frame, textvariable=row["address"], state="readonly").pack(fill="x", pady=(0, 2))
        row["status"] = tk.StringVar(value="Not connected")
        tk.Label(frame, textvariable=row["status"], wraplength=330, justify="left", anchor="w", background=self.palette["panel"], foreground=self.palette["accent"], font=("Segoe UI", 9)).pack(fill="x")
        row["stats"] = tk.StringVar(value="")
        tk.Label(frame, textvariable=row["stats"], anchor="w", background=self.palette["panel"], foreground=self.palette["muted"], font=("Segoe UI", 9)).pack(fill="x")
        if WINDOWS and not self.pairs_loaded:
            self.refresh_pairs()

    def _choices(self):
        native = [f"{pair['simulator']}:{pair['monitor']}" for pair in self.pairs] if WINDOWS else ["pty"]
        return ["auto", *native, "tcp:0"]

    def refresh_pairs(self):
        """Read-only discovery never selects or opens a device."""
        if not WINDOWS:
            return
        self.pairs_loaded = True
        try:
            from windows_serial import list_windows_pairs
            pairs = list_windows_pairs()
            if not isinstance(pairs, list) or len(pairs) > 64:
                raise ValueError("Invalid virtual COM pair discovery response")
            checked = []
            for pair in pairs:
                if not isinstance(pair, dict) or pair.get("provider") != "com0com":
                    raise ValueError("Invalid virtual COM pair discovery response")
                mapping = f"{pair.get('simulator')}:{pair.get('monitor')}"
                normalized = validate_mappings({0: mapping})[0]
                if not normalized.startswith("COM") or ":" not in normalized:
                    raise ValueError("Invalid virtual COM pair discovery response")
                simulator, monitor = normalized.split(":")
                checked.append({"simulator": simulator, "monitor": monitor, "provider": pair["provider"]})
            self.pairs = checked
            self.discovery_status.set(f"{len(checked)} virtual COM pair(s) found. Select a pair, then Connect." if checked else
                                      f"No verified virtual COM pairs found. Setup: {SETUP_GUIDE}")
        except (ImportError, OSError, ValueError) as error:
            self.pairs = []
            self.discovery_status.set(f"Pair discovery unavailable: {error}. Setup: {SETUP_GUIDE}")
        for row in self.rows.values():
            row["entry"].configure(values=self._choices())

    def _setup_status(self, port):
        row = self.rows[port]
        if row["error"]:
            message = f"Serial setup failed: {row['error']}. Connect to retry."
        elif port in self.bridges:
            message = f"{self.bridges[port].status}; waiting for endpoint readiness."
        else:
            message = f"Setup required: select an existing virtual COM pair, then Connect. See {SETUP_GUIDE}."
        row["status"].set(f"{message} {len(self.pending_tx[port])} startup/output bytes waiting.")

    def _flush_pending(self, port):
        bridge = self.bridges[port]
        if bridge.error or not bridge.ready.is_set():
            return
        pending = self.pending_tx[port]
        if pending:
            bridge.enqueue(bytes(pending))
            pending.clear()
        self.rows[port]["waiting_setup"] = False
        self.rows[port]["error"] = None
        self.rows[port]["status"].set(bridge.status)

    def connect(self, port, *, from_entry=False):
        if from_entry and not self.enabled:
            return False
        row = self.rows[port]
        row["error"] = None
        bridge = None
        try:
            _, endpoint = parse_mapping(f"UART{port}={row['mapping'].get().strip()}")
            validate_mappings({**self.mappings, port: endpoint})
            self.disconnect(port, preserve_pending=True)
            self.mappings[port] = endpoint
            row["mapping"].set(endpoint)
            row["waiting_setup"] = True
            if WINDOWS and endpoint == "auto":
                row["waiting_setup"] = True
                row["transport"].set("OS serial — setup required")
                row["address"].set("Select a virtual COM pair")
                self._setup_status(port)
                return False
            bridge = SerialBridge(row["descriptor"], endpoint)
            self.bridges[port] = bridge
            row["transport"].set("TCP — network testing (not an OS serial device)" if bridge.kind == "tcp" else "OS serial — " + ("PTY" if bridge.kind == "pty" else "COM pair"))
            row["simulator_address"].set(bridge.simulator_endpoint)
            row["address"].set(bridge.monitor_endpoint or "Peer unknown — specify COM11:COM12 to identify the monitor port")
            row["status"].set(bridge.status)
            self._flush_pending(port)
            return True
        except (OSError, ValueError) as error:
            if bridge is not None and self.bridges.get(port) is bridge:
                self.disconnect(port, str(error), preserve_pending=True)
            row["error"] = str(error)
            if row["waiting_setup"]:
                self._setup_status(port)
            else:
                row["status"].set(str(error))
            return False

    def disconnect(self, port, message="Disconnected; Connect to reopen", *, preserve_pending=False):
        bridge = self.bridges.pop(port, None)
        if bridge is not None:
            try:
                bridge.close()
            except (OSError, ValueError) as error:
                message = str(error)
        row = self.rows.get(port)
        if row:
            if not preserve_pending:
                self.pending_tx[port].clear()
                row["waiting_setup"] = False
            row["error"] = None
            row["status"].set(message)
            row["address"].set("")
            row["simulator_address"].set("")

    def poll(self):
        for port, bridge in list(self.bridges.items()):
            row = self.rows[port]
            if bridge.error or not bridge.worker.is_alive():
                error = bridge.error or "Serial endpoint worker stopped"
                self.disconnect(port, error, preserve_pending=row["waiting_setup"])
                row["error"] = error
                if row["waiting_setup"]:
                    self._setup_status(port)
                continue
            if row["waiting_setup"]:
                try:
                    self._flush_pending(port)
                except ValueError as error:
                    self.disconnect(port, str(error), preserve_pending=True)
                    row["error"] = str(error)
                if row["waiting_setup"]:
                    self._setup_status(port)
            else:
                row["status"].set(row["error"] or bridge.status)
            row["stats"].set(f"Received {bridge.received} bytes · Sent {bridge.sent} bytes")

    def next_input(self):
        ports = sorted(self.bridges)
        for offset in range(len(ports)):
            index = (self.cursor + offset) % len(ports)
            port = ports[index]
            data = self.bridges[port].take_input()
            if data:
                self.cursor = index + 1
                return f"serial {port} {data.hex()}"
        return None

    def set_enabled(self, enabled):
        self.enabled = enabled
        self.refresh_button.configure(state="normal" if enabled else "disabled")
        for row in self.rows.values():
            for key in ("entry", "connect", "disconnect"):
                row[key].configure(state="normal" if enabled else "disabled")

    def pause(self):
        for port in list(self.rows):
            self.disconnect(port, "Endpoint closed; reset to restore")

    def close(self):
        self.pause()
        self.rows.clear()
        self.pending_tx.clear()
