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
