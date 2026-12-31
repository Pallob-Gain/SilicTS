"""uVM archived Tk content-occlusion regressions. Project license not selected."""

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


def top_window_at(container, x, y):
    """Hit-test mapped native child windows in Tk's actual stacking order.

    winfo_children returns bottom to top. Querying the subtree keeps tests
    independent of other desktop windows and transparent/hidden test roots.
    """
    current = container
    while True:
        for child in reversed(current.winfo_children()):
            if not child.winfo_ismapped():
                continue
            left, top = child.winfo_rootx(), child.winfo_rooty()
            if left <= x < left + child.winfo_width() and top <= y < top + child.winfo_height():
                current = child
                break
        else:
            return current


class SmartHubStackingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target"))
        cls.runtime = target / "debug" / ("uvm-runtime.exe" if os.name == "nt" else "uvm-runtime")
        if not cls.runtime.is_file():
            raise unittest.SkipTest("Build the Rust runtime first")
        (ROOT / "out").mkdir(exist_ok=True)
        cls.temporary = tempfile.TemporaryDirectory(prefix="tk-stacking-", dir=ROOT / "out")
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.package = Path(cls.temporary.name) / "smart-hub.uvm"
        result = subprocess.run(
            ["node", "tools/uvm.mjs", "build", "examples/smart-hub/src/main.ts", "-o", str(cls.package)],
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
        self.app = self.transport = None
        self.addCleanup(self.cleanup)
        self.transport, snapshot = simulator.start_runtime(self.runtime, self.package)
        self.app = simulator.Simulator(self.root, self.runtime, self.package,
                                       transport=self.transport, initial_snapshot=snapshot)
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
        self.app = self.transport = self.root = None
        gc.collect()

    def pump(self, predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            self.root.update()
            if predicate():
                self.root.update_idletasks()
                return
            time.sleep(0.005)
        self.fail("Smart Hub rendering timed out")

    def assert_content_exposed(self):
        renderer = self.app.renderer
        exposed = 0
        for identifier, record in renderer.records.items():
            if record["kind"] not in ("Text", "Button", "Image", "Progress") or not renderer.is_visible(identifier):
                continue
            widget = renderer.widgets[identifier]
            self.assertTrue(widget.winfo_ismapped())
            x = widget.winfo_rootx() + widget.winfo_width() // 2
            y = widget.winfo_rooty() + widget.winfo_height() // 2
            actual = top_window_at(self.app.viewport, x, y)
            self.assertIs(actual, widget, f"{record['kind']} {identifier} {record['text']!r} is obscured by {actual}")
            exposed += 1
        self.assertGreater(exposed, 0)

    def click(self, text):
        renderer = self.app.renderer
        matches = [identifier for identifier, record in renderer.records.items()
                   if record["kind"] == "Button" and record["text"] == text and renderer.is_visible(identifier)]
        self.assertEqual(len(matches), 1)
        widget = renderer.widgets[matches[0]]
        self.assertIs(top_window_at(self.app.viewport,
                                   widget.winfo_rootx() + widget.winfo_width() // 2,
                                   widget.winfo_rooty() + widget.winfo_height() // 2), widget)
        widget.invoke()
        self.pump(lambda: self.app.pending is None)
        self.assertFalse(self.app.faulted)

    def test_compiled_smart_hub_content_is_not_occluded_on_mount_navigation_or_reset(self):
        self.assert_content_exposed()
        for text in ("Manage charging →", "Your devices →", "Energy insights →", "Find your comfort →"):
            self.click(text)
            self.assert_content_exposed()
            if text == "Energy insights →":
                self.click("This week")
                self.assert_content_exposed()
            self.click("← Overview")
            self.assert_content_exposed()
        self.app.reset_button.invoke()
        self.pump(lambda: self.app.pending is None)
        self.assert_content_exposed()


if __name__ == "__main__":
    unittest.main()
