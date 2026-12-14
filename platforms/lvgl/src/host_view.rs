// SilicTS typed owner-thread renderer bridge. Project license not yet selected.
//! Static scene metadata arrives as compiled UVM37 style/configuration records
//! and is decoded once at mount. Updates carry only borrowed typed values; this
//! path never builds, encodes or parses JSON.
use super::records::{ControlConfig, ControlValue, StyleProps};
use super::{
    Asset, DEFAULT_CACHE_BYTES, Inherited, MAX_CACHE_BYTES, MAX_WIDGETS, NodeInput, Renderer,
    Resolved, controls, resolve_style,
};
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
    fn matches(self, value: &ControlValue) -> bool {
        match (self, value) {
            (Self::None, ControlValue::Null) => true,
            (Self::Bool(v), ControlValue::Bool(old)) => v == *old,
            (Self::Number(v), ControlValue::Number(old)) => v.is_finite() && v == *old,
            (Self::Text(v), ControlValue::Text(old)) => v == old,
            (Self::Chart(rows), ControlValue::Rows(old)) => {
                rows.len() == old.len()
                    && rows.iter().zip(old).all(|(row, old)| {
                        row.len() == old.len()
                            && row.iter().zip(old).all(|(v, old)| v.is_finite() && v == old)
                    })
            }
            _ => false,
        }
    }

    /// Owned retained value. Canvas batches are handled by the caller.
    fn typed(self) -> Result<ControlValue, String> {
        Ok(match self {
            Self::Canvas(_) => return Err("Canvas commands require a 2D Canvas".into()),
            Self::None => ControlValue::Null,
            Self::Bool(value) => ControlValue::Bool(value),
            Self::Number(value) if value.is_finite() => ControlValue::Number(value),
            Self::Number(_) => return Err("Widget value must be finite".into()),
            Self::Text(value) if value.len() <= 65536 => ControlValue::Text(value.to_owned()),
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
                ControlValue::Rows(rows.to_vec())
            }
        })
    }
}

#[derive(Clone, Copy, Debug)]
pub struct WidgetState<'a> {
    pub id: usize,
    pub text: &'a str,
    /// Compiled UVM37 style record (docs/spec/package-v37.md), including any
    /// values written by reactive style bindings.
    pub style: &'a [u8],
    /// Changes whenever reactive style bindings rewrite `style`; updates
    /// re-decode the record only when it differs from the mounted revision.
    pub style_revision: u32,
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
    /// Compiled UVM37 native-control configuration record.
    pub config: Option<&'a [u8]>,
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

    /// Mount a typed immutable scene. Compiled style/configuration records are
    /// decoded only here, never on updates. Install validated font owners before
    /// mounting any packaged font references.
    pub fn mount_widgets<'a>(
        &mut self,
        widgets: impl IntoIterator<Item = WidgetDescriptor<'a>>,
    ) -> Result<(), String> {
        let mut nodes = Vec::new();
        for widget in widgets {
            if nodes.len() >= MAX_WIDGETS {
                return Err("Too many renderer widgets".into());
            }
            let state = widget.state;
            let native = controls::kind(widget.kind).is_some();
            let config = widget
                .config
                .map(|record| {
                    if record.len() > 8192 {
                        return Err("Native widget configuration exceeds 8192 bytes".to_string());
                    }
                    ControlConfig::decode(widget.kind, record)
                })
                .transpose()?;
            let (value, canvas) = if native || matches!(widget.kind, "Progress" | "Slider") {
                match state.value {
                    WidgetValue::Canvas(view) => (Some(ControlValue::Null), Some(view.owned()?)),
                    value => (Some(value.typed()?), None),
                }
            } else if matches!(state.value, WidgetValue::None) {
                (None, None)
            } else {
                return Err("Only native controls, Progress and Slider have values".into());
            };
            let input = NodeInput {
                id: state.id,
                parent: widget.parent,
                kind: widget.kind,
                text: state.text,
                style: StyleProps::decode(state.style)?,
                style_revision: state.style_revision,
                visible: state.visible,
                enabled: Some(state.enabled),
                clickable: Some(state.clickable),
                config,
                value,
                canvas,
                variant: widget.variant,
                font_family: widget.font_family,
                asset: widget.asset,
                fit: widget.fit,
            };
            self.push_node(&mut nodes, input)?;
        }
        self.install_nodes(nodes)
    }

    /// Update a mounted scene without re-decoding its static configuration.
    /// Styles are re-decoded only for widgets whose style revision changed;
    /// their descendants re-resolve inherited colors, font size and weight.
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
            control: Option<ControlValue>,
            canvas: Option<super::canvas::Batch>,
            restyle: Option<(u32, Resolved)>,
            /// New inherited values for descendants when they changed.
            inherit: Option<Inherited>,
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
            let parent_inherit = node.parent.and_then(|parent| updates[parent].inherit);
            let (restyle, inherit) =
                if state.style_revision != node.style_revision || parent_inherit.is_some() {
                    let props = StyleProps::decode(state.style)?;
                    let parent = parent_inherit
                        .or_else(|| node.parent.map(|parent| self.nodes[parent].inherited()));
                    let resolved = resolve_style(&node.kind, &props, parent)?;
                    let inherited = resolved.inherited();
                    let inherit = (inherited != node.inherited()).then_some(inherited);
                    (Some((state.style_revision, resolved)), inherit)
                } else {
                    (None, None)
                };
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
                if node.kind != "Canvas" || !node.config.context {
                    return Err("Canvas commands require a 2D Canvas".into());
                }
                Some(batch.owned()?)
            } else {
                None
            };
            let control = if canvas.is_some() || state.value.matches(&node.control_value) {
                None
            } else {
                let value = state.value.typed()?;
                if controls::kind(&node.kind).is_some() {
                    controls::validate(&node.kind, &node.config, &value)?;
                } else if !matches!(node.kind.as_str(), "Progress" | "Slider")
                    && value != ControlValue::Null
                {
                    return Err("Only native controls, Progress and Slider have values".into());
                }
                if node.kind == "TabView"
                    && value
                        .index()
                        .is_none_or(|value| value >= node.children.len())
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
                restyle,
                inherit,
            });
        }
        if updates.len() != self.nodes.len() {
            return Err("Widget update count differs from mounted scene".into());
        }
        for update in updates {
            let node = &mut self.nodes[update.id];
            let restyled = update.restyle.is_some_and(|(revision, resolved)| {
                node.style_revision = revision;
                node.apply(resolved)
            });
            let changed = restyled
                || node.text != update.text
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
    use crate::records::fixtures::{config as record, style};
    #[cfg(feature = "native-controls")]
    use serde_json::json;

    fn state<'a>(id: usize, text: &'a str, value: WidgetValue<'a>) -> WidgetState<'a> {
        WidgetState {
            id,
            text,
            style: &[0],
            style_revision: 0,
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
            config: config.map(|config| record(kind, config)),
            variant: None,
            font_family: None,
            asset: None,
            fit: None,
        }
    }
    fn with_style<'a>(json: &str, mut widget: WidgetDescriptor<'a>) -> WidgetDescriptor<'a> {
        widget.state.style = style(json);
        widget
    }
    fn empty() -> Renderer {
        Renderer::with_asset_descriptors([], DEFAULT_CACHE_BYTES).unwrap()
    }

    #[cfg(feature = "native-controls")]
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

    #[cfg(feature = "native-controls")]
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
    fn style_revisions_restyle_the_node_and_inheriting_descendants_only() {
        let mut renderer = empty();
        let (white, red, green) = (
            style(r##"{"color":"#ffffff"}"##),
            style(r##"{"color":"#ff0000","fontSize":20}"##),
            style(r##"{"color":"#00ff00"}"##),
        );
        let scene = |root: &'static [u8], revision| {
            [
                WidgetState {
                    style: root,
                    style_revision: revision,
                    ..state(0, "", WidgetValue::None)
                },
                state(1, "inherits", WidgetValue::None),
                WidgetState {
                    style: green,
                    ..state(2, "own color", WidgetValue::None)
                },
            ]
        };
        renderer
            .mount_widgets(scene(white, 0).map(|state| WidgetDescriptor {
                state,
                ..descriptor(state, if state.id == 0 { "View" } else { "Text" }, None)
            }))
            .unwrap();
        renderer.update(160, 100, true).unwrap();
        // An unchanged revision is not re-decoded, even if the bytes differ.
        renderer.sync_widget_values(scene(red, 0)).unwrap();
        assert_eq!(renderer.dirty_nodes, [false; 3]);
        renderer.sync_widget_values(scene(red, 7)).unwrap();
        assert_eq!(renderer.dirty_nodes, [true, true, true]);
        let rgb = crate::Color::rgb;
        assert_eq!(renderer.nodes[0].color, rgb(255, 0, 0));
        assert_eq!(renderer.nodes[1].color, rgb(255, 0, 0));
        assert_eq!(renderer.nodes[1].font_size, 20.0);
        // The explicit child color is kept; only the inherited font size changed.
        assert_eq!(renderer.nodes[2].color, rgb(0, 255, 0));
        assert_eq!(renderer.nodes[2].font_size, 20.0);
        renderer.update(160, 100, true).unwrap();
        renderer.sync_widget_values(scene(red, 7)).unwrap();
        assert_eq!(renderer.dirty_nodes, [false; 3]);
        // Kind rules apply to reactive records before anything is mutated.
        let invalid = style(r#"{"borderWidth":2}"#);
        let mut states = scene(red, 7);
        states[1] = WidgetState {
            style: invalid,
            style_revision: 8,
            ..states[1]
        };
        assert!(renderer.sync_widget_values(states).is_err());
        assert_eq!(renderer.nodes[1].style_revision, 0);
    }

    #[test]
    fn unchanged_async_updates_reuse_layout_and_preserve_input_until_values_change() {
        let mut renderer = empty();
        renderer
            .mount_widgets([
                descriptor(state(0, "", WidgetValue::None), "View", None),
                descriptor(state(1, "before", WidgetValue::None), "Text", None),
                with_style(r#"{"width":60,"height":30}"#, descriptor(state(2, "Tap", WidgetValue::None), "Button", None)),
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

    #[cfg(feature = "native-controls")]
    #[test]
    fn canvas_batches_are_applied_and_presented_without_repeating_layout() {
        use crate::canvas::{Command, View};
        let mut renderer = empty();
        renderer
            .mount_widgets([
                with_style(r##"{"width":16,"height":16,"backgroundColor":"#000000"}"##, descriptor(state(0, "", WidgetValue::None), "View", None)),
                with_style(r#"{"width":16,"height":16}"#, descriptor(
                        state(1, "", WidgetValue::None),
                        "Canvas",
                        Some(r#"{"mode":"2d","width":16,"height":16,"capacity":32}"#),
                    )),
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

    #[cfg(feature = "native-controls")]
    #[test]
    fn native_video_invalidation_survives_unchanged_typed_updates() {
        let mut renderer = empty();
        renderer.set_pixel_format(crate::PixelFormat::Rgb565);
        renderer
            .mount_widgets([
                with_style(r#"{"width":32,"height":16}"#, descriptor(state(0, "", WidgetValue::None), "View", None)),
                with_style(r#"{"width":32,"height":16}"#, descriptor(
                        state(1, "", WidgetValue::None),
                        "Video",
                        Some(r#"{"width":32,"height":16}"#),
                    )),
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

    #[cfg(feature = "native-controls")]
    #[test]
    fn unchanged_typed_updates_keep_native_keyboard_focus() {
        let mut renderer = empty();
        renderer.mount_widgets([
            descriptor(state(0,"",WidgetValue::None),"View",None),
            with_style(r#"{"width":240,"height":40}"#, descriptor(state(1,"",WidgetValue::Text("")),"TextInput",Some(r#"{"placeholder":"Name","maxLength":16,"password":false,"keyboard":true}"#))),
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
