// SilicTS typed widget style/configuration/value records for the renderer.
// Project license not yet selected.
//! Firmware hands the renderer compiled UVM37 style and configuration records
//! (docs/spec/package-v37.md) that the runtime validated at load. They are
//! decoded once at mount into the typed fields below; updates carry typed
//! values. JSON adapters exist only for the desktop snapshot path.
use super::{Alignment, Color};

const NUMERIC_F64: u8 = 0x80;
const STYLE_NAMES: [&str; 16] = [
    "width",
    "height",
    "flex",
    "padding",
    "gap",
    "fontSize",
    "borderRadius",
    "borderWidth",
    "color",
    "backgroundColor",
    "borderColor",
    "flexDirection",
    "alignItems",
    "justifyContent",
    "fontWeight",
    "textAlign",
];
const STYLE_ENUMS: [&[&str]; 5] = [
    &["column", "row"],
    &["flex-start", "center", "flex-end", "stretch"],
    &["flex-start", "center", "flex-end"],
    &["normal", "bold"],
    &["left", "center", "right"],
];

/// Static style properties; `None` keeps inherited/default behavior.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct StyleProps {
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub flex: Option<f64>,
    pub padding: Option<f64>,
    pub gap: Option<f64>,
    pub font_size: Option<f64>,
    pub border_radius: Option<f64>,
    pub border_width: Option<f64>,
    pub color: Option<Color>,
    pub background: Option<Color>,
    pub border: Option<Color>,
    pub row: Option<bool>,
    pub align_items: Option<Alignment>,
    pub justify_content: Option<Alignment>,
    pub bold: Option<bool>,
    /// 0 center, 1 left, 2 right (native order).
    pub text_align: Option<u8>,
}

fn alignment(choice: u8) -> Alignment {
    match choice {
        1 => Alignment::Center,
        2 => Alignment::End,
        3 => Alignment::Stretch,
        _ => Alignment::Start,
    }
}

impl StyleProps {
    /// Decode one bounded record. Malformed records are rejected, not trusted.
    pub(crate) fn decode(record: &[u8]) -> Result<Self, String> {
        let (&count, mut rest) = record.split_first().ok_or("Empty widget style record")?;
        if count > 16 || record.len() > 145 {
            return Err("Widget style record is too long".into());
        }
        let mut style = Self::default();
        let mut previous = 0u8;
        for _ in 0..count {
            let (&tag, tail) = rest.split_first().ok_or("Truncated widget style record")?;
            let id = tag & !NUMERIC_F64;
            let size = match id {
                1..=8 if tag & NUMERIC_F64 != 0 => 8,
                1..=8 => 2,
                9..=11 if tag & NUMERIC_F64 == 0 => 4,
                12..=16 if tag & NUMERIC_F64 == 0 => 1,
                _ => return Err("Unsupported widget style property".into()),
            };
            if id <= previous || tail.len() < size {
                return Err("Invalid widget style record".into());
            }
            previous = id;
            let (payload, tail) = tail.split_at(size);
            rest = tail;
            match id {
                1..=8 => {
                    let n = if size == 8 {
                        f64::from_le_bytes(payload.try_into().unwrap())
                    } else {
                        u16::from_le_bytes(payload.try_into().unwrap()) as f64
                    };
                    style.set_number(id, n)?;
                }
                9..=11 => {
                    let color = Color::rgba(payload[0], payload[1], payload[2], payload[3]);
                    *match id {
                        9 => &mut style.color,
                        10 => &mut style.background,
                        _ => &mut style.border,
                    } = Some(color);
                }
                _ => style.set_choice(id, payload[0])?,
            }
        }
        if !rest.is_empty() {
            return Err("Trailing widget style bytes".into());
        }
        Ok(style)
    }

    fn set_number(&mut self, id: u8, n: f64) -> Result<(), String> {
        let maximum = match id {
            6 => 256.0,
            7 => 128.0,
            8 => 16.0,
            _ => 4096.0,
        };
        if !n.is_finite() || !(0.0..=maximum).contains(&n) || (id >= 7 && n.fract() != 0.0) {
            return Err(format!("Invalid widget style {}", STYLE_NAMES[id as usize - 1]));
        }
        *match id {
            1 => &mut self.width,
            2 => &mut self.height,
            3 => &mut self.flex,
            4 => &mut self.padding,
            5 => &mut self.gap,
            6 => &mut self.font_size,
            7 => &mut self.border_radius,
            _ => &mut self.border_width,
        } = Some(n);
        Ok(())
    }

    fn set_choice(&mut self, id: u8, choice: u8) -> Result<(), String> {
        if choice as usize >= STYLE_ENUMS[id as usize - 12].len() {
            return Err(format!("Invalid widget style {}", STYLE_NAMES[id as usize - 1]));
        }
        match id {
            12 => self.row = Some(choice == 1),
            13 => self.align_items = Some(alignment(choice)),
            14 => self.justify_content = Some(alignment(choice)),
            15 => self.bold = Some(choice == 1),
            _ => self.text_align = Some([1, 0, 2][choice as usize]),
        }
        Ok(())
    }

    pub(crate) fn has_container_keys(&self) -> bool {
        self.gap.is_some()
            || self.row.is_some()
            || self.align_items.is_some()
            || self.justify_content.is_some()
    }
    pub(crate) fn has_border_keys(&self) -> bool {
        self.border_radius.is_some() || self.border_width.is_some() || self.border.is_some()
    }
    /// Image/Progress/Slider accept only size, background and (bars) color.
    pub(crate) fn leaf_only(&self, color: bool) -> bool {
        let mut rest = self.clone();
        rest.width = None;
        rest.height = None;
        rest.background = None;
        if color {
            rest.color = None;
        }
        rest == Self::default()
    }
}

/// Typed static native-control configuration, decoded once at mount.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ControlConfig {
    pub placeholder: String,
    /// Checkbox/Gauge label or Tab title.
    pub label: String,
    /// Dropdown options joined by newlines, as LVGL expects.
    pub options: String,
    pub option_count: usize,
    pub max_length: u32,
    pub password: bool,
    pub keyboard: bool,
    /// Chart/Gauge value range, or Calendar years.
    pub minimum: f64,
    pub maximum: f64,
    pub bar: bool,
    pub direction: u8,
    pub colors: Vec<Color>,
    pub capacity: u32,
    pub context: bool,
    pub width: u32,
    pub height: u32,
}

impl Default for ControlConfig {
    fn default() -> Self {
        Self {
            placeholder: String::new(),
            label: String::new(),
            options: String::new(),
            option_count: 0,
            max_length: 256,
            password: false,
            keyboard: true,
            minimum: 0.0,
            maximum: 100.0,
            bar: false,
            direction: 0,
            colors: Vec::new(),
            capacity: 32,
            context: false,
            width: 0,
            height: 0,
        }
    }
}

#[cfg(feature = "native-controls")]
struct Cursor<'a>(&'a [u8]);
#[cfg(feature = "native-controls")]
impl<'a> Cursor<'a> {
    fn take(&mut self, count: usize) -> Result<&'a [u8], String> {
        if self.0.len() < count {
            return Err("Truncated native widget configuration".into());
        }
        let (head, tail) = self.0.split_at(count);
        self.0 = tail;
        Ok(head)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    fn f64(&mut self) -> Result<f64, String> {
        let n = f64::from_le_bytes(self.take(8)?.try_into().unwrap());
        n.is_finite()
            .then_some(n)
            .ok_or_else(|| "Native widget numbers must be finite".into())
    }
    fn text(&mut self, max: usize) -> Result<&'a str, String> {
        let length = self.u16()? as usize;
        if length > max {
            return Err("Invalid native widget text".into());
        }
        std::str::from_utf8(self.take(length)?)
            .ok()
            .filter(|s| !s.contains('\0'))
            .ok_or_else(|| "Invalid native widget text".into())
    }
}

impl ControlConfig {
    /// Firmware without native controls rejects every configuration record.
    #[cfg(not(feature = "native-controls"))]
    #[inline(always)]
    pub(crate) fn decode(_kind: &str, _record: &[u8]) -> Result<Self, String> {
        Err("Native controls are not linked in this firmware".into())
    }

    /// Decode one compiled configuration record for a native control kind.
    /// Never inlined, so firmware verification can see whether it is linked.
    #[cfg(feature = "native-controls")]
    #[inline(never)]
    pub(crate) fn decode(kind: &str, record: &[u8]) -> Result<Self, String> {
        let mut input = Cursor(record);
        let mut config = Self::default();
        match kind {
            "TextInput" => {
                config.placeholder = input.text(1024)?.to_owned();
                config.max_length = input.u16()? as u32;
                let flags = input.u8()?;
                if flags & !3 != 0 {
                    return Err("Invalid TextInput flags".into());
                }
                config.password = flags & 1 != 0;
                config.keyboard = flags & 2 != 0;
            }
            "Switch" | "TabView" => {}
            "Checkbox" => config.label = input.text(1024)?.to_owned(),
            "Dropdown" => {
                let count = input.u8()? as usize;
                let mut options = Vec::with_capacity(count);
                for _ in 0..count {
                    options.push(input.text(256)?);
                }
                config.option_count = count;
                config.options = options.join("\n");
            }
            "Calendar" => {
                config.minimum = input.u16()? as f64;
                config.maximum = input.u16()? as f64;
            }
            "Chart" => {
                config.bar = match input.u8()? {
                    0 => false,
                    1 => true,
                    _ => return Err("Invalid Chart variant".into()),
                };
                config.minimum = input.f64()?;
                config.maximum = input.f64()?;
                for _ in 0..input.u8()? {
                    input.text(128)?;
                    let rgb = input.take(3)?;
                    config.colors.push(Color::rgb(rgb[0], rgb[1], rgb[2]));
                    let points = input.u16()? as usize;
                    input.take(points * 8)?;
                }
            }
            "Gauge" => {
                config.minimum = input.f64()?;
                config.maximum = input.f64()?;
                config.label = input.text(256)?.to_owned();
            }
            "ScrollView" => config.direction = input.u8()?,
            "Tab" => config.label = input.text(128)?.to_owned(),
            "Canvas" => {
                config.context = match input.u8()? {
                    0 => false,
                    1 => true,
                    _ => return Err("Invalid Canvas mode".into()),
                };
                config.capacity = input.u16()? as u32;
                if config.context {
                    config.width = input.u16()? as u32;
                    config.height = input.u16()? as u32;
                }
            }
            "Video" => {
                config.width = input.u16()? as u32;
                config.height = input.u16()? as u32;
            }
            _ => return Err("Configuration targets a non-native widget".into()),
        }
        if !input.0.is_empty() {
            return Err("Trailing native widget configuration bytes".into());
        }
        config.check(kind)?;
        Ok(config)
    }

    /// Kind-specific bounds shared by the record and JSON decoders.
    #[cfg(any(test, feature = "native-controls"))]
    fn check(&self, kind: &str) -> Result<(), String> {
        let valid = match kind {
            "TextInput" => (1..=1024).contains(&self.max_length),
            "Dropdown" => {
                (1..=32).contains(&self.option_count)
                    && self.options.split('\n').all(|s| !s.is_empty() && !s.contains('\r'))
            }
            "Calendar" => {
                (1900.0..=2100.0).contains(&self.minimum)
                    && (self.minimum..=2100.0).contains(&self.maximum)
            }
            "Chart" => (1..=8).contains(&self.colors.len()),
            "ScrollView" => self.direction <= 2,
            "Canvas" if self.context => {
                (1..=1024).contains(&self.capacity)
                    && (1..=1024).contains(&self.width)
                    && (1..=1024).contains(&self.height)
            }
            "Canvas" => (1..=64).contains(&self.capacity),
            "Video" => {
                (1..=640).contains(&self.width)
                    && (1..=480).contains(&self.height)
                    && self.width * self.height <= 153600
            }
            _ => true,
        };
        if !valid {
            return Err(format!("Invalid {kind} configuration"));
        }
        if matches!(kind, "Chart" | "Gauge")
            && (self.minimum >= self.maximum
                || self.minimum.abs() > 1_000_000_000.0
                || self.maximum.abs() > 1_000_000_000.0)
        {
            return Err("Invalid native widget range".into());
        }
        Ok(())
    }
}

/// Typed retained control value (never a JSON tree on firmware).
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ControlValue {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    Rows(Vec<Vec<f64>>),
}

impl ControlValue {
    #[cfg(feature = "native-controls")]
    pub(crate) fn text(&self) -> &str {
        match self {
            Self::Text(text) => text,
            _ => "",
        }
    }
    pub(crate) fn number(&self) -> Option<f64> {
        match self {
            Self::Number(n) => Some(*n),
            _ => None,
        }
    }
    /// Non-negative integral number, as used by Dropdown/TabView selection.
    pub(crate) fn index(&self) -> Option<usize> {
        self.number()
            .filter(|n| n.fract() == 0.0 && (0.0..4_294_967_296.0).contains(n))
            .map(|n| n as usize)
    }
}

/// Build a compiled style record from named properties (tests, profiling and
/// hosts that construct scenes directly). Words name enum choices.
#[cfg(any(test, feature = "profiling"))]
pub fn encode_style(entries: &[(&str, StyleInput)]) -> Result<Vec<u8>, String> {
    let mut items = Vec::new();
    for (name, value) in entries {
        let index = STYLE_NAMES
            .iter()
            .position(|n| n == name)
            .ok_or_else(|| format!("Unsupported widget style {name}"))?;
        let id = index as u8 + 1;
        let mut item = Vec::new();
        match (id, value) {
            (1..=8, StyleInput::Number(n)) if n.fract() == 0.0 && (0.0..=65535.0).contains(n) => {
                item.push(id);
                item.extend_from_slice(&(*n as u16).to_le_bytes());
            }
            (1..=8, StyleInput::Number(n)) => {
                item.push(id | NUMERIC_F64);
                item.extend_from_slice(&n.to_le_bytes());
            }
            (9..=11, StyleInput::Color(rgba)) => {
                item.push(id);
                item.extend_from_slice(rgba);
            }
            (12..=16, StyleInput::Word(word)) => {
                let choice = STYLE_ENUMS[index - 11]
                    .iter()
                    .position(|w| w == word)
                    .ok_or_else(|| format!("Unsupported widget style {name}"))?;
                item.extend_from_slice(&[id, choice as u8]);
            }
            _ => return Err(format!("Invalid widget style {name}")),
        }
        items.push(item);
    }
    items.sort_by_key(|item| item[0] & !NUMERIC_F64);
    let mut record = vec![items.len() as u8];
    items.iter().for_each(|item| record.extend_from_slice(item));
    StyleProps::decode(&record)?;
    Ok(record)
}

#[cfg(any(test, feature = "profiling"))]
#[derive(Clone, Copy, Debug)]
pub enum StyleInput {
    Number(f64),
    Color([u8; 4]),
    Word(&'static str),
}

/// Desktop snapshot adapters: the simulator's JSON snapshot carries style JSON
/// text and configuration/value JSON. Firmware builds omit this feature.
#[cfg(test)]
pub(crate) mod json {
    use super::{ControlConfig, ControlValue, StyleProps};
    use crate::color;
    use serde_json::Value;

    pub(crate) fn style(text: &str) -> Result<StyleProps, String> {
        let value: Value =
            serde_json::from_str(text).map_err(|e| format!("Invalid widget style: {e}"))?;
        let entries = value.as_object().ok_or("Widget style must be an object")?;
        let mut style = StyleProps::default();
        for (key, value) in entries {
            let index = super::STYLE_NAMES
                .iter()
                .position(|name| name == key)
                .ok_or_else(|| format!("Unsupported widget style {key}"))?;
            let id = index as u8 + 1;
            match id {
                1..=8 => {
                    let n = value.as_f64().ok_or("Style dimension must be numeric")?;
                    if id == 6 && n > 256.0 {
                        return Err("Font size must be within 0..256".into());
                    }
                    if !n.is_finite() || !(0.0..=4096.0).contains(&n) {
                        return Err("Style dimension must be within 0..4096".into());
                    }
                    style
                        .set_number(id, n)
                        .map_err(|_| format!("Invalid {key}"))?;
                }
                9..=11 => {
                    let parsed = color(value.as_str().ok_or("Style color must be text")?)?;
                    *match id {
                        9 => &mut style.color,
                        10 => &mut style.background,
                        _ => &mut style.border,
                    } = Some(parsed);
                }
                _ => {
                    let choice = super::STYLE_ENUMS[index - 11]
                        .iter()
                        .position(|w| Some(*w) == value.as_str())
                        .ok_or_else(|| format!("Unsupported widget style {key}"))?;
                    style.set_choice(id, choice as u8)?;
                }
            }
        }
        Ok(style)
    }

    fn integer(value: &Value, fallback: f64) -> Result<f64, String> {
        match value {
            Value::Null => Ok(fallback),
            value => value
                .as_f64()
                .filter(|n| n.is_finite())
                .ok_or_else(|| "Invalid native widget number".into()),
        }
    }
    fn text(config: &Value, key: &str) -> Result<String, String> {
        match config.get(key) {
            None => Ok(String::new()),
            Some(v) => v
                .as_str()
                .filter(|s| s.len() <= 4096 && !s.contains('\0'))
                .map(str::to_owned)
                .ok_or_else(|| format!("Invalid native widget {key}")),
        }
    }

    pub(crate) fn config(kind: &str, value: &Value) -> Result<ControlConfig, String> {
        if !value.is_object() {
            return Err("Native widget config must be an object".into());
        }
        let mut config = ControlConfig::default();
        match kind {
            "TextInput" => {
                config.placeholder = text(value, "placeholder")?;
                config.max_length = integer(&value["maxLength"], 256.0)? as u32;
                config.password = value["password"].as_bool().unwrap_or(false);
                config.keyboard = value["keyboard"].as_bool().unwrap_or(true);
            }
            "Checkbox" => config.label = text(value, "label")?,
            "Tab" => config.label = text(value, "title")?,
            "Dropdown" => {
                let list = value["options"]
                    .as_array()
                    .ok_or("Invalid Dropdown configuration")?;
                let options = list
                    .iter()
                    .map(|s| {
                        s.as_str()
                            .filter(|s| s.len() <= 1024 && !s.contains(['\0', '\n']))
                            .ok_or("Invalid Dropdown configuration")
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                config.option_count = options.len();
                config.options = options.join("\n");
            }
            "Calendar" => {
                config.minimum = integer(&value["minYear"], 1900.0)?;
                config.maximum = integer(&value["maxYear"], 2100.0)?;
            }
            "Chart" => {
                config.bar = value["variant"] == "bar";
                config.minimum = integer(&value["minimum"], 0.0)?;
                config.maximum = integer(&value["maximum"], 100.0)?;
                for series in value["series"]
                    .as_array()
                    .ok_or("Invalid Chart configuration")?
                {
                    config
                        .colors
                        .push(color(series["color"].as_str().unwrap_or(""))?);
                }
            }
            "Gauge" => {
                config.minimum = integer(&value["minimum"], 0.0)?;
                config.maximum = integer(&value["maximum"], 100.0)?;
                config.label = text(value, "label")?;
            }
            "ScrollView" => {
                config.direction = match value["direction"].as_str() {
                    Some("horizontal") => 1,
                    Some("both") => 2,
                    _ => 0,
                }
            }
            "Canvas" => {
                config.context = value["mode"] == "2d";
                config.capacity = value["capacity"]
                    .as_u64()
                    .map_or(if config.context { 0 } else { 32 }, |n| {
                        n.min(u32::MAX as u64) as u32
                    });
                if config.context {
                    config.width = value["width"].as_u64().unwrap_or(0).min(4096) as u32;
                    config.height = value["height"].as_u64().unwrap_or(0).min(4096) as u32;
                }
            }
            "Video" => {
                config.width = value["width"].as_u64().unwrap_or(0).min(4096) as u32;
                config.height = value["height"].as_u64().unwrap_or(0).min(4096) as u32;
            }
            "Switch" | "TabView" => {}
            _ => return Err("Configuration targets a non-native widget".into()),
        }
        config.check(kind)?;
        Ok(config)
    }

    pub(crate) fn value(value: &Value) -> Result<ControlValue, String> {
        Ok(match value {
            Value::Null => ControlValue::Null,
            Value::Bool(v) => ControlValue::Bool(*v),
            Value::Number(n) => ControlValue::Number(n.as_f64().ok_or("Invalid widget number")?),
            Value::String(s) => ControlValue::Text(s.clone()),
            Value::Array(rows) => ControlValue::Rows(
                rows.iter()
                    .map(|row| {
                        row.as_array()
                            .ok_or("Widget rows must be arrays")?
                            .iter()
                            .map(|n| n.as_f64().ok_or("Widget rows must be numeric"))
                            .collect::<Result<Vec<_>, _>>()
                    })
                    .collect::<Result<Vec<_>, _>>()?,
            ),
            Value::Object(_) => return Err("Invalid native widget value".into()),
        })
    }
}

/// Test fixtures: compile readable JSON into the records firmware receives.
#[cfg(test)]
pub(crate) mod fixtures {
    use super::{STYLE_ENUMS, STYLE_NAMES, StyleInput, encode_style};
    use serde_json::Value;

    pub(crate) fn style(text: &str) -> &'static [u8] {
        let value: Value = serde_json::from_str(text).unwrap();
        let entries: Vec<(&str, StyleInput)> = value
            .as_object()
            .unwrap()
            .iter()
            .map(|(key, v)| {
                let index = STYLE_NAMES.iter().position(|n| n == key).unwrap();
                let input = match index {
                    0..=7 => StyleInput::Number(v.as_f64().unwrap()),
                    8..=10 => {
                        let c = crate::color(v.as_str().unwrap()).unwrap();
                        StyleInput::Color([c.red, c.green, c.blue, c.alpha])
                    }
                    _ => StyleInput::Word(
                        STYLE_ENUMS[index - 11]
                            .iter()
                            .find(|w| Some(**w) == v.as_str())
                            .unwrap(),
                    ),
                };
                (STYLE_NAMES[index], input)
            })
            .collect();
        Box::leak(encode_style(&entries).unwrap().into_boxed_slice())
    }

    pub(crate) fn config(kind: &str, text: &str) -> &'static [u8] {
        let v: Value = serde_json::from_str(text).unwrap();
        let mut out = Vec::new();
        let string = |out: &mut Vec<u8>, s: &str| {
            out.extend_from_slice(&(s.len() as u16).to_le_bytes());
            out.extend_from_slice(s.as_bytes());
        };
        let u16 = |out: &mut Vec<u8>, n: &Value| {
            out.extend_from_slice(&(n.as_u64().unwrap() as u16).to_le_bytes())
        };
        match kind {
            "TextInput" => {
                string(&mut out, v["placeholder"].as_str().unwrap_or(""));
                u16(&mut out, &v.get("maxLength").cloned().unwrap_or(256.into()));
                out.push(
                    u8::from(v["password"].as_bool().unwrap_or(false))
                        | u8::from(v["keyboard"].as_bool().unwrap_or(true)) << 1,
                );
            }
            "Checkbox" => string(&mut out, v["label"].as_str().unwrap_or("")),
            "Tab" => string(&mut out, v["title"].as_str().unwrap()),
            "Dropdown" => {
                let options = v["options"].as_array().unwrap();
                out.push(options.len() as u8);
                options.iter().for_each(|o| string(&mut out, o.as_str().unwrap()));
            }
            "Calendar" => {
                u16(&mut out, &v.get("minYear").cloned().unwrap_or(1900.into()));
                u16(&mut out, &v.get("maxYear").cloned().unwrap_or(2100.into()));
            }
            "Chart" | "Gauge" => {
                if kind == "Chart" {
                    out.push(u8::from(v["variant"] == "bar"));
                }
                for (key, fallback) in [("minimum", 0.0), ("maximum", 100.0)] {
                    out.extend_from_slice(&v[key].as_f64().unwrap_or(fallback).to_le_bytes());
                }
                if kind == "Gauge" {
                    string(&mut out, v["label"].as_str().unwrap_or(""));
                } else {
                    let series = v["series"].as_array().unwrap();
                    out.push(series.len() as u8);
                    for s in series {
                        string(&mut out, s["name"].as_str().unwrap_or(""));
                        let c = crate::color(s["color"].as_str().unwrap()).unwrap();
                        out.extend_from_slice(&[c.red, c.green, c.blue]);
                        let points = s["points"].as_array().unwrap();
                        out.extend_from_slice(&(points.len() as u16).to_le_bytes());
                        for p in points {
                            out.extend_from_slice(&p.as_f64().unwrap().to_le_bytes());
                        }
                    }
                }
            }
            "ScrollView" => out.push(match v["direction"].as_str() {
                Some("horizontal") => 1,
                Some("both") => 2,
                _ => 0,
            }),
            "Canvas" => {
                let context = v["mode"] == "2d";
                out.push(u8::from(context));
                u16(&mut out, &v.get("capacity").cloned().unwrap_or(32.into()));
                if context {
                    u16(&mut out, &v["width"]);
                    u16(&mut out, &v["height"]);
                }
            }
            "Video" => {
                u16(&mut out, &v["width"]);
                u16(&mut out, &v["height"]);
            }
            _ => {}
        }
        Box::leak(out.into_boxed_slice())
    }
}
