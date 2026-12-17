// SilicTS compiled widget style and native-control records (UVM37).
// Project license not yet selected.
//! The compiler emits bounded binary style and configuration records; the
//! loader validates them once and hosts receive the same bytes. Nothing here
//! parses JSON. JSON text is only written for explicit desktop snapshots and
//! package descriptions. Layout: docs/spec/package-v37.md.
use super::{json_string, Result};
use std::fmt::Write;

/// One count byte plus at most 16 entries of at most 9 bytes.
pub(crate) const MAX_STYLE_BYTES: usize = 145;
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
const DIRECTIONS: [&str; 3] = ["vertical", "horizontal", "both"];

/// Validated compiled style record: a count byte and ordered property entries.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct StyleRecord(std::borrow::Cow<'static, [u8]>);

impl Default for StyleRecord {
    fn default() -> Self {
        Self(std::borrow::Cow::Borrowed(&[0]))
    }
}

impl StyleRecord {
    pub(crate) fn new(bytes: Vec<u8>) -> Result<Self> {
        validate_style(&bytes)?;
        Ok(Self(std::borrow::Cow::Owned(bytes)))
    }
    // The immutable descriptor and length were validated together by
    // the build host. A reactive write must first acquire its own bytes.
    pub(crate) fn linked(bytes: &'static [u8]) -> Self {
        Self(std::borrow::Cow::Borrowed(bytes))
    }
    pub(crate) fn bytes(&self) -> &[u8] {
        &self.0
    }
    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }
    /// Replace or insert one typed entry from a reactive style binding
    /// (`style_entry`), keeping ids ordered. Returns whether the record changed.
    /// Same-size replacements are written in place without allocating.
    pub(crate) fn set(&mut self, entry: &[u8]) -> bool {
        let id = entry[0] & !NUMERIC_F64;
        let mut offset = 1;
        while offset < self.0.len() {
            let tag = self.0[offset];
            let end = offset + 1 + style_payload(tag).expect("validated style record");
            let other = tag & !NUMERIC_F64;
            if other == id && end - offset == entry.len() {
                if self.0[offset..end] == *entry {
                    return false;
                }
                self.0.to_mut()[offset..end].copy_from_slice(entry);
                return true;
            }
            if other >= id {
                let replace = other == id;
                let mut out = Vec::with_capacity(self.0.len() + entry.len());
                out.push(self.0[0] + u8::from(!replace));
                out.extend_from_slice(&self.0[1..offset]);
                out.extend_from_slice(entry);
                out.extend_from_slice(&self.0[if replace { end } else { offset }..]);
                self.0 = std::borrow::Cow::Owned(out);
                return true;
            }
            offset = end;
        }
        let mut out = Vec::with_capacity(self.0.len() + entry.len());
        out.push(self.0[0] + 1);
        out.extend_from_slice(&self.0[1..]);
        out.extend_from_slice(entry);
        self.0 = std::borrow::Cow::Owned(out);
        true
    }
    /// Desktop snapshot form; property order follows the record.
    #[cfg(test)]
    pub(crate) fn json(&self) -> String {
        let mut out = String::from("{");
        for_each_style(&self.0, |index, value| {
            if out.len() > 1 {
                out.push(',');
            }
            let _ = write!(out, "\"{}\":", STYLE_NAMES[index]);
            match value {
                StyleValue::Number(n) => {
                    let _ = write!(out, "{n}");
                }
                StyleValue::Color(rgba) => color_json(&mut out, rgba),
                StyleValue::Choice(choice) => {
                    json_string(&mut out, STYLE_ENUMS[index - 11][choice as usize])
                }
            }
        })
        .expect("validated style record");
        out.push('}');
        out
    }
}

#[cfg(test)]
impl From<&str> for StyleRecord {
    fn from(json: &str) -> Self {
        legacy::style(json).expect("test style JSON")
    }
}

/// Encode one reactive style binding result (UVM37 property codes 17..=32) as
/// a typed record entry: numbers keep the static limits, colors are
/// 0xRRGGBBAA integers and enumerations their choice index.
pub(crate) fn style_entry(id: u8, n: f64) -> Result<([u8; 9], usize)> {
    let name = STYLE_NAMES[id as usize - 1];
    let mut entry = [0u8; 9];
    match id {
        1..=8 => {
            let maximum = match id {
                6 => 256.0,
                7 => 128.0,
                8 => 16.0,
                _ => 4096.0,
            };
            if !n.is_finite() || !(0.0..=maximum).contains(&n) || (id >= 7 && n.fract() != 0.0) {
                let integer = if id >= 7 { "an integer" } else { "a finite number" };
                return Err(format!(
                    "style binding {name} must return {integer} from 0 to {maximum}"
                ));
            }
            if n.fract() == 0.0 {
                entry[0] = id;
                entry[1..3].copy_from_slice(&(n as u16).to_le_bytes());
                Ok((entry, 3))
            } else {
                entry[0] = id | NUMERIC_F64;
                entry[1..9].copy_from_slice(&n.to_le_bytes());
                Ok((entry, 9))
            }
        }
        9..=11 => {
            if n.fract() != 0.0 || !(0.0..=4_294_967_295.0).contains(&n) {
                return Err(format!(
                    "style binding {name} must return a 0xRRGGBBAA color integer"
                ));
            }
            entry[0] = id;
            entry[1..5].copy_from_slice(&(n as u32).to_be_bytes());
            Ok((entry, 5))
        }
        12..=16 => {
            let options = STYLE_ENUMS[id as usize - 12];
            if n.fract() != 0.0 || !(0.0..options.len() as f64).contains(&n) {
                return Err(format!(
                    "style binding {name} must return one of {}",
                    options.join(", ")
                ));
            }
            entry[0] = id;
            entry[1] = n as u8;
            Ok((entry, 2))
        }
        _ => Err("invalid widget style property".into()),
    }
}

/// Whether a validated static style selects the bold face (fontWeight id 15,
/// choice 1). The build tools use it to decide which font faces to link.
#[cfg(not(target_os = "espidf"))]
pub(crate) fn selects_bold(record: &[u8]) -> bool {
    let mut bold = false;
    let _ = for_each_style(record, |index, value| {
        bold |= index == 14 && matches!(value, StyleValue::Choice(1));
    });
    bold
}

/// Payload size after a style entry tag, or an error for an unknown tag.
pub(crate) fn style_payload(tag: u8) -> Result<usize> {
    let id = tag & !NUMERIC_F64;
    Ok(match id {
        1..=8 if tag & NUMERIC_F64 != 0 => 8,
        1..=8 => 2,
        9..=11 if tag & NUMERIC_F64 == 0 => 4,
        12..=16 if tag & NUMERIC_F64 == 0 => 1,
        _ => return Err("invalid widget style property".into()),
    })
}

#[cfg_attr(not(test), allow(dead_code))]
enum StyleValue {
    Number(f64),
    Color([u8; 4]),
    Choice(u8),
}

fn for_each_style(record: &[u8], mut visit: impl FnMut(usize, StyleValue)) -> Result<()> {
    let (&count, mut rest) = record.split_first().ok_or("empty widget style record")?;
    if count > 16 {
        return Err("widget style has too many properties".into());
    }
    let mut previous = 0u8;
    for _ in 0..count {
        let (&tag, tail) = rest.split_first().ok_or("truncated widget style record")?;
        let size = style_payload(tag)?;
        let id = tag & !NUMERIC_F64;
        if id <= previous {
            return Err("widget style properties must be unique and ordered".into());
        }
        previous = id;
        if tail.len() < size {
            return Err("truncated widget style record".into());
        }
        let (payload, tail) = tail.split_at(size);
        rest = tail;
        let index = id as usize - 1;
        let value = match id {
            1..=8 => {
                let n = if size == 8 {
                    f64::from_le_bytes(payload.try_into().unwrap())
                } else {
                    u16::from_le_bytes(payload.try_into().unwrap()) as f64
                };
                let maximum = match id {
                    6 => 256.0,
                    7 => 128.0,
                    8 => 16.0,
                    _ => 4096.0,
                };
                if !n.is_finite() || !(0.0..=maximum).contains(&n) || (id >= 7 && n.fract() != 0.0)
                {
                    return Err(format!("invalid widget style {}", STYLE_NAMES[index]));
                }
                StyleValue::Number(n)
            }
            9..=11 => StyleValue::Color(payload.try_into().unwrap()),
            _ => {
                if payload[0] as usize >= STYLE_ENUMS[index - 11].len() {
                    return Err(format!("invalid widget style {}", STYLE_NAMES[index]));
                }
                StyleValue::Choice(payload[0])
            }
        };
        visit(index, value);
    }
    if !rest.is_empty() {
        return Err("trailing widget style bytes".into());
    }
    Ok(())
}

pub(crate) fn validate_style(record: &[u8]) -> Result<()> {
    if record.len() > MAX_STYLE_BYTES {
        return Err("widget style record is too long".into());
    }
    for_each_style(record, |_, _| {})
}

#[cfg(test)]
fn color_json(out: &mut String, [r, g, b, a]: [u8; 4]) {
    let _ = if a == 255 {
        write!(out, "\"#{r:02x}{g:02x}{b:02x}\"")
    } else {
        write!(out, "\"#{r:02x}{g:02x}{b:02x}{a:02x}\"")
    };
}

/// Bounded little-endian cursor over one configuration record.
pub(crate) struct Cursor<'a> {
    bytes: &'a [u8],
}

impl<'a> Cursor<'a> {
    pub(crate) fn new(bytes: &'a [u8]) -> Self {
        Self { bytes }
    }
    fn take(&mut self, count: usize) -> Result<&'a [u8]> {
        if self.bytes.len() < count {
            return Err("truncated native widget configuration".into());
        }
        let (head, tail) = self.bytes.split_at(count);
        self.bytes = tail;
        Ok(head)
    }
    pub(crate) fn u8(&mut self) -> Result<u8> {
        Ok(self.take(1)?[0])
    }
    pub(crate) fn u16(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take(2)?.try_into().unwrap()))
    }
    pub(crate) fn f64(&mut self) -> Result<f64> {
        let value = f64::from_le_bytes(self.take(8)?.try_into().unwrap());
        if value.is_finite() {
            Ok(value)
        } else {
            Err("native widget numbers must be finite".into())
        }
    }
    pub(crate) fn rgb(&mut self) -> Result<[u8; 3]> {
        Ok(self.take(3)?.try_into().unwrap())
    }
    pub(crate) fn text(&mut self, max: usize, name: &str) -> Result<&'a str> {
        let length = self.u16()? as usize;
        if length > max {
            return Err(format!("native widget {name} exceeds {max} bytes"));
        }
        let text = std::str::from_utf8(self.take(length)?)
            .map_err(|_| format!("native widget {name} must be UTF-8"))?;
        if text.contains('\0') {
            return Err(format!("native widget {name} contains NUL"));
        }
        Ok(text)
    }
    pub(crate) fn finish(&self) -> Result<()> {
        if self.bytes.is_empty() {
            Ok(())
        } else {
            Err("trailing native widget configuration bytes".into())
        }
    }
}

/// JSON text of one validated configuration record (desktop snapshots/descriptions).
pub(crate) fn config_json(kind: u8, record: &[u8], out: &mut String) {
    let mut input = Cursor::new(record);
    let mut write = || -> Result<()> {
        match kind {
            6 => {
                out.push_str("{\"placeholder\":");
                json_string(out, input.text(1024, "placeholder")?);
                let max = input.u16()?;
                let flags = input.u8()?;
                let _ = write!(
                    out,
                    ",\"maxLength\":{max},\"password\":{},\"keyboard\":{}}}",
                    flags & 1 != 0,
                    flags & 2 != 0
                );
            }
            8 => {
                out.push_str("{\"label\":");
                json_string(out, input.text(1024, "label")?);
                out.push('}');
            }
            9 => {
                out.push_str("{\"options\":[");
                for index in 0..input.u8()? {
                    if index != 0 {
                        out.push(',');
                    }
                    json_string(out, input.text(256, "option")?);
                }
                out.push_str("]}");
            }
            10 => {
                let (low, high) = (input.u16()?, input.u16()?);
                let _ = write!(out, "{{\"minYear\":{low},\"maxYear\":{high}}}");
            }
            11 => {
                let variant = if input.u8()? == 1 { "bar" } else { "line" };
                let (low, high) = (input.f64()?, input.f64()?);
                let _ = write!(
                    out,
                    "{{\"variant\":\"{variant}\",\"minimum\":{low},\"maximum\":{high},\"series\":["
                );
                for index in 0..input.u8()? {
                    if index != 0 {
                        out.push(',');
                    }
                    out.push_str("{\"name\":");
                    json_string(out, input.text(128, "series name")?);
                    let [r, g, b] = input.rgb()?;
                    let _ = write!(out, ",\"color\":\"#{r:02x}{g:02x}{b:02x}\",\"points\":[");
                    for point in 0..input.u16()? {
                        if point != 0 {
                            out.push(',');
                        }
                        let _ = write!(out, "{}", input.f64()?);
                    }
                    out.push_str("]}");
                }
                out.push_str("]}");
            }
            12 => {
                let (low, high) = (input.f64()?, input.f64()?);
                let _ = write!(out, "{{\"minimum\":{low},\"maximum\":{high},\"label\":");
                json_string(out, input.text(256, "label")?);
                out.push('}');
            }
            13 => {
                let _ = write!(
                    out,
                    "{{\"direction\":\"{}\"}}",
                    DIRECTIONS.get(input.u8()? as usize).ok_or("direction")?
                );
            }
            15 => {
                out.push_str("{\"title\":");
                json_string(out, input.text(128, "title")?);
                out.push('}');
            }
            16 => {
                let context = input.u8()? == 1;
                let capacity = input.u16()?;
                let _ = write!(out, "{{\"capacity\":{capacity}");
                if context {
                    let (w, h) = (input.u16()?, input.u16()?);
                    let _ = write!(out, ",\"mode\":\"2d\",\"width\":{w},\"height\":{h}");
                }
                out.push('}');
            }
            17 => {
                let (w, h) = (input.u16()?, input.u16()?);
                let _ = write!(out, "{{\"width\":{w},\"height\":{h}}}");
            }
            _ => out.push_str("{}"),
        }
        Ok(())
    };
    write().expect("validated native widget configuration");
}

/// Pre-UVM37 packages carried JSON style constants and configuration strings.
/// No shipped host reads them: desktop and firmware accept only compiled UVM37
/// GUI packages. Unit-test fixtures alone still describe widgets this way.
#[cfg(test)]
pub(crate) mod legacy {
    use super::{StyleRecord, NUMERIC_F64, STYLE_ENUMS, STYLE_NAMES};
    use crate::Result;
    use serde_json::{Map, Value as Json};

    pub(crate) fn color(value: &str) -> Result<[u8; 4]> {
        if let Some(hex) = value.strip_prefix('#') {
            let expanded = match hex.len() {
                3 | 4 => hex.chars().flat_map(|c| [c, c]).collect::<String>(),
                6 | 8 => hex.to_owned(),
                _ => return Err(format!("Unsupported color {value}")),
            };
            if !expanded.bytes().all(|c| c.is_ascii_hexdigit()) {
                return Err(format!("Unsupported color {value}"));
            }
            let mut rgba = [255u8; 4];
            for (slot, pair) in rgba.iter_mut().zip(expanded.as_bytes().chunks_exact(2)) {
                *slot = u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap();
            }
            return Ok(rgba);
        }
        Ok(match value.to_ascii_lowercase().as_str() {
            "transparent" => [0, 0, 0, 0],
            "black" => [0, 0, 0, 255],
            "white" => [255, 255, 255, 255],
            "red" => [255, 0, 0, 255],
            "green" => [0, 128, 0, 255],
            "lime" => [0, 255, 0, 255],
            "blue" => [0, 0, 255, 255],
            "yellow" => [255, 255, 0, 255],
            "cyan" | "aqua" => [0, 255, 255, 255],
            "magenta" | "fuchsia" => [255, 0, 255, 255],
            "gray" | "grey" => [128, 128, 128, 255],
            "silver" => [192, 192, 192, 255],
            "orange" => [255, 165, 0, 255],
            "purple" => [128, 0, 128, 255],
            "pink" => [255, 192, 203, 255],
            "navy" => [0, 0, 128, 255],
            "teal" => [0, 128, 128, 255],
            "olive" => [128, 128, 0, 255],
            "maroon" => [128, 0, 0, 255],
            "brown" => [165, 42, 42, 255],
            _ => return Err(format!("Unsupported color {value}; use a hexadecimal color")),
        })
    }

    pub(crate) fn style(text: &str) -> Result<StyleRecord> {
        if text.len() > 65536 {
            return Err("widget style JSON is too long".into());
        }
        let json: Json = serde_json::from_str(text)
            .map_err(|_| "widget style must be a JSON object (maximum nesting 32)")?;
        let map = json
            .as_object()
            .ok_or("widget style must be a JSON object (maximum nesting 32)")?;
        let mut entries = Vec::new();
        for (key, value) in map {
            let index = STYLE_NAMES
                .iter()
                .position(|name| name == key)
                .ok_or_else(|| format!("Unsupported widget style {key}"))?;
            let id = index as u8 + 1;
            let mut entry = Vec::new();
            match id {
                1..=8 => {
                    let n = value
                        .as_f64()
                        .ok_or("Style dimension must be numeric")?;
                    if n.fract() == 0.0 && (0.0..=65535.0).contains(&n) {
                        entry.push(id);
                        entry.extend_from_slice(&(n as u16).to_le_bytes());
                    } else {
                        entry.push(id | NUMERIC_F64);
                        entry.extend_from_slice(&n.to_le_bytes());
                    }
                }
                9..=11 => {
                    entry.push(id);
                    entry.extend_from_slice(&color(
                        value.as_str().ok_or("Style color must be text")?,
                    )?);
                }
                _ => {
                    let choice = STYLE_ENUMS[index - 11]
                        .iter()
                        .position(|name| Some(*name) == value.as_str())
                        .ok_or_else(|| format!("Unsupported widget style {key}"))?;
                    entry.extend_from_slice(&[id, choice as u8]);
                }
            }
            entries.push(entry);
        }
        entries.sort_by_key(|entry| entry[0] & !NUMERIC_F64);
        let mut record = vec![entries.len() as u8];
        for entry in entries {
            record.extend_from_slice(&entry);
        }
        StyleRecord::new(record)
    }

    fn object<'a>(value: &'a Json, keys: &[&str]) -> Result<&'a Map<String, Json>> {
        let map = value
            .as_object()
            .ok_or("native widget config must be an object")?;
        if map.keys().any(|key| !keys.contains(&key.as_str())) {
            return Err("unknown native widget config property".into());
        }
        Ok(map)
    }
    fn text(out: &mut Vec<u8>, map: &Map<String, Json>, key: &str) -> Result<()> {
        let value = map
            .get(key)
            .and_then(Json::as_str)
            .ok_or_else(|| format!("invalid native widget {key}"))?;
        let length = u16::try_from(value.len())
            .map_err(|_| format!("native widget {key} exceeds its text limit"))?;
        out.extend_from_slice(&length.to_le_bytes());
        out.extend_from_slice(value.as_bytes());
        Ok(())
    }
    fn number(map: &Map<String, Json>, key: &str) -> Result<f64> {
        map.get(key)
            .and_then(Json::as_f64)
            .filter(|v| v.is_finite())
            .ok_or_else(|| format!("invalid native widget {key}"))
    }
    fn integer(out: &mut Vec<u8>, map: &Map<String, Json>, key: &str) -> Result<()> {
        let value = number(map, key)?;
        if value.fract() != 0.0 || !(0.0..=65535.0).contains(&value) {
            return Err(format!("invalid native widget {key}"));
        }
        out.extend_from_slice(&(value as u16).to_le_bytes());
        Ok(())
    }
    fn boolean(map: &Map<String, Json>, key: &str) -> Result<bool> {
        map.get(key)
            .and_then(Json::as_bool)
            .ok_or_else(|| format!("invalid native widget {key}"))
    }

    /// Convert a legacy JSON configuration to its compiled record; ranges are
    /// then checked by the ordinary record parser.
    pub(crate) fn config(kind: u8, text_json: &str) -> Result<Vec<u8>> {
        if text_json.len() > crate::widgets::MAX_CONFIG_BYTES {
            return Err("native widget configuration exceeds 8192 bytes".into());
        }
        let json: Json = serde_json::from_str(text_json)
            .map_err(|_| "invalid native widget configuration JSON")?;
        let mut out = Vec::new();
        match kind {
            6 => {
                let map = object(&json, &["placeholder", "maxLength", "password", "keyboard"])?;
                text(&mut out, map, "placeholder")?;
                integer(&mut out, map, "maxLength")?;
                out.push(
                    u8::from(boolean(map, "password")?) | u8::from(boolean(map, "keyboard")?) << 1,
                );
            }
            7 | 14 => {
                object(&json, &[])?;
            }
            8 => text(&mut out, object(&json, &["label"])?, "label")?,
            9 => {
                let options = object(&json, &["options"])?
                    .get("options")
                    .and_then(Json::as_array)
                    .ok_or("Dropdown options must be an array")?;
                if options.is_empty() || options.len() > 32 {
                    return Err("Dropdown requires 1..32 options".into());
                }
                out.push(options.len() as u8);
                for option in options {
                    let option = option.as_str().ok_or("Dropdown options must be strings")?;
                    if option.len() > 256 {
                        return Err("invalid Dropdown option".into());
                    }
                    out.extend_from_slice(&(option.len() as u16).to_le_bytes());
                    out.extend_from_slice(option.as_bytes());
                }
            }
            10 => {
                let map = object(&json, &["minYear", "maxYear"])?;
                integer(&mut out, map, "minYear")?;
                integer(&mut out, map, "maxYear")?;
            }
            11 => {
                let map = object(&json, &["variant", "minimum", "maximum", "series"])?;
                out.push(match map.get("variant").and_then(Json::as_str) {
                    Some("line") => 0,
                    Some("bar") => 1,
                    _ => return Err("Chart variant must be line or bar".into()),
                });
                out.extend_from_slice(&number(map, "minimum")?.to_le_bytes());
                out.extend_from_slice(&number(map, "maximum")?.to_le_bytes());
                let series = map
                    .get("series")
                    .and_then(Json::as_array)
                    .ok_or("Chart series must be an array")?;
                if series.is_empty() || series.len() > 8 {
                    return Err("Chart requires 1..8 series".into());
                }
                out.push(series.len() as u8);
                for series in series {
                    let map = object(series, &["name", "color", "points"])?;
                    text(&mut out, map, "name")?;
                    let color = map
                        .get("color")
                        .and_then(Json::as_str)
                        .filter(|c| c.len() == 7 && c.starts_with('#'))
                        .ok_or("Chart color must be #RRGGBB")?;
                    out.extend_from_slice(&self::color(color)?[..3]);
                    let points = map
                        .get("points")
                        .and_then(Json::as_array)
                        .ok_or("Chart points must be an array")?;
                    if points.is_empty() || points.len() > 256 {
                        return Err("Chart requires 1..256 points per series".into());
                    }
                    out.extend_from_slice(&(points.len() as u16).to_le_bytes());
                    for point in points {
                        let point = point
                            .as_f64()
                            .filter(|n| n.is_finite())
                            .ok_or("Chart points must be finite numbers")?;
                        out.extend_from_slice(&point.to_le_bytes());
                    }
                }
            }
            12 => {
                let map = object(&json, &["minimum", "maximum", "label"])?;
                out.extend_from_slice(&number(map, "minimum")?.to_le_bytes());
                out.extend_from_slice(&number(map, "maximum")?.to_le_bytes());
                text(&mut out, map, "label")?;
            }
            13 => {
                let map = object(&json, &["direction"])?;
                out.push(
                    super::DIRECTIONS
                        .iter()
                        .position(|d| Some(*d) == map.get("direction").and_then(Json::as_str))
                        .ok_or("invalid ScrollView direction")? as u8,
                );
            }
            15 => text(&mut out, object(&json, &["title"])?, "title")?,
            16 => {
                let map = object(&json, &["capacity", "mode", "width", "height"])?;
                let context = match map.get("mode").and_then(Json::as_str) {
                    Some("2d") => true,
                    None if !map.contains_key("mode") => false,
                    _ => return Err("invalid Canvas mode".into()),
                };
                out.push(u8::from(context));
                integer(&mut out, map, "capacity")?;
                if context {
                    integer(&mut out, map, "width")?;
                    integer(&mut out, map, "height")?;
                } else if map.contains_key("width") || map.contains_key("height") {
                    return Err("Canvas bitmap dimensions require 2d mode".into());
                }
            }
            17 => {
                let map = object(&json, &["width", "height"])?;
                integer(&mut out, map, "width")?;
                integer(&mut out, map, "height")?;
            }
            _ => return Err("native widget descriptor targets an invalid widget".into()),
        }
        Ok(out)
    }
}
