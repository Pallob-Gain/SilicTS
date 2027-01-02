// SilicTS peripheral inspector and simulated input controls. MIT.
use super::{Model, Simulator, button_action, label, note, padded_box};
use gtk::prelude::*;
use serde_json::Value;
use std::{cell::RefCell, collections::VecDeque, rc::Rc};
use uvm_runtime::host_view::SimulatedInput;

// A shared adjustment synchronizes both widgets. Only the latest sample per
// pin matters, and continuously dragging one pin must not starve another.
#[derive(Default)]
struct AdcQueue {
    pending: VecDeque<(usize, usize)>,
}

impl AdcQueue {
    fn set(&mut self, pin: usize, raw: usize) {
        if let Some((_, previous)) = self.pending.iter_mut().find(|(p, _)| *p == pin) {
            *previous = raw;
        } else {
            self.pending.push_back((pin, raw));
        }
    }
}

struct AdcInput {
    pin: usize,
    scale: gtk::Scale,
    field: gtk::SpinButton,
}

impl AdcInput {
    fn new(pin: usize, group: &gtk::Box, queue: Rc<RefCell<AdcQueue>>) -> Self {
        let adjustment = gtk::Adjustment::new(0.0, 0.0, 4095.0, 1.0, 128.0, 0.0);
        let scale = gtk::Scale::new(gtk::Orientation::Horizontal, Some(&adjustment));
        scale.set_hexpand(true);
        scale.set_draw_value(false);
        scale.set_round_digits(0);
        scale.set_tooltip_text(Some("Drag to change the raw 12-bit sample"));
        let field = gtk::SpinButton::new(Some(&adjustment), 1.0, 0);
        field.set_numeric(true);
        field.set_snap_to_ticks(true);
        field.set_width_chars(4);
        field.set_tooltip_text(Some("Enter a value from 0 to 4095 and press Enter"));
        adjustment.connect_value_changed(move |adj| {
            queue.borrow_mut().set(pin, adj.value().round() as usize);
        });
        let actions = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        actions.append(&scale);
        actions.append(&field);
        group.append(&actions);
        Self { pin, scale, field }
    }
}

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
    adc: Vec<AdcInput>,
    adc_queue: Rc<RefCell<AdcQueue>>,
    adc_scene: std::cell::Cell<Option<u64>>,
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
            adc: Vec::new(),
            adc_queue: Rc::default(),
            adc_scene: std::cell::Cell::new(None),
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
                "adc" => {
                    panel
                        .adc
                        .push(AdcInput::new(pin as usize, &group, panel.adc_queue.clone()));
                }
                "pcnt" | "encoder" => {
                    let encoder = kind == "encoder";
                    let min = if encoder { -10000.0 } else { 1.0 };
                    let input = gtk::SpinButton::with_range(min, 10000.0, 1.0);
                    input.set_value(8.0);
                    let apply = gtk::Button::with_label(if encoder {
                        "Inject signed x4 edges"
                    } else {
                        "Inject rising pulses"
                    });
                    let field = input.clone();
                    button_action(&apply, model, move |state| {
                        if state.healthy() {
                            let pin = pin as usize;
                            let value = field.value_as_int();
                            state.submit_simulated(if encoder {
                                SimulatedInput::Encoder { pin, edges: value }
                            } else {
                                SimulatedInput::Pcnt {
                                    pin,
                                    count: value as usize,
                                }
                            });
                        }
                    });
                    let actions = gtk::Box::new(gtk::Orientation::Horizontal, 8);
                    actions.append(&input);
                    actions.append(&apply);
                    group.append(&actions);
                    group.append(&note(if encoder {
                        "Four edges per cycle. Positive means A leads B; negative reverses direction."
                    } else {
                        "Adds edges to the simulated counter. The application can clear it."
                    }));
                    if !encoder && panel.counter.is_none() {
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
                        if let Some(input) = target
                            .active_id()
                            .filter(|_| state.healthy())
                            .and_then(|target| target.parse::<usize>().ok())
                        {
                            state.submit_simulated(SimulatedInput::Wire {
                                output: pin as usize,
                                input,
                                encoder,
                            });
                        }
                    });
                    let disconnect = gtk::Button::with_label("Disconnect");
                    button_action(&disconnect, model, move |state| {
                        if state.healthy() {
                            state.submit_simulated(SimulatedInput::Unwire {
                                output: pin as usize,
                                encoder,
                            });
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

    // Drain at most one ADC change per frame on the existing GTK tick. Never
    // deliver an input from a previous run to a newly mounted application.
    pub fn flush_adc(&self, state: &mut Simulator) {
        if self.adc.is_empty() {
            return;
        }
        let scene = state.healthy().then_some(state.session.scene);
        if self.adc_scene.replace(scene) != scene {
            for control in &self.adc {
                let raw = state
                    .session
                    .snapshot
                    .peripherals
                    .iter()
                    .find(|p| usize::from(p.pin) == control.pin)
                    .map_or(0, |p| p.raw);
                control.field.set_value(f64::from(raw));
                // Discard any uncommitted text even when the raw value is unchanged.
                control.field.set_text(&raw.to_string());
            }
            self.adc_queue.borrow_mut().pending.clear();
        }
        if scene.is_none() || state.session.is_busy() {
            return;
        }
        if let Some((pin, raw)) = self.adc_queue.borrow_mut().pending.pop_front() {
            state.submit_simulated(SimulatedInput::Adc { pin, raw });
        }
    }

    pub fn refresh(&self, state: &Simulator) {
        let snapshot = &state.session.snapshot;
        let healthy = state.healthy();
        let ready = healthy && !state.session.is_busy();
        // Temporary worker activity must not break an in-progress GTK drag.
        for control in &self.adc {
            control.scale.set_sensitive(healthy);
            control.field.set_sensitive(healthy);
        }
        for row in &self.rows {
            let value = snapshot
                .peripherals
                .iter()
                .find(|p| u64::from(p.pin) == row.pin);
            let target = |pin: u16| {
                snapshot
                    .wires
                    .iter()
                    .find(|(output, _)| *output == pin)
                    .map(|(_, input)| *input)
            };
            let text = if !healthy {
                "Unavailable".to_owned()
            } else if let Some(value) = value {
                match row.kind.as_str() {
                    "adc" => format!("Raw sample: {} / 4095", value.raw),
                    "pcnt" => format!("Count: {}", value.count),
                    "encoder" => format!(
                        "Signed x4 count: {}{}",
                        value.count,
                        if value.overflow {
                            " (limit reached)"
                        } else {
                            ""
                        }
                    ),
                    "encoder-generator" => {
                        let connections = match (target(value.pin), value.pin_b.and_then(target)) {
                            (Some(a), Some(b)) => {
                                format!("Loopback: A -> GPIO {a}, B -> GPIO {b}")
                            }
                            _ => "No paired simulated loopback".into(),
                        };
                        format!(
                            "{} / {} cycles/s / direction {}\nCompleted bursts: {}\n{connections}",
                            if value.running { "Running" } else { "Stopped" },
                            value.frequency,
                            value.direction,
                            value.transmissions
                        )
                    }
                    "ledc" | "mcpwm" => format!("Requested duty: {:.2}%", value.duty * 100.0),
                    "rmt" => {
                        let connection = target(value.pin).map_or_else(
                            || "No simulated loopback".to_owned(),
                            |input| format!("Loopback → GPIO {input}"),
                        );
                        format!(
                            "Transmissions: {}\nLast burst: {} symbols, {} µs\n{connection}",
                            value.transmissions, value.symbol_count, value.duration_us
                        )
                    }
                    _ => String::new(),
                }
            } else {
                "Waiting for application".to_owned()
            };
            super::ui::update(&row.status, &text);
            for control in &row.controls {
                control.set_sensitive(ready);
            }
            if let Some(progress) = &row.duty {
                let fraction = if healthy {
                    value.map_or(0.0, |v| v.duty).clamp(0.0, 1.0)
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
                let adc = self.adc.first().ok_or("Missing ADC control")?;
                adc.scale.set_value(1024.0);
                adc.scale.set_value(4095.0);
                if adc.field.value_as_int() != 4095 {
                    return Err("ADC slider did not update the numeric field".into());
                }
                adc.field.set_text("2048");
                adc.field.update();
                if adc.scale.value() != 2048.0 || self.adc_queue.borrow().pending.len() != 1 {
                    return Err("ADC field did not coalesce and synchronize the slider".into());
                }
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

#[cfg(test)]
mod tests {
    use super::AdcQueue;

    #[test]
    fn adc_drag_replaces_pending_samples_without_reordering_pins() {
        let mut inputs = AdcQueue::default();
        inputs.set(2, 123);
        inputs.set(1, 0);
        for raw in 0..=4095 {
            inputs.set(2, raw);
        }
        assert_eq!(inputs.pending.pop_front(), Some((2, 4095)));
        assert_eq!(inputs.pending.pop_front(), Some((1, 0)));
        assert!(inputs.pending.is_empty());
    }
}
