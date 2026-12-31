"""uVM Smart Hub compiled application journeys. Project license not selected."""

import gc
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import tkinter as tk
import unittest


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "platforms" / "desktop"))
import simulator


class SmartHubTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target"))
        cls.runtime = target / "debug" / ("uvm-runtime.exe" if os.name == "nt" else "uvm-runtime")
        if not cls.runtime.is_file():
            raise unittest.SkipTest("Build the Rust desktop host first")
        (ROOT / "out").mkdir(exist_ok=True)
        cls.temporary = tempfile.TemporaryDirectory(prefix="smart-hub-gui-", dir=ROOT / "out")
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.package = Path(cls.temporary.name) / "smart-hub.uvm"
        result = subprocess.run(
            ["node", "tools/uvm.mjs", "build", "examples/smart-hub/src/main.ts", "--target", "desktop", "-o", str(cls.package)],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if result.returncode:
            raise AssertionError(result.stderr)

    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.withdraw()
        self.root.attributes("-alpha", 0)
        self.app = None
        self.transport = None
        self.addCleanup(self.cleanup)
        self.transport, snapshot = simulator.start_runtime(self.runtime, self.package)
        self.app = simulator.Simulator(self.root, self.runtime, self.package, transport=self.transport, initial_snapshot=snapshot)
        self.root.deiconify()
        self.pump(lambda: self.app.last_snapshot is not None)

    def cleanup(self):
        if self.app is not None:
            self.app.close()
        else:
            if self.transport is not None:
                self.transport.close()
            self.root.destroy()
        if self.transport is not None:
            self.assertIsNotNone(self.transport.process.poll())
            self.assertTrue(all(not reader.is_alive() for reader in self.transport.readers))
        self.app = None
        self.root = None
        gc.collect()

    def pump(self, predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            self.root.update()
            if predicate():
                self.root.update_idletasks()
                return
            time.sleep(0.005)
        self.fail("Smart Hub event timed out")

    def states(self):
        return {state["name"]: state["value"] for state in self.app.last_snapshot["states"]}

    def visible(self, record):
        widgets = {widget["id"]: widget for widget in self.app.last_snapshot["widgets"]}
        while record is not None:
            if record.get("visible") is False:
                return False
            record = widgets.get(record["parent"])
        return True

    def click(self, text):
        matches = [widget for widget in self.app.last_snapshot["widgets"] if widget["kind"] == "Button" and widget["text"] == text and self.visible(widget)]
        self.assertEqual(len(matches), 1, f"Expected one visible Button {text!r}")
        self.app.renderer.widgets[matches[0]["id"]].invoke()
        self.pump(lambda: self.app.pending is None)
        self.assertFalse(self.app.faulted, self.app.status.get())

    def assert_fits(self):
        clipped = self.app.renderer.clipped_widgets()
        details = [(widget["id"], widget["text"]) for widget in self.app.last_snapshot["widgets"] if widget["id"] in clipped]
        self.assertEqual(details, [], f"Visible widgets must fit the 800×480 display: {details}")

    def test_every_page_fits_and_navigation_retains_native_widgets_and_assets(self):
        identities = dict(self.app.renderer.widgets)
        photos = dict(self.app.renderer.photos)
        self.assert_fits()
        for label, page in (("Manage charging →", 1), ("Your devices →", 2), ("Energy insights →", 3), ("Find your comfort →", 4)):
            self.click(label)
            self.assertEqual(self.states()["page"], page)
            self.assert_fits()
            self.assertEqual(self.app.renderer.widgets, identities)
            self.assertEqual(self.app.renderer.photos, photos)
            if page == 3:
                self.click("This week")
                self.assert_fits()
                self.click("Today")
            self.click("← Overview")
            self.assertEqual(self.states()["page"], 0)
            self.assert_fits()

    def test_charging_home_climate_and_meter_controls_retain_state_until_reset(self):
        self.click("Manage charging →")
        self.click("Start charging")
        self.click("Advance 15 min →")
        self.assertEqual(self.states()["battery"], 67)
        self.assertEqual(self.states()["sessionMinutes"], 15)
        self.assertEqual(self.states()["deliveredWh"], 1800)
        ring = next(widget for widget in self.app.last_snapshot["widgets"] if widget["kind"] == "Progress" and widget["variant"] == "ring")
        self.assertEqual(ring["value"], 67)
        self.click("Pause charging")
        self.click("← Overview")
        self.click("Your devices →")
        self.click("Turn lights off")
        self.click("Unlock door")
        self.click("Play music")
        self.assertEqual((self.states()["lights"], self.states()["locked"], self.states()["music"]), (False, False, True))
        self.click("Adjust climate →")
        self.click("Switch to comfort mode")
        self.click("+")
        self.assertEqual(self.states()["temperature"], 230)
        for _ in range(12):
            self.click("+")
        self.assertEqual(self.states()["temperature"], 280)
        self.assert_fits()
        for _ in range(22):
            self.click("−")
        self.assertEqual(self.states()["temperature"], 180)
        self.assert_fits()
        self.click("← Overview")
        self.click("Energy insights →")
        self.click("This week")
        self.assertEqual(self.states()["period"], 1)
        self.assertTrue(any(widget["kind"] == "Progress" and widget["value"] == 68 for widget in self.app.last_snapshot["widgets"]))
        self.click("← Overview")
        self.click("Manage charging →")
        self.assertEqual(self.states()["battery"], 67)
        self.assertIn("Advanced charging", self.app.console_text.get("1.0", "end"))
        photos = {str(photo) for photo in self.app.renderer.photos.values()}
        self.app.reset_button.invoke()
        self.pump(lambda: self.app.pending is None)
        self.assertEqual(self.states(), {"page": 0, "charging": False, "battery": 62, "sessionMinutes": 0, "deliveredWh": 0, "lights": True, "locked": True, "music": False, "temperature": 225, "eco": True, "period": 0})
        self.assertFalse(photos & set(self.root.tk.call("image", "names")))
        self.assert_fits()


if __name__ == "__main__":
    unittest.main()
