"""uVM dashboard renderer lifecycle tests. Project license not yet selected."""

import copy
import gc
import json
from pathlib import Path
import sys
import tkinter as tk
from tkinter import font as tkfont
import unittest


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "platforms" / "desktop"))
import simulator
from dashboard_widgets import ProgressWidget, RoundedButton, RoundedView


def record(identifier, kind, parent, text="", style=None, **properties):
    return {"id": identifier, "kind": kind, "parent": parent, "text": text,
            "style": json.dumps(style or {}), **properties}


class DashboardRendererTests(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"No Tk display: {error}")
        self.root.attributes("-alpha", 0.0)
        self.root.geometry("700x500")
        self.container = tk.Frame(self.root, width=600, height=400)
        self.container.pack()
        self.container.pack_propagate(False)
        self.clicks = []
        self.renderer = simulator.WidgetRenderer(self.container, self.clicks.append)
        self.root.update()

    def tearDown(self):
        if hasattr(self, "root"):
            self.renderer.clear()
            self.root.destroy()
        self.renderer = self.container = self.root = None
        gc.collect()

    def pages(self):
        return [
            record(0, "View", None, style={"flexDirection": "row", "gap": 10, "padding": 12}),
            record(1, "View", 0, style={"width": 150, "height": 100, "borderRadius": 12, "padding": 4}, visible=True),
            record(2, "Button", 1, "First", {"width": 120, "height": 48, "borderRadius": 8, "fontWeight": "bold"}),
            record(3, "View", 0, style={"width": 150, "height": 100}, visible=False),
            record(4, "Button", 3, "Second", {"width": 120, "height": 48}),
            record(5, "Text", 0, "Footer", {"width": 60, "height": 30}),
        ]

    def apply(self, records, updates):
        changed = copy.deepcopy(records)
        for update in updates:
            changed[update["id"]][update["property"]] = update["value"]
        self.renderer.update(changed, updates)
        self.root.update()
        return changed

    def test_visibility_preserves_native_tree_order_gaps_and_hidden_input_guard(self):
        records = self.pages()
        self.renderer.mount(records)
        self.root.update()
        originals = dict(self.renderer.widgets)
        self.assertIsInstance(originals[1], RoundedView)
        self.assertEqual(self.renderer.insets[1], 12)
        self.assertIsInstance(originals[2], RoundedButton)
        originals[2].invoke()
        originals[4].invoke()
        self.assertEqual(self.clicks, [2])
        self.assertEqual(self.renderer.clipped_widgets(), [])
        records = self.apply(records, [
            {"id": 1, "property": "visible", "value": False},
            {"id": 3, "property": "visible", "value": True},
            {"id": 4, "property": "text", "value": "Updated"},
        ])
        self.assertEqual(self.renderer.widgets, originals)
        self.assertFalse(self.renderer.packed[1].winfo_ismapped())
        self.assertEqual(self.renderer.bodies[0].pack_slaves(), [self.renderer.packed[3], self.renderer.packed[5]])
        self.assertEqual(self.renderer.pack_options[3]["padx"], (0, 10))
        self.assertEqual(self.renderer.pack_options[5]["padx"], (0, 0))
        originals[2].invoke()
        originals[4].invoke()
        self.assertEqual(self.clicks, [2, 4])
        self.assertEqual(originals[4].cget("text"), "Updated")
        self.assertEqual(self.renderer.clipped_widgets(), [])
        records = self.apply(records, [{"id": 1, "property": "visible", "value": True}])
        self.assertEqual(self.renderer.bodies[0].pack_slaves(), [self.renderer.packed[1], self.renderer.packed[3], self.renderer.packed[5]])
        self.renderer.set_enabled(False)
        originals[2].invoke()
        originals[4].invoke()
        self.assertEqual(self.clicks, [2, 4])

    def test_hidden_ancestor_hides_nested_controls_without_losing_local_visibility(self):
        records = [record(0, "View", None), record(1, "View", 0, visible=False),
                   record(2, "View", 1, visible=True), record(3, "Button", 2, "Nested")]
        self.renderer.mount(records)
        self.root.update()
        self.renderer.widgets[3].invoke()
        self.assertEqual(self.clicks, [])
        self.assertTrue(self.renderer.records[2]["visible"])
        self.assertEqual(self.renderer.clipped_widgets(), [])
        self.apply(records, [{"id": 1, "property": "visible", "value": True}])
        self.renderer.widgets[3].invoke()
        self.assertEqual(self.clicks, [3])

    def test_progress_updates_retained_items_and_handles_endpoints_and_half_up_label(self):
        records = [record(0, "View", None, style={"gap": 8}),
                   record(1, "Progress", 0, value=0, variant="ring"),
                   record(2, "Progress", 0, value=25, variant="bar")]
        self.renderer.mount(records)
        self.root.update()
        ring, bar = self.renderer.widgets[1], self.renderer.widgets[2]
        self.assertIsInstance(ring, ProgressWidget)
        self.assertEqual((ring.winfo_width(), ring.winfo_height()), (96, 96))
        self.assertEqual((bar.winfo_width(), bar.winfo_height()), (160, 12))
        ring_items, bar_items = ring.find_all(), bar.find_all()
        self.assertEqual(ring.itemcget(ring.fill_item, "state"), "hidden")
        records = self.apply(records, [{"id": 1, "property": "value", "value": 50.5}, {"id": 2, "property": "value", "value": 100}])
        self.assertEqual(ring.itemcget(ring.label, "text"), "51%")
        self.assertAlmostEqual(float(ring.itemcget(ring.fill_item, "extent")), -181.8)
        records = self.apply(records, [{"id": 1, "property": "value", "value": 100}, {"id": 2, "property": "value", "value": 0}])
        self.assertEqual(ring.itemcget(ring.full_item, "state"), "normal")
        self.assertEqual(ring.itemcget(ring.fill_item, "state"), "hidden")
        self.assertEqual(bar.itemcget(bar.fill_item, "state"), "hidden")
        self.assertEqual((ring.find_all(), bar.find_all()), (ring_items, bar_items))
        self.assertIs(self.renderer.widgets[1], ring)

    def test_update_validation_is_atomic_and_rejects_type_or_metadata_changes(self):
        records = [record(0, "View", None), record(1, "Text", 0, "Original"),
                   record(2, "Progress", 0, value=25, variant="bar")]
        self.renderer.mount(records)
        for invalid in (True, "50", -1, 101, float("inf"), float("nan")):
            changed = copy.deepcopy(records)
            changed[1]["text"] = "Should not apply"
            changed[2]["value"] = invalid
            with self.subTest(invalid=invalid), self.assertRaises(simulator.SimulatorError):
                self.renderer.update(changed, [{"id": 1, "property": "text", "value": changed[1]["text"]},
                                               {"id": 2, "property": "value", "value": invalid}])
            self.assertEqual(self.renderer.widgets[1].cget("text"), "Original")
        for field, value in (("variant", "ring"), ("style", '{"width":100}'), ("value", 30)):
            changed = copy.deepcopy(records)
            changed[2][field] = value
            with self.subTest(field=field), self.assertRaises(simulator.SimulatorError):
                self.renderer.update(changed, [])

    def test_rounded_button_keyboard_focus_text_and_disabled_lifecycle(self):
        records = [record(0, "View", None), record(1, "Button", 0, "Start", {
            "width": 160, "height": 48, "borderRadius": 10, "borderWidth": 2, "borderColor": "#ccaa88", "textAlign": "left",
        })]
        self.renderer.mount(records)
        self.root.update()
        button = self.renderer.widgets[1]
        button.focus_force()
        self.root.update()
        button.event_generate("<Return>")
        button.event_generate("<space>")
        self.root.update()
        self.assertEqual(self.clicks, [1, 1])
        self.apply(records, [{"id": 1, "property": "text", "value": "Continue"}])
        self.assertEqual(button.cget("text"), "Continue")
        self.assertEqual(button.itemcget(button.label, "text"), "Continue")
        self.assertEqual(button.itemcget(button.label, "anchor"), "w")
        self.renderer.set_enabled(False)
        button.event_generate("<Return>")
        button.invoke()
        self.root.update()
        self.assertEqual(self.clicks, [1, 1])
        self.assertEqual(button.cget("state"), "disabled")
        old_widgets = list(self.renderer.widgets.values())
        self.renderer.clear()
        self.assertTrue(all(not widget.winfo_exists() for widget in old_widgets))
        self.assertEqual(self.renderer.packed, {})
        self.assertEqual(self.renderer.bodies, {})
        self.assertEqual(self.root.tk.call("after", "info"), "")

    def test_font_weight_inherits_and_text_alignment_is_static(self):
        records = [record(0, "View", None, style={"fontWeight": "bold"}),
                   record(1, "Text", 0, "Left", {"textAlign": "left"}),
                   record(2, "Button", 0, "Right", {"fontWeight": "normal", "textAlign": "right"})]
        self.renderer.mount(records)
        self.assertEqual(tkfont.Font(root=self.root, font=self.renderer.widgets[1].cget("font")).actual("weight"), "bold")
        self.assertEqual(tkfont.Font(root=self.root, font=self.renderer.widgets[2].cget("font")).actual("weight"), "normal")
        self.assertEqual(self.renderer.widgets[1].cget("anchor"), "w")
        self.assertEqual(self.renderer.widgets[2].cget("anchor"), "e")

    def test_unspecified_view_axis_tracks_children_after_construction_and_text_updates(self):
        records = [record(0, "View", None), record(1, "View", 0, style={"width": 200, "gap": 4}),
                   record(2, "Text", 1, "First\nSecond\nThird"), record(3, "Button", 1, "Action")]
        self.renderer.mount(records)
        self.root.update()
        initial_height = self.renderer.packed[1].winfo_height()
        self.assertGreater(initial_height, 40)
        self.assertEqual(self.renderer.clipped_widgets(), [])
        self.apply(records, [{"id": 2, "property": "text", "value": "Short"}])
        self.assertLess(self.renderer.packed[1].winfo_height(), initial_height)
        self.assertEqual(self.renderer.clipped_widgets(), [])

    def test_hidden_page_keeps_shared_native_images_until_whole_tree_clear(self):
        asset = {"id": 0, "kind": "rgba8", "width": 1, "height": 1, "byteLength": 4, "pixels": bytes((255, 100, 0, 255))}
        records = [record(0, "View", None), record(1, "View", 0, visible=True),
                   record(2, "Image", 1, style={"width": 16, "height": 16}, asset=0, fit="contain"),
                   record(3, "View", 0, visible=False),
                   record(4, "Image", 3, style={"width": 16, "height": 16}, asset=0, fit="contain")]
        self.renderer.mount(records, {0: asset})
        self.root.update()
        photos = dict(self.renderer.photos)
        self.assertEqual(len(photos), 1)
        self.apply(records, [{"id": 1, "property": "visible", "value": False},
                             {"id": 3, "property": "visible", "value": True}])
        self.assertEqual(self.renderer.photos, photos)
        self.assertEqual(self.renderer.clipped_widgets(), [])
        names = [str(photo) for photo in photos.values()]
        self.renderer.clear()
        remaining = self.root.tk.call("image", "names")
        self.assertTrue(all(name not in remaining for name in names))

    def test_styles_visibility_and_progress_records_are_restricted(self):
        for style in ({"borderRadius": 129}, {"borderRadius": 1.5}, {"borderWidth": True}, {"borderWidth": 17},
                      {"fontWeight": "heavy"}, {"textAlign": "justify"}):
            with self.subTest(style=style), self.assertRaises(simulator.SimulatorError):
                simulator.parse_style(json.dumps(style))
        for bad in (
            record(1, "Text", 0, "Bad", {"borderRadius": 2}),
            record(1, "View", 0, style={"textAlign": "left"}),
            record(1, "Progress", 0, value=True, variant="ring"),
            record(1, "Progress", 0, style={"width": 0}, value=20, variant="bar"),
            record(1, "Progress", 0, style={"width": 1025}, value=20, variant="bar"),
            record(1, "Progress", 0, style={"padding": 4}, value=20, variant="bar"),
            record(1, "Button", 0, "Bad", visible=False),
            record(1, "View", 0, visible=0),
        ):
            with self.subTest(bad=bad), self.assertRaises(simulator.SimulatorError):
                self.renderer.mount([record(0, "View", None), bad])
        with self.assertRaises(simulator.SimulatorError):
            self.renderer.mount([record(0, "View", None, visible=False)])


if __name__ == "__main__":
    unittest.main()
