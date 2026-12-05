// SilicTS bounded snapshot-to-LVGL control data. Project license not yet selected.
use super::{Node, color, native};
use serde_json::Value;
use std::ffi::CString;

pub(super) fn container(kind: &str) -> bool {
    matches!(kind, "View" | "ScrollView" | "TabView" | "Tab" | "Canvas")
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
fn integer(value: &Value, fallback: i32) -> i32 {
    value.as_f64().unwrap_or(fallback as f64).round() as i32
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

pub(super) fn validate(kind: &str, config: &Value, value: &Value) -> Result<(), String> {
    if !config.is_object() {
        return Err("Native widget config must be an object".into());
    }
    for key in ["placeholder", "label", "title"] {
        if let Some(v) = config.get(key) {
            if v.as_str()
                .is_none_or(|s| s.len() > 4096 || s.contains('\0'))
            {
                return Err(format!("Invalid native widget {key}"));
            }
        }
    }
    let valid = match kind {
        "TextInput" => {
            let max = config["maxLength"].as_u64().unwrap_or(256);
            (1..=1024).contains(&max)
                && value.as_str().is_some_and(|s| {
                    s.len() <= 4096 && !s.contains('\0') && s.chars().count() <= max as usize
                })
        }
        "Switch" | "Checkbox" => value.is_boolean(),
        "Dropdown" => config["options"].as_array().is_some_and(|list| {
            (1..=32).contains(&list.len())
                && list.iter().all(|s| {
                    s.as_str()
                        .is_some_and(|s| s.len() <= 1024 && !s.contains(['\0', '\n']))
                })
                && value.as_u64().is_some_and(|v| (v as usize) < list.len())
        }),
        "Calendar" => {
            let low = integer(&config["minYear"], 1900);
            let high = integer(&config["maxYear"], 2100);
            let date = text(value)
                .split('-')
                .filter_map(|s| s.parse::<i32>().ok())
                .collect::<Vec<_>>();
            (1900..=2100).contains(&low)
                && (low..=2100).contains(&high)
                && text(value).len() == 10
                && date.len() == 3
                && (low..=high).contains(&date[0])
                && (1..=12).contains(&date[1])
                && (1..=31).contains(&date[2])
        }
        "Chart" => config["series"].as_array().is_some_and(|series| {
            (1..=8).contains(&series.len())
                && series.iter().all(|s| color(text(&s["color"])).is_ok())
                && value.as_array().is_some_and(|rows| {
                    rows.len() == series.len()
                        && rows.iter().all(|row| {
                            row.as_array().is_some_and(|points| {
                                (1..=256).contains(&points.len())
                                    && points
                                        .iter()
                                        .all(|p| p.as_f64().is_some_and(f64::is_finite))
                            })
                        })
                })
        }),
        "Gauge" => value.as_f64().is_some_and(|n| {
            n.is_finite()
                && n >= config["minimum"].as_f64().unwrap_or(0.0)
                && n <= config["maximum"].as_f64().unwrap_or(100.0)
        }),
        "Canvas" if config["mode"] == "2d" => {
            let valid = config["capacity"]
                .as_u64()
                .is_some_and(|n| (1..=1024).contains(&n))
                && config["width"]
                    .as_u64()
                    .is_some_and(|n| (1..=1024).contains(&n))
                && config["height"]
                    .as_u64()
                    .is_some_and(|n| (1..=1024).contains(&n));
            valid && (value.is_null() || super::canvas::Batch::parse(value).is_ok())
        }
        "Canvas" => {
            let capacity = config["capacity"].as_u64().unwrap_or(32);
            (1..=64).contains(&capacity)
                && (value.is_null()
                    || value.as_array().is_some_and(|rows| {
                        rows.len() <= capacity as usize
                            && rows.iter().all(|row| {
                                row.as_array().is_some_and(|command| {
                                    command.len() == 8
                                        && command
                                            .iter()
                                            .all(|n| n.as_f64().is_some_and(f64::is_finite))
                                        && command[0].as_f64().is_some_and(|n| {
                                            n.fract() == 0.0 && (0.0..=3.0).contains(&n)
                                        })
                                        && command[1..6]
                                            .iter()
                                            .all(|n| n.as_f64().is_some_and(|n| n.abs() <= 4096.0))
                                        && command[6].as_f64().is_some_and(|n| {
                                            n.fract() == 0.0 && (0.0..=16777215.0).contains(&n)
                                        })
                                        && command[7].as_f64().is_some_and(|n| {
                                            n.fract() == 0.0 && (0.0..=256.0).contains(&n)
                                        })
                                })
                            })
                    }))
        }
        "Video" => { let w=config["width"].as_u64().unwrap_or(0);let h=config["height"].as_u64().unwrap_or(0); w>0&&w<=640&&h>0&&h<=480&&w*h<=153600&&value.is_null() },
        "TabView" => value.as_u64().is_some_and(|v| v < 4096),
        "ScrollView" | "Tab" => true,
        _ => false,
    };
    if !valid {
        return Err(format!("Invalid {kind} configuration or value"));
    }
    if matches!(kind, "Chart" | "Gauge") {
        let low = config["minimum"].as_f64().unwrap_or(0.0);
        let high = config["maximum"].as_f64().unwrap_or(100.0);
        if !low.is_finite()
            || !high.is_finite()
            || low >= high
            || low.abs() > 1_000_000_000.0
            || high.abs() > 1_000_000_000.0
        {
            return Err("Invalid native widget range".into());
        }
    }
    Ok(())
}

pub(super) struct Data {
    value: CString,
    placeholder: CString,
    options: CString,
    label: CString,
    points: Vec<i32>,
    colors: Vec<u32>,
    pub raw: native::Control,
}
impl Data {
    pub fn new(node: &Node, native_input: bool, enabled: bool) -> Self {
        let config = &node.config;
        let mut result = Self {
            value: native::string(&if node.kind == "Gauge" {
                node.control_value.to_string()
            } else {
                text(&node.control_value).to_owned()
            }),
            placeholder: native::string(text(&config["placeholder"])),
            options: native::string(
                &config["options"]
                    .as_array()
                    .map(|v| v.iter().map(text).collect::<Vec<_>>().join("\n"))
                    .unwrap_or_default(),
            ),
            label: native::string(text(
                &config[if node.kind == "Tab" { "title" } else { "label" }],
            )),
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
                max_length: integer(&config["maxLength"], 256),
                password: i32::from(config["password"].as_bool().unwrap_or(false)),
                keyboard: i32::from(config["keyboard"].as_bool().unwrap_or(true)),
                minimum: integer(
                    &config[if node.kind == "Calendar" {
                        "minYear"
                    } else {
                        "minimum"
                    }],
                    if node.kind == "Calendar" { 1900 } else { 0 },
                ),
                maximum: integer(
                    &config[if node.kind == "Calendar" {
                        "maxYear"
                    } else {
                        "maximum"
                    }],
                    if node.kind == "Calendar" { 2100 } else { 100 },
                ),
                selected: if node.control_value.is_boolean() {
                    i32::from(node.control_value.as_bool().unwrap())
                } else {
                    integer(&node.control_value, 0)
                },
                variant: i32::from(config["variant"] == "bar"),
                direction: match text(&config["direction"]) {
                    "horizontal" => 1,
                    "both" => 2,
                    _ => 0,
                },
                series_count: 0,
                point_count: 0,
                points: std::ptr::null(),
                series_colors: std::ptr::null(),
            },
        };
        let minimum = config["minimum"].as_f64().unwrap_or(0.0);
        let maximum = config["maximum"].as_f64().unwrap_or(100.0);
        let normalized = |n: f64| {
            (((n - minimum) / (maximum - minimum)) * 10000.0)
                .clamp(-1_000_000.0, 1_000_000.0)
                .round() as i32
        };
        if matches!(node.kind.as_str(), "Chart" | "Gauge") {
            result.raw.minimum = 0;
            result.raw.maximum = 10000;
            if node.kind == "Gauge" {
                result.raw.selected = normalized(node.control_value.as_f64().unwrap());
            }
        }
        if node.kind == "Chart" {
            let rows = node.control_value.as_array().unwrap();
            let count = rows
                .iter()
                .map(|r| r.as_array().unwrap().len())
                .max()
                .unwrap_or(1);
            for row in rows {
                let row = row.as_array().unwrap();
                result.points.extend((0..count).map(|i| {
                    row.get(i)
                        .map_or(i32::MAX, |n| normalized(n.as_f64().unwrap()))
                }));
            }
            result.colors = config["series"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| color(text(&s["color"])).unwrap().argb())
                .collect();
            result.raw.series_count = rows.len() as u32;
            result.raw.point_count = count as u32;
        }
        if node.kind == "Canvas" && config["mode"] == "2d" {
            result.raw.variant = 2;
            result.raw.minimum = integer(&config["width"], 160);
            result.raw.maximum = integer(&config["height"], 160);
        }
        if node.kind == "Canvas" && config["mode"] != "2d" {
            // Raw bounded drawing commands: rows of 8 integers, not normalized.
            if let Some(rows) = node.control_value.as_array() {
                for row in rows {
                    let row = row.as_array().unwrap();
                    result.points.extend(row.iter().map(|n| integer(n, 0)));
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
