# uVM prototype. Project license not yet selected; see README.md.
"""Desktop renderer tests. Native tests require a Tk display and close it."""

import copy
import gc
import importlib.util
import io
import json
from pathlib import Path
import queue
import sys
import tempfile
import time
import tkinter as tk
import unittest
from unittest import mock


SOURCE = Path(__file__).resolve().parents[1] / "platforms" / "desktop" / "simulator.py"
sys.path.insert(0, str(SOURCE.parent))
from device_profiles import (
    DeviceConfig, application_device_config, load_config, parse_display,
    resolve_preview_config, save_config, validate_config,
)
from hardware_panel import GPIO_COLORS

SPEC = importlib.util.spec_from_file_location("uvm_simulator", SOURCE)
simulator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(simulator)


def application_fixture(*, display=True):
    return {
        "target": "uvm-esp32s3-reference", "chip": "esp32s3", "revision": "1",
        "display": {"driver": "ili9341", "width": 320, "height": 240, "connection": None} if display else None,
        "buses": [], "gpios": [],
    }


class DeviceConfigTests(unittest.TestCase):
    def test_dimensions_are_pixels_and_rgb565_memory_is_derived(self):
        config = validate_config("esp32s3", 800, 480)
        self.assertEqual((config.width, config.height), (800, 480))
        self.assertEqual(config.framebuffer_bytes, 800 * 480 * 2)
        self.assertEqual(parse_display(" 320X240 "), (320, 240))
        self.assertEqual(validate_config("desktop", 1, 4096).width, 1)

    def test_invalid_profiles_and_dimensions_are_rejected(self):
        for hardware, width, height in (
            ("unknown", 480, 480), ("desktop", True, 480),
            ("desktop", 0, 480), ("desktop", 480, -1),
            ("esp32s3", 4097, 480), ("desktop", 1.5, 480),
        ):
            with self.subTest(values=(hardware, width, height)), self.assertRaises(ValueError):
                validate_config(hardware, width, height)
        for value in ("800", "0x480", "800x480x2", "20.5x480", "4097x480"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                parse_display(value)

    def test_settings_roundtrip_and_invalid_save_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as temporary:
            destination = Path(temporary) / "counter.simulator.json"
            self.assertEqual(load_config(destination), DeviceConfig())
            expected = DeviceConfig("desktop", 1024, 600)
            save_config(destination, expected)
            before = destination.read_bytes()
            self.assertEqual(load_config(destination), expected)
            with self.assertRaises(ValueError):
                save_config(destination, DeviceConfig("unknown", 320, 240))
            self.assertEqual(destination.read_bytes(), before)

    def test_corrupt_and_incompatible_saved_settings_are_reported(self):
        for contents in (
            "not JSON", "[]", '{"version":2,"hardware":"desktop","width":320,"height":240}',
            '{"version":1,"hardware":"desktop","width":0,"height":240}',
            '{"version":1,"hardware":"desktop","width":320,"height":240,"extra":true}',
        ):
            with self.subTest(contents=contents), tempfile.TemporaryDirectory() as temporary:
                destination = Path(temporary) / "counter.simulator.json"
                destination.write_text(contents, encoding="utf-8")
                with self.assertRaises(ValueError):
                    load_config(destination)

    def test_compiled_defaults_preview_precedence_and_fixed_hardware(self):
        application = application_fixture()
        self.assertEqual(application_device_config(application), DeviceConfig("esp32s3", 320, 240))
        config, source = resolve_preview_config(application)
        self.assertEqual((config, source), (DeviceConfig("esp32s3", 320, 240), "package default"))
        saved = DeviceConfig("esp32s3", 800, 480)
        self.assertEqual(resolve_preview_config(application, saved)[0], saved)
        config, source = resolve_preview_config(application, saved, display=(240, 240))
        self.assertEqual((config, source), (DeviceConfig("esp32s3", 240, 240), "CLI preview"))
        with self.assertRaisesRegex(ValueError, "cannot retarget"):
            resolve_preview_config(application, hardware="desktop")
        self.assertIsNone(resolve_preview_config(application_fixture(display=False))[0])
        with self.assertRaisesRegex(ValueError, "no display"):
            resolve_preview_config(application_fixture(display=False), display=(320, 240))

    def test_configured_packages_ignore_legacy_sidecars_and_save_explicit_overrides(self):
        application = application_fixture()
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "counter.simulator.json"
            save_config(path, DeviceConfig("desktop", 480, 480))
            legacy = path.read_bytes()
            self.assertIsNone(load_config(path, application=application))
            self.assertEqual(path.read_bytes(), legacy)
            override = DeviceConfig("esp32s3", 800, 480)
            save_config(path, override, application=application)
            stored = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(stored["version"], 2)
            self.assertIs(stored["previewOverride"], True)
            self.assertEqual(load_config(path, application=application), override)
            other_revision = {**application, "revision": "2"}
            self.assertIsNone(load_config(path, application=other_revision))
            with self.assertRaisesRegex(ValueError, "compiled hardware"):
                save_config(path, DeviceConfig("desktop", 320, 240), application=application)


class StyleTests(unittest.TestCase):
    def test_unknown_style_rejected(self):
        with self.assertRaises(simulator.SimulatorError):
            simulator.parse_style('{"position":"absolute"}')

    def test_invalid_numeric_and_enum_styles_rejected(self):
        for style in ({"gap": True}, {"width": -1}, {"fontSize": float("inf")}, {"alignItems": "banana"}):
            with self.subTest(style=style), self.assertRaises(simulator.SimulatorError):
                simulator.parse_style(json.dumps(style))

    def test_static_style_parses_without_evaluation(self):
        style = {"padding": 12, "gap": 8, "flexDirection": "column", "backgroundColor": "#101820"}
        self.assertEqual(simulator.parse_style(json.dumps(style)), style)


class StartupSettingsTests(unittest.TestCase):
    def test_saved_settings_cli_overrides_corruption_and_smoke_precedence(self):
        with tempfile.TemporaryDirectory() as temporary:
            package = Path(temporary) / "counter.uvm"
            runtime = Path(temporary) / "runtime.exe"
            package.touch()
            runtime.touch()
            settings = package.with_suffix(".simulator.json")
            saved = DeviceConfig("desktop", 800, 480)
            scenarios = (
                ([], saved, False, False),
                (["--hardware", "esp32s3"], DeviceConfig("esp32s3", 800, 480), False, False),
                (["--display", "320x240"], DeviceConfig("desktop", 320, 240), False, False),
                (["--hardware", "esp32s3", "--display", "320x240"], DeviceConfig("esp32s3", 320, 240), False, False),
                ([], DeviceConfig(), True, False),
                (["--smoke-test"], DeviceConfig(), False, True),
                (["--smoke-test", "--display", "240x320"], DeviceConfig("esp32s3", 240, 320), False, True),
            )
            for arguments, expected, corrupt, smoke in scenarios:
                with self.subTest(arguments=arguments, corrupt=corrupt):
                    save_config(settings, saved)
                    if corrupt:
                        settings.write_text("broken JSON", encoding="utf-8")
                    before = settings.read_bytes()
                    app = mock.Mock(closed=False, exit_code=0)
                    transport = mock.Mock()
                    diagnostics = io.StringIO()
                    with mock.patch.object(simulator.tk, "Tk"), \
                            mock.patch.object(simulator, "start_runtime", return_value=(transport, {"type": "snapshot", "application": None})), \
                            mock.patch.object(simulator, "Simulator", return_value=app) as constructor, \
                            mock.patch.object(simulator, "load_config", wraps=load_config) as read_settings, \
                            mock.patch.object(simulator, "save_config") as write_settings, \
                            mock.patch.object(simulator.sys, "stderr", diagnostics):
                        result = simulator.main([str(package), "--runtime", str(runtime), *arguments])
                    self.assertEqual(result, 0)
                    self.assertEqual(constructor.call_args.kwargs["config"], expected)
                    self.assertEqual(constructor.call_args.kwargs["settings_path"], None if smoke else settings.resolve())
                    self.assertEqual(read_settings.call_count, 0 if smoke else 1)
                    write_settings.assert_not_called()
                    self.assertEqual(settings.read_bytes(), before)
                    app.close.assert_called_once()
                    transport.close.assert_called_once()
                    if corrupt:
                        self.assertIn("Ignoring invalid simulator settings", diagnostics.getvalue())

    def test_compiled_package_defaults_explicit_saved_preview_and_cli_override(self):
        with tempfile.TemporaryDirectory() as temporary:
            package = Path(temporary) / "counter.uvm"
            runtime = Path(temporary) / "runtime.exe"
            package.touch()
            runtime.touch()
            settings = package.with_suffix(".simulator.json")
            application = application_fixture()
            scenarios = (
                ("legacy", [], DeviceConfig("esp32s3", 320, 240), "package default"),
                ("explicit", [], DeviceConfig("esp32s3", 800, 480), "saved preview"),
                ("explicit", ["--display", "240x240"], DeviceConfig("esp32s3", 240, 240), "CLI preview"),
                ("explicit", ["--smoke-test"], DeviceConfig("esp32s3", 320, 240), "package default"),
            )
            for kind, arguments, expected, source in scenarios:
                with self.subTest(kind=kind, arguments=arguments):
                    save_config(settings, DeviceConfig("esp32s3", 800, 480), application=application if kind == "explicit" else None)
                    before = settings.read_bytes()
                    transport = mock.Mock()
                    app = mock.Mock(closed=False, exit_code=0)
                    snapshot = {"type": "snapshot", "application": application}
                    with mock.patch.object(simulator.tk, "Tk"), \
                            mock.patch.object(simulator, "start_runtime", return_value=(transport, snapshot)), \
                            mock.patch.object(simulator, "Simulator", return_value=app) as constructor:
                        self.assertEqual(simulator.main([str(package), "--runtime", str(runtime), *arguments]), 0)
                    self.assertEqual(constructor.call_args.kwargs["config"], expected)
                    self.assertEqual(constructor.call_args.kwargs["preview_source"], source)
                    self.assertIs(constructor.call_args.kwargs["transport"], transport)
                    self.assertEqual(settings.read_bytes(), before)

    def test_no_display_and_target_mismatch_do_not_create_a_window(self):
        with tempfile.TemporaryDirectory() as temporary:
            package = Path(temporary) / "application.uvm"
            runtime = Path(temporary) / "runtime.exe"
            package.touch()
            runtime.touch()
            for application, arguments, expected in (
                (application_fixture(display=False), [], 0),
                (application_fixture(), ["--hardware", "desktop"], 1),
            ):
                with self.subTest(arguments=arguments, display=application["display"]):
                    transport = mock.Mock()
                    snapshot = {"type": "snapshot", "application": application, "logs": ["ready"]}
                    output, errors = io.StringIO(), io.StringIO()
                    with mock.patch.object(simulator.tk, "Tk") as window, \
                            mock.patch.object(simulator, "start_runtime", return_value=(transport, snapshot)), \
                            mock.patch.object(simulator.sys, "stdout", output), \
                            mock.patch.object(simulator.sys, "stderr", errors):
                        self.assertEqual(simulator.main([str(package), "--runtime", str(runtime), *arguments]), expected)
                    window.assert_not_called()
                    transport.close.assert_called_once()
                    if expected == 0:
                        self.assertEqual(json.loads(output.getvalue())["logs"], ["ready"])
                    else:
                        self.assertIn("cannot retarget", errors.getvalue())

    def test_gui_flag_opens_hardware_tools_for_display_free_packages(self):
        with tempfile.TemporaryDirectory() as temporary:
            package = Path(temporary) / "application.uvm"
            runtime = Path(temporary) / "runtime.exe"
            package.touch()
            runtime.touch()
            transport = mock.Mock()
            app = mock.Mock(closed=False, exit_code=0)
            snapshot = {"type": "snapshot", "application": application_fixture(display=False), "logs": ["ready"]}
            with mock.patch.object(simulator.tk, "Tk") as window, \
                    mock.patch.object(simulator, "start_runtime", return_value=(transport, snapshot)), \
                    mock.patch.object(simulator, "Simulator", return_value=app) as constructor:
                self.assertEqual(simulator.main([str(package), "--runtime", str(runtime), "--gui"]), 0)
            window.assert_called_once()
            self.assertTrue(constructor.call_args.kwargs["allow_headless_gui"])
            self.assertIs(constructor.call_args.kwargs["transport"], transport)
            self.assertIs(constructor.call_args.kwargs["initial_snapshot"], snapshot)
            app.close.assert_called_once()
            transport.close.assert_called_once()


class RendererTests(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.withdraw()
        self.container = tk.Frame(self.root)
        self.clicks = []
        self.renderer = simulator.WidgetRenderer(self.container, self.clicks.append)
        self.records = [
            {"id": 0, "kind": "View", "parent": None, "text": "", "style": '{"padding":12,"gap":8,"alignItems":"center","justifyContent":"center"}'},
            {"id": 1, "kind": "Text", "parent": 0, "text": "Count: 0", "style": '{"fontSize":24}'},
            {"id": 2, "kind": "Button", "parent": 0, "text": "Increase", "style": '{"width":160,"height":40}'},
        ]

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
        self.renderer = None
        self.container = None
        self.root = None
        gc.collect()

    def test_updates_keep_native_widget_identity(self):
        self.renderer.mount(self.records)
        before = dict(self.renderer.widgets)
        changed = [dict(record) for record in self.records]
        changed[1]["text"] = "Count: 1"
        self.renderer.update(changed, [{"id": 1, "property": "text", "value": "Count: 1"}])
        self.assertEqual(self.renderer.widgets, before)
        self.assertEqual(self.renderer.widgets[1].cget("text"), "Count: 1")
        self.renderer.widgets[2].invoke()
        self.assertEqual(self.clicks, [2])

    def test_unannounced_tree_change_rejected(self):
        self.renderer.mount(self.records)
        with self.assertRaises(simulator.SimulatorError):
            self.renderer.update(self.records[:-1], [])

    def test_clear_disposes_all_widgets(self):
        self.renderer.mount(self.records)
        previous = list(self.renderer.widgets.values())
        self.renderer.clear()
        self.assertEqual(self.renderer.widgets, {})
        self.assertEqual(self.container.winfo_children(), [])
        self.assertTrue(all(not widget.winfo_exists() for widget in previous))

    def test_view_text_styles_inherit_and_container_styles_are_rejected_on_leaves(self):
        self.records[0]["style"] = '{"color":"#123456","fontSize":20}'
        self.renderer.mount(self.records)
        self.assertEqual(self.renderer.widgets[1].cget("foreground"), "#123456")
        self.records[1]["style"] = '{"gap":10}'
        with self.assertRaises(simulator.SimulatorError):
            self.renderer.mount(self.records)

    def test_explicit_root_and_button_pixel_dimensions_are_honored(self):
        # A transparent mapped window lets Tk compute actual geometry without
        # showing a test window. Withdrawn widgets retain their initial 1x1 size.
        self.root.attributes("-alpha", 0.0)
        self.root.deiconify()
        self.root.geometry("600x500")
        self.container.configure(width=400, height=300)
        self.container.pack()
        self.container.pack_propagate(False)
        for style, expected in (
            ({"width": 240, "height": 180}, (240, 180)),
            ({"width": 240}, (240, 300)),
            ({"height": 180}, (400, 180)),
            ({}, (400, 300)),
        ):
            with self.subTest(style=style):
                self.records[0]["style"] = json.dumps(style)
                self.renderer.mount(self.records)
                self.root.update()
                root_view = self.renderer.widgets[0]
                button = self.renderer.widgets[2]
                self.assertEqual((root_view.winfo_width(), root_view.winfo_height()), expected)
                self.assertEqual((button.winfo_width(), button.winfo_height()), (160, 40))

    def test_counter_fits_small_displays_without_dpi_dependent_fonts_or_clipped_buttons(self):
        # Published counter layout; the compiled-source GUI smoke test verifies
        # the actual example separately. This renderer test requires only Tk.
        records = [
            {"id": 0, "kind": "View", "parent": None, "text": "", "style": json.dumps({
                "flex": 1, "alignItems": "center", "justifyContent": "center",
                "backgroundColor": "#101820", "padding": 16, "gap": 8,
            })},
            {"id": 1, "kind": "Text", "parent": 0, "text": "Counter: 0", "style": '{"fontSize":32,"color":"#eaf2f7"}'},
            {"id": 2, "kind": "Text", "parent": 0, "text": "Double: 0", "style": '{"fontSize":18,"color":"#93b5c6"}'},
            {"id": 3, "kind": "Button", "parent": 0, "text": "Increase", "style": "{}"},
            {"id": 4, "kind": "Button", "parent": 0, "text": "Decrease", "style": "{}"},
            {"id": 5, "kind": "Button", "parent": 0, "text": "Reset", "style": "{}"},
        ]
        self.root.attributes("-alpha", 0.0)
        self.root.geometry("640x480")
        self.root.deiconify()
        self.container.pack(padx=8, pady=8)
        self.container.pack_propagate(False)
        previous_scaling = float(self.root.tk.call("tk", "scaling"))
        requested_sizes = None
        try:
            for scaling in (1.0, 1.5, 2.0):
                self.root.tk.call("tk", "scaling", scaling)
                for width, height in ((320, 240), (240, 240)):
                    with self.subTest(scaling=scaling, display=(width, height)):
                        self.container.configure(width=width, height=height)
                        self.renderer.mount(records)
                        self.root.update()
                        self.assertEqual((self.container.winfo_width(), self.container.winfo_height()), (width, height))
                        current_sizes = []
                        for identifier in range(1, 6):
                            widget = self.renderer.widgets[identifier]
                            self.assertTrue(widget.winfo_ismapped(), f"Widget {identifier} is not mapped")
                            self.assertGreaterEqual(widget.winfo_width(), widget.winfo_reqwidth(), f"Widget {identifier} is horizontally clipped")
                            self.assertGreaterEqual(widget.winfo_height(), widget.winfo_reqheight(), f"Widget {identifier} is vertically clipped")
                            current_sizes.append((widget.winfo_reqwidth(), widget.winfo_reqheight()))
                            # Tk's positive font sizes mean host-DPI-scaled
                            # points. A device application's fontSize is pixels.
                            font = self.root.tk.splitlist(widget.cget("font"))
                            self.assertLess(int(font[1]), 0)
                            left, top = widget.winfo_rootx(), widget.winfo_rooty()
                            right = left + widget.winfo_width()
                            bottom = top + widget.winfo_height()
                            ancestor = widget
                            while ancestor is not self.container:
                                ancestor = ancestor.nametowidget(ancestor.winfo_parent())
                                self.assertTrue(ancestor.winfo_ismapped())
                                self.assertGreaterEqual(left, ancestor.winfo_rootx(), f"Widget {identifier} extends left of {ancestor}")
                                self.assertGreaterEqual(top, ancestor.winfo_rooty(), f"Widget {identifier} extends above {ancestor}")
                                self.assertLessEqual(right, ancestor.winfo_rootx() + ancestor.winfo_width(), f"Widget {identifier} extends right of {ancestor}")
                                self.assertLessEqual(bottom, ancestor.winfo_rooty() + ancestor.winfo_height(), f"Widget {identifier} extends below {ancestor}")
                        if requested_sizes is None:
                            requested_sizes = current_sizes
                        self.assertEqual(current_sizes, requested_sizes, "Host DPI changed the requested device widget sizes")
                        self.assertEqual(self.renderer.clipped_widgets(), [])
                        self.clicks.clear()
                        for identifier in (3, 4, 5):
                            self.renderer.widgets[identifier].invoke()
                        self.assertEqual(self.clicks, [3, 4, 5])
            # A real overflow must still be detected; pixel fonts should not
            # conceal it by shrinking content or reporting a false smoke pass.
            old_style = json.loads(records[0]["style"])
            old_style.update(padding=24, gap=12)
            records[0]["style"] = json.dumps(old_style)
            self.container.configure(width=320, height=240)
            self.renderer.mount(records)
            self.root.update()
            self.assertIn(5, self.renderer.clipped_widgets(), "Visibility check missed the clipped Reset button")
        finally:
            self.root.tk.call("tk", "scaling", previous_scaling)


class DeviceSettingsGuiTests(unittest.TestCase):
    """Use real native geometry with a deterministic runtime boundary."""

    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.withdraw()
        self.root.attributes("-alpha", 0.0)
        self.addCleanup(self.cleanup_native_objects)
        self.temporary = tempfile.TemporaryDirectory()
        self.settings_path = Path(self.temporary.name) / "counter.simulator.json"
        self.transport = mock.Mock()
        self.transport.asset_manifest = []
        self.transport.assets = {}
        self.transport.events = queue.Queue()
        self.transport.stderr = []
        self.transport.closing = False
        with mock.patch.object(simulator, "start_runtime", return_value=(self.transport, None)):
            self.app = simulator.Simulator(
                self.root, Path("fake-runtime"), Path("counter.uvm"),
                config=DeviceConfig("esp32s3", 480, 480), settings_path=self.settings_path,
            )
        self.snapshot = {
            "type": "snapshot", "disposed": False,
            "states": [{"id": 0, "name": "count", "value": 7}],
            "widgets": [
                {"id": 0, "kind": "View", "parent": None, "text": "", "style": "{}"},
                {"id": 1, "kind": "Text", "parent": 0, "text": "Count: 7", "style": "{}"},
                {"id": 2, "kind": "Button", "parent": 0, "text": "Increase", "style": "{}"},
            ],
            "updates": [{"id": 1, "property": "text", "value": "Count: 7"}],
            "metrics": {"instructions": 10, "bindingsEvaluated": 1, "subscriptions": 1, "widgetCount": 3},
        }
        self.app.accept(self.snapshot)
        self.root.deiconify()
        self.root.update()

    def cleanup_native_objects(self):
        if hasattr(self, "app"):
            self.app.close()
        elif hasattr(self, "root"):
            self.root.destroy()
        self.app = None
        self.root = None
        # Destroyed Tk callbacks can leave Python cycles. Collect them here on
        # the UI thread, before a later transport-reader thread triggers GC.
        gc.collect()
        if hasattr(self, "temporary"):
            self.temporary.cleanup()

    def viewport_dimensions(self):
        self.root.update()
        viewport = self.app.renderer.container
        return viewport.winfo_width(), viewport.winfo_height()

    def test_display_size_is_fixed_when_desktop_window_resizes(self):
        self.assertEqual(self.viewport_dimensions(), (480, 480))
        self.assertTrue(self.app.configure_device(DeviceConfig("esp32s3", 1024, 600)))
        self.assertEqual(self.viewport_dimensions(), (1024, 600))
        for geometry in ("900x700", "1350x950"):
            with self.subTest(geometry=geometry):
                self.root.geometry(geometry)
                self.assertEqual(self.viewport_dimensions(), (1024, 600))

    def test_hardware_preset_custom_and_rotate_preserve_app_state_and_widgets(self):
        native_widgets = dict(self.app.renderer.widgets)
        self.app.hardware_var.set("desktop")
        self.app.display_var.set("800x480")
        self.app.select_display()
        self.assertTrue(self.app.apply_settings())
        self.assertEqual(self.app.config, DeviceConfig("desktop", 800, 480))
        self.assertEqual(self.viewport_dimensions(), (800, 480))
        self.assertTrue(self.app.rotate_display())
        self.assertEqual(self.viewport_dimensions(), (480, 800))
        self.app.display_var.set("Custom")
        self.app.width_var.set("370")
        self.app.height_var.set("250")
        self.assertTrue(self.app.apply_settings())
        self.assertEqual(self.viewport_dimensions(), (370, 250))
        self.assertEqual(load_config(self.settings_path), DeviceConfig("desktop", 370, 250))
        self.assertEqual(self.app.renderer.widgets, native_widgets)
        self.assertEqual(self.app.last_snapshot, self.snapshot)
        self.assertEqual(self.app.renderer.widgets[1].cget("text"), "Count: 7")
        self.transport.send.assert_not_called()

    def test_invalid_dimensions_leave_active_configuration_and_saved_settings_intact(self):
        self.app.configure_device(DeviceConfig("desktop", 320, 240))
        before = self.settings_path.read_bytes()
        self.app.width_var.set("0")
        self.assertFalse(self.app.apply_settings())
        self.assertEqual(self.app.config, DeviceConfig("desktop", 320, 240))
        self.assertEqual(self.viewport_dimensions(), (320, 240))
        self.assertEqual(self.settings_path.read_bytes(), before)
        self.assertTrue(self.app.settings_error.get())
        self.assertEqual(self.app.exit_code, 0)
        self.transport.send.assert_not_called()

    def test_smoke_mode_does_not_write_persistent_settings(self):
        self.app.smoke_test = True
        self.assertTrue(self.app.configure_device(DeviceConfig("desktop", 320, 240)))
        self.assertFalse(self.settings_path.exists())


class CompiledApplicationGuiTests(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.withdraw()
        self.root.attributes("-alpha", 0.0)
        self.temporary = tempfile.TemporaryDirectory()
        self.settings = Path(self.temporary.name) / "counter.simulator.json"
        self.transport = mock.Mock()
        self.transport.asset_manifest = []
        self.transport.assets = {}
        self.transport.events = queue.Queue()
        self.transport.stderr = []
        with mock.patch.object(simulator, "start_runtime", return_value=(self.transport, None)):
            self.app = simulator.Simulator(self.root, Path("runtime"), Path("counter.uvm"), settings_path=self.settings)
        self.snapshot = {
            "type": "snapshot", "application": application_fixture(), "disposed": False,
            "states": [{"id": 0, "name": "count", "value": 7}],
            "widgets": [
                {"id": 0, "kind": "View", "parent": None, "text": "", "style": "{}"},
                {"id": 1, "kind": "Text", "parent": 0, "text": "Count: 7", "style": "{}"},
                {"id": 2, "kind": "Button", "parent": 0, "text": "Increase", "style": "{}"},
            ],
            "updates": [{"id": 1, "property": "text", "value": "Count: 7"}],
            "metrics": {"instructions": 10, "bindingsEvaluated": 1, "subscriptions": 1, "widgetCount": 3},
            "gpio": [], "logs": [],
        }
        self.app.accept(self.snapshot)
        self.root.deiconify()
        self.root.update()

    def tearDown(self):
        if hasattr(self, "app"):
            self.app.close()
        self.app = None
        self.root = None
        if hasattr(self, "temporary"):
            self.temporary.cleanup()
        gc.collect()

    def test_compiled_default_and_locked_hardware_are_visible(self):
        self.assertEqual(self.app.config, DeviceConfig("esp32s3", 320, 240))
        self.assertEqual((self.app.viewport.winfo_width(), self.app.viewport.winfo_height()), (320, 240))
        self.assertEqual(str(self.app.hardware_selector.cget("state")), "disabled")
        self.assertEqual(self.app.hardware_var.get(), "uvm-esp32s3-reference")
        self.assertIn("ili9341 320 × 240", self.app.device_summary.get())
        self.assertIn("package default", self.app.device_summary.get())
        self.assertFalse(self.settings.exists())

    def test_preview_override_preserves_compiled_metadata_state_and_widgets(self):
        widgets = dict(self.app.renderer.widgets)
        self.app.width_var.set("800")
        self.app.height_var.set("480")
        self.assertTrue(self.app.apply_settings())
        self.root.update()
        self.assertEqual((self.app.viewport.winfo_width(), self.app.viewport.winfo_height()), (800, 480))
        self.assertEqual(self.app.application["display"]["width"], 320)
        self.assertEqual(self.app.last_snapshot["states"][0]["value"], 7)
        self.assertEqual(self.app.renderer.widgets, widgets)
        self.assertEqual(load_config(self.settings, application=self.snapshot["application"]), DeviceConfig("esp32s3", 800, 480))
        self.assertIn("saved preview", self.app.device_summary.get())
        self.transport.send.assert_not_called()

    def test_preview_cannot_retarget_the_compiled_application(self):
        self.assertFalse(self.app.configure_device(DeviceConfig("desktop", 800, 480)))
        self.assertEqual(self.app.config, DeviceConfig("esp32s3", 320, 240))
        self.app.hardware_var.set("desktop")
        self.assertFalse(self.app.apply_settings())
        self.assertFalse(self.settings.exists())

    def test_console_is_visible_below_display_and_gpio_inspector(self):
        self.app.inspector_tabs.select(self.app.hardware_panel.gpio_tab)
        self.root.update()
        console = self.app.console_text
        self.assertTrue(self.app.viewport.winfo_ismapped())
        self.assertTrue(console.winfo_ismapped(), "Selecting GPIO hid the application console")
        self.assertGreater(console.winfo_height(), 40)
        self.assertGreater(console.winfo_width(), self.root.winfo_width() * 0.75)
        inspector = self.app.inspector_tabs
        self.assertGreaterEqual(console.winfo_rooty(), inspector.winfo_rooty() + inspector.winfo_height())
        self.assertLessEqual(console.winfo_rooty() + console.winfo_height(), self.root.winfo_rooty() + self.root.winfo_height())

    def test_direct_gui_host_rejects_no_display_snapshot_and_closes(self):
        self.app.pending = "mount"
        with mock.patch.object(simulator.sys, "stderr", io.StringIO()):
            self.app.accept({**self.snapshot, "application": application_fixture(display=False)})
        self.assertTrue(self.app.closed)
        self.assertEqual(self.app.exit_code, 1)
        self.transport.close.assert_called_once()


class HardwarePanelGuiTests(unittest.TestCase):
    """Native controls display Rust-confirmed data and route input commands."""

    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.withdraw()
        self.root.attributes("-alpha", 0.0)
        self.addCleanup(self.cleanup_native_objects)
        self.transport = mock.Mock()
        self.transport.asset_manifest = []
        self.transport.assets = {}
        self.transport.events = queue.Queue()
        self.transport.stderr = []
        self.transport.closing = False
        self.app = simulator.Simulator(
            self.root, Path("fake-runtime"), Path("hardware.uvm"),
            transport=self.transport, allow_headless_gui=True,
        )
        self.snapshot = {
            "type": "snapshot", "disposed": False,
            "application": {
                "target": "desktop", "chip": "desktop", "revision": "1", "display": None,
                "gpios": [
                    {"pin": 2, "direction": "input", "initial": False, "pull": "none"},
                    {"pin": 3, "direction": "output", "initial": True, "pull": "none"},
                ],
                "buses": [
                    {"kind": "spi", "port": 2, "pins": {"sck": 10, "mosi": 11, "miso": 12}, "frequencyHz": 0},
                    {"kind": "i2c", "port": 0, "pins": {"sda": 8, "scl": 9}, "frequencyHz": 400000},
                ],
            },
            "gpio": [
                {"id": 0, "pin": 2, "direction": "input", "value": False},
                {"id": 1, "pin": 3, "direction": "output", "value": True},
            ],
            "logs": ["Application started"], "states": [], "widgets": [], "updates": [],
            "metrics": {"instructions": 4, "bindingsEvaluated": 0, "subscriptions": 0, "widgetCount": 0},
        }
        self.app.accept(self.snapshot)
        self.root.deiconify()
        self.root.update()

    def cleanup_native_objects(self):
        try:
            if hasattr(self, "app"):
                self.app.close()
        finally:
            if hasattr(self, "root"):
                try:
                    self.root.destroy()
                except tk.TclError:
                    pass
            self.app = None
            self.root = None
            gc.collect()

    def reply(self, *, input_value=False, output_value=True, logs=None, disposed=False):
        snapshot = copy.deepcopy(self.snapshot)
        snapshot["gpio"][0]["value"] = input_value
        snapshot["gpio"][1]["value"] = output_value
        snapshot["logs"] = [] if logs is None else logs
        snapshot["disposed"] = disposed
        if disposed:
            snapshot["gpio"] = []
        return snapshot

    def test_input_square_toggles_physical_pin_only_after_confirmed_levels(self):
        row = self.app.gpio_rows[2]
        gpio_tab = next(tab for tab in self.app.inspector_tabs.tabs() if "GPIO" in self.app.inspector_tabs.tab(tab, "text"))
        self.app.inspector_tabs.select(gpio_tab)
        self.root.update()
        self.assertIs(row["toggle"], row["pin"])
        for resource in self.app.gpio_rows.values():
            self.assertTrue(resource["pin"].winfo_ismapped())
            self.assertEqual((resource["pin"].winfo_width(), resource["pin"].winfo_height()), (40, 40))
        square = row["pin"]
        self.assertEqual(square.cget("background"), GPIO_COLORS[False])
        self.assertEqual(square.cget("text"), "0")
        before = row["level"].get()
        row["toggle"].invoke()
        self.transport.send.assert_called_once_with("gpio 2 1")
        self.assertFalse(self.app.gpio_values[2])
        self.assertEqual(row["level"].get(), before, "Input level changed before runtime acknowledgement")
        self.assertEqual(square.cget("background"), GPIO_COLORS[False], "Input color changed before runtime acknowledgement")
        self.assertEqual(square.cget("text"), "0")
        self.assertEqual(str(row["toggle"].cget("state")), "disabled")
        row["toggle"].invoke()
        self.assertEqual(self.transport.send.call_count, 1, "Busy GPIO controls sent a second command")
        self.app.accept(self.reply(input_value=True))
        self.assertTrue(self.app.gpio_values[2])
        self.assertNotEqual(row["level"].get(), before)
        self.assertEqual(square.cget("background"), GPIO_COLORS[True])
        self.assertEqual(square.cget("text"), "1")
        row["toggle"].invoke()
        self.assertEqual(self.transport.send.call_args, mock.call("gpio 2 0"))
        self.assertTrue(self.app.gpio_values[2])
        self.assertEqual(square.cget("background"), GPIO_COLORS[True])
        self.app.accept(self.reply())
        self.assertFalse(self.app.gpio_values[2])
        self.assertEqual(row["level"].get(), before)
        self.assertEqual(square.cget("background"), GPIO_COLORS[False])
        self.assertEqual(square.cget("text"), "0")

    def test_input_square_supports_keyboard_activation(self):
        self.app.inspector_tabs.select(self.app.hardware_panel.gpio_tab)
        square = self.app.gpio_rows[2]["toggle"]
        square.focus_force()
        self.root.update()
        square.event_generate("<KeyPress-space>")
        square.event_generate("<KeyRelease-space>")
        # Tk schedules Space activation after the native button animation.
        deadline = time.monotonic() + 1
        while not self.transport.send.called and time.monotonic() < deadline:
            self.root.update()
            time.sleep(0.01)
        self.transport.send.assert_called_once_with("gpio 2 1")
        self.assertEqual(square.cget("background"), GPIO_COLORS[False])
        square.event_generate("<KeyPress-space>")
        square.event_generate("<KeyRelease-space>")
        self.root.update()
        self.assertEqual(self.transport.send.call_count, 1)
        self.app.accept(self.reply(input_value=True))
        square.event_generate("<Return>")
        self.root.update()
        self.assertEqual(self.transport.send.call_args, mock.call("gpio 2 0"))
        self.assertEqual(square.cget("background"), GPIO_COLORS[True])
        square.event_generate("<Return>")
        self.root.update()
        self.assertEqual(self.transport.send.call_count, 2)

    def test_close_during_native_pin_button_animation_releases_transport(self):
        self.app.inspector_tabs.select(self.app.hardware_panel.gpio_tab)
        square = self.app.gpio_rows[2]["toggle"]
        square.focus_force()
        self.root.update()
        square.event_generate("<KeyPress-space>")
        square.event_generate("<KeyRelease-space>")
        self.app.close()
        self.assertTrue(self.app.closed)
        self.transport.close.assert_called_once()

    def test_outputs_are_read_only_and_invalid_input_requests_do_not_send(self):
        row = self.app.gpio_rows[3]
        self.assertEqual(row["direction"], "output")
        self.assertIsNone(row["toggle"])
        self.assertIsInstance(row["pin"], tk.Label)
        self.assertTrue(self.app.gpio_values[3])
        self.assertEqual(row["pin"].cget("background"), GPIO_COLORS[True])
        self.assertEqual(row["pin"].cget("text"), "1")
        row["pin"].event_generate("<Button-1>")
        for pin, value in ((3, False), (99, True), (2, 1), (2, "High")):
            with self.subTest(pin=pin, value=value):
                self.assertFalse(self.app.set_gpio(pin, value))
        self.transport.send.assert_not_called()
        self.app.accept(self.reply(output_value=False))
        self.assertFalse(self.app.gpio_values[3])
        self.assertEqual(row["pin"].cget("background"), GPIO_COLORS[False])
        self.assertEqual(row["pin"].cget("text"), "0")

    def test_fault_and_disposal_disable_inputs_until_reset_confirmation(self):
        row = self.app.gpio_rows[2]
        with mock.patch.object(simulator.sys, "stderr", io.StringIO()):
            self.app.accept({"type": "error", "message": "Application faulted; reset required"})
        self.assertFalse(self.app.set_gpio(2, True))
        self.assertEqual(str(row["toggle"].cget("state")), "disabled")
        self.assertEqual(row["pin"].cget("background"), GPIO_COLORS[None])
        self.assertEqual(row["pin"].cget("text"), "—")
        self.app.command("reset")
        self.assertFalse(self.app.set_gpio(2, True))
        self.app.accept(self.reply(logs=["Application started"]))
        self.assertEqual(str(row["toggle"].cget("state")), "normal")
        self.app.command("dispose")
        self.app.accept(self.reply(disposed=True))
        self.assertFalse(self.app.set_gpio(2, True))
        self.assertEqual(str(row["toggle"].cget("state")), "disabled")
        self.assertEqual(row["pin"].cget("background"), GPIO_COLORS[None])
        self.assertEqual(row["pin"].cget("text"), "—")
        self.app.command("reset")
        self.app.accept(self.reply(logs=["Application started"]))
        self.assertEqual(str(row["toggle"].cget("state")), "normal")
        self.assertEqual(row["pin"].cget("background"), GPIO_COLORS[False])

    def test_reset_reuses_gpio_controls_and_replaces_confirmed_values_and_logs(self):
        native_rows = {pin: (row["frame"], row["pin"], row["toggle"]) for pin, row in self.app.gpio_rows.items()}
        self.app.set_gpio(2, True)
        self.app.accept(self.reply(input_value=True, output_value=False, logs=["Changed"]))
        self.assertEqual(self.app.gpio_values, {2: True, 3: False})
        self.app.command("reset")
        self.app.accept(self.reply(logs=["Application started"]))
        self.assertEqual(self.app.gpio_values, {2: False, 3: True})
        self.assertEqual({pin: (row["frame"], row["pin"], row["toggle"]) for pin, row in self.app.gpio_rows.items()}, native_rows)
        self.assertEqual(list(self.app.console_lines), ["Application started"])

    def test_logs_are_visible_read_only_and_bounded_across_commands(self):
        self.assertIn("Application started", self.app.console_text.get("1.0", "end-1c"))
        self.assertEqual(str(self.app.console_text.cget("state")), "disabled")
        for batch in range(4):
            self.app.pending = "snapshot"
            self.app.accept(self.reply(logs=[f"Short {batch}:{index}" for index in range(100)]))
        self.assertLessEqual(len(self.app.console_lines), simulator.MAX_CONSOLE_LINES)
        self.assertEqual(self.app.console_lines[-1], "Short 3:99")
        for batch in range(4):
            logs = [f"{batch}:{index}:" + "x" * 400 for index in range(100)]
            self.app.pending = "snapshot"
            self.app.accept(self.reply(logs=logs))
        self.assertLessEqual(len(self.app.console_lines), simulator.MAX_CONSOLE_LINES)
        self.assertLessEqual(sum(map(len, self.app.console_lines)), simulator.MAX_CONSOLE_CHARS)
        self.assertTrue(self.app.console_lines[-1].startswith("3:99:"))
        self.assertNotIn("Application started", self.app.console_text.get("1.0", "end-1c"))
        self.assertEqual(str(self.app.console_text.cget("state")), "disabled")

    def test_hardware_only_console_stays_visible_when_inspector_tabs_change(self):
        self.assertTrue(self.app.hardware_only)
        for tab in self.app.inspector_tabs.tabs():
            with self.subTest(tab=self.app.inspector_tabs.tab(tab, "text")):
                self.app.inspector_tabs.select(tab)
                self.root.update()
                console = self.app.console_text
                self.assertTrue(console.winfo_ismapped())
                self.assertTrue(self.app.console_clear_button.winfo_ismapped())
                self.assertGreater(console.winfo_height(), 40)
                self.assertGreater(console.winfo_width(), self.root.winfo_width() * 0.75)
                self.assertGreaterEqual(console.winfo_rooty(), self.app.inspector_tabs.winfo_rooty() + self.app.inspector_tabs.winfo_height())
                self.assertLessEqual(console.winfo_rooty() + console.winfo_height(), self.root.winfo_rooty() + self.root.winfo_height())
                self.assertIn("Application started", console.get("1.0", "end-1c"))

    def test_clear_console_only_clears_local_history_and_new_logs_still_arrive(self):
        snapshot = self.app.last_snapshot
        gpio_values = dict(self.app.gpio_values)
        console = self.app.console_text
        self.app.console_clear_button.invoke()
        self.assertEqual(list(self.app.console_lines), [])
        self.assertEqual(console.get("1.0", "end-1c"), "")
        self.assertEqual(str(console.cget("state")), "disabled")
        self.assertIs(self.app.last_snapshot, snapshot)
        self.assertEqual(self.app.gpio_values, gpio_values)
        self.transport.send.assert_not_called()
        self.app.accept(self.reply(logs=["Next command output", "Second line"]))
        self.assertIs(self.app.console_text, console)
        self.assertEqual(list(self.app.console_lines), ["Next command output", "Second line"])
        self.assertEqual(console.get("1.0", "end-1c"), "Next command output\nSecond line")

    def test_wiring_is_read_only_metadata_and_no_display_window_hides_display_controls(self):
        self.assertTrue(self.app.hardware_only)
        self.assertFalse(self.app.device_panel.winfo_ismapped())
        self.assertFalse(self.app.device_controls.winfo_ismapped())
        self.assertEqual(self.app.renderer.widgets, {})
        text = self.app.wiring_text.get("1.0", "end-1c")
        self.assertRegex(text, r"(?i)spi")
        self.assertRegex(text, r"(?i)i.?c")
        for pin in (8, 9, 10, 11, 12):
            self.assertIn(str(pin), text)
        self.assertRegex(text, r"(?i)(unavailable|not simulated|metadata only)")
        self.assertEqual(str(self.app.wiring_text.cget("state")), "disabled")
        self.assertGreater(self.app.inspector_tabs.winfo_width(), self.root.winfo_width() // 2)
        self.transport.send.assert_not_called()

    def test_malformed_gpio_acknowledgements_cannot_partially_change_confirmed_values(self):
        variants = []
        for field, value in (("pin", 99), ("direction", "input"), ("value", 1), ("id", 0)):
            malformed = self.reply(input_value=True)
            malformed["gpio"][1][field] = value
            variants.append(malformed)
        missing = self.reply(input_value=True)
        missing["gpio"].pop()
        variants.append(missing)
        variants.append({**self.reply(), "gpio": "invalid"})
        variants.append({**self.reply(), "logs": [42]})
        for field, value in (("kind", "uart"), ("pins", {"sck": True})):
            malformed = self.reply(input_value=True)
            malformed["application"]["buses"][0][field] = value
            variants.append(malformed)
        malformed = self.reply(input_value=True)
        malformed["application"]["display"] = 42
        variants.append(malformed)
        for malformed in variants:
            with self.subTest(gpio=malformed["gpio"], logs=malformed["logs"], application=malformed["application"]):
                before = dict(self.app.gpio_values)
                before_levels = {pin: row["level"].get() for pin, row in self.app.gpio_rows.items()}
                with self.assertRaises(simulator.SimulatorError):
                    self.app.accept(malformed)
                self.assertEqual(self.app.gpio_values, before)
                self.assertEqual({pin: row["level"].get() for pin, row in self.app.gpio_rows.items()}, before_levels)
        self.transport.send.assert_not_called()


class TransportTests(unittest.TestCase):
    def test_graceful_shutdown_closes_child(self):
        script = "import sys\nprint('{\"type\":\"snapshot\"}', flush=True)\nfor line in sys.stdin:\n    if line.strip() == 'quit':\n        break\n"
        child = simulator.RuntimeProcess([sys.executable, "-c", script])
        try:
            event, reply = child.events.get(timeout=5)
            self.assertEqual(event, "reply")
            self.assertEqual(reply["type"], "snapshot")
        finally:
            child.close()
        self.assertIsNotNone(child.process.poll())
        self.assertTrue(all(not reader.is_alive() for reader in child.readers))

    def test_unresponsive_child_is_terminated(self):
        child = simulator.RuntimeProcess([sys.executable, "-c", "import time; time.sleep(60)"])
        start = time.monotonic()
        child.close()
        self.assertLess(time.monotonic() - start, 5)
        self.assertIsNotNone(child.process.poll())


class FatalTransportTests(unittest.TestCase):
    def test_gui_reaps_child_after_invalid_or_oversized_response(self):
        try:
            probe = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        probe.update_idletasks()
        probe.destroy()
        for response in ("not JSON", '{"type":"snapshot","payload":"' + "x" * 200 + '"}'):
            with self.subTest(response=response[:30]), tempfile.TemporaryDirectory() as temporary:
                helper = Path(temporary) / "runtime_helper.py"
                helper.write_text(
                    "import time\nprint(" + repr(response) + ", flush=True)\ntime.sleep(60)\n",
                    encoding="utf-8",
                )
                root = tk.Tk()
                root.withdraw()
                children = []
                process_type = simulator.RuntimeProcess

                def capture_child(command):
                    child = process_type(command)
                    children.append(child)
                    return child

                with mock.patch.object(simulator, "MAX_PROTOCOL_LINE", 128), \
                        mock.patch.object(simulator, "RuntimeProcess", side_effect=capture_child):
                    app = simulator.Simulator(root, Path(sys.executable), helper)
                    try:
                        child = children[0]
                        deadline = time.monotonic() + 5
                        while not child.closing and time.monotonic() < deadline:
                            root.update()
                            time.sleep(0.01)
                        self.assertTrue(child.closing, "Fatal response left the transport open")
                        self.assertIsNotNone(child.process.poll(), "Fatal response left the child running")
                        self.assertTrue(all(not reader.is_alive() for reader in child.readers))
                        self.assertEqual(app.exit_code, 1)
                        self.assertIn("protocol error", app.status.get())
                    finally:
                        app.close()
                        app = None
                        root = None
                        gc.collect()


if __name__ == "__main__":
    unittest.main()
