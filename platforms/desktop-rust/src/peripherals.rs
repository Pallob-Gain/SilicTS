// uVM peripheral inspector and simulated input controls. Project license not selected.
use super::{Model, button_action, label, note, padded_box};
use gtk::prelude::*;
use serde_json::Value;

struct Row {
    pin: u64,
    kind: String,
    status: gtk::Label,
    duty: Option<gtk::ProgressBar>,
    controls: Vec<gtk::Widget>,
}

pub(super) struct Panel {
    pub content: gtk::Box,
    rows: Vec<Row>,
    adc: Option<(gtk::SpinButton, gtk::Button)>,
    counter: Option<(gtk::SpinButton, gtk::Button)>,
    connect: Option<gtk::Button>,
    encoder: Option<(gtk::SpinButton, gtk::Button)>,
    encoder_connect: Option<gtk::Button>,
}

impl Panel {
    pub fn new(application: &Value, model: &Model) -> Self {
        let content = padded_box();
        content.append(&note("Simulated inputs and application-controlled outputs. Timing and analog behavior are not electrical measurements."));
        let mut panel = Self {
            content,
            rows: Vec::new(),
            adc: None,
            counter: None,
            connect: None,
            encoder: None,
            encoder_connect: None,
        };
        let declarations = application["peripherals"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        for declaration in &declarations {
            let pin = declaration["pin"].as_u64().unwrap_or(0);
            let kind = declaration["kind"].as_str().unwrap_or("").to_owned();
            let title = match kind.as_str() {
                "adc" => "ADC input",
                "ledc" => "LEDC PWM output",
                "mcpwm" => "Motor PWM output",
                "pcnt" => "Pulse counter",
                "rmt" => "RMT pulse output",
                "encoder" => "PCNT quadrature encoder",
                "encoder-generator" => "RMT quadrature generator",
                _ => "Peripheral",
            };
            let group = gtk::Box::new(gtk::Orientation::Vertical, 6);
            group.append(&label(&format!("GPIO {pin} — {title}")));
            if let Some(pin_b) = declaration["pinB"].as_u64() {
                group.append(&label(&format!(
                    "Phase A: GPIO {pin} / Phase B: GPIO {pin_b}"
                )));
            }
            let status = label("Waiting for application");
            status.set_wrap(true);
            status.add_css_class("monospace");
            group.append(&status);
            let mut controls = Vec::new();
            let mut duty = None;
            match kind.as_str() {
                "adc" | "pcnt" | "encoder" => {
                    let adc = kind == "adc";
                    let encoder = kind == "encoder";
                    let input = gtk::SpinButton::with_range(
                        if encoder {
                            -10000.0
                        } else if adc {
                            0.0
                        } else {
                            1.0
                        },
                        if adc { 4095.0 } else { 10000.0 },
                        1.0,
                    );
                    input.set_value(if adc { 0.0 } else { 8.0 });
                    let apply = gtk::Button::with_label(if adc {
                        "Apply ADC input"
                    } else if encoder {
                        "Inject signed x4 edges"
                    } else {
                        "Inject rising pulses"
                    });
                    let field = input.clone();
                    button_action(&apply, model, move |state| {
                        if state.healthy() {
                            state.submit(&format!(
                                "{} {pin} {}",
                                if adc {
                                    "adc"
                                } else if encoder {
                                    "encoder"
                                } else {
                                    "pcnt"
                                },
                                field.value_as_int()
                            ));
                        }
                    });
                    let actions = gtk::Box::new(gtk::Orientation::Horizontal, 8);
                    actions.append(&input);
                    actions.append(&apply);
                    group.append(&actions);
                    group.append(&note(if adc {
                        "Raw 12-bit sample (0–4095); read by the application."
                    } else if encoder {
                        "Four edges per cycle. Positive means A leads B; negative reverses direction."
                    } else {
                        "Adds edges to the simulated counter. The application can clear it."
                    }));
                    if adc && panel.adc.is_none() {
                        panel.adc = Some((input.clone(), apply.clone()));
                    }
                    if !adc && !encoder && panel.counter.is_none() {
                        panel.counter = Some((input.clone(), apply.clone()));
                    }
                    if encoder && panel.encoder.is_none() {
                        panel.encoder = Some((input.clone(), apply.clone()));
                    }
                    controls.extend([input.upcast(), apply.upcast()]);
                }
                "ledc" | "mcpwm" => {
                    let progress = gtk::ProgressBar::new();
                    progress.set_show_text(true);
                    group.append(&progress);
                    group.append(&note(&format!(
                        "{} Hz · duty controlled by application",
                        declaration["frequency"].as_u64().unwrap_or(0)
                    )));
                    duty = Some(progress);
                }
                "rmt" | "encoder-generator" => {
                    let encoder = kind == "encoder-generator";
                    group.append(&note(&format!(
                        "{} {}",
                        declaration["frequency"].as_u64().unwrap_or(0),
                        if encoder {
                            "cycles/second; application controls start, stop and bursts"
                        } else {
                            "ticks/second; finite pulse transmissions"
                        }
                    )));
                    let targets = gtk::ComboBoxText::new();
                    for input in declarations
                        .iter()
                        .filter(|p| p["kind"] == if encoder { "encoder" } else { "pcnt" })
                    {
                        let target = input["pin"].as_u64().unwrap_or(0);
                        targets.append(Some(&target.to_string()), &format!("PCNT GPIO {target}"));
                    }
                    targets.set_active(Some(0));
                    let connect = gtk::Button::with_label("Connect loopback");
                    let target = targets.clone();
                    button_action(&connect, model, move |state| {
                        if let Some(target) = target.active_id().filter(|_| state.healthy()) {
                            state.submit(&format!(
                                "{} {pin} {target}",
                                if encoder { "encoder-wire" } else { "wire" }
                            ));
                        }
                    });
                    let disconnect = gtk::Button::with_label("Disconnect");
                    button_action(&disconnect, model, move |state| {
                        if state.healthy() {
                            state.submit(&format!(
                                "{} {pin}",
                                if encoder { "encoder-unwire" } else { "unwire" }
                            ));
                        }
                    });
                    group.append(&targets);
                    let actions = gtk::Box::new(gtk::Orientation::Horizontal, 8);
                    actions.append(&connect);
                    actions.append(&disconnect);
                    group.append(&actions);
                    group.append(&note(if encoder { "Paired loopback connects A to A and B to B. On hardware use two jumper wires. Counts model elapsed time, not electrical timing." } else { "Loopback connects this output to a declared pulse counter in simulation. On hardware, use a jumper wire." }));
                    if !encoder && panel.connect.is_none() {
                        panel.connect = Some(connect.clone());
                    }
                    if encoder && panel.encoder_connect.is_none() {
                        panel.encoder_connect = Some(connect.clone());
                    }
                    controls.extend([targets.upcast(), connect.upcast(), disconnect.upcast()]);
                }
                _ => {}
            }
            panel.content.append(&group);
            panel
                .content
                .append(&gtk::Separator::new(gtk::Orientation::Horizontal));
            panel.rows.push(Row {
                pin,
                kind,
                status,
                duty,
                controls,
            });
        }
        if panel.rows.is_empty() {
            panel
                .content
                .append(&note("No ADC, PWM, PCNT, MCPWM or RMT resources declared."));
        }
        panel
    }

    pub fn refresh(&self, snapshot: &Value, healthy: bool) {
        for row in &self.rows {
            let value = snapshot["peripherals"]
                .as_array()
                .and_then(|entries| entries.iter().find(|p| p["pin"].as_u64() == Some(row.pin)));
            let text = if !healthy {
                "Unavailable".to_owned()
            } else if let Some(value) = value {
                match row.kind.as_str() {
                    "adc" => format!("Raw sample: {} / 4095", value["raw"]),
                    "pcnt" => format!("Count: {}", value["count"]),
                    "encoder" => format!(
                        "Signed x4 count: {}{}",
                        value["count"],
                        if value["overflow"] == true {
                            " (limit reached)"
                        } else {
                            ""
                        }
                    ),
                    "encoder-generator" => {
                        let wires = snapshot["wires"].as_array();
                        let target = |pin| {
                            wires
                                .and_then(|entries| {
                                    entries
                                        .iter()
                                        .find(|wire| wire["output"].as_u64() == Some(pin))
                                })
                                .and_then(|wire| wire["input"].as_u64())
                        };
                        let connections =
                            match (target(row.pin), value["pinB"].as_u64().and_then(target)) {
                                (Some(a), Some(b)) => {
                                    format!("Loopback: A -> GPIO {a}, B -> GPIO {b}")
                                }
                                _ => "No paired simulated loopback".into(),
                            };
                        format!(
                            "{} / {} cycles/s / direction {}\nCompleted bursts: {}\n{connections}",
                            if value["running"] == true {
                                "Running"
                            } else {
                                "Stopped"
                            },
                            value["frequency"],
                            value["direction"],
                            value["transmissions"]
                        )
                    }
                    "ledc" | "mcpwm" => format!(
                        "Requested duty: {:.2}%",
                        value["duty"].as_f64().unwrap_or(0.0) * 100.0
                    ),
                    "rmt" => {
                        let wire = snapshot["wires"].as_array().and_then(|entries| {
                            entries
                                .iter()
                                .find(|wire| wire["output"].as_u64() == Some(row.pin))
                        });
                        let connection = wire.map_or_else(
                            || "No simulated loopback".to_owned(),
                            |wire| format!("Loopback → GPIO {}", wire["input"]),
                        );
                        format!(
                            "Transmissions: {}\nLast burst: {} symbols, {} µs\n{connection}",
                            value["transmissions"], value["symbolCount"], value["durationUs"]
                        )
                    }
                    _ => String::new(),
                }
            } else {
                "Waiting for application".to_owned()
            };
            row.status.set_text(&text);
            for control in &row.controls {
                control.set_sensitive(healthy);
            }
            if let Some(progress) = &row.duty {
                let fraction = if healthy {
                    value
                        .and_then(|v| v["duty"].as_f64())
                        .unwrap_or(0.0)
                        .clamp(0.0, 1.0)
                } else {
                    0.0
                };
                progress.set_fraction(fraction);
                progress.set_text(Some(&format!("{:.1}%", fraction * 100.0)));
            }
        }
    }

    pub fn smoke_action(&self, phase: usize) -> Result<(), String> {
        match phase {
            1 => {
                let (input, apply) = self.adc.as_ref().ok_or("Missing ADC control")?;
                input.set_value(2048.0);
                apply.emit_clicked();
            }
            2 => {
                let (input, apply) = self
                    .counter
                    .as_ref()
                    .ok_or("Missing pulse counter control")?;
                input.set_value(5.0);
                apply.emit_clicked();
            }
            3 => self
                .connect
                .as_ref()
                .ok_or("Missing RMT loopback control")?
                .emit_clicked(),
            _ => {}
        }
        Ok(())
    }
    pub fn encoder_smoke_action(&self, phase: usize) -> Result<(), String> {
        match phase {
            1 => {
                let (input, apply) = self
                    .encoder
                    .as_ref()
                    .ok_or("Missing encoder input control")?;
                input.set_value(4.0);
                apply.emit_clicked();
            }
            2 => self
                .encoder_connect
                .as_ref()
                .ok_or("Missing paired encoder loopback control")?
                .emit_clicked(),
            _ => {}
        }
        Ok(())
    }
}
