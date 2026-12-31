"""uVM caught errors and recoverable panic windows; uses compiled bytecode."""

import gc
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import tkinter as tk
import unittest
from unittest import mock


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "platforms" / "desktop"))
import simulator


class ExceptionSimulatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target"))
        cls.runtime = target / "debug" / ("uvm-runtime.exe" if os.name == "nt" else "uvm-runtime")
        if not cls.runtime.is_file():
            raise unittest.SkipTest("Build the Rust host with cargo build --workspace first")
        (ROOT / "out").mkdir(exist_ok=True)
        cls.temporary = tempfile.TemporaryDirectory(prefix="exceptions-gui-", dir=ROOT / "out")
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.package = Path(cls.temporary.name) / "demo.uvm"
        cls.compile(ROOT / "examples" / "exceptions" / "src" / "main.tsx", cls.package, "desktop")
        source = Path(cls.temporary.name) / "startup.ts"
        source.write_text("""import { gpio, uart } from '@uvm/hardware';
const input = gpio.input({ pin: 6 });
const serial = uart.open({ port: 'UART1', pins: { tx: 17, rx: 18 } });
console.log('Before startup failure');
console.error('A startup diagnostic');
serial.write('must not be transmitted');
throw new Error('Startup failure');
""", encoding="utf-8")
        cls.startup_package = source.with_suffix(".uvm")
        cls.compile(source, cls.startup_package, "uvm-esp32s3-reference")

    @classmethod
    def compile(cls, source, output, target):
        result = subprocess.run(
            ["node", "tools/uvm.mjs", "build", str(source), "--target", target, "-o", str(output)],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if result.returncode:
            raise AssertionError(result.stderr)

    def mount(self, package=None):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.withdraw()
        self.root.attributes("-alpha", 0)
        self.app = None
        self.addCleanup(self.cleanup)
        self.transport, snapshot = simulator.start_runtime(self.runtime, package or self.package)
        self.app = simulator.Simulator(
            self.root, self.runtime, package or self.package, transport=self.transport,
            initial_snapshot=snapshot, allow_headless_gui=True,
        )
        self.root.deiconify()
        self.pump(lambda: self.app.last_snapshot is not None)

    def cleanup(self):
        if self.app is not None:
            self.app.close()
        else:
            if hasattr(self, "transport"):
                self.transport.close()
            self.root.destroy()
        if hasattr(self, "transport"):
            self.assertIsNotNone(self.transport.process.poll())
            self.assertTrue(all(not thread.is_alive() for thread in self.transport.readers))
        self.app = None
        self.root = None
        gc.collect()

    def pump(self, predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            self.root.update()
            if predicate():
                return
            time.sleep(0.005)
        self.fail("Simulator condition timed out")

    def test_catch_logs_error_and_continues_uncaught_panics_and_reset_recovers(self):
        self.mount()
        widgets = dict(self.app.renderer.widgets)
        self.app.renderer.widgets[3].invoke()
        self.pump(lambda: self.app.pending is None)
        self.assertFalse(self.app.faulted)
        self.assertEqual(self.app.renderer.widgets, widgets)
        self.assertEqual(self.app.last_snapshot["states"][0]["value"], "A recoverable problem")
        self.assertEqual(self.app.last_snapshot["logLevels"], ["error"])
        self.assertIn("Error: A recoverable problem", self.app.console_text.get("1.0", "end-1c"))
        self.assertTrue(self.app.console_text.tag_ranges("error"))
        self.app.renderer.widgets[4].invoke()
        self.pump(lambda: self.app.pending is None)
        self.assertTrue(self.app.faulted)
        self.assertTrue(self.app.disposed)
        self.assertEqual(self.app.renderer.widgets, {})
        self.assertIn("About to throw", self.app.console_text.get("1.0", "end-1c"))
        self.assertIn("PANIC: Uncaught Error: An uncaught problem", self.app.console_text.get("1.0", "end-1c"))
        self.assertEqual(str(self.app.reset_button.cget("state")), "normal")
        self.assertFalse(self.app.command("click 3"))
        self.assertTrue(self.app.command("reset"))
        self.pump(lambda: self.app.pending is None)
        self.assertFalse(self.app.faulted)
        self.assertEqual(self.app.exit_code, 0)
        self.assertEqual(self.app.last_snapshot["states"][0]["value"], "Ready")
        self.assertEqual(list(self.app.console_lines), ["Error handling demo ready"])
        self.assertFalse(self.app.console_text.tag_ranges("error"))

    def test_startup_panic_opens_console_without_opening_serial_and_can_reset(self):
        with mock.patch("serial_panel.SerialBridge") as bridge:
            self.mount(self.startup_package)
            self.assertTrue(self.app.faulted)
            self.assertIsNone(self.transport.process.poll())
            self.assertTrue(self.app.console_text.winfo_ismapped())
            self.assertEqual(self.app.last_snapshot["serialTx"], [])
            self.assertEqual(self.app.gpio_rows[6]["level"].get(), "Unavailable")
            self.assertEqual(str(self.app.gpio_rows[6]["toggle"].cget("state")), "disabled")
            self.assertEqual(self.app.serial_panel.bridges, {})
            before = self.app.console_text.get("1.0", "end-1c")
            self.assertIn("Before startup failure", before)
            self.assertIn("A startup diagnostic", before)
            self.assertIn("PANIC: Uncaught Error: Startup failure", before)
            self.app.reset_button.invoke()
            self.pump(lambda: self.app.pending is None)
            self.assertTrue(self.app.faulted)
            self.assertEqual(self.app.console_text.get("1.0", "end-1c"), before)
            bridge.assert_not_called()

    def test_malformed_failure_or_severity_cannot_partially_render_snapshot(self):
        self.mount()
        good = self.app.last_snapshot
        variants = [
            {**good, "logLevels": []},
            {**good, "logLevels": ["fatal"]},
            {**good, "faulted": "yes"},
            {**good, "faulted": True, "failure": None},
        ]
        for snapshot in variants:
            with self.assertRaises(simulator.SimulatorError):
                self.app.accept(snapshot)
            self.assertIs(self.app.last_snapshot, good)
            self.assertFalse(self.app.faulted)

    def test_error_severity_follows_multiline_history_and_clear_and_panic_is_bounded(self):
        self.mount()
        panel = self.app.console_panel
        panel.append(["normal", "first error\nsecond error"], levels=["log", "error"], reset=True)
        self.assertNotIn("error", panel.text.tag_names("1.0"))
        self.assertIn("error", panel.text.tag_names("2.0"))
        self.assertIn("error", panel.text.tag_names("3.0"))
        panel.append([str(i) for i in range(256)])
        self.assertEqual(len(panel.lines), 256)
        self.assertEqual(len(panel.levels), 256)
        self.assertFalse(panel.text.tag_ranges("error"))
        failure = {"kind": "exception", "name": "Error", "message": "detail\n" * 5000, "function": "startup", "pc": 1, "phase": "startup"}
        panel.append_failure(failure)
        self.assertIn("PANIC: Uncaught Error:", panel.text.get("1.0", "end-1c"))
        self.assertLessEqual(len(panel.lines), simulator.MAX_CONSOLE_LINES)
        self.assertLessEqual(sum(len(line) + 1 for line in panel.lines), simulator.MAX_CONSOLE_CHARS)
        panel.clear_button.invoke()
        self.assertEqual(list(panel.lines), [])
        self.assertEqual(list(panel.levels), [])
        self.assertFalse(panel.text.tag_ranges("error"))


if __name__ == "__main__":
    unittest.main()
