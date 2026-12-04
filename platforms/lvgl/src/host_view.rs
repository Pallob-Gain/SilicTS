// SilicTS typed owner-thread renderer bridge. Project license not yet selected.
//! Static scene metadata is validated once at mount. Subsequent updates carry
//! only borrowed dynamic values; they never encode or parse a JSON snapshot.
use super::{controls, Asset, Renderer, DEFAULT_CACHE_BYTES, MAX_CACHE_BYTES, MAX_WIDGETS};
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug)]
pub struct AssetDescriptor {
    pub id: usize,
    pub width: usize,
    pub height: usize,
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
}

impl WidgetValue<'_> {
    fn matches(self, value: &Value) -> bool {
        match self {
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
                if rows.len() > 8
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
            let length = record.width * record.height * 4;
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
            let control = if state.value.matches(&node.control_value) {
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
        // Reuse retained buffers; layout recalculates geometry during update().
        self.rects.fill(None);
        self.hit_rects.fill(None);
        self.input_rects.fill(None);
        self.clips.fill(super::Rect::NOTHING);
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
            assert!(renderer
                .sync_widget_values([
                    state(0, "must not apply", WidgetValue::None),
                    state(1, "", value)
                ])
                .is_err());
            assert_eq!(renderer.nodes, before);
        }
        assert!(renderer
            .sync_widget_values([state(0, "", WidgetValue::None)])
            .is_err());
        assert!(renderer
            .sync_widget_values([
                state(0, "", WidgetValue::None),
                state(99, "", WidgetValue::Number(0.0))
            ])
            .is_err());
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
    fn typed_assets_retain_lazy_size_and_storage_limits() {
        let asset = AssetDescriptor {
            id: 0,
            width: 1024,
            height: 1024,
            byte_length: 4 * 1024 * 1024,
            external: false,
        };
        assert!(Renderer::with_asset_descriptors([asset], DEFAULT_CACHE_BYTES).is_ok());
        assert!(Renderer::with_asset_descriptors(
            [asset, AssetDescriptor { id: 1, ..asset }],
            DEFAULT_CACHE_BYTES
        )
        .is_err());
        assert!(Renderer::with_asset_descriptors(
            [AssetDescriptor {
                width: 1025,
                ..asset
            }],
            DEFAULT_CACHE_BYTES
        )
        .is_err());
        assert!(Renderer::with_asset_descriptors(
            [AssetDescriptor {
                byte_length: 1,
                ..asset
            }],
            DEFAULT_CACHE_BYTES
        )
        .is_err());
        assert!(Renderer::with_asset_descriptors(
            [AssetDescriptor { id: 1, ..asset }],
            DEFAULT_CACHE_BYTES
        )
        .is_err());
    }
}
