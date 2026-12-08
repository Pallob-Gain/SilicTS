// SilicTS typed owner-thread renderer bridge. Project license not yet selected.
//! Static scene metadata is validated once at mount. Subsequent updates carry
//! only borrowed dynamic values; they never encode or parse a JSON snapshot.
use super::{Asset, DEFAULT_CACHE_BYTES, MAX_CACHE_BYTES, MAX_WIDGETS, Renderer, controls};
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug)]
pub struct AssetDescriptor {
    pub id: usize,
    pub width: usize,
    pub height: usize,
    pub format: crate::ImageFormat,
    pub byte_length: usize,
    pub external: bool,
}

#[derive(Clone, Copy, Debug)]
pub enum WidgetValue<'a> {
    None,
    Bool(bool),
    Number(f64),
    Text(&'a str),
    Chart(&'a [Vec<f64>]),
    Canvas(super::canvas::View<'a>),
}

impl WidgetValue<'_> {
    fn matches(self, value: &Value) -> bool {
        match self {
            Self::Canvas(_) => false,
            Self::None => value.is_null(),
            Self::Bool(v) => value.as_bool() == Some(v),
            Self::Number(v) => v.is_finite() && value.as_f64() == Some(v),
            Self::Text(v) => value.as_str() == Some(v),
            Self::Chart(rows) => value.as_array().is_some_and(|other| {
                rows.len() == other.len()
                    && rows.iter().zip(other).all(|(row, other)| {
                        other.as_array().is_some_and(|other| {
                            row.len() == other.len()
                                && row
                                    .iter()
                                    .zip(other)
                                    .all(|(v, other)| v.is_finite() && other.as_f64() == Some(*v))
                        })
                    })
            }),
        }
    }

    fn json(self) -> Result<Value, String> {
        Ok(match self {
            Self::Canvas(batch) => batch.json()?,
            Self::None => Value::Null,
            Self::Bool(value) => Value::Bool(value),
            Self::Number(value) if value.is_finite() => {
                // The snapshot writes integral f64 values as JSON integers.
                // Preserve that representation for selected-tab/dropdown checks.
                if value.fract() == 0.0 && (0.0..18_446_744_073_709_551_616.0).contains(&value) {
                    Value::from(value as u64)
                } else if value.fract() == 0.0
                    && (-9_223_372_036_854_775_808.0..0.0).contains(&value)
                {
                    Value::from(value as i64)
                } else {
                    Value::from(value)
                }
            }
            Self::Number(_) => return Err("Widget value must be finite".into()),
            Self::Text(value) if value.len() <= 65536 => Value::from(value),
            Self::Text(_) => return Err("Invalid widget text".into()),
            Self::Chart(rows) => {
                // Chart series (up to 8) and Canvas command lists (up to 64) share this
                // bounded transport; per-kind limits are validated upstream.
                if rows.len() > 64
                    || rows
                        .iter()
                        .any(|row| row.len() > 256 || row.iter().any(|n| !n.is_finite()))
                {
                    return Err("Invalid Chart data".into());
                }
                Value::Array(
                    rows.iter()
                        .map(|row| Value::Array(row.iter().copied().map(Value::from).collect()))
                        .collect(),
                )
            }
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct WidgetState<'a> {
    pub id: usize,
    pub text: &'a str,
    pub visible: Option<bool>,
    pub enabled: bool,
    pub clickable: bool,
    pub value: WidgetValue<'a>,
}

#[derive(Clone, Copy, Debug)]
pub struct WidgetDescriptor<'a> {
    pub state: WidgetState<'a>,
    pub parent: Option<usize>,
    pub kind: &'a str,
    pub style: &'a str,
    pub config: Option<&'a str>,
    pub variant: Option<&'a str>,
    pub font_family: Option<usize>,
    pub asset: Option<usize>,
    pub fit: Option<&'a str>,
}

impl Renderer {
    /// Initialize lazy image metadata without a serialized asset-index response.
    pub fn with_asset_descriptors(
        records: impl IntoIterator<Item = AssetDescriptor>,
        cache_bytes: usize,
    ) -> Result<Self, String> {
        let mut assets = BTreeMap::new();
        let mut total = 0usize;
        let mut embedded = 0usize;
        for (id, record) in records.into_iter().enumerate() {
            if id >= 128
                || record.id != id
                || !(1..=1024).contains(&record.width)
                || !(1..=1024).contains(&record.height)
            {
                return Err("Invalid image asset descriptor".into());
            }
            let length = record.width * record.height * record.format.bytes_per_pixel();
            total += length;
            if !record.external {
                embedded += length;
            }
            if record.byte_length != length
                || total > MAX_CACHE_BYTES
                || embedded > DEFAULT_CACHE_BYTES
            {
                return Err("Invalid image byte budget".into());
            }
            assets.insert(
                id,
                Asset {
                    size: [record.width, record.height],
                    format: record.format,
                    byte_length: length,
                },
            );
        }
        Self::with_decoded_assets(assets, cache_bytes)
    }

    /// Mount a typed immutable scene using the same validation as the diagnostic
    /// snapshot path. Styles/configuration are parsed only here, never on updates.
    /// Install validated font owners before mounting any packaged font references.
    pub fn mount_widgets<'a>(
        &mut self,
        widgets: impl IntoIterator<Item = WidgetDescriptor<'a>>,
    ) -> Result<(), String> {
        let mut records = Vec::new();
        for widget in widgets {
            if records.len() >= MAX_WIDGETS {
                return Err("Too many renderer widgets".into());
            }
            let state = widget.state;
            let mut record = json!({
                "id":state.id, "parent":widget.parent, "kind":widget.kind,
                "text":state.text, "style":widget.style, "enabled":state.enabled,
                "clickable":state.clickable,
            });
            if let Some(visible) = state.visible {
                record["visible"] = visible.into();
            }
            if controls::kind(widget.kind).is_some() || matches!(widget.kind, "Progress" | "Slider")
            {
                record["value"] = state.value.json()?;
            } else if !matches!(state.value, WidgetValue::None) {
                return Err("Only native controls, Progress and Slider have values".into());
            }
            if let Some(config) = widget.config {
                if config.len() > 8192 {
                    return Err("Native widget configuration exceeds 8192 bytes".into());
                }
                record["config"] = serde_json::from_str(config)
                    .map_err(|error| format!("Invalid widget config: {error}"))?;
            }
            if let Some(variant) = widget.variant {
                record["variant"] = variant.into();
            }
            if let Some(family) = widget.font_family {
                record["fontFamily"] = family.into();
            }
            if let Some(asset) = widget.asset {
                record["asset"] = asset.into();
            }
            if let Some(fit) = widget.fit {
                record["fit"] = fit.into();
            }
            records.push(record);
        }
        self.sync(&json!({"widgets":records}))
    }

    /// Update a mounted scene without re-parsing its static styles/configuration.
    /// Validate the complete update before mutating retained nodes, so invalid or
    /// stale input cannot partially replace a scene or disturb native focus/scroll.
    pub fn sync_widget_values<'a>(
        &mut self,
        widgets: impl IntoIterator<Item = WidgetState<'a>>,
    ) -> Result<(), String> {
        struct Update<'a> {
            id: usize,
            text: &'a str,
            visible: bool,
            enabled: bool,
            interactive: bool,
            value: f64,
            control: Option<Value>,
            canvas: Option<super::canvas::Batch>,
        }
        let mut updates: Vec<Update<'a>> = Vec::with_capacity(self.nodes.len());
        for (id, state) in widgets.into_iter().enumerate() {
            let node = self
                .nodes
                .get(id)
                .ok_or("Widget update count differs from mounted scene")?;
            if state.id != id {
                return Err("Widgets must have consecutive IDs".into());
            }
            if state.text.len() > 65536
                || (matches!(node.kind.as_str(), "Image" | "Progress" | "Slider")
                    && !state.text.is_empty())
            {
                return Err("Invalid widget text".into());
            }
            if state.visible.is_some()
                && ((node.kind != "View" && controls::kind(&node.kind).is_none()) || id == 0)
            {
                return Err("Only non-root Views have visibility".into());
            }
            let enabled = state.enabled && node.parent.is_none_or(|parent| updates[parent].enabled);
            let interactive = state.clickable && enabled;
            let value = if matches!(node.kind.as_str(), "Progress" | "Slider") {
                let WidgetValue::Number(value) = state.value else {
                    return Err("Invalid Progress or Slider value".into());
                };
                if !value.is_finite() || !(0.0..=100.0).contains(&value) {
                    return Err("Invalid Progress or Slider value".into());
                }
                value
            } else {
                0.0
            };
            let canvas = if let WidgetValue::Canvas(batch) = state.value {
                if node.kind != "Canvas" || node.config["mode"] != "2d" {
                    return Err("Canvas commands require a 2D Canvas".into());
                }
                Some(batch.owned()?)
            } else {
                None
            };
            let control = if canvas.is_some() || state.value.matches(&node.control_value) {
                None
            } else {
                let value = state.value.json()?;
                if controls::kind(&node.kind).is_some() {
                    controls::validate(&node.kind, &node.config, &value)?;
                } else if !matches!(node.kind.as_str(), "Progress" | "Slider") && !value.is_null() {
                    return Err("Only native controls, Progress and Slider have values".into());
                }
                if node.kind == "TabView"
                    && value
                        .as_u64()
                        .is_none_or(|value| value as usize >= node.children.len())
                {
                    return Err("TabView selection is outside its tabs".into());
                }
                Some(value)
            };
            updates.push(Update {
                id,
                text: state.text,
                visible: state.visible.unwrap_or(true),
                enabled,
                interactive,
                value,
                control,
                canvas,
            });
        }
        if updates.len() != self.nodes.len() {
            return Err("Widget update count differs from mounted scene".into());
        }
        for update in updates {
            let node = &mut self.nodes[update.id];
            let changed = node.text != update.text
                || node.visible != update.visible
                || node.enabled != update.enabled
                || node.interactive != update.interactive
                || node.value != update.value
                || update.control.is_some();
            if node.text != update.text {
                node.text = update.text.to_owned();
            }
            node.visible = update.visible;
            node.enabled = update.enabled;
            node.interactive = update.interactive;
            node.value = update.value;
            if let Some(batch) = update.canvas {
                node.canvas_pending = Some(batch);
            }
            if let Some(value) = update.control {
                node.control_value = value;
            }
            self.dirty_nodes[update.id] |=
                changed || self.observed_controls.get_mut().contains(&update.id);
        }
        self.observed_controls.get_mut().clear();
        if self.pointer.is_some_and(|capture| {
            !self.is_visible(capture.widget) || !self.nodes[capture.widget].interactive
        }) {
            self.cancel_pointer();
        }
        // Keep valid geometry across unrelated async completions. Canvas batches
        // do not affect layout and are still consumed by update() on this path.
        if self.dirty_nodes.iter().any(|dirty| *dirty) {
            self.rects.fill(None);
            self.hit_rects.fill(None);
            self.input_rects.fill(None);
            self.clips.fill(super::Rect::NOTHING);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state<'a>(id: usize, text: &'a str, value: WidgetValue<'a>) -> WidgetState<'a> {
        WidgetState {
            id,
            text,
            visible: None,
            enabled: true,
            clickable: true,
            value,
        }
    }
    fn descriptor<'a>(
        state: WidgetState<'a>,
        kind: &'a str,
        config: Option<&'a str>,
    ) -> WidgetDescriptor<'a> {
        WidgetDescriptor {
            parent: if state.id == 0 { None } else { Some(0) },
            state,
            kind,
            style: "{}",
            config,
            variant: None,
            font_family: None,
            asset: None,
            fit: None,
        }
    }
    fn empty() -> Renderer {
        Renderer::with_asset_descriptors([], DEFAULT_CACHE_BYTES).unwrap()
    }

    #[test]
    fn typed_mount_and_dynamic_updates_match_snapshot_validation_without_rebuilding_static_nodes() {
        let mut typed = empty();
        typed
            .mount_widgets([
                descriptor(state(0, "", WidgetValue::None), "View", None),
                descriptor(state(1, "before", WidgetValue::None), "Text", None),
                descriptor(
                    state(2, "", WidgetValue::Number(0.0)),
                    "Dropdown",
                    Some(r#"{"options":["one","two"]}"#),
                ),
                descriptor(state(3, "", WidgetValue::Bool(false)), "Switch", Some("{}")),
            ])
            .unwrap();
        let node_storage = typed.nodes.as_ptr();
        let static_style = &typed.nodes[1].style as *const super::super::Style;
        let static_kind = typed.nodes[2].kind.as_ptr();
        let states = [
            state(0, "", WidgetValue::None),
            state(1, "after", WidgetValue::None),
            state(2, "", WidgetValue::Number(1.0)),
            state(3, "", WidgetValue::Bool(true)),
        ];
        typed.sync_widget_values(states).unwrap();
        let mut expected = empty();
        expected.sync(&json!({"widgets":[
            {"id":0,"parent":null,"kind":"View","text":"","style":"{}","clickable":true},
            {"id":1,"parent":0,"kind":"Text","text":"after","style":"{}","clickable":true},
            {"id":2,"parent":0,"kind":"Dropdown","text":"","style":"{}","clickable":true,"config":{"options":["one","two"]},"value":1},
            {"id":3,"parent":0,"kind":"Switch","text":"","style":"{}","clickable":true,"config":{},"value":true}
        ]})).unwrap();
        assert_eq!(typed.nodes, expected.nodes);
        assert_eq!(typed.nodes.as_ptr(), node_storage);
        assert_eq!(
            &typed.nodes[1].style as *const super::super::Style,
            static_style
        );
        assert_eq!(typed.nodes[2].kind.as_ptr(), static_kind);
        let text_storage = typed.nodes[1].text.as_ptr();
        typed.sync_widget_values(states).unwrap();
        assert_eq!(typed.nodes[1].text.as_ptr(), text_storage);
    }

    #[test]
    fn invalid_typed_updates_are_atomic_and_validate_sizes_ranges_and_native_values() {
        let mut renderer = empty();
        renderer
            .mount_widgets([
                descriptor(state(0, "", WidgetValue::None), "View", None),
                descriptor(
                    state(1, "", WidgetValue::Number(0.0)),
                    "Dropdown",
                    Some(r#"{"options":["one","two"]}"#),
                ),
            ])
            .unwrap();
        let before = renderer.nodes.clone();
        for value in [
            WidgetValue::Number(2.0),
            WidgetValue::Number(f64::NAN),
            WidgetValue::Bool(true),
            WidgetValue::Text("bad"),
        ] {
            assert!(
                renderer
                    .sync_widget_values([
                        state(0, "must not apply", WidgetValue::None),
                        state(1, "", value)
                    ])
                    .is_err()
            );
            assert_eq!(renderer.nodes, before);
        }
        assert!(
            renderer
                .sync_widget_values([state(0, "", WidgetValue::None)])
                .is_err()
        );
        assert!(
            renderer
                .sync_widget_values([
                    state(0, "", WidgetValue::None),
                    state(99, "", WidgetValue::Number(0.0))
                ])
                .is_err()
        );
        assert_eq!(renderer.nodes, before);
        renderer.clear();
        assert!(
            renderer
                .sync_widget_values([state(0, "", WidgetValue::None)])
                .is_err(),
            "stale updates after clear"
        );
    }

    #[test]
    fn unchanged_async_updates_reuse_layout_and_preserve_input_until_values_change() {
        let mut renderer = empty();
        renderer
            .mount_widgets([
                descriptor(state(0, "", WidgetValue::None), "View", None),
                descriptor(state(1, "before", WidgetValue::None), "Text", None),
                WidgetDescriptor {
                    style: r#"{"width":60,"height":30}"#,
                    ..descriptor(state(2, "Tap", WidgetValue::None), "Button", None)
                },
            ])
            .unwrap();
        renderer.update(160, 100, true).unwrap();
        let point = renderer.hit_rect(2).unwrap().center();
        let rectangles = renderer.rects.clone();
        let states = [
            state(0, "", WidgetValue::None),
            state(1, "before", WidgetValue::None),
            state(2, "Tap", WidgetValue::None),
        ];
        for _ in 0..100 {
            renderer.sync_widget_values(states).unwrap();
            assert_eq!(
                renderer.rects, rectangles,
                "an unrelated async completion must preserve valid geometry"
            );
            renderer.update(160, 100, true).unwrap();
            assert_eq!(renderer.hit_test(point.x, point.y), Some(2));
        }
        assert_eq!(renderer.layout_passes, 1);
        assert_eq!(
            renderer.pointer_down(point.x, point.y),
            Some(crate::InputEvent::Click(2))
        );
        renderer.pointer_up(point.x, point.y);
        let mut changed = states;
        changed[1].text = "different text";
        renderer.sync_widget_values(changed).unwrap();
        renderer.update(160, 100, true).unwrap();
        assert_eq!(renderer.layout_passes, 2);
        changed[2].enabled = false;
        renderer.sync_widget_values(changed).unwrap();
        renderer.update(160, 100, true).unwrap();
        assert_eq!(renderer.layout_passes, 3);
        assert_eq!(renderer.hit_test(point.x, point.y), None);
        // Native observations still require a controlled-value reapply even
        // when the application leaves its logical value unchanged.
        renderer.observed_controls.borrow_mut().insert(2);
        renderer.sync_widget_values(changed).unwrap();
        renderer.update(160, 100, true).unwrap();
        assert_eq!(renderer.layout_passes, 4);
    }

    #[test]
    fn viewport_changes_failures_and_empty_viewports_invalidate_reused_layout() {
        use crate::{Point, Rect};
        let mut renderer = empty();
        renderer
            .mount_widgets([
                descriptor(state(0, "", WidgetValue::None), "View", None),
                descriptor(state(1, "Tap", WidgetValue::None), "Button", None),
            ])
            .unwrap();
        renderer.update(160, 100, true).unwrap();
        renderer.update(160, 100, true).unwrap();
        assert_eq!(renderer.layout_passes, 1);
        renderer.update(160, 100, false).unwrap();
        assert!(!renderer.input_enabled);
        assert_eq!(renderer.layout_passes, 2);
        renderer.update(160, 100, true).unwrap();
        assert_eq!(renderer.layout_passes, 3);
        let clip = Rect::from_min_size(Point::ZERO, Point::new(320.0, 200.0));
        renderer
            .update_viewport_transformed(
                [320.0, 200.0],
                160,
                100,
                true,
                clip,
                Point::new(10.0, 20.0),
                1.5,
            )
            .unwrap();
        assert_eq!(renderer.layout_passes, 4);
        let point = renderer.hit_rect(1).unwrap().center();
        renderer
            .update_viewport_transformed(
                [320.0, 200.0],
                160,
                100,
                true,
                clip,
                Point::new(10.0, 20.0),
                1.5,
            )
            .unwrap();
        assert_eq!(renderer.layout_passes, 4);
        assert_eq!(renderer.hit_test(point.x, point.y), Some(1));
        assert!(renderer.update(0, 100, true).is_err());
        assert!(!renderer.input_enabled);
        renderer
            .update_viewport_transformed(
                [320.0, 200.0],
                160,
                100,
                true,
                clip,
                Point::new(10.0, 20.0),
                1.5,
            )
            .unwrap();
        assert_eq!(renderer.layout_passes, 5);
        renderer
            .update_viewport_transformed([0.0, 200.0], 160, 100, true, clip, Point::ZERO, 1.0)
            .unwrap();
        assert!(!renderer.input_enabled);
        renderer
            .update_viewport_transformed(
                [320.0, 200.0],
                160,
                100,
                true,
                clip,
                Point::new(10.0, 20.0),
                1.5,
            )
            .unwrap();
        assert_eq!(renderer.layout_passes, 6);
        renderer.update(200, 100, true).unwrap();
        assert_eq!(renderer.layout_passes, 7);
    }

    #[test]
    fn canvas_batches_are_applied_and_presented_without_repeating_layout() {
        use crate::canvas::{Command, View};
        let mut renderer = empty();
        renderer
            .mount_widgets([
                WidgetDescriptor {
                    style: r##"{"width":16,"height":16,"backgroundColor":"#000000"}"##,
                    ..descriptor(state(0, "", WidgetValue::None), "View", None)
                },
                WidgetDescriptor {
                    style: r#"{"width":16,"height":16}"#,
                    ..descriptor(
                        state(1, "", WidgetValue::None),
                        "Canvas",
                        Some(r#"{"mode":"2d","width":16,"height":16,"capacity":32}"#),
                    )
                },
            ])
            .unwrap();
        renderer.update(16, 16, true).unwrap();
        renderer
            .present(|_| panic!("no assets"), |_, _| Ok(()))
            .unwrap();
        let commands = [
            Command {
                opcode: 19,
                flags: 0,
                args: [1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                color: 0xff0000,
            },
            Command {
                opcode: 11,
                flags: 0,
                args: [0.0, 0.0, 16.0, 16.0, 0.0, 0.0, 0.0, 0.0],
                color: 0,
            },
        ];
        let states = [
            state(0, "", WidgetValue::None),
            state(
                1,
                "",
                WidgetValue::Canvas(View {
                    first_sequence: 1,
                    commands: &commands,
                }),
            ),
        ];
        renderer.sync_widget_values(states).unwrap();
        renderer.update(16, 16, true).unwrap();
        assert_eq!(renderer.layout_passes, 1);
        assert_eq!(renderer.canvas_sequence(1), 2);
        let mut pixels = Vec::new();
        renderer
            .present(
                |_| panic!("no assets"),
                |_, bytes| {
                    pixels.extend_from_slice(bytes);
                    Ok(())
                },
            )
            .unwrap();
        assert!(
            pixels
                .chunks_exact(4)
                .any(|p| u32::from_ne_bytes(p.try_into().unwrap()) == 0xffff0000)
        );
        renderer.sync_widget_values(states).unwrap();
        renderer.update(16, 16, true).unwrap();
        assert_eq!(
            renderer.canvas_sequence(1),
            2,
            "replaying an acknowledged batch must remain harmless"
        );
        assert_eq!(renderer.layout_passes, 1);
        let mut flushes = 0;
        renderer
            .present(
                |_| panic!("no assets"),
                |_, _| {
                    flushes += 1;
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(
            flushes, 0,
            "an already applied batch must not invalidate the display again"
        );
    }

    #[test]
    fn native_video_invalidation_survives_unchanged_typed_updates() {
        let mut renderer = empty();
        renderer.set_pixel_format(crate::PixelFormat::Rgb565);
        renderer
            .mount_widgets([
                WidgetDescriptor {
                    style: r#"{"width":32,"height":16}"#,
                    ..descriptor(state(0, "", WidgetValue::None), "View", None)
                },
                WidgetDescriptor {
                    style: r#"{"width":32,"height":16}"#,
                    ..descriptor(
                        state(1, "", WidgetValue::None),
                        "Video",
                        Some(r#"{"width":32,"height":16}"#),
                    )
                },
            ])
            .unwrap();
        renderer.update(32, 16, true).unwrap();
        let states = [
            state(0, "", WidgetValue::None),
            state(1, "", WidgetValue::None),
        ];
        for color in [0xf800u16, 0x001fu16] {
            // Vec owns stable immutable bytes for the complete native borrow.
            unsafe {
                renderer
                    .set_video_frame(1, 32, 16, Box::new(color.to_le_bytes().repeat(32 * 16)))
                    .unwrap();
            }
            for _ in 0..10 {
                renderer.sync_widget_values(states).unwrap();
                renderer.update(32, 16, true).unwrap();
            }
            let mut pixels = Vec::new();
            renderer
                .present(
                    |_| panic!("no assets"),
                    |_, bytes| {
                        pixels.extend_from_slice(bytes);
                        Ok(())
                    },
                )
                .unwrap();
            assert!(
                pixels
                    .chunks_exact(2)
                    .any(|p| u16::from_le_bytes([p[0], p[1]]) == color)
            );
        }
        assert_eq!(renderer.layout_passes, 1);
    }

    #[test]
    fn unchanged_typed_updates_keep_native_keyboard_focus() {
        let mut renderer = empty();
        renderer.mount_widgets([
            descriptor(state(0,"",WidgetValue::None),"View",None),
            WidgetDescriptor { style:r#"{"width":240,"height":40}"#,
                ..descriptor(state(1,"",WidgetValue::Text("")),"TextInput",Some(r#"{"placeholder":"Name","maxLength":16,"password":false,"keyboard":true}"#)) },
        ]).unwrap();
        renderer.update(320, 240, true).unwrap();
        let point = renderer.native_rect(1).unwrap().center();
        renderer.pointer_down(point.x, point.y);
        renderer.pointer_up(point.x, point.y);
        let keyboard = renderer
            .keyboard_rect()
            .expect("touch focus must show the keyboard");
        let states = [
            state(0, "", WidgetValue::None),
            state(1, "", WidgetValue::Text("")),
        ];
        for _ in 0..50 {
            renderer.sync_widget_values(states).unwrap();
            renderer.update(320, 240, true).unwrap();
            renderer.prepare().unwrap();
            assert_eq!(renderer.keyboard_rect(), Some(keyboard));
        }
        assert_eq!(renderer.layout_passes, 1);
    }

    #[test]
    fn typed_assets_retain_lazy_size_and_storage_limits() {
        let asset = AssetDescriptor {
            id: 0,
            width: 1024,
            height: 1024,
            format: crate::ImageFormat::Rgba8,
            byte_length: 4 * 1024 * 1024,
            external: false,
        };
        assert!(Renderer::with_asset_descriptors([asset], DEFAULT_CACHE_BYTES).is_ok());
        assert!(
            Renderer::with_asset_descriptors(
                [asset, AssetDescriptor { id: 1, ..asset }],
                DEFAULT_CACHE_BYTES
            )
            .is_err()
        );
        assert!(
            Renderer::with_asset_descriptors(
                [AssetDescriptor {
                    width: 1025,
                    ..asset
                }],
                DEFAULT_CACHE_BYTES
            )
            .is_err()
        );
        assert!(
            Renderer::with_asset_descriptors(
                [AssetDescriptor {
                    byte_length: 1,
                    ..asset
                }],
                DEFAULT_CACHE_BYTES
            )
            .is_err()
        );
        assert!(
            Renderer::with_asset_descriptors(
                [AssetDescriptor { id: 1, ..asset }],
                DEFAULT_CACHE_BYTES
            )
            .is_err()
        );
    }
}
