// SilicTS bounded typed-control to LVGL data. Project license not yet selected.
use super::records::{ControlConfig, ControlValue};
use super::{Node, native};
#[cfg(feature = "native-controls")]
use std::ffi::CString;

pub(super) fn container(kind: &str) -> bool {
    matches!(kind, "View" | "ScrollView" | "TabView" | "Tab" | "Canvas" | "Video")
}
pub(super) fn kind(kind: &str) -> Option<u32> {
    Some(match kind {
        "TextInput" => 7,
        "Switch" => 8,
        "Checkbox" => 9,
        "Dropdown" => 10,
        "Calendar" => 11,
        "Chart" => 12,
        "Gauge" => 13,
        "ScrollView" => 14,
        "TabView" => 15,
        "Tab" => 16,
        "Canvas" => 17,
        "Video" => 18,
        _ => return None,
    })
}

#[cfg(feature = "native-controls")]
fn valid_date(text: &str, low: f64, high: f64) -> bool {
    let date = text
        .split('-')
        .filter_map(|s| s.parse::<i32>().ok())
        .collect::<Vec<_>>();
    text.len() == 10
        && date.len() == 3
        && (low..=high).contains(&(date[0] as f64))
        && (1..=12).contains(&date[1])
        && (1..=31).contains(&date[2])
}

/// Validate a retained value against its already-validated configuration.
/// Canvas 2D context commands travel separately as typed batches.
/// Never inlined, so firmware verification can see whether it is linked.
#[cfg(feature = "native-controls")]
#[inline(never)]
pub(super) fn validate(kind: &str, config: &ControlConfig, value: &ControlValue) -> Result<(), String> {
    let valid = match (kind, value) {
        ("TextInput", ControlValue::Text(s)) => {
            s.len() <= 4096 && !s.contains('\0') && s.chars().count() <= config.max_length as usize
        }
        ("Switch" | "Checkbox", ControlValue::Bool(_)) => true,
        ("Dropdown", value) => value.index().is_some_and(|v| v < config.option_count),
        ("Calendar", ControlValue::Text(s)) => valid_date(s, config.minimum, config.maximum),
        ("Chart", ControlValue::Rows(rows)) => {
            rows.len() == config.colors.len()
                && rows.iter().all(|points| {
                    (1..=256).contains(&points.len()) && points.iter().all(|p| p.is_finite())
                })
        }
        ("Gauge", ControlValue::Number(n)) => {
            n.is_finite() && *n >= config.minimum && *n <= config.maximum
        }
        ("Canvas", ControlValue::Null) => true,
        ("Canvas", ControlValue::Rows(rows)) if !config.context => {
            rows.len() <= config.capacity as usize
                && rows.iter().all(|command| {
                    command.len() == 8
                        && command.iter().all(|n| n.is_finite())
                        && command[0].fract() == 0.0
                        && (0.0..=3.0).contains(&command[0])
                        && command[1..6].iter().all(|n| n.abs() <= 4096.0)
                        && command[6].fract() == 0.0
                        && (0.0..=16777215.0).contains(&command[6])
                        && command[7].fract() == 0.0
                        && (0.0..=256.0).contains(&command[7])
                })
        }
        ("Video", ControlValue::Null) => true,
        ("TabView", value) => value.index().is_some_and(|v| v < 4096),
        ("ScrollView" | "Tab", _) => true,
        _ => false,
    };
    if valid {
        Ok(())
    } else {
        Err(format!("Invalid {kind} configuration or value"))
    }
}

/// Firmware without native controls rejects them at mount; only packages
/// with View, Text, Button, Image, Progress and Slider widgets reach it.
#[cfg(not(feature = "native-controls"))]
#[inline(always)]
pub(super) fn validate(
    _kind: &str,
    _config: &ControlConfig,
    _value: &ControlValue,
) -> Result<(), String> {
    Err("Native controls are not linked in this firmware".into())
}

#[cfg(feature = "native-controls")]
pub(super) struct Data {
    value: CString,
    placeholder: CString,
    options: CString,
    label: CString,
    points: Vec<i32>,
    colors: Vec<u32>,
    pub raw: native::Control,
}
#[cfg(feature = "native-controls")]
impl Data {
    #[inline(never)]
    pub fn new(node: &Node, native_input: bool, enabled: bool) -> Self {
        let config = &node.config;
        let value = &node.control_value;
        let gauge = node.kind == "Gauge";
        let mut result = Self {
            value: native::string(&if gauge {
                value.number().map_or_else(String::new, |n| n.to_string())
            } else {
                value.text().to_owned()
            }),
            placeholder: native::string(&config.placeholder),
            options: native::string(&config.options),
            label: native::string(&config.label),
            points: Vec::new(),
            colors: Vec::new(),
            raw: native::Control {
                enabled: enabled.into(),
                interactive: node.interactive.into(),
                native_input: native_input.into(),
                string_value: std::ptr::null(),
                placeholder: std::ptr::null(),
                options: std::ptr::null(),
                label: std::ptr::null(),
                max_length: config.max_length as i32,
                password: i32::from(config.password),
                keyboard: i32::from(config.keyboard),
                minimum: config.minimum.round() as i32,
                maximum: config.maximum.round() as i32,
                selected: match value {
                    ControlValue::Bool(v) => i32::from(*v),
                    ControlValue::Number(n) => n.round() as i32,
                    _ => 0,
                },
                variant: i32::from(config.bar),
                direction: config.direction as i32,
                series_count: 0,
                point_count: 0,
                points: std::ptr::null(),
                series_colors: std::ptr::null(),
            },
        };
        let (minimum, maximum) = (config.minimum, config.maximum);
        let normalized = |n: f64| {
            (((n - minimum) / (maximum - minimum)) * 10000.0)
                .clamp(-1_000_000.0, 1_000_000.0)
                .round() as i32
        };
        if matches!(node.kind.as_str(), "Chart" | "Gauge") {
            result.raw.minimum = 0;
            result.raw.maximum = 10000;
            if gauge {
                result.raw.selected = normalized(value.number().unwrap_or(minimum));
            }
        }
        if let ("Chart", ControlValue::Rows(rows)) = (node.kind.as_str(), value) {
            let count = rows.iter().map(Vec::len).max().unwrap_or(1);
            for row in rows {
                result
                    .points
                    .extend((0..count).map(|i| row.get(i).map_or(i32::MAX, |n| normalized(*n))));
            }
            result.colors = config.colors.iter().map(|c| c.argb()).collect();
            result.raw.series_count = rows.len() as u32;
            result.raw.point_count = count as u32;
        }
        if node.kind == "Canvas" && config.context {
            result.raw.variant = 2;
            result.raw.minimum = config.width as i32;
            result.raw.maximum = config.height as i32;
        } else if node.kind == "Canvas" {
            // Raw bounded drawing commands: rows of 8 integers, not normalized.
            if let ControlValue::Rows(rows) = value {
                for row in rows {
                    result.points.extend(row.iter().map(|n| n.round() as i32));
                }
                result.raw.series_count = rows.len() as u32;
                result.raw.point_count = 8;
            }
        }
        result.raw.string_value = result.value.as_ptr();
        result.raw.placeholder = result.placeholder.as_ptr();
        result.raw.options = result.options.as_ptr();
        result.raw.label = result.label.as_ptr();
        result.raw.points = result.points.as_ptr();
        result.raw.series_colors = result.colors.as_ptr();
        result
    }
}

/// Without native controls the native bridge reads only the input flags of
/// Button and Slider widgets; every other field stays empty.
#[cfg(not(feature = "native-controls"))]
pub(super) struct Data {
    pub raw: native::Control,
}
#[cfg(not(feature = "native-controls"))]
impl Data {
    #[inline(always)]
    pub fn new(node: &Node, native_input: bool, enabled: bool) -> Self {
        let null = std::ptr::null();
        Self {
            raw: native::Control {
                enabled: enabled.into(),
                interactive: node.interactive.into(),
                native_input: native_input.into(),
                string_value: null,
                placeholder: null,
                options: null,
                label: null,
                max_length: 0,
                password: 0,
                keyboard: 0,
                minimum: 0,
                maximum: 0,
                selected: 0,
                variant: 0,
                direction: 0,
                series_count: 0,
                point_count: 0,
                points: std::ptr::null(),
                series_colors: std::ptr::null(),
            },
        }
    }
}
