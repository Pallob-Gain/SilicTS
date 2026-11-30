// SilicTS bounded native controls. Project license not yet selected.
use super::{json_string, Property, Result, Value, Widget};
use std::fmt::Write;

pub(super) const MAX_CONFIG_BYTES: usize = 8192;
pub(super) const MAX_CONFIG_STORAGE: usize = 128 * 1024;
pub(super) const NAMES: [&str; 16] = [
    "View",
    "Text",
    "Button",
    "Image",
    "Progress",
    "Slider",
    "TextInput",
    "Switch",
    "Checkbox",
    "Dropdown",
    "Calendar",
    "Chart",
    "Gauge",
    "ScrollView",
    "TabView",
    "Tab",
];

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Data {
    #[cfg_attr(not(feature = "native-widgets"), allow(dead_code))]
    None,
    Bool(bool),
    Number(f64),
    Text(String),
    Chart(Vec<Vec<f64>>),
}
impl Data {
    pub fn bytes(&self) -> usize {
        match self {
            Self::Text(text) => text.len(),
            Self::Chart(series) => series.iter().map(|points| points.len() * 8).sum(),
            _ => 0,
        }
    }
    pub fn json(&self, out: &mut String) {
        match self {
            Self::None => out.push_str("null"),
            Self::Bool(v) => out.push_str(if *v { "true" } else { "false" }),
            Self::Number(v) => {
                let _ = write!(out, "{v}");
            }
            Self::Text(v) => json_string(out, v),
            Self::Chart(series) => {
                out.push('[');
                for (index, points) in series.iter().enumerate() {
                    if index != 0 {
                        out.push(',');
                    }
                    out.push('[');
                    for (index, point) in points.iter().enumerate() {
                        if index != 0 {
                            out.push(',');
                        }
                        let _ = write!(out, "{point}");
                    }
                    out.push(']');
                }
                out.push(']');
            }
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct Control {
    pub config: String,
    pub data: Data,
    pub minimum: f64,
    pub maximum: f64,
    pub count: usize,
}

pub(super) fn interactive(kind: u8) -> bool {
    matches!(kind, 2 | 5..=10 | 14)
}
pub(super) fn container(kind: u8) -> bool {
    matches!(kind, 0 | 13..=15)
}
pub(super) fn property(kind: u8) -> Option<Property> {
    match kind {
        6 => Some(Property::InputText),
        7 | 8 => Some(Property::Checked),
        9 | 14 => Some(Property::Selected),
        10 => Some(Property::Date),
        11 => Some(Property::ChartData),
        12 => Some(Property::GaugeValue),
        _ => None,
    }
}

#[cfg(feature = "native-widgets")]
pub(super) fn parse(kind: u8, config: String) -> Result<Control> {
    use serde_json::{Map, Value as Json};
    fn object<'a>(value: &'a Json, keys: &[&str]) -> Result<&'a Map<String, Json>> {
        let map = value
            .as_object()
            .ok_or("native widget config must be an object")?;
        if map.keys().any(|key| !keys.contains(&key.as_str())) {
            return Err("unknown native widget config property".into());
        }
        Ok(map)
    }
    fn text(map: &Map<String, Json>, key: &str, max: usize) -> Result<String> {
        let value = map
            .get(key)
            .and_then(Json::as_str)
            .ok_or_else(|| format!("invalid native widget {key}"))?;
        if value.len() > max || value.contains('\0') {
            return Err(format!(
                "native widget {key} exceeds its text limit or contains NUL"
            ));
        }
        Ok(value.to_owned())
    }
    fn number(map: &Map<String, Json>, key: &str) -> Result<f64> {
        map.get(key)
            .and_then(Json::as_f64)
            .filter(|v| v.is_finite())
            .ok_or_else(|| format!("invalid native widget {key}"))
    }
    fn boolean(map: &Map<String, Json>, key: &str) -> Result<bool> {
        map.get(key)
            .and_then(Json::as_bool)
            .ok_or_else(|| format!("invalid native widget {key}"))
    }
    if config.len() > MAX_CONFIG_BYTES {
        return Err("native widget configuration exceeds 8192 bytes".into());
    }
    let json: Json =
        serde_json::from_str(&config).map_err(|_| "invalid native widget configuration JSON")?;
    let mut control = Control {
        config: String::new(),
        data: Data::None,
        minimum: 0.0,
        maximum: 0.0,
        count: 0,
    };
    match kind {
        6 => {
            let map = object(&json, &["placeholder", "maxLength", "password", "keyboard"])?;
            text(map, "placeholder", 1024)?;
            let max = number(map, "maxLength")?;
            if max.fract() != 0.0 || !(1.0..=1024.0).contains(&max) {
                return Err("TextInput maxLength must be 1..1024".into());
            }
            boolean(map, "password")?;
            boolean(map, "keyboard")?;
            control.count = max as usize;
            control.data = Data::Text(String::new());
        }
        7 => {
            object(&json, &[])?;
            control.data = Data::Bool(false);
        }
        8 => {
            let map = object(&json, &["label"])?;
            text(map, "label", 1024)?;
            control.data = Data::Bool(false);
        }
        9 => {
            let map = object(&json, &["options"])?;
            let options = map
                .get("options")
                .and_then(Json::as_array)
                .ok_or("Dropdown options must be an array")?;
            if options.is_empty() || options.len() > 32 {
                return Err("Dropdown requires 1..32 options".into());
            }
            for option in options {
                let option = option.as_str().ok_or("Dropdown options must be strings")?;
                if option.is_empty() || option.len() > 256 || option.contains(['\0', '\n', '\r']) {
                    return Err("invalid Dropdown option".into());
                }
            }
            control.count = options.len();
            control.data = Data::Number(0.0);
        }
        10 => {
            let map = object(&json, &["minYear", "maxYear"])?;
            control.minimum = number(map, "minYear")?;
            control.maximum = number(map, "maxYear")?;
            if control.minimum.fract() != 0.0
                || control.maximum.fract() != 0.0
                || control.minimum < 1900.0
                || control.maximum > 2100.0
                || control.minimum > control.maximum
            {
                return Err("Calendar years must be ordered integers within 1900..2100".into());
            }
            control.data = Data::Text(format!("{:04}-01-01", control.minimum as u32));
        }
        11 | 12 => {
            let map = object(
                &json,
                if kind == 11 {
                    &["variant", "minimum", "maximum", "series"]
                } else {
                    &["minimum", "maximum", "label"]
                },
            )?;
            control.minimum = number(map, "minimum")?;
            control.maximum = number(map, "maximum")?;
            if control.minimum >= control.maximum
                || control.minimum < -1_000_000_000.0
                || control.maximum > 1_000_000_000.0
            {
                return Err("Chart/Gauge range must be increasing and within -1e9..1e9".into());
            }
            if kind == 12 {
                text(map, "label", 256)?;
                control.data = Data::Number(control.minimum);
            } else {
                if !matches!(
                    map.get("variant").and_then(Json::as_str),
                    Some("line" | "bar")
                ) {
                    return Err("Chart variant must be line or bar".into());
                }
                let series = map
                    .get("series")
                    .and_then(Json::as_array)
                    .ok_or("Chart series must be an array")?;
                if series.is_empty() || series.len() > 8 {
                    return Err("Chart requires 1..8 series".into());
                }
                let mut data = Vec::new();
                for series in series {
                    let map = object(series, &["name", "color", "points"])?;
                    text(map, "name", 128)?;
                    let color = text(map, "color", 7)?;
                    if color.len() != 7
                        || !color.starts_with('#')
                        || !color[1..].bytes().all(|b| b.is_ascii_hexdigit())
                    {
                        return Err("Chart color must be #RRGGBB".into());
                    }
                    let points = map
                        .get("points")
                        .and_then(Json::as_array)
                        .ok_or("Chart points must be an array")?;
                    if points.is_empty() || points.len() > 256 {
                        return Err("Chart requires 1..256 points per series".into());
                    }
                    let mut values = Vec::new();
                    for point in points {
                        let point = point
                            .as_f64()
                            .filter(|n| n.is_finite())
                            .ok_or("Chart points must be finite numbers")?;
                        values.push(point);
                    }
                    data.push(values);
                }
                control.count = data.len();
                control.data = Data::Chart(data);
            }
        }
        13 => {
            let map = object(&json, &["direction"])?;
            if !matches!(
                map.get("direction").and_then(Json::as_str),
                Some("vertical" | "horizontal" | "both")
            ) {
                return Err("invalid ScrollView direction".into());
            }
        }
        14 => {
            object(&json, &[])?;
            control.data = Data::Number(0.0);
        }
        15 => {
            let map = object(&json, &["title"])?;
            if text(map, "title", 128)?.is_empty() {
                return Err("Tab title must not be empty".into());
            }
        }
        _ => return Err("native widget descriptor targets an invalid widget".into()),
    }
    control.config = config;
    Ok(control)
}

#[cfg(not(feature = "native-widgets"))]
pub(super) fn parse(_kind: u8, _config: String) -> Result<Control> {
    Err("native widget support is disabled in this runtime".into())
}

pub(super) fn validate_tree(widgets: &mut [Widget]) -> Result<()> {
    for id in 0..widgets.len() {
        if widgets[id].kind < 6 {
            continue;
        }
        if widgets[id].control.is_none() {
            return Err("every native widget requires one descriptor".into());
        }
        let children: Vec<_> = widgets.iter().filter(|w| w.parent == Some(id)).collect();
        if widgets[id].kind == 14 {
            if children.is_empty() || children.len() > 16 || children.iter().any(|w| w.kind != 15) {
                return Err("TabView requires 1..16 immediate Tab children".into());
            }
            let count = children.len();
            widgets[id].control.as_mut().unwrap().count = count;
        } else if widgets[id].kind == 15 && widgets[id].parent.is_none_or(|p| widgets[p].kind != 14)
        {
            return Err("Tab must be an immediate TabView child".into());
        }
    }
    if widgets
        .iter()
        .filter_map(|widget| widget.control.as_ref())
        .map(|control| control.data.bytes())
        .sum::<usize>()
        > MAX_CONFIG_STORAGE
    {
        return Err("native widget value storage exceeds 128 KiB".into());
    }
    Ok(())
}

impl Control {
    pub fn value(&self, kind: u8, value: &Value) -> Result<Data> {
        if let Value::Primitive(value) = value {
            return self.value(kind, &Value::Number(value.lossless_number()?));
        }
        match (kind, value) {
            (6, Value::String(text))
                if !text.contains('\0')
                    && text.chars().count() <= self.count
                    && text.len() <= 4096 =>
            {
                Ok(Data::Text(text.clone()))
            }
            (7 | 8, Value::Bool(value)) => Ok(Data::Bool(*value)),
            (9 | 14, Value::Number(value))
                if value.is_finite()
                    && value.fract() == 0.0
                    && *value >= 0.0
                    && *value < self.count as f64 =>
            {
                Ok(Data::Number(*value))
            }
            (10, Value::String(text))
                if valid_date(text, self.minimum as u32, self.maximum as u32) =>
            {
                Ok(Data::Text(text.clone()))
            }
            (11, Value::Array(series)) => {
                let series = series.borrow();
                if series.items.is_empty() {
                    return Err("Chart data must not be empty".into());
                }
                let points = |items: &[Option<Value>]| -> Result<Vec<f64>> {
                    if items.is_empty() || items.len() > 256 {
                        return Err("Chart requires 1..256 points per series".into());
                    }
                    items
                        .iter()
                        .map(|item| match item {
                            Some(value) if super::primitives::is_numeric(value) => {
                                let value = value.number()?;
                                if value.is_finite() {
                                    Ok(value)
                                } else {
                                    Err("Chart points must be finite numbers".into())
                                }
                            }
                            _ => Err("Chart points must be finite numbers".into()),
                        })
                        .collect()
                };
                if matches!(series.items.first(), Some(Some(value)) if super::primitives::is_numeric(value))
                {
                    if self.count != 1 {
                        return Err("Chart data series count does not match configuration".into());
                    }
                    return Ok(Data::Chart(vec![points(&series.items)?]));
                }
                if series.items.len() != self.count {
                    return Err("Chart data series count does not match configuration".into());
                }
                let mut data = Vec::new();
                for series in &series.items {
                    let Some(Value::Array(series)) = series else {
                        return Err("Chart data must contain numeric arrays".into());
                    };
                    data.push(points(&series.borrow().items)?);
                }
                Ok(Data::Chart(data))
            }
            (12, Value::Number(value))
                if value.is_finite() && *value >= self.minimum && *value <= self.maximum =>
            {
                Ok(Data::Number(*value))
            }
            _ => Err(format!("invalid {} value", NAMES[kind as usize])),
        }
    }
}

fn valid_date(value: &str, min: u32, max: u32) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes
            .iter()
            .enumerate()
            .any(|(i, b)| i != 4 && i != 7 && !b.is_ascii_digit())
    {
        return false;
    }
    let year = value[..4].parse::<u32>().unwrap();
    let month = value[5..7].parse::<u32>().unwrap();
    let day = value[8..].parse::<u32>().unwrap();
    if year < min || year > max || !(1..=12).contains(&month) {
        return false;
    }
    let leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    day != 0 && day <= days[month as usize - 1]
}

#[cfg(feature = "native-widgets")]
pub(super) fn input(json: &str) -> Result<Value> {
    if json.len() > 8192 {
        return Err("native input exceeds 8192 bytes".into());
    }
    match serde_json::from_str(json).map_err(|_| "invalid native input JSON")? {
        serde_json::Value::Bool(v) => Ok(Value::Bool(v)),
        serde_json::Value::Number(v) => v
            .as_f64()
            .filter(|n| n.is_finite())
            .map(Value::Number)
            .ok_or("invalid input number".into()),
        serde_json::Value::String(v) => Ok(Value::String(v)),
        _ => Err("native input must be a boolean, number or string".into()),
    }
}
#[cfg(not(feature = "native-widgets"))]
pub(super) fn input(_json: &str) -> Result<Value> {
    Err("native widget support is disabled in this runtime".into())
}
