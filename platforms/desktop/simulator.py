#!/usr/bin/env python3
"""uVM native desktop renderer. Project license not yet selected; see README.md.

Application behavior runs exclusively in the Rust runtime. This process renders
snapshot data and sends input commands; it does not evaluate application code.
"""

from __future__ import annotations

import argparse
from collections import deque
import json
import math
from pathlib import Path
import queue
import subprocess
import sys
import threading
import time
import tkinter as tk
from tkinter import ttk

from device_profiles import (
    DeviceConfig, DISPLAY_PRESETS, HARDWARE_PROFILES,
    application_device_config, application_hardware, load_config, parse_display,
    resolve_preview_config, save_config, validate_config,
)
from hardware_panel import HardwarePanel
from console_panel import ConsolePanel, MAX_CONSOLE_LINES, MAX_CONSOLE_CHARS
from serial_panel import SerialPanel, validate_mappings
from serial_bridge import parse_mapping
from image_assets import (
    MAX_RENDER_BYTES, IMAGE_FITS, validate_manifest, decode_assets,
    image_size, rasterize, png_for_tk,
)
from dashboard_widgets import RoundedView, RoundedButton, ProgressWidget


# Decoded JSON characters, not bytes. A 4 MiB pool can expand sixfold when
# control characters are escaped. Bound the transport while allowing those
# snapshots and package metadata. Normally exactly one reply is outstanding.
MAX_PROTOCOL_LINE = 64 * 1024 * 1024
SUPPORTED_STYLES = {
    "flex", "flexDirection", "alignItems", "justifyContent", "backgroundColor",
    "color", "fontSize", "padding", "gap", "width", "height",
    "borderRadius", "borderWidth", "borderColor", "fontWeight", "textAlign",
}
PALETTE = {
    "background": "#10151e", "panel": "#192230", "border": "#304055",
    "text": "#edf3fa", "muted": "#9badc2", "accent": "#62d4b2",
    "error": "#ffb2ad", "device": "#101820",
}


class SimulatorError(Exception):
    """A bounded renderer or runtime transport failure."""


def parse_style(encoded: str) -> dict:
    """Accept a constrained static style object, never executable expressions."""
    try:
        style = json.loads(encoded)
    except (TypeError, ValueError) as error:
        raise SimulatorError(f"Invalid widget style JSON: {error}") from error
    if not isinstance(style, dict):
        raise SimulatorError("Widget style must be a JSON object")
    unknown = set(style) - SUPPORTED_STYLES
    if unknown:
        raise SimulatorError(f"Unsupported style properties: {', '.join(sorted(unknown))}")
    for key in ("flex", "fontSize", "padding", "gap", "width", "height"):
        if key in style:
            value = style[key]
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise SimulatorError(f"Style {key} must be a number")
            if not math.isfinite(value) or value < 0 or value > 4096:
                raise SimulatorError(f"Style {key} must be between 0 and 4096")
    for key, maximum in (("borderRadius", 128), ("borderWidth", 16)):
        if key in style and (type(style[key]) is not int or not 0 <= style[key] <= maximum):
            raise SimulatorError(f"Style {key} must be an integer between 0 and {maximum}")
    for key in ("backgroundColor", "color", "borderColor"):
        if key in style and (not isinstance(style[key], str) or len(style[key]) > 64):
            raise SimulatorError(f"Style {key} must be a short color string")
    if style.get("flexDirection", "column") not in ("row", "column"):
        raise SimulatorError("flexDirection supports row or column")
    for key in ("alignItems", "justifyContent"):
        allowed = ("center", "flex-start", "flex-end")
        if key == "alignItems":
            allowed += ("stretch",)
        if style.get(key, "flex-start") not in allowed:
            raise SimulatorError(f"Unsupported {key}: {style[key]}")
    if style.get("fontWeight", "normal") not in ("normal", "bold"):
        raise SimulatorError("fontWeight supports normal or bold")
    if style.get("textAlign", "left") not in ("left", "center", "right"):
        raise SimulatorError("textAlign supports left, center or right")
    return style


class RuntimeProcess:
    """JSON-line adapter with bounded reads, hidden helper, and explicit cleanup."""

    def __init__(self, command: list[str]):
        self.assets = {}
        self.asset_manifest = []
        self.events: queue.Queue = queue.Queue(maxsize=2)
        self.stderr: deque[str] = deque(maxlen=24)
        self.closing = False
        self.process = subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="strict",
            bufsize=1, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self.readers = [
            threading.Thread(target=self._read_stdout, daemon=True),
            threading.Thread(target=self._read_stderr, daemon=True),
        ]
        for reader in self.readers:
            reader.start()

    def _post(self, event: tuple):
        while not self.closing:
            try:
                self.events.put(event, timeout=0.1)
                return
            except queue.Full:
                continue

    def _read_stdout(self):
        try:
            while not self.closing:
                line = self.process.stdout.readline(MAX_PROTOCOL_LINE + 1)
                if not line:
                    break
                if len(line) > MAX_PROTOCOL_LINE:
                    raise SimulatorError("Runtime response exceeds the simulator message limit")
                if not line.endswith("\n"):
                    raise SimulatorError("Runtime returned an incomplete JSON line")
                message = json.loads(line)
                if not isinstance(message, dict) or message.get("type") not in ("snapshot", "error", "assets"):
                    raise SimulatorError("Runtime returned an unknown message")
                self._post(("reply", message))
        except (OSError, ValueError, SimulatorError) as error:
            self._post(("transport_error", str(error)))
        finally:
            if not self.closing:
                self._post(("closed", self.process.wait()))

    def _read_stderr(self):
        try:
            while not self.closing:
                line = self.process.stderr.readline(4096)
                if not line:
                    break
                self.stderr.append(line.rstrip())
        except (OSError, UnicodeError):
            pass

    def send(self, command: str):
        if self.closing or self.process.poll() is not None:
            raise SimulatorError("The runtime process is no longer running")
        if len(command.encode("utf-8")) > 1023 or "\n" in command or "\r" in command:
            raise SimulatorError("Invalid runtime command")
        try:
            self.process.stdin.write(command + "\n")
            self.process.stdin.flush()
        except (OSError, ValueError) as error:
            raise SimulatorError(f"Could not write to runtime: {error}") from error

    def close(self):
        if self.closing:
            return
        self.closing = True
        self.assets.clear()
        self.asset_manifest.clear()
        if self.process.poll() is None:
            try:
                self.process.stdin.write("quit\n")
                self.process.stdin.flush()
                self.process.stdin.close()
            except (OSError, ValueError):
                pass
            try:
                self.process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.process.terminate()
                try:
                    self.process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(timeout=1)
        for reader in self.readers:
            reader.join(timeout=0.25)
        for pipe in (self.process.stdin, self.process.stdout, self.process.stderr):
            if pipe and not pipe.closed:
                pipe.close()


def start_runtime(runtime: Path, package: Path, budget=None):
    """Obtain the Rust-verified initial snapshot before creating any window."""
    command = [str(runtime), str(package)]
    if budget is not None:
        command += ["--budget", str(budget)]
    transport = RuntimeProcess(command)
    try:
        try:
            event, payload = transport.events.get(timeout=15)
        except queue.Empty as error:
            raise SimulatorError("Runtime did not mount the package within 15 seconds") from error
        if event == "reply" and payload.get("type") == "snapshot":
            manifest = validate_manifest(payload.get("assets", []))
            if manifest:
                transport.send("assets")
                try:
                    asset_event, asset_reply = transport.events.get(timeout=15)
                except queue.Empty as error:
                    raise SimulatorError("Runtime did not provide embedded images within 15 seconds") from error
                if asset_event != "reply":
                    raise SimulatorError("Runtime closed while transferring embedded images")
                transport.assets = decode_assets(asset_reply, manifest)
            transport.asset_manifest = manifest
            return transport, payload
        transport.close()
        if event == "reply":
            raise SimulatorError(payload.get("message", "Runtime could not mount the package"))
        if event == "closed":
            detail = "\n".join(transport.stderr).strip()
            raise SimulatorError(f"Runtime exited with status {payload}. {detail}".strip())
        raise SimulatorError(f"Runtime protocol error: {payload}")
    except BaseException:
        transport.close()
        raise


class WidgetRenderer:
    """Retained native widgets; application updates never recreate the tree."""

    def __init__(self, container: tk.Frame, click):
        self.container = container
        self.click = click
        self.widgets: dict[int, tk.Widget] = {}
        self.records: dict[int, dict] = {}
        self.frames: list[tk.Frame] = []
        self.buttons: list[tk.Button] = []
        self.photos: dict[tuple, tk.PhotoImage] = {}
        self.render_bytes = 0
        self.packed: dict[int, tk.Widget] = {}
        self.pack_options: dict[int, dict] = {}
        self.children: dict[int, list[int]] = {}
        self.styles: dict[int, dict] = {}
        self.bodies: dict[int, tk.Frame] = {}
        self.insets: dict[int, int] = {}
        self.enabled = True

    def clear(self):
        for widget in self.container.winfo_children():
            widget.destroy()
        self.widgets.clear()
        self.records.clear()
        self.frames.clear()
        self.buttons.clear()
        self.packed.clear()
        self.pack_options.clear()
        self.children.clear()
        self.styles.clear()
        self.bodies.clear()
        self.insets.clear()
        self.enabled = True
        for photo in self.photos.values():
            self.container.tk.call("image", "delete", str(photo))
        self.photos.clear()
        self.render_bytes = 0

    @staticmethod
    def _validate_dynamic_record(record):
        kind = record["kind"]
        if not isinstance(record.get("text"), str):
            raise SimulatorError("Widget text must be a string")
        if "visible" in record and (kind != "View" or record["parent"] is None or type(record["visible"]) is not bool):
            raise SimulatorError("Visibility requires a non-root View and a Boolean value")
        if kind == "Progress":
            value = record.get("value")
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 100:
                raise SimulatorError("Progress value must be finite and between 0 and 100")
            if record.get("variant") not in ("bar", "ring") or record["text"] != "":
                raise SimulatorError("Invalid Progress variant or text")
        elif "value" in record or "variant" in record:
            raise SimulatorError("Only Progress widgets can have a value or variant")

    @staticmethod
    def _validate_widget_style(record, style):
        kind = record["kind"]
        if kind not in ("View", "Button") and set(style) & {"borderRadius", "borderWidth", "borderColor"}:
            raise SimulatorError("Borders are supported only on View and Button")
        if kind not in ("View", "Text", "Button") and "fontWeight" in style:
            raise SimulatorError("fontWeight requires View, Text or Button")
        if kind not in ("Text", "Button") and "textAlign" in style:
            raise SimulatorError("textAlign requires Text or Button")
        if kind == "Progress":
            if set(style) - {"width", "height", "color", "backgroundColor"}:
                raise SimulatorError("Progress styles support only width, height, color and backgroundColor")
            for key in ("width", "height"):
                if key in style and (type(style[key]) is not int or not 1 <= style[key] <= 1024):
                    raise SimulatorError("Progress dimensions must be integer pixels between 1 and 1024")

    def is_visible(self, widget_id):
        while widget_id is not None:
            record = self.records.get(widget_id)
            if record is None or record.get("visible", True) is not True:
                return False
            widget_id = record["parent"]
        return True

    def _click(self, widget_id):
        if self.enabled and self.is_visible(widget_id):
            self.click(widget_id)

    def _layout_body(self, widget_id):
        style = self.styles[widget_id]
        justify = style.get("justifyContent", "flex-start")
        horizontal = style.get("flexDirection", "column") == "row"
        growing = any(self.styles[child].get("flex", 0) > 0 and self.records[child].get("visible", True)
                      for child in self.children.get(widget_id, []))
        self.bodies[widget_id].pack(
            side="bottom" if justify == "flex-end" and not horizontal else "top",
            expand=justify == "center" or growing,
            anchor={"center": "center", "flex-start": "nw", "flex-end": "se"}[justify],
            fill="both" if growing else "x" if style.get("alignItems") == "stretch" and not horizontal else "none",
            padx=self.insets[widget_id], pady=self.insets[widget_id],
        )

    def _repack_children(self, parent_id):
        siblings = self.children.get(parent_id, [])
        visible = [child for child in siblings if self.records[child].get("visible", True)]
        for child in siblings:
            self.packed[child].pack_forget()
        row = self.styles[parent_id].get("flexDirection", "column") == "row"
        gap = round(self.styles[parent_id].get("gap", 0))
        for index, child in enumerate(visible):
            trailing = 0 if index == len(visible) - 1 else gap
            options = self.pack_options[child]
            options["padx"] = (0, trailing) if row else 0
            options["pady"] = 0 if row else (0, trailing)
            self.packed[child].pack(**options)
        self._layout_body(parent_id)

    def _refresh_wrapper_sizes(self):
        """Resolve unspecified axes after children exist, without rebuilding them."""
        sizes = {}
        for identifier in reversed(self.records):
            record, style = self.records[identifier], self.styles[identifier]
            widget = self.widgets[identifier]
            if record["kind"] == "View":
                children = [sizes[child] for child in self.children.get(identifier, []) if self.records[child].get("visible", True)]
                gap = round(style.get("gap", 0)) * max(0, len(children) - 1)
                inset = self.insets[identifier] * 2
                if style.get("flexDirection", "column") == "row":
                    natural_width = sum(width for width, _ in children) + gap + inset
                    natural_height = max((height for _, height in children), default=1) + inset
                else:
                    natural_width = max((width for width, _ in children), default=1) + inset
                    natural_height = sum(height for _, height in children) + gap + inset
            else:
                natural_width, natural_height = widget.winfo_reqwidth(), widget.winfo_reqheight()
            width = max(1, round(style.get("width", natural_width)))
            height = max(1, round(style.get("height", natural_height)))
            sizes[identifier] = (width, height)
            if self.packed[identifier] is not widget:
                self.packed[identifier].configure(width=width, height=height)

    def mount(self, records: list[dict], assets=None):
        self.clear()
        assets = assets if assets is not None else {}
        if not records:
            return
        if len(records) > 4096:
            raise SimulatorError("Too many widgets for the simulator")
        children = self.children
        styles = self.styles
        planned_images = set()
        planned_bytes = 0
        for record in records:
            widget_id = record["id"]
            if type(widget_id) is not int:
                raise SimulatorError("Widget ID must be an integer")
            if widget_id in self.records:
                raise SimulatorError("Duplicate widget ID")
            if record["kind"] not in ("View", "Text", "Button", "Image", "Progress"):
                raise SimulatorError("Unsupported widget kind")
            parent = record["parent"]
            if parent is not None and (parent not in self.records or self.records[parent]["kind"] != "View"):
                raise SimulatorError("Widget parent must be an earlier View")
            self.records[widget_id] = dict(record)
            styles[widget_id] = parse_style(record["style"])
            self._validate_dynamic_record(record)
            self._validate_widget_style(record, styles[widget_id])
            if record["kind"] == "Image":
                asset_id = record.get("asset")
                if type(asset_id) is not int or asset_id not in assets or record.get("fit") not in IMAGE_FITS or record["text"] != "":
                    raise SimulatorError("Invalid Image asset reference, fit or text")
                try:
                    width, height = image_size(assets[asset_id], styles[widget_id])
                except ValueError as error:
                    raise SimulatorError(str(error)) from error
                key = (asset_id, width, height, record["fit"])
                if key not in planned_images:
                    planned_images.add(key)
                    planned_bytes += width * height * 4
                    if planned_bytes > MAX_RENDER_BYTES:
                        raise SimulatorError("Rendered Image cache exceeds 16 MiB")
            elif "asset" in record or "fit" in record:
                raise SimulatorError("Only Image widgets can reference embedded images")
            if parent is not None:
                children.setdefault(parent, []).append(widget_id)
        roots = [record["id"] for record in records if record["parent"] is None]
        if len(roots) != 1 or self.records[roots[0]]["kind"] != "View":
            raise SimulatorError("The widget tree needs exactly one root View")

        # Iterative construction avoids Python recursion on deeply nested packages.
        parents: dict[int, tk.Frame] = {}
        parent_styles: dict[int, dict] = {}
        inherited_fonts: dict[int, float] = {}
        inherited_colors: dict[int, str] = {}
        inherited_weights: dict[int, str] = {}
        for record in records:
            widget_id, parent_id = record["id"], record["parent"]
            style = styles[widget_id]
            parent = self.container if parent_id is None else parents[parent_id]
            inherited = PALETTE["device"] if parent_id is None else parent.cget("background")
            background = style.get("backgroundColor", inherited)
            foreground = style.get("color", inherited_colors.get(parent_id, PALETTE["text"]))
            font_size = style.get("fontSize", inherited_fonts.get(parent_id, 16))
            font_weight = style.get("fontWeight", inherited_weights.get(parent_id, "normal"))
            if record["kind"] != "View":
                invalid = set(style) & {"gap", "flexDirection", "alignItems", "justifyContent"}
                if invalid:
                    raise SimulatorError(f"{record['kind']} cannot use container styles: {', '.join(sorted(invalid))}")
            for color in (background, foreground, style.get("borderColor", foreground)):
                try:
                    parent.winfo_rgb(color)
                except tk.TclError as error:
                    raise SimulatorError(f"Unsupported color {color!r}") from error
            padding = round(style.get("padding", 0))
            if record["kind"] == "View":
                radius, border_width = style.get("borderRadius", 0), style.get("borderWidth", 0)
                if radius or border_width:
                    widget = RoundedView(parent, background=background, surround=inherited, radius=radius,
                                         border_width=border_width, border_color=style.get("borderColor", foreground))
                else:
                    widget = tk.Frame(parent, background=background, borderwidth=0)
                body = tk.Frame(widget, background=background, borderwidth=0)
                self.bodies[widget_id] = body
                self.insets[widget_id] = max(padding, radius, border_width)
                self._layout_body(widget_id)
                parents[widget_id] = body
                parent_styles[widget_id] = style
                inherited_fonts[widget_id] = font_size
                inherited_colors[widget_id] = foreground
                inherited_weights[widget_id] = font_weight
                self.frames.extend((widget, body))
            elif record["kind"] == "Image":
                asset = assets[record["asset"]]
                width, height = image_size(asset, style)
                key = (record["asset"], width, height, record["fit"])
                if key not in self.photos:
                    allocation = width * height * 4
                    if self.render_bytes + allocation > MAX_RENDER_BYTES:
                        raise SimulatorError("Rendered Image cache exceeds 16 MiB")
                    pixels = rasterize(asset, width, height, record["fit"])
                    photo = tk.PhotoImage(master=parent, data=png_for_tk(pixels, width, height), format="png")
                    self.photos[key] = photo
                    self.render_bytes += allocation
                widget = tk.Label(
                    parent, image=self.photos[key], background=background,
                    borderwidth=0, highlightthickness=0, padx=0, pady=0,
                )
            elif record["kind"] == "Progress":
                ring = record["variant"] == "ring"
                widget = ProgressWidget(
                    parent, value=record["value"], variant=record["variant"],
                    width=style.get("width", 96 if ring else 160), height=style.get("height", 96 if ring else 12),
                    fill=style.get("color", PALETTE["accent"]), track=style.get("backgroundColor", PALETTE["border"]), surround=inherited,
                )
            else:
                options = dict(
                    text=record["text"], background=background, foreground=foreground,
                    # Tk interprets positive font sizes as DPI-scaled points.
                    # Application fontSize shares the display's logical pixels;
                    # negative sizes select pixel units without scaling the app.
                    font=("Segoe UI", -max(1, round(font_size)), font_weight),
                    padx=padding, pady=padding, borderwidth=0,
                )
                text_align = style.get("textAlign", "center")
                options["justify"] = text_align
                options["anchor"] = {"left": "w", "center": "center", "right": "e"}[text_align]
                if record["kind"] == "Text":
                    widget = tk.Label(parent, **options)
                else:
                    options["background"] = style.get("backgroundColor", "#284258")
                    command = lambda identifier=widget_id: self._click(identifier)
                    if style.get("borderRadius", 0):
                        widget = RoundedButton(
                            parent, text=record["text"], command=command, background=options["background"], surround=inherited,
                            foreground=foreground, font=options["font"], padding=padding, radius=style["borderRadius"],
                            border_width=style.get("borderWidth", 0), border_color=style.get("borderColor", foreground), text_align=text_align,
                        )
                    else:
                        widget = tk.Button(
                            parent, **options, command=command,
                            activebackground="#3c5d75", activeforeground=foreground,
                            relief="flat", cursor="hand2", highlightthickness=style.get("borderWidth", 1),
                            highlightbackground=style.get("borderColor", "#42617a"), takefocus=True,
                        )
                    self.buttons.append(widget)
            self.widgets[widget_id] = widget

            # Pixel dimensions are applied using an outer frame because Label and
            # Button width/height otherwise use character units in Tk.
            packed = widget
            if record["kind"] not in ("Image", "Progress") and ("width" in style or "height" in style):
                wrapper = tk.Frame(parent, background=inherited if style.get("borderRadius", 0) else background)
                widget.pack(in_=wrapper, fill="both", expand=True)
                # The geometry container is a sibling, not the widget's parent.
                # Keep it below the content or its opaque background hides it.
                wrapper.lower(widget)
                widget.update_idletasks()
                wrapper.configure(
                    width=round(style.get("width", widget.winfo_reqwidth())),
                    height=round(style.get("height", widget.winfo_reqheight())),
                )
                wrapper.pack_propagate(False)
                self.frames.append(wrapper)
                packed = wrapper
            self.packed[widget_id] = packed
            if parent_id is None:
                # The viewport owns unspecified dimensions; explicit root
                # dimensions stay in pixels and the result is centered.
                fill = "none" if "width" in style and "height" in style else "y" if "width" in style else "x" if "height" in style else "both"
                self.pack_options[widget_id] = dict(fill=fill, expand=True)
                packed.pack(**self.pack_options[widget_id])
            else:
                layout = parent_styles[parent_id]
                row = layout.get("flexDirection", "column") == "row"
                align = layout.get("alignItems", "flex-start")
                anchor = {"center": "center", "flex-start": "nw", "flex-end": "se", "stretch": "center"}[align]
                gap = round(layout.get("gap", 0))
                siblings = [child for child in children[parent_id] if self.records[child].get("visible", True)]
                is_last = bool(siblings) and widget_id == siblings[-1]
                flexible = style.get("flex", 0) > 0
                self.pack_options[widget_id] = dict(
                    side="left" if row else "top", anchor=anchor,
                    expand=flexible,
                    fill="both" if flexible else ("y" if row else "x") if align == "stretch" else "none",
                    padx=(0, 0 if is_last else gap) if row else 0,
                    pady=0 if row else (0, 0 if is_last else gap),
                )
                if record.get("visible", True):
                    packed.pack(**self.pack_options[widget_id])
        self._refresh_wrapper_sizes()
        self.set_enabled(True)

    def update(self, records: list[dict], updates: list[dict]):
        if [record["id"] for record in records] != list(self.widgets):
            raise SimulatorError("Unexpected widget-tree change outside reset")
        expected = {identifier: dict(record) for identifier, record in self.records.items()}
        for record in records:
            old = self.records[record["id"]]
            self._validate_dynamic_record(record)
            immutable = lambda item: {key: value for key, value in item.items() if key not in ("text", "visible", "value")}
            if immutable(record) != immutable(old) or ("visible" in record) != ("visible" in old):
                raise SimulatorError("Unexpected widget metadata change outside reset")
        seen = set()
        for update in updates:
            widget_id, prop, value = update["id"], update["property"], update["value"]
            if type(widget_id) is not int or widget_id not in self.widgets or prop not in ("text", "visible", "value") or (widget_id, prop) in seen:
                raise SimulatorError("Invalid widget property update")
            seen.add((widget_id, prop))
            old = self.records[widget_id]
            if prop == "text" and (old["kind"] not in ("Text", "Button") or not isinstance(value, str)):
                raise SimulatorError("Text updates require a Text or Button and string value")
            if prop == "visible" and (old["kind"] != "View" or "visible" not in old or type(value) is not bool):
                raise SimulatorError("Visibility updates require a bound View and Boolean value")
            if prop == "value" and (old["kind"] != "Progress" or isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not 0 <= value <= 100):
                raise SimulatorError("Progress updates require a finite value from 0 through 100")
            expected[widget_id][prop] = value
        for record in records:
            if record != expected[record["id"]]:
                raise SimulatorError("Snapshot properties changed without matching updates")
        # Validate the entire reply before mutating any native objects or layout.
        parents = set()
        for update in updates:
            widget_id, prop, value = update["id"], update["property"], update["value"]
            if prop == "text":
                self.widgets[widget_id].configure(text=value)
            elif prop == "value":
                self.widgets[widget_id].set_value(value)
            elif self.records[widget_id][prop] != value:
                parents.add(self.records[widget_id]["parent"])
        self.records = expected
        for parent_id in sorted(parents):
            self._repack_children(parent_id)
        if updates:
            self._refresh_wrapper_sizes()
        if parents:
            self.set_enabled(self.enabled)

    def set_enabled(self, enabled: bool):
        self.enabled = enabled
        focused = self.container.focus_get()
        for identifier, widget in self.widgets.items():
            if self.records[identifier]["kind"] == "Button":
                active = enabled and self.is_visible(identifier)
                widget.configure(state="normal" if active else "disabled")
                if focused is widget and not active:
                    self.container.focus_set()

    def clipped_widgets(self) -> list[int]:
        """Find leaves clipped by application layout, stopping at the display.

        The desktop Canvas may intentionally show only part of a large display;
        that scrollable workspace is outside this check. Requested leaf sizes
        also catch pack's shrinking of a final button when its siblings fill
        the parent, even if its smaller rectangle remains inside the viewport.
        """
        clipped = []
        for identifier, widget in self.widgets.items():
            if self.records[identifier]["kind"] not in ("Text", "Button", "Image", "Progress") or not self.is_visible(identifier):
                continue
            width, height = widget.winfo_width(), widget.winfo_height()
            if not widget.winfo_ismapped() or width < widget.winfo_reqwidth() or height < widget.winfo_reqheight():
                clipped.append(identifier)
                continue
            x, y = widget.winfo_rootx(), widget.winfo_rooty()
            rectangle = (x, y, x + width, y + height)
            current = widget
            seen = set()
            while current is not self.container:
                # Explicit dimensions use a pack -in wrapper; follow that
                # geometry container rather than skipping it via .master.
                parent = current.pack_info().get("in", current.master) if current.winfo_manager() == "pack" else current.master
                if parent is None or str(parent) in seen:
                    clipped.append(identifier)
                    break
                seen.add(str(parent))
                px, py = parent.winfo_rootx(), parent.winfo_rooty()
                if not parent.winfo_ismapped() or rectangle[0] < px or rectangle[1] < py or rectangle[2] > px + parent.winfo_width() or rectangle[3] > py + parent.winfo_height():
                    clipped.append(identifier)
                    break
                current = parent
        return clipped


class Simulator:
    def __init__(self, root: tk.Tk, runtime: Path, package: Path, *, smoke_test=False, budget=None, config=None, settings_path=None, preview_source=None, transport=None, initial_snapshot=None, allow_headless_gui=False, serial_mappings=None):
        self.root = root
        self.smoke_test = smoke_test
        self.application = None
        self.allow_headless_gui = allow_headless_gui
        self.serial_mappings = serial_mappings
        self.hardware_only = False
        self.faulted = False
        self.last_failure = None
        self.asset_manifest = None
        self.disposed = False
        self._preview_supplied = config is not None
        self.preview_source = preview_source or ("preview override" if config is not None else "legacy default")
        requested_config = config if config is not None else DeviceConfig()
        self.config = validate_config(requested_config.hardware, requested_config.width, requested_config.height)
        self.settings_path = None if smoke_test else settings_path
        self.exit_code = 0
        self.closed = False
        self.pending = "mount"
        self.sent_at = time.monotonic()
        self.last_snapshot = None
        self.smoke_phase = "mount"
        self.smoke_identity = {}
        self.smoke_initial = None
        self.smoke_click = None
        self.transport = transport
        self._initial_snapshot = initial_snapshot
        self._build_window(package)
        if allow_headless_gui and initial_snapshot is not None:
            initial_application = initial_snapshot.get("application")
            if initial_application is not None and initial_application.get("display") is None:
                self._hardware_only_layout()
        if smoke_test:
            # Map transparently so Tk computes real display geometry; withdrawn
            # widgets retain 1x1 geometry and cannot verify the selected size.
            root.attributes("-alpha", 0.0)
            root.deiconify()
        root.protocol("WM_DELETE_WINDOW", self.close)
        if self.transport is None:
            try:
                self.transport, self._initial_snapshot = start_runtime(runtime, package, budget)
            except (OSError, ValueError, SimulatorError) as error:
                self.fail(f"Unable to start runtime: {error}")
                return
        self.root.after(15, self.poll)

    def _build_window(self, package: Path):
        root = self.root
        root.title(f"uVM Simulator — {package.name}")
        root.geometry("1120x840")
        root.minsize(940, 680)
        root.configure(background=PALETTE["background"])
        style = ttk.Style(root)
        style.theme_use("clam")
        style.configure("Inspector.Treeview", background=PALETTE["panel"], foreground=PALETTE["text"], fieldbackground=PALETTE["panel"], borderwidth=0, rowheight=30)
        style.configure("Inspector.Treeview.Heading", background=PALETTE["border"], foreground=PALETTE["text"], relief="flat")
        style.configure("Device.TCombobox", background=PALETTE["border"], foreground=PALETTE["text"], fieldbackground=PALETTE["background"], arrowcolor=PALETTE["text"])
        style.map("Device.TCombobox", fieldbackground=[("readonly", PALETTE["background"])], foreground=[("readonly", PALETTE["text"])])
        style.configure("Hardware.TNotebook", background=PALETTE["panel"], borderwidth=0)
        style.configure("Hardware.TNotebook.Tab", padding=(8, 6), background=PALETTE["border"], foreground=PALETTE["text"])
        style.map("Hardware.TNotebook.Tab", background=[("selected", "#425873")], foreground=[("selected", PALETTE["text"])])
        top = tk.Frame(root, background=PALETTE["background"])
        top.pack(fill="x", padx=28, pady=(24, 18))
        tk.Label(top, text="uVM", font=("Segoe UI", 24, "bold"), background=PALETTE["background"], foreground=PALETTE["text"]).pack(side="left")
        tk.Label(top, text="DESKTOP SIMULATOR", font=("Segoe UI", 10), background=PALETTE["background"], foreground=PALETTE["accent"]).pack(side="left", padx=16, pady=(8, 0))
        self.reset_button = tk.Button(top, text="Reset application", command=lambda: self.command("reset"), background=PALETTE["border"], foreground=PALETTE["text"], activebackground="#425873", activeforeground=PALETTE["text"], relief="flat", padx=16, pady=8, state="disabled")
        self.reset_button.pack(side="right")
        self._build_device_controls(root)
        self.workspace = tk.PanedWindow(
            root, orient="vertical", background=PALETTE["background"],
            borderwidth=0, sashwidth=8, sashrelief="flat", opaqueresize=True,
        )
        content = tk.Frame(self.workspace, background=PALETTE["background"])
        self.workspace.add(content, minsize=220, stretch="always")
        device_panel = self.device_panel = tk.Frame(content, background=PALETTE["background"])
        device_panel.pack(side="left", fill="both", expand=True, padx=(0, 24))
        tk.Label(device_panel, text=package.name, background=PALETTE["background"], foreground=PALETTE["muted"], font=("Segoe UI", 11), anchor="w").pack(fill="x", pady=(0, 5))
        self.device_summary = tk.StringVar()
        summary_label = tk.Label(device_panel, textvariable=self.device_summary, background=PALETTE["background"], foreground=PALETTE["accent"], font=("Segoe UI", 10), anchor="w", justify="left", wraplength=680)
        summary_label.pack(fill="x", pady=(0, 10))
        display_area = tk.Frame(device_panel, background=PALETTE["border"], padx=1, pady=1)
        display_area.pack(fill="both", expand=True)
        display_area.rowconfigure(0, weight=1)
        display_area.columnconfigure(0, weight=1)
        self.display_canvas = tk.Canvas(display_area, background="#0b1018", highlightthickness=0, width=480, height=480)
        self.display_canvas.grid(row=0, column=0, sticky="nsew")
        vertical = ttk.Scrollbar(display_area, orient="vertical", command=self.display_canvas.yview)
        vertical.grid(row=0, column=1, sticky="ns")
        horizontal = ttk.Scrollbar(display_area, orient="horizontal", command=self.display_canvas.xview)
        horizontal.grid(row=1, column=0, sticky="ew")
        self.display_canvas.configure(xscrollcommand=horizontal.set, yscrollcommand=vertical.set)
        self.viewport = tk.Frame(self.display_canvas, background=PALETTE["device"], width=self.config.width, height=self.config.height, borderwidth=0)
        self.viewport.pack_propagate(False)
        self.viewport_item = self.display_canvas.create_window(16, 16, window=self.viewport, anchor="nw", width=self.config.width, height=self.config.height)
        self.display_canvas.bind("<Configure>", self._layout_display)
        self.renderer = WidgetRenderer(self.viewport, lambda identifier: self.command(f"click {identifier}"))
        inspector = self.inspector = tk.Frame(content, background=PALETTE["panel"], padx=8, pady=8, width=380)
        inspector.pack(side="right", fill="y")
        inspector.pack_propagate(False)
        self.inspector_tabs = ttk.Notebook(inspector, style="Hardware.TNotebook")
        self.inspector_tabs.pack(fill="both", expand=True)
        runtime_tab = tk.Frame(self.inspector_tabs, background=PALETTE["panel"], padx=12, pady=12)
        self.inspector_tabs.add(runtime_tab, text="Runtime")
        tk.Label(runtime_tab, text="Application state", background=PALETTE["panel"], foreground=PALETTE["text"], font=("Segoe UI", 14, "bold"), anchor="w").pack(fill="x", pady=(0, 12))
        self.state_tree = ttk.Treeview(runtime_tab, columns=("name", "value"), show="headings", height=6, style="Inspector.Treeview")
        self.state_tree.heading("name", text="Signal")
        self.state_tree.heading("value", text="Value")
        self.state_tree.column("name", width=100, stretch=True)
        self.state_tree.column("value", width=110, stretch=True)
        self.state_tree.pack(fill="x")
        tk.Label(runtime_tab, text="Last execution", background=PALETTE["panel"], foreground=PALETTE["text"], font=("Segoe UI", 14, "bold"), anchor="w").pack(fill="x", pady=(24, 12))
        self.metrics = tk.StringVar(value="Waiting for package…")
        tk.Label(runtime_tab, textvariable=self.metrics, background=PALETTE["panel"], foreground=PALETTE["muted"], font=("Segoe UI", 11), anchor="nw", justify="left", wraplength=320).pack(fill="x")
        tk.Label(runtime_tab, text="Configured hardware is fixed by the package. GPIO inputs change virtual levels; outputs are controlled by application code.\n\nBus transfers, hardware timing, memory capacity, and LVGL layout are not simulated.", background=PALETTE["panel"], foreground=PALETTE["muted"], font=("Segoe UI", 10), anchor="sw", justify="left", wraplength=320).pack(fill="both", expand=True, pady=(24, 0))
        self.hardware_panel = HardwarePanel(self.inspector_tabs, self.set_gpio, PALETTE)
        self.serial_panel = SerialPanel(self.inspector_tabs, PALETTE, self.serial_mappings)
        self.gpio_rows = self.hardware_panel.rows
        self.gpio_values = self.hardware_panel.values
        self.wiring_text = self.hardware_panel.wiring_text
        self.console_panel = ConsolePanel(self.workspace, PALETTE)
        self.workspace.add(self.console_panel.frame, minsize=120, height=180, stretch="never")
        self.console_lines = self.console_panel.lines
        self.console_text = self.console_panel.text
        self.console_clear_button = self.console_panel.clear_button
        self.clear_console = self.console_panel.clear
        self.status = tk.StringVar(value="Loading and verifying package…")
        self.status_label = tk.Label(root, textvariable=self.status, background=PALETTE["background"], foreground=PALETTE["muted"], font=("Segoe UI", 10), anchor="w", justify="left", wraplength=970)
        self.status_label.pack(side="bottom", fill="x", padx=28, pady=12)
        self.workspace.pack(fill="both", expand=True, padx=28)
        self.configure_device(self.config, persist=False)

    def _build_device_controls(self, root: tk.Tk):
        controls = self.device_controls = tk.Frame(root, background=PALETTE["panel"], padx=16, pady=12)
        controls.pack(fill="x", padx=28, pady=(0, 16))
        first = tk.Frame(controls, background=PALETTE["panel"])
        first.pack(fill="x")
        label_options = dict(background=PALETTE["panel"], foreground=PALETTE["muted"], font=("Segoe UI", 10))
        tk.Label(first, text="Hardware", **label_options).pack(side="left", padx=(0, 8))
        self.hardware_var = tk.StringVar()
        self.hardware_selector = ttk.Combobox(first, textvariable=self.hardware_var, values=tuple(HARDWARE_PROFILES.values()), state="readonly", width=29, style="Device.TCombobox")
        self.hardware_selector.pack(side="left")
        tk.Label(first, text="Display", **label_options).pack(side="left", padx=(20, 8))
        self.display_var = tk.StringVar()
        presets = tuple(f"{width} × {height}" for width, height in DISPLAY_PRESETS) + ("Custom",)
        self.display_selector = ttk.Combobox(first, textvariable=self.display_var, values=presets, state="readonly", width=16, style="Device.TCombobox")
        self.display_selector.pack(side="left")
        self.display_selector.bind("<<ComboboxSelected>>", self.select_display)
        button_options = dict(background=PALETTE["border"], foreground=PALETTE["text"], activebackground="#425873", activeforeground=PALETTE["text"], relief="flat", padx=14, pady=5)
        self.apply_button = tk.Button(first, text="Apply", command=self.apply_settings, **button_options)
        self.apply_button.pack(side="right")
        self.rotate_button = tk.Button(first, text="Rotate", command=self.rotate_display, **button_options)
        self.rotate_button.pack(side="right", padx=(12, 8))
        second = tk.Frame(controls, background=PALETTE["panel"])
        second.pack(fill="x", pady=(10, 0))
        tk.Label(second, text="Width", **label_options).pack(side="left", padx=(0, 8))
        self.width_var = tk.StringVar()
        self.height_var = tk.StringVar()
        entry_options = dict(width=7, background=PALETTE["background"], foreground=PALETTE["text"], insertbackground=PALETTE["text"], relief="flat", highlightthickness=1, highlightbackground=PALETTE["border"], highlightcolor=PALETTE["accent"], font=("Segoe UI", 10))
        self.width_entry = tk.Entry(second, textvariable=self.width_var, **entry_options)
        self.width_entry.pack(side="left")
        tk.Label(second, text="Height", **label_options).pack(side="left", padx=(16, 8))
        self.height_entry = tk.Entry(second, textvariable=self.height_var, **entry_options)
        self.height_entry.pack(side="left")
        for entry in (self.width_entry, self.height_entry):
            entry.bind("<KeyRelease>", lambda event: self.display_var.set("Custom") if event.keysym != "Return" else None)
            entry.bind("<Return>", lambda _event: self.apply_settings())
        tk.Label(second, text="logical pixels · 1–4096 per side", **label_options).pack(side="left", padx=12)
        self.settings_error = tk.StringVar()
        tk.Label(second, textvariable=self.settings_error, background=PALETTE["panel"], foreground=PALETTE["error"], font=("Segoe UI", 9), anchor="e").pack(side="right")

    def _set_controls(self, config: DeviceConfig):
        self.hardware_var.set(self.application["target"] if self.application is not None else HARDWARE_PROFILES[config.hardware])
        self.width_var.set(str(config.width))
        self.height_var.set(str(config.height))
        self.display_var.set(f"{config.width} × {config.height}" if (config.width, config.height) in DISPLAY_PRESETS else "Custom")

    def select_display(self, _event=None):
        if self.display_var.get() == "Custom":
            return
        try:
            width, height = parse_display(self.display_var.get().replace(" × ", "x"))
        except ValueError as error:
            self.settings_error.set(str(error))
            return
        self.width_var.set(str(width))
        self.height_var.set(str(height))
        self.settings_error.set("")

    def _control_config(self) -> DeviceConfig:
        hardware = self.hardware_var.get()
        if self.application is not None:
            compiled = application_hardware(self.application)
            if hardware not in (self.application["target"], compiled, HARDWARE_PROFILES[compiled]):
                raise ValueError("The compiled hardware target cannot be changed by preview controls")
            hardware = compiled
        hardware = next((identifier for identifier, label in HARDWARE_PROFILES.items() if label == hardware), hardware)
        return validate_config(hardware, self.width_var.get(), self.height_var.get())

    def apply_settings(self) -> bool:
        try:
            config = self._control_config()
        except ValueError as error:
            self.settings_error.set(str(error))
            return False
        return self.configure_device(config)

    def rotate_display(self) -> bool:
        try:
            config = self._control_config()
        except ValueError as error:
            self.settings_error.set(str(error))
            return False
        return self.configure_device(validate_config(config.hardware, config.height, config.width))

    def configure_device(self, config: DeviceConfig, *, persist=True) -> bool:
        """Resize only the display surface; never remount widgets or reset Rust."""
        try:
            if self.hardware_only:
                raise ValueError("This application has no display; viewport settings do not apply")
            config = validate_config(config.hardware, config.width, config.height)
            if self.application is not None and config.hardware != application_hardware(self.application):
                raise ValueError("The compiled hardware target cannot be changed by preview controls")
            if persist and not self.smoke_test and self.settings_path is not None:
                save_config(self.settings_path, config, application=self.application)
        except (OSError, ValueError) as error:
            self.settings_error.set(f"Settings not applied: {error}")
            return False
        self.config = config
        if persist:
            self.preview_source = "saved preview" if self.settings_path is not None and not self.smoke_test else "preview override"
        self._set_controls(config)
        self.viewport.configure(width=config.width, height=config.height)
        self.display_canvas.itemconfigure(self.viewport_item, width=config.width, height=config.height)
        self._layout_display()
        self.display_canvas.xview_moveto(0)
        self.display_canvas.yview_moveto(0)
        kib = config.width * config.height * 2 / 1024
        if self.application is not None:
            display = self.application["display"]
            description = (
                f"Compiled target: {self.application['target']} · {self.application['chip']} rev {self.application['revision']}\n"
                f"{display['driver']} {display['width']} × {display['height']} · Preview {config.width} × {config.height} ({self.preview_source})"
            )
        else:
            description = f"{HARDWARE_PROFILES[config.hardware]} · {config.width} × {config.height} ({self.preview_source})"
        self.device_summary.set(f"{description}\nRGB565 estimate: {kib:,.1f} KiB / framebuffer · {kib * 2:,.1f} KiB double-buffered")
        self.settings_error.set("")
        return True

    def _layout_display(self, event=None):
        if self.closed:
            return
        canvas_width = event.width if event is not None else self.display_canvas.winfo_width()
        canvas_height = event.height if event is not None else self.display_canvas.winfo_height()
        content_width = max(canvas_width, self.config.width + 32)
        content_height = max(canvas_height, self.config.height + 32)
        self.display_canvas.coords(self.viewport_item, (content_width - self.config.width) // 2, (content_height - self.config.height) // 2)
        self.display_canvas.configure(scrollregion=(0, 0, content_width, content_height))

    def command(self, command: str):
        if self.closed or self.pending is not None:
            return False
        if command != "reset" and (self.faulted or self.disposed):
            return False
        try:
            if command in ("reset", "dispose"):
                self.serial_panel.pause()
            self.transport.send(command)
        except SimulatorError as error:
            self.fail(str(error))
            return False
        self.pending = command
        self.sent_at = time.monotonic()
        self.renderer.set_enabled(False)
        self.hardware_panel.set_enabled(False)
        self.serial_panel.set_enabled(False)
        self.reset_button.configure(state="disabled")
        self.status.set("Receiving serial data…" if command.startswith("serial ") else "Waiting for GPIO acknowledgement…" if command.startswith("gpio ") else "Running…" if command.startswith("click") else "Resetting application…")
        return True

    def set_gpio(self, pin: int, value: bool) -> bool:
        row = self.gpio_rows.get(pin) if type(pin) is int else None
        if row is None or row["direction"] != "input" or type(value) is not bool:
            return False
        if not self.hardware_panel.active or pin not in self.gpio_values:
            return False
        return self.command(f"gpio {pin} {int(value)}")

    def _hardware_only_layout(self):
        self.hardware_only = True
        self.device_panel.pack_forget()
        self.device_controls.pack_forget()
        self.inspector.pack_configure(side="left", fill="both", expand=True)
        self.inspector_tabs.select(self.hardware_panel.gpio_tab)

    def poll(self):
        if self.closed:
            return
        try:
            if self._initial_snapshot is not None:
                snapshot = self._initial_snapshot
                self._initial_snapshot = None
                self.accept(snapshot)
                if self.closed:
                    return
            for _ in range(64):
                try:
                    event, payload = self.transport.events.get_nowait()
                except queue.Empty:
                    break
                if event == "reply":
                    self.accept(payload)
                elif event == "transport_error":
                    self.fail(f"Runtime protocol error: {payload}")
                    # The reader may have stopped while the child is still
                    # writing a rejected line. Reap it now instead of leaving
                    # a blocked helper until the user closes the window.
                    self.transport.close()
                elif event == "closed" and not self.closed:
                    detail = "\n".join(self.transport.stderr).strip()
                    self.fail(f"Runtime exited with status {payload}. {detail}".strip())
                if self.closed:
                    return
            if self.pending and time.monotonic() - self.sent_at > 15:
                self.fail("Runtime did not reply within 15 seconds. Close the simulator and inspect the package/runtime.")
                self.transport.close()
            self.serial_panel.poll()
            if self.pending is None and not self.faulted and not self.disposed:
                serial_command = self.serial_panel.next_input()
                if serial_command is not None:
                    self.command(serial_command)
        except (SimulatorError, tk.TclError, KeyError, TypeError, ValueError) as error:
            self.fail(f"Could not render runtime output: {error}")
        if not self.closed:
            self.root.after(15, self.poll)

    def accept(self, snapshot: dict):
        operation = self.pending
        self.pending = None
        if snapshot["type"] == "error":
            self.fail(snapshot.get("message", "Unknown runtime error"), recoverable=True)
            return
        if snapshot["type"] != "snapshot":
            raise SimulatorError("Unexpected runtime response while executing the application")
        try:
            manifest = validate_manifest(snapshot.get("assets", []))
            expected = getattr(self.transport, "asset_manifest", []) if operation == "mount" else self.asset_manifest
            if manifest != expected:
                raise ValueError("Embedded image metadata changed during execution")
            hardware_update = self.hardware_panel.prepare(snapshot)
            logs, log_levels = self.console_panel.prepare(snapshot)
            failure = self.console_panel.prepare_failure(snapshot)
            serial_update = self.serial_panel.prepare(snapshot)
        except ValueError as error:
            raise SimulatorError(str(error)) from error
        application = snapshot.get("application")
        if operation == "mount" and application is not None:
            compiled_config = application_device_config(application)
            if compiled_config is None:
                if not self.allow_headless_gui:
                    self.fail("This compiled application has no display; use --gui to inspect its hardware")
                    self.close()
                    return
                self.application = application
                self._hardware_only_layout()
            self.application = application
            self.hardware_selector.configure(state="disabled")
            if compiled_config is not None:
                if not self._preview_supplied:
                    self.preview_source = "package default"
                chosen_config = self.config if self._preview_supplied else compiled_config
                if not self.configure_device(chosen_config, persist=False):
                    raise SimulatorError(self.settings_error.get())
        elif application != self.application:
            raise SimulatorError("Compiled application configuration changed during execution")
        records = snapshot["widgets"]
        if operation in ("mount", "reset") or snapshot.get("disposed"):
            self.renderer.mount(records, getattr(self.transport, "assets", {}))
        else:
            self.renderer.update(records, snapshot["updates"])
        self.hardware_panel.apply(hardware_update)
        self.console_panel.append(logs, levels=log_levels, reset=operation in ("mount", "reset"))
        if failure is not None and (failure != self.last_failure or operation in ("mount", "reset")):
            self.console_panel.append_failure(failure)
        self.serial_panel.apply(serial_update, reset=operation in ("mount", "reset"))
        if operation == "mount" and self.hardware_only and serial_update[0]:
            self.inspector_tabs.select(self.serial_panel.tab)
        self.last_snapshot = snapshot
        self.asset_manifest = manifest
        self.faulted = failure is not None
        self.last_failure = failure
        self.exit_code = int(self.faulted)
        self.disposed = snapshot.get("disposed") is True
        self.renderer.set_enabled(not self.disposed)
        self.hardware_panel.set_enabled(not self.disposed)
        self.serial_panel.set_enabled(not self.disposed)
        self.reset_button.configure(state="normal")
        self.state_tree.delete(*self.state_tree.get_children())
        for state in snapshot["states"]:
            self.state_tree.insert("", "end", values=(state["name"], json.dumps(state["value"], ensure_ascii=False)))
        metrics = snapshot["metrics"]
        self.metrics.set(
            f"{metrics['instructions']:,} instructions\n"
            f"{metrics['bindingsEvaluated']:,} bindings evaluated\n"
            f"{len(snapshot['updates']):,} properties updated\n"
            f"{metrics['subscriptions']:,} subscriptions\n"
            f"{metrics['widgetCount']:,} live widgets"
        )
        self.status_label.configure(foreground=PALETTE["error"] if self.faulted else PALETTE["accent"])
        self.status.set("Application panicked · Reset application to restart" if self.faulted else "Application disposed · Reset to restore resources" if self.disposed else "Package running locally · GPIO controls update virtual inputs" if self.hardware_only else "Package running locally · Application buttons and GPIO inputs are ready")
        if self.smoke_test:
            if self.faulted:
                self.close()
            else:
                self._advance_smoke(snapshot)

    def _advance_smoke(self, snapshot: dict):
        self.root.update_idletasks()
        if not self.console_text.winfo_ismapped() or self.console_text.winfo_height() < 20:
            raise SimulatorError("Console output is not visible")
        console_output = self.console_text.get("1.0", "end-1c")
        if console_output != "\n".join(self.console_lines):
            raise SimulatorError("Console output does not match its retained history")
        if snapshot.get("logs"):
            # The display retains a bounded tail, including for multiline logs.
            last_line = (snapshot["logs"][-1].splitlines() or [""])[-1]
            if not self.console_lines or self.console_lines[-1] != last_line[-(MAX_CONSOLE_CHARS - 1):]:
                raise SimulatorError("Runtime log is missing from the visible console")
        if self.hardware_only:
            if (self.application or {}).get("uarts"):
                self._advance_serial_smoke(snapshot)
            else:
                self._advance_hardware_smoke(snapshot)
            return
        clipped = self.renderer.clipped_widgets()
        if clipped:
            raise SimulatorError(f"Application widgets are clipped in the selected display: {clipped}")
        if self.smoke_phase == "mount":
            actual = (self.viewport.winfo_width(), self.viewport.winfo_height())
            if actual != (self.config.width, self.config.height):
                raise SimulatorError(f"Display geometry {actual} differs from selected size")
            self.smoke_initial = snapshot
            self.smoke_identity = {key: str(value) for key, value in self.renderer.widgets.items()}
            buttons = [record for record in snapshot["widgets"] if record["kind"] == "Button" and self.renderer.is_visible(record["id"])]
            if not buttons:
                raise SimulatorError("GUI smoke test requires an application Button")
            self.smoke_phase = "click"
            self.root.after_idle(self.renderer.widgets[buttons[0]["id"]].invoke)
        elif self.smoke_phase == "click":
            current = {key: str(value) for key, value in self.renderer.widgets.items()}
            if current != self.smoke_identity:
                raise SimulatorError("A reactive update recreated native widgets")
            self.smoke_click = snapshot
            if not snapshot["updates"]:
                raise SimulatorError("The first Button did not produce a reactive property update")
            self.smoke_phase = "reset"
            self.root.after_idle(lambda: self.command("reset"))
        elif self.smoke_phase == "reset":
            if snapshot["states"] != self.smoke_initial["states"]:
                raise SimulatorError("Reset did not restore initial state")
            if snapshot["widgets"] != self.smoke_initial["widgets"]:
                raise SimulatorError("Reset did not restore initial widgets")
            if snapshot["metrics"]["subscriptions"] != self.smoke_initial["metrics"]["subscriptions"]:
                raise SimulatorError("Reset accumulated subscriptions")
            result = {
                "type": "gui-smoke-test", "ok": True,
                "widgets": len(snapshot["widgets"]),
                "clickUpdates": len(self.smoke_click["updates"]),
                "bindingsEvaluated": self.smoke_click["metrics"]["bindingsEvaluated"],
                "widgetIdentityPreserved": True, "resetVerified": True,
                "hardware": self.config.hardware,
                "display": {"width": self.config.width, "height": self.config.height},
                "viewportSizeVerified": True,
                "allWidgetsVisible": True,
                "compiledTarget": self.application["target"] if self.application is not None else None,
                "previewSource": self.preview_source,
            }
            print(json.dumps(result), flush=True)
            self.close()

    def _advance_serial_smoke(self, snapshot: dict):
        if self.smoke_phase in ("mount", "serial-reset") and not self._serial_smoke_ready(snapshot):
            return
        if self.smoke_phase == "mount":
            self.smoke_initial = snapshot
            self.smoke_serial_bridges = list(self.serial_panel.bridges.values())
            if len(self.smoke_serial_bridges) != len(self.application["uarts"]):
                raise SimulatorError("A UART transport could not be opened. Set up native serial, or explicitly select --serial UART1=tcp:0 for network smoke testing.")
            self.smoke_serial_kinds = sorted({bridge.kind for bridge in self.smoke_serial_bridges})
            self.smoke_serial_port = self.application["uarts"][0]["port"]
            self.smoke_phase = "serial"
            self.root.after_idle(lambda: self.command(f"serial {self.smoke_serial_port} 75564d00ff"))
        elif self.smoke_phase == "serial":
            expected = [{"port": self.smoke_serial_port, "data": "75564d00ff"}]
            if snapshot.get("serialTx") != expected or any(row["rxPending"] for row in snapshot["serial"]):
                raise SimulatorError("Serial smoke testing requires a callback that echoes all received bytes")
            self.smoke_phase = "serial-reset"
            self.root.after_idle(lambda: self.command("reset"))
        elif self.smoke_phase == "serial-reset":
            for field in ("serial", "serialTx", "logs", "states"):
                if snapshot.get(field) != self.smoke_initial.get(field):
                    raise SimulatorError(f"Reset did not restore serial startup {field}")
            if any(bridge.worker.is_alive() for bridge in self.smoke_serial_bridges):
                raise SimulatorError("Reset left a serial transport worker running")
            print(json.dumps({
                "type": "serial-gui-smoke-test", "ok": True,
                "uartCount": len(self.serial_panel.bridges), "callbackEchoVerified": True,
                "transport": self.smoke_serial_kinds[0] if len(self.smoke_serial_kinds) == 1 else "mixed",
                "resetVerified": True, "oldEndpointsClosed": True,
            }), flush=True)
            self.close()

    def _serial_smoke_ready(self, snapshot):
        bridges = self.serial_panel.bridges
        for uart in self.application["uarts"]:
            bridge = bridges.get(uart["port"])
            if bridge is None:
                raise SimulatorError("A UART transport could not be opened. Set up native serial, or explicitly select --serial UART1=tcp:0 for network smoke testing.")
            if bridge.error or not bridge.worker.is_alive():
                raise SimulatorError(f"UART{uart['port']} endpoint failed: {bridge.error or 'transport worker stopped'}")
        if all(bridge.ready.is_set() for bridge in bridges.values()):
            self.smoke_serial_deadline = None
            return True
        deadline = getattr(self, "smoke_serial_deadline", None)
        if deadline is None:
            self.smoke_serial_deadline = time.monotonic() + 5
        elif time.monotonic() > deadline:
            raise SimulatorError("UART endpoint did not become ready within 5 seconds")

        def retry():
            if self.closed or self.faulted:
                return
            try:
                self._advance_serial_smoke(snapshot)
            except (SimulatorError, tk.TclError, KeyError, TypeError, ValueError) as error:
                self.fail(f"Serial smoke test failed: {error}")

        self.root.after(15, retry)
        return False

    def _advance_hardware_smoke(self, snapshot: dict):
        if self.smoke_phase == "mount":
            self.smoke_initial = snapshot
            self.smoke_gpio_rows = {pin: row["frame"] for pin, row in self.gpio_rows.items()}
            for row in self.gpio_rows.values():
                if row["direction"] == "output" and row["toggle"] is not None:
                    raise SimulatorError("Output GPIO unexpectedly exposes input controls")
            inputs = [pin for pin, row in self.gpio_rows.items() if row["direction"] == "input"]
            if not inputs:
                raise SimulatorError("Hardware GUI smoke testing requires a declared GPIO input")
            self.smoke_input = inputs[0]
            self.smoke_input_value = not self.gpio_values[self.smoke_input]
            self.smoke_phase = "gpio"
            self.root.after_idle(self.gpio_rows[self.smoke_input]["toggle"].invoke)
        elif self.smoke_phase == "gpio":
            if self.gpio_values.get(self.smoke_input) is not self.smoke_input_value:
                raise SimulatorError("GPIO input acknowledgement did not match the requested level")
            original = {level["pin"]: level["value"] for level in self.smoke_initial["gpio"] if level["direction"] == "output"}
            if any(self.gpio_values.get(pin) != value for pin, value in original.items()):
                raise SimulatorError("Input injection changed an application-controlled output")
            if self.smoke_gpio_rows != {pin: row["frame"] for pin, row in self.gpio_rows.items()}:
                raise SimulatorError("GPIO acknowledgement recreated native controls")
            self.smoke_phase = "reset"
            self.root.after_idle(lambda: self.command("reset"))
        elif self.smoke_phase == "reset":
            if snapshot.get("gpio", []) != self.smoke_initial.get("gpio", []):
                raise SimulatorError("Reset did not restore startup GPIO levels")
            if snapshot.get("logs", []) != self.smoke_initial.get("logs", []):
                raise SimulatorError("Reset did not rerun startup logs")
            if self.smoke_gpio_rows != {pin: row["frame"] for pin, row in self.gpio_rows.items()}:
                raise SimulatorError("Reset recreated GPIO controls")
            print(json.dumps({
                "type": "hardware-gui-smoke-test", "ok": True,
                "compiledTarget": self.application["target"], "display": None,
                "inputPin": self.smoke_input, "inputAcknowledged": True,
                "outputsReadOnly": True, "gpioRowsPreserved": True, "resetVerified": True,
                "gpioCount": len(self.gpio_rows), "startupLogs": len(snapshot.get("logs", [])),
            }), flush=True)
            self.close()

    def fail(self, message: str, *, recoverable=False):
        message = message[:MAX_CONSOLE_CHARS - 1]
        self.pending = None
        self.exit_code = 1
        self.faulted = True
        self.status.set(message)
        self.console_panel.append([message], levels=["error"])
        self.status_label.configure(foreground=PALETTE["error"])
        self.renderer.set_enabled(False)
        self.hardware_panel.unavailable()
        self.serial_panel.pause()
        self.serial_panel.set_enabled(False)
        self.reset_button.configure(state="normal" if recoverable else "disabled")
        print(message, file=sys.stderr, flush=True)
        if self.smoke_test:
            self.root.after_idle(self.close)

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.serial_panel.close()
        if self.transport:
            self.transport.close()
        self.renderer.clear()
        # Break the owner -> renderer -> click callback -> owner cycle while
        # still on the Tk thread, including when hosts create another simulator.
        self.renderer.click = None
        self.hardware_panel.close()
        # Cancel both Python and native Tk timers (including button animations).
        # Tkinter.after_cancel assumes a Python callback; native Tcl scripts may
        # be lists. destroy() below releases the registered Python commands.
        for callback in self.root.tk.call("after", "info"):
            self.root.tk.call("after", "cancel", callback)
        self.root.destroy()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Run a compiled uVM package in a native desktop simulator")
    parser.add_argument("package", type=Path, help="Compiled .uvm application package")
    parser.add_argument("--runtime", type=Path, required=True, help="Path to the compiled Rust uvm-runtime executable")
    parser.add_argument("--budget", type=int, help="Instruction budget per runtime command")
    parser.add_argument("--smoke-test", action="store_true", help="Run a hidden native-widget click/reset lifecycle test and exit")
    parser.add_argument("--gui", action="store_true", help="Open hardware and console controls even when the application has no display")
    parser.add_argument("--serial", action="append", default=[], metavar="UART1=auto", help="Native serial default: Linux PTY or Windows setup-required. Use UART1=COM11:COM12 for simulator:monitor, UART1=pty, or explicit UART1=tcp:9001 for TCP testing")
    parser.add_argument("--hardware", choices=tuple(HARDWARE_PROFILES), help="Target preview profile (metadata only)")
    parser.add_argument("--display", help="Logical display size WIDTHxHEIGHT, for example 800x480")
    args = parser.parse_args(argv)
    if not args.package.is_file():
        parser.error(f"Package does not exist: {args.package}")
    if not args.runtime.is_file():
        parser.error(f"Runtime does not exist: {args.runtime}; run cargo build --workspace")
    if args.budget is not None and args.budget <= 0:
        parser.error("--budget must be a positive integer")
    try:
        display_override = parse_display(args.display) if args.display is not None else None
        serial_mappings = {}
        for mapping in args.serial:
            port, endpoint = parse_mapping(mapping)
            if port in serial_mappings:
                raise ValueError(f"UART{port} has more than one serial mapping")
            serial_mappings[port] = endpoint
        serial_mappings = validate_mappings(serial_mappings)
    except ValueError as error:
        parser.error(str(error))
    settings_path = None if args.smoke_test else args.package.resolve().with_suffix(".simulator.json")
    transport = None
    root = None
    app = None
    try:
        transport, initial_snapshot = start_runtime(args.runtime.resolve(), args.package.resolve(), args.budget)
        application = initial_snapshot.get("application")
        uarts = (application or {}).get("uarts", [])
        if set(serial_mappings) - {uart["port"] for uart in uarts}:
            raise SimulatorError("Serial mapping refers to a UART not declared by this package")
        args.gui = args.gui or bool(uarts) or bool(serial_mappings)
        saved = None
        if settings_path is not None:
            try:
                saved = load_config(settings_path, application=application)
            except ValueError as error:
                print(f"Ignoring invalid simulator settings: {error}", file=sys.stderr)
        config, preview_source = resolve_preview_config(
            application, saved, hardware=args.hardware, display=display_override,
        )
        if config is None:
            if not args.gui:
                if args.smoke_test:
                    raise SimulatorError("A display-free application requires --gui for hardware smoke testing")
                print(json.dumps(initial_snapshot, ensure_ascii=False), flush=True)
                return int(initial_snapshot.get("faulted", False))
            config = DeviceConfig(application_hardware(application))
            settings_path = None
        try:
            root = tk.Tk()
        except tk.TclError as error:
            raise SimulatorError(f"Cannot open a native Tk window: {error}. Use the headless runtime on systems without a desktop.") from error
        app = Simulator(
            root, args.runtime.resolve(), args.package.resolve(), smoke_test=args.smoke_test,
            budget=args.budget, config=config, settings_path=settings_path,
            preview_source=preview_source, transport=transport, initial_snapshot=initial_snapshot,
            allow_headless_gui=args.gui,
            serial_mappings=serial_mappings,
        )
        try:
            root.mainloop()
        except KeyboardInterrupt:
            app.close()
        finally:
            if not app.closed:
                app.close()
        return app.exit_code
    except (OSError, ValueError, SimulatorError) as error:
        print(f"Simulator: {error}", file=sys.stderr)
        return 1
    finally:
        if transport is not None:
            transport.close()
        if root is not None and app is None:
            root.destroy()


if __name__ == "__main__":
    raise SystemExit(main())
