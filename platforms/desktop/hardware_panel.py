"""uVM desktop hardware controls. Project license not yet selected.

Values are acknowledged by the Rust runtime; this view performs no physical I/O.
"""

import json
import tkinter as tk
from tkinter import ttk


MAX_GPIO_ROWS = 64
GPIO_COLORS = {True: "#62d4b2", False: "#344e6a", None: "#28303d"}
PIN_SIZE = 40


def _integer(value, label, maximum=65534):
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError(f"Invalid {label}")
    return value


def _pin(value, label, *, optional=False):
    if value is None and optional:
        return None
    return _integer(value, label)


class HardwarePanel:
    def __init__(self, notebook, submit, palette):
        self.notebook = notebook
        self.submit = submit
        self.palette = palette
        self.rows = {}
        self.values = {}
        self.enabled = False
        self.active = False
        self.signature = None
        self.gpio_tab = tk.Frame(notebook, background=palette["panel"])
        self.wiring_tab = tk.Frame(notebook, background=palette["panel"])
        notebook.add(self.gpio_tab, text="GPIO")
        notebook.add(self.wiring_tab, text="Wiring")

        tk.Label(
            self.gpio_tab, text="Click an input pin to toggle it.\nGreen: High (1) · Blue: Low (0)\nInputs are read when application code runs; changing a pin does not trigger an interrupt.",
            background=palette["panel"], foreground=palette["muted"], font=("Segoe UI", 9),
            anchor="w", justify="left", wraplength=330,
        ).pack(fill="x", padx=12, pady=(12, 8))
        self.gpio_status = tk.StringVar(value="Waiting for hardware configuration…")
        tk.Label(self.gpio_tab, textvariable=self.gpio_status, background=palette["panel"], foreground=palette["accent"], font=("Segoe UI", 9), anchor="w", justify="left").pack(fill="x", padx=12, pady=(0, 8))
        scroll = tk.Frame(self.gpio_tab, background=palette["panel"])
        scroll.pack(fill="both", expand=True)
        scroll.rowconfigure(0, weight=1)
        scroll.columnconfigure(0, weight=1)
        self.gpio_canvas = tk.Canvas(scroll, background=palette["panel"], highlightthickness=0)
        self.gpio_canvas.grid(row=0, column=0, sticky="nsew")
        scrollbar = ttk.Scrollbar(scroll, orient="vertical", command=self.gpio_canvas.yview)
        scrollbar.grid(row=0, column=1, sticky="ns")
        self.gpio_canvas.configure(yscrollcommand=scrollbar.set)
        self.gpio_body = tk.Frame(self.gpio_canvas, background=palette["panel"])
        self.gpio_item = self.gpio_canvas.create_window(0, 0, window=self.gpio_body, anchor="nw")
        self.gpio_body.bind("<Configure>", lambda _event: self.gpio_canvas.configure(scrollregion=self.gpio_canvas.bbox("all")))
        self.gpio_canvas.bind("<Configure>", lambda event: self.gpio_canvas.itemconfigure(self.gpio_item, width=event.width))
        self.wiring_text = self._text_view(self.wiring_tab)
        self._replace_text(self.wiring_text, "Waiting for compiled hardware configuration…")

    def _text_view(self, parent):
        scroll = ttk.Scrollbar(parent, orient="vertical")
        scroll.pack(side="right", fill="y")
        widget = tk.Text(
            parent, background=self.palette["panel"], foreground=self.palette["text"],
            insertbackground=self.palette["text"], relief="flat", wrap="word",
            font=("Consolas", 10), padx=12, pady=12, state="disabled",
            yscrollcommand=scroll.set, width=34,
        )
        widget.pack(fill="both", expand=True)
        scroll.configure(command=widget.yview)
        return widget

    @staticmethod
    def _replace_text(widget, value):
        widget.configure(state="normal")
        widget.delete("1.0", "end")
        widget.insert("1.0", value)
        widget.configure(state="disabled")

    @staticmethod
    def prepare(snapshot):
        """Validate hardware data before changing any displayed levels."""
        application = snapshot.get("application")
        if application is not None and not isinstance(application, dict):
            raise ValueError("Invalid application hardware configuration")
        if application is not None:
            for field in ("target", "chip", "revision"):
                if not isinstance(application.get(field), str) or not application[field]:
                    raise ValueError(f"Invalid application {field}")
        descriptors = application.get("gpios", []) if application else []
        buses = application.get("buses", []) if application else []
        if not isinstance(descriptors, list) or len(descriptors) > MAX_GPIO_ROWS:
            raise ValueError("Invalid GPIO resource list")
        by_pin = {}
        for resource_id, descriptor in enumerate(descriptors):
            if not isinstance(descriptor, dict):
                raise ValueError("Invalid GPIO descriptor")
            pin = _pin(descriptor.get("pin"), "GPIO pin")
            if pin in by_pin or descriptor.get("direction") not in ("input", "output"):
                raise ValueError("Duplicate GPIO pin or invalid direction")
            if type(descriptor.get("initial")) is not bool or descriptor.get("pull") not in ("none", "up", "down"):
                raise ValueError("Invalid GPIO initial level or pull")
            by_pin[pin] = {**descriptor, "id": resource_id}
        levels = snapshot.get("gpio", [])
        if not isinstance(levels, list) or len(levels) > MAX_GPIO_ROWS:
            raise ValueError("Invalid GPIO level list")
        values = {}
        for level in levels:
            if not isinstance(level, dict):
                raise ValueError("Invalid GPIO level")
            pin = _pin(level.get("pin"), "GPIO level pin")
            descriptor = by_pin.get(pin)
            if descriptor is None or pin in values:
                raise ValueError("Unknown or duplicate GPIO level")
            if type(level.get("id")) is not int or level["id"] != descriptor["id"] or level.get("direction") != descriptor["direction"]:
                raise ValueError("GPIO level does not match its declared resource")
            if type(level.get("value")) is not bool:
                raise ValueError("GPIO values must be Boolean")
            values[pin] = level["value"]
        active = snapshot.get("disposed") is not True
        if active and set(values) != set(by_pin):
            raise ValueError("Snapshot is missing declared GPIO levels")
        if not active and values:
            raise ValueError("Disposed snapshot contains active GPIO levels")
        if not isinstance(buses, list) or len(buses) > 64:
            raise ValueError("Invalid bus declaration list")
        for bus in buses:
            if not isinstance(bus, dict) or bus.get("kind") not in ("spi", "i2c") or not isinstance(bus.get("pins"), dict):
                raise ValueError("Invalid bus declaration")
            _integer(bus.get("port"), "bus port")
            _integer(bus.get("frequencyHz"), "bus frequency", 80000000)
            for signal, pin in bus["pins"].items():
                if not isinstance(signal, str) or not signal:
                    raise ValueError("Invalid bus signal name")
                _pin(pin, "bus signal pin", optional=True)
        display = application.get("display") if application else None
        if display is not None:
            if not isinstance(display, dict) or not isinstance(display.get("driver"), str):
                raise ValueError("Invalid display declaration")
            for dimension in ("width", "height"):
                if _integer(display.get(dimension), f"display {dimension}", 4096) == 0:
                    raise ValueError(f"Invalid display {dimension}")
            connection = display.get("connection")
            if connection is not None:
                if not isinstance(connection, dict) or connection.get("kind") not in ("spi", "i2c"):
                    raise ValueError("Invalid display connection")
                index = _integer(connection.get("bus"), "display bus index")
                if index >= len(buses) or buses[index]["kind"] != connection["kind"]:
                    raise ValueError("Display connection refers to an unavailable bus")
                for field in ("cs", "dc", "reset"):
                    if field in connection:
                        _pin(connection[field], f"display {field}", optional=True)
                if "address" in connection:
                    _integer(connection["address"], "I2C address", 127)
                if "frequencyHz" in connection:
                    _integer(connection["frequencyHz"], "display frequency", 80000000)
                if "mode" in connection:
                    _integer(connection["mode"], "SPI mode", 3)
        return {"application": application, "descriptors": by_pin, "values": values, "active": active}

    def apply(self, prepared):
        descriptors = prepared["descriptors"]
        signature = json.dumps(prepared["application"], sort_keys=True)
        if signature != self.signature:
            self._build_rows(descriptors)
            self._replace_text(self.wiring_text, self._wiring_summary(prepared["application"]))
            self.signature = signature
        self.values.clear()
        self.values.update(prepared["values"])
        self.active = prepared["active"]
        for pin in self.rows:
            self._show_pin(pin)
        self.gpio_status.set("No GPIO resources declared" if not descriptors else "Confirmed simulated levels" if self.active else "Application disposed · reset to restore resources")
        self.set_enabled(self.enabled)

    def _build_rows(self, descriptors):
        for widget in self.gpio_body.winfo_children():
            widget.destroy()
        self.rows.clear()
        for pin, descriptor in descriptors.items():
            frame = tk.Frame(self.gpio_body, background=self.palette["panel"], padx=10, pady=10)
            frame.pack(fill="x")
            square = tk.Frame(frame, background=self.palette["panel"], width=PIN_SIZE, height=PIN_SIZE)
            square.grid(row=0, column=0, rowspan=2, padx=(0, 12), sticky="n")
            square.grid_propagate(False)
            options = dict(
                text="—", background=GPIO_COLORS[None], foreground=self.palette["muted"],
                font=("Consolas", 14, "bold"), borderwidth=0, relief="flat",
                highlightthickness=2, highlightbackground=self.palette["panel"],
                highlightcolor=self.palette["accent"], takefocus=0,
            )
            toggle = None
            if descriptor["direction"] == "input":
                indicator = toggle = tk.Button(square, command=lambda identifier=pin: self.toggle_pin(identifier), state="disabled", **options)
                indicator.bind("<Return>", lambda _event, identifier=pin: self._keyboard_toggle(identifier))
            else:
                indicator = tk.Label(square, **options)
            indicator.place(x=0, y=0, relwidth=1, relheight=1)
            tk.Label(frame, text=f"GPIO {pin} · {descriptor['direction']}", background=self.palette["panel"], foreground=self.palette["text"], font=("Segoe UI", 10, "bold"), anchor="w").grid(row=0, column=1, sticky="w")
            level = tk.StringVar(value="Unavailable")
            tk.Label(frame, textvariable=level, background=self.palette["panel"], foreground=self.palette["text"], font=("Segoe UI", 10), anchor="w").grid(row=1, column=1, sticky="w")
            hint = "Click to toggle · Space / Enter" if toggle is not None else "Application controlled"
            tk.Label(frame, text=hint, background=self.palette["panel"], foreground=self.palette["muted"], font=("Segoe UI", 9), anchor="w").grid(row=2, column=1, sticky="w", pady=(3, 0))
            frame.columnconfigure(1, weight=1)
            self.rows[pin] = {"frame": frame, "level": level, "pin": indicator, "toggle": toggle, "direction": descriptor["direction"], "id": descriptor["id"]}

    def _show_pin(self, pin):
        row = self.rows[pin]
        value = self.values.get(pin)
        text = "1" if value is True else "0" if value is False else "—"
        foreground = "#0b241c" if value is True else self.palette["text"] if value is False else self.palette["muted"]
        row["level"].set("High" if value is True else "Low" if value is False else "Unavailable")
        row["pin"].configure(text=text, background=GPIO_COLORS[value], foreground=foreground)
        if row["toggle"] is not None:
            row["toggle"].configure(activebackground=GPIO_COLORS[value], activeforeground=foreground, disabledforeground=foreground)

    def toggle_pin(self, pin):
        row = self.rows.get(pin)
        if not self.enabled or not self.active or row is None or row["toggle"] is None or pin not in self.values or self.submit is None:
            return False
        return self.submit(pin, not self.values[pin])

    def _keyboard_toggle(self, pin):
        self.toggle_pin(pin)
        return "break"

    @staticmethod
    def _wiring_summary(application):
        if application is None:
            return "Legacy package: no compiled hardware declarations.\n\nBus transfers are unavailable in the desktop simulator."
        lines = [f"Target: {application['target']}", f"Chip: {application['chip']} · revision {application['revision']}", "", "Bus transfers are unavailable.", "Declarations show wiring only; no SPI/I²C transactions are simulated."]
        buses = application.get("buses", [])
        if not buses:
            lines += ["", "No buses declared."]
        for index, bus in enumerate(buses):
            lines += ["", f"Bus {index}: {bus['kind'].upper()} port {bus['port']}"]
            for signal, pin in bus["pins"].items():
                lines.append(f"  {signal.upper()}: GPIO {pin}" if pin is not None else f"  {signal.upper()}: not connected")
            frequency = bus["frequencyHz"]
            lines.append(f"  Frequency: {frequency:,} Hz" if frequency else "  Frequency: selected by each device")
        display = application.get("display")
        if display is None:
            lines += ["", "No display declared."]
        else:
            lines += ["", f"Display: {display['driver']}", f"  Resolution: {display['width']} × {display['height']}"]
            connection = display.get("connection")
            if connection is None:
                lines.append("  Connection: native desktop")
            else:
                lines.append(f"  Connection: {connection['kind'].upper()} bus {connection['bus']}")
                for field, label in (("cs", "CS"), ("dc", "DC"), ("reset", "RESET")):
                    if field in connection:
                        value = connection[field]
                        lines.append(f"  {label}: GPIO {value}" if value is not None else f"  {label}: not connected")
                if "address" in connection:
                    lines.append(f"  Address: 0x{connection['address']:02X}")
                if "frequencyHz" in connection:
                    lines.append(f"  Device frequency: {connection['frequencyHz']:,} Hz")
                if "mode" in connection:
                    lines.append(f"  SPI mode: {connection['mode']}")
        return "\n".join(lines)

    def set_enabled(self, enabled):
        self.enabled = bool(enabled)
        state = "normal" if self.enabled and self.active else "disabled"
        for row in self.rows.values():
            if row["toggle"] is not None:
                row["toggle"].configure(state=state, takefocus=state == "normal", cursor="hand2" if state == "normal" else "arrow")

    def unavailable(self, message="Values unavailable · reset the application"):
        self.active = False
        self.values.clear()
        for pin in self.rows:
            self._show_pin(pin)
        self.gpio_status.set(message)
        self.set_enabled(False)

    def close(self):
        self.submit = None
        # Release Tk variables on the UI thread before renderer teardown.
        self.rows.clear()
