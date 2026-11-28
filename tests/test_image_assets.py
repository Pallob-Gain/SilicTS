"""uVM embedded image transport, native rendering, and package relocation tests."""

import base64
import gc
import os
from pathlib import Path
import shutil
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
from image_assets import decode_assets, image_size, rasterize, validate_manifest


def fixture(pixels=bytes((255, 0, 0, 255, 0, 0, 255, 128))):
    metadata = {"id": 0, "kind": "rgba8", "width": 2, "height": 1, "byteLength": 8}
    return metadata, {**metadata, "pixels": pixels}


class AssetDataTests(unittest.TestCase):
    def test_bounded_transport_rejects_inconsistent_or_malformed_data(self):
        metadata, asset = fixture()
        record = {**metadata, "data": base64.b64encode(asset["pixels"]).decode("ascii")}
        self.assertEqual(decode_assets({"type": "assets", "assets": [record]}, [metadata]), {0: asset})
        for change in ({"id": True}, {"id": 1}, {"kind": "png"}, {"width": 0}, {"height": 1025}, {"byteLength": 9}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                validate_manifest([{**metadata, **change}])
        with self.assertRaises(ValueError):
            validate_manifest([metadata] * 129)
        for change in ({"data": "!" * 12}, {"data": record["data"][:-1]}, {"width": 1, "height": 2}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                decode_assets({"type": "assets", "assets": [{**record, **change}]}, [metadata])

    def test_nearest_neighbor_fit_preserves_alpha_and_centers_content(self):
        _, asset = fixture()
        red, blue = asset["pixels"][:4], asset["pixels"][4:]
        self.assertEqual(rasterize(asset, 4, 2, "stretch"), (red * 2 + blue * 2) * 2)
        contained = rasterize(asset, 4, 4, "contain")
        self.assertEqual(contained[:16], bytes(16))
        self.assertEqual(contained[16:48], (red * 2 + blue * 2) * 2)
        self.assertEqual(contained[48:], bytes(16))
        wide = {"width": 3, "height": 1, "pixels": red + bytes((0, 255, 0, 255)) + blue}
        self.assertEqual(rasterize(wide, 2, 2, "cover"), bytes((0, 255, 0, 255)) * 4)
        self.assertIs(rasterize(asset, 2, 1, "contain"), asset["pixels"])

    def test_image_dimensions_and_scaled_allocation_are_bounded(self):
        _, asset = fixture()
        self.assertEqual(image_size(asset, {}), (2, 1))
        self.assertEqual(image_size(asset, {"width": 5}), (5, 3))
        self.assertEqual(image_size(asset, {"height": 3}), (6, 3))
        for style in ({"width": 0}, {"height": True}, {"width": 2.5}, {"padding": 1}, {"height": 1024}):
            with self.subTest(style=style), self.assertRaises(ValueError):
                image_size(asset, style)


class ImageSimulatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target"))
        cls.runtime = target / "debug" / ("uvm-runtime.exe" if os.name == "nt" else "uvm-runtime")
        if not cls.runtime.is_file():
            raise unittest.SkipTest("Build the Rust host with cargo build --workspace first")
        (ROOT / "out").mkdir(exist_ok=True)
        cls.temporary = tempfile.TemporaryDirectory(prefix="image-gui-", dir=ROOT / "out")
        cls.addClassCleanup(cls.temporary.cleanup)
        folder = Path(cls.temporary.name)
        source = folder / "main.tsx"
        png = folder / "chip.png"
        shutil.copyfile(ROOT / "examples/assets/assets/chip.png", png)
        source.write_text("""import { createDisplay } from '@uvm/display';
import { View, Text, Image, Button, state, render } from '@uvm/ui';
import chip from './chip.png';
const display = createDisplay({driver:'virtual',width:320,height:240});
function Screen() {
 const count=state(0);
 return <View style={{flex:1,gap:4,padding:4}}>
  <Image source={chip} style={{width:32}}/>
  <Image source={chip} style={{width:32}}/>
  <Text>Clicks: {count.value}</Text>
  <Button onClick={()=>count.value++}>Count</Button>
  <Button onClick={()=>{throw new Error('Image app panic');}}>Panic</Button>
 </View>;
}
console.log('Image startup');
render(Screen,{display});
""", encoding="utf-8")
        output = folder / "built.uvm"
        result = subprocess.run(
            ["node", "tools/uvm.mjs", "build", str(source), "--target", "desktop", "-o", str(output)],
            cwd=ROOT, capture_output=True, text=True, timeout=15,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if result.returncode:
            raise AssertionError(result.stderr)
        relocated = folder / "relocated"
        relocated.mkdir()
        cls.package = relocated / "renamed.uvm"
        shutil.copyfile(output, cls.package)
        # Only the deployed artifact remains: source paths and output basename
        # cannot be used by the simulator to find its images.
        source.unlink()
        png.unlink()
        output.unlink()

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
        self.app = simulator.Simulator(
            self.root, self.runtime, self.package, transport=self.transport, initial_snapshot=snapshot,
        )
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
            self.assertTrue(all(not thread.is_alive() for thread in self.transport.readers))
            self.assertEqual(self.transport.assets, {})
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
        self.fail("Image simulator condition timed out")

    def test_relocated_package_shares_images_and_preserves_them_across_reactive_updates(self):
        renderer = self.app.renderer
        self.assertEqual(len(self.transport.assets), 1)
        self.assertEqual(len(renderer.photos), 1)
        self.assertEqual(self.app.last_snapshot["logs"], ["Image startup"])
        self.assertGreater(self.app.last_snapshot["metrics"]["instructions"], 0)
        photo = next(iter(renderer.photos.values()))
        self.assertEqual((photo.width(), photo.height()), (32, 32))
        self.assertTrue(photo.transparency_get(0, 0))
        self.assertEqual(photo.get(8, 8), (98, 212, 178))
        self.assertEqual(renderer.widgets[1].cget("image"), renderer.widgets[2].cget("image"))
        identities = dict(renderer.widgets)
        renderer.widgets[4].invoke()
        self.pump(lambda: self.app.pending is None)
        self.assertEqual(renderer.widgets, identities)
        self.assertIs(next(iter(renderer.photos.values())), photo)
        self.assertEqual(self.app.last_snapshot["states"][0]["value"], 1)
        self.assertNotIn("data", self.app.last_snapshot["assets"][0])
        self.assertEqual(renderer.clipped_widgets(), [])

    def test_panic_dispose_and_reset_release_native_images_and_restore_from_package(self):
        renderer = self.app.renderer
        photo_name = str(next(iter(renderer.photos.values())))
        asset_bytes = self.transport.assets[0]["pixels"]
        renderer.widgets[5].invoke()
        self.pump(lambda: self.app.pending is None)
        self.assertTrue(self.app.faulted)
        self.assertEqual(renderer.photos, {})
        self.assertEqual(renderer.render_bytes, 0)
        self.assertNotIn(photo_name, self.root.tk.call("image", "names"))
        self.assertIn("Image app panic", self.app.console_text.get("1.0", "end"))
        self.assertTrue(self.app.command("reset"))
        self.pump(lambda: self.app.pending is None)
        self.assertFalse(self.app.faulted)
        self.assertEqual(len(renderer.photos), 1)
        self.assertIs(self.transport.assets[0]["pixels"], asset_bytes)
        photo_name = str(next(iter(renderer.photos.values())))
        self.assertTrue(self.app.command("dispose"))
        self.pump(lambda: self.app.pending is None)
        self.assertNotIn(photo_name, self.root.tk.call("image", "names"))
        self.assertEqual(renderer.photos, {})
        self.assertTrue(self.app.command("reset"))
        self.pump(lambda: self.app.pending is None)
        self.assertEqual(len(renderer.photos), 1)

    def test_manifest_and_image_metadata_changes_are_rejected_before_update(self):
        snapshot = self.app.last_snapshot
        with self.assertRaises(simulator.SimulatorError):
            self.app.accept({**snapshot, "assets": []})
        self.assertIs(self.app.last_snapshot, snapshot)
        records = [dict(record) for record in snapshot["widgets"]]
        records[1]["asset"] = 128
        with self.assertRaises(simulator.SimulatorError):
            self.app.renderer.update(records, [])
        with mock.patch("simulator.MAX_RENDER_BYTES", 4):
            with self.assertRaisesRegex(simulator.SimulatorError, "cache exceeds"):
                self.app.renderer.mount(snapshot["widgets"], self.transport.assets)
        self.assertEqual(self.app.renderer.photos, {})


if __name__ == "__main__":
    unittest.main()
