// SilicTS borrowed owner-thread host state. Project license not yet selected.
//! Local hosts do not need to encode the diagnostic snapshot protocol to inspect
//! completed events. These views borrow the runtime until its next mutation.
use super::{widgets, Runtime};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum WidgetValue<'a> {
    None,
    Bool(bool),
    Number(f64),
    Text(&'a str),
    Chart(&'a [Vec<f64>]),
    Canvas(super::canvas::View<'a>),
}

#[derive(Clone, Copy, Debug)]
pub struct WidgetView<'a> {
    pub id: usize,
    pub parent: Option<usize>,
    pub kind: &'static str,
    pub text: &'a str,
    /// Compiled UVM37 style record (docs/spec/package-v37.md), validated at load.
    pub style: &'a [u8],
    /// Changes whenever a reactive style binding rewrites `style`; 0 means
    /// the compiled record. Hosts re-resolve styles only when it differs.
    pub style_revision: u32,
    pub visible: Option<bool>,
    pub enabled: bool,
    pub clickable: bool,
    pub value: WidgetValue<'a>,
    pub variant: Option<&'static str>,
    /// Compiled UVM37 native-control configuration record, validated at load.
    pub config: Option<&'a [u8]>,
    pub font_family: Option<usize>,
    pub asset: Option<usize>,
    pub fit: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogView<'a> {
    pub level: &'static str,
    pub message: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FailureView<'a> {
    pub kind: &'static str,
    pub name: &'static str,
    pub message: &'a str,
    pub function: &'a str,
    pub pc: usize,
    pub phase: &'static str,
}

/// A typed input event delivered by a local host. Firmware uses these
/// directly; text commands remain for the simulator protocol and test mode.
#[derive(Clone, Debug, PartialEq)]
pub enum HostInput<'a> {
    /// A Button tap.
    Click(usize),
    /// A Slider value from 0 to 100.
    Change { widget: usize, value: f64 },
    /// A native control's typed value (Switch, Checkbox, Dropdown, input text).
    Input { widget: usize, value: InputValue },
    /// Bytes received on a declared UART port: 1..=256 per event.
    Serial { port: usize, bytes: &'a [u8] },
}

/// The value a native control reports.
#[derive(Clone, Debug, PartialEq)]
pub enum InputValue {
    Bool(bool),
    Number(f64),
    Text(String),
}

/// A desktop simulator's bench control, injected in place of a physical
/// signal. Firmware never constructs these: its GPIO, ADC and counters are
/// real hardware, so it builds without the `simulation` feature.
#[cfg(feature = "simulation")]
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SimulatedInput {
    /// Drive a declared input GPIO high or low.
    Gpio { pin: usize, high: bool },
    /// A raw 12-bit ADC sample on a declared ADC pin.
    Adc { pin: usize, raw: usize },
    /// A pulse-counter total on a declared PCNT pin.
    Pcnt { pin: usize, count: usize },
    /// Signed x4 quadrature edges on an encoder's phase-A pin.
    Encoder { pin: usize, edges: i32 },
    /// Loop an output pin back to an input pin, or an encoder generator to an
    /// encoder.
    Wire { output: usize, input: usize, encoder: bool },
    /// Remove a loopback from an output pin.
    Unwire { output: usize, encoder: bool },
}

/// A command completed without encoding a full application snapshot.
#[derive(Debug, PartialEq, Eq)]
pub enum CommandResult {
    Updated,
    /// Explicit diagnostic asset queries return their binary reply frame.
    Reply(Vec<u8>),
    Quit,
}

impl Runtime {
    /// Deliver one typed input event on the owner, with the same checks and
    /// boundary handling as the equivalent text command but without
    /// formatting or parsing it. `Ok` means the host should refresh.
    pub fn host_input(&mut self, input: HostInput<'_>) -> super::Result<()> {
        self.poll_system();
        self.poll_encoders();
        self.clear_command();
        match input {
            HostInput::Click(widget) => self.click(widget),
            HostInput::Change { widget, value } => self.change(widget, value),
            HostInput::Input { widget, value } => self.input_value(
                widget,
                match value {
                    InputValue::Bool(value) => super::Value::Bool(value),
                    InputValue::Number(value) => super::Value::Number(value),
                    InputValue::Text(value) => super::Value::String(value.into()),
                },
            ),
            HostInput::Serial { port, bytes } => self.serial_bytes(port, bytes),
        }
    }

    /// Apply one simulator bench control, with the same checks as the
    /// equivalent text command but without formatting or parsing it.
    #[cfg(feature = "simulation")]
    pub fn simulate(&mut self, input: SimulatedInput) -> super::Result<()> {
        self.poll_system();
        self.poll_encoders();
        self.clear_command();
        match input {
            SimulatedInput::Gpio { pin, high } => self.set_input(pin, high),
            SimulatedInput::Adc { pin, raw } => self.peripheral_command("adc", pin, Some(raw)),
            SimulatedInput::Pcnt { pin, count } => {
                self.peripheral_command("pcnt", pin, Some(count))
            }
            SimulatedInput::Encoder { pin, edges } => self.encoder_input(pin, edges),
            SimulatedInput::Wire {
                output,
                input,
                encoder,
            } => self.peripheral_command(
                if encoder { "encoder-wire" } else { "wire" },
                output,
                Some(input),
            ),
            SimulatedInput::Unwire { output, encoder } => self.peripheral_command(
                if encoder { "encoder-unwire" } else { "unwire" },
                output,
                None,
            ),
        }
    }

    /// Remount the application, as the `reset` command does, without the text
    /// command parser. Hosts must remount their widgets afterwards.
    pub fn host_reset(&mut self) {
        self.poll_system();
        self.poll_encoders();
        self.clear_command();
        self.reset();
    }

    /// Snapshot weak identities and counters before reset or final disposal.
    /// Invoke the returned check after the old owner has been released.
    #[cfg(not(target_os = "espidf"))]
    pub fn host_disposal_probe(&self) -> impl FnOnce() -> Result<(), String> + 'static {
        let containers = self.native.values.disposal_probe();
        let tasks = &self.native.asynchronous;
        let closures = tasks.closures.to_vec();
        let cells = tasks.cells.to_vec();
        let promises: Vec<_> = tasks.promises.iter().map(std::rc::Rc::downgrade).collect();
        move || {
            containers()?;
            let callbacks = closures.iter().filter(|c| c.strong_count() > 0).count();
            let cells = cells.iter().filter(|c| c.strong_count() > 0).count();
            let promises = promises.iter().filter(|p| p.strong_count() > 0).count();
            if callbacks + cells + promises != 0 {
                return Err(format!("typed disposal retained {callbacks} callbacks, {cells} cells, {promises} promises"));
            }
            Ok(())
        }
    }

    /// Release the application and clear any failure, as the `dispose`
    /// command does, without the text command parser.
    pub fn host_dispose(&mut self) {
        self.poll_system();
        self.poll_encoders();
        self.clear_command();
        self.release();
        self.faulted = false;
        self.failure = None;
    }

    /// Logs from the last completed boundary, in their original order. Reading
    /// does not consume them; the next event/command clears them as before.
    pub fn host_logs(&self) -> impl ExactSizeIterator<Item = LogView<'_>> {
        self.native
            .logs
            .iter()
            .enumerate()
            .map(|(id, message)| LogView {
                level: self.native.log_levels.get(id).copied().unwrap_or("log"),
                message,
            })
    }

    pub fn host_failure(&self) -> Option<FailureView<'_>> {
        self.failure.as_ref().map(|failure| FailureView {
            kind: failure.kind,
            name: failure.name,
            message: &failure.message,
            function: &failure.function,
            pc: failure.pc,
            phase: failure.phase,
        })
    }

    /// Structure, configuration and asset/font references are immutable between
    /// mount/reset. Text, visibility, enabled and value can change, and so can
    /// a style when a reactive binding bumps its `style_revision`.
    /// Disposing/faulting clears the scene. Hosts must remount after reset.
    pub fn host_widgets(&self) -> impl ExactSizeIterator<Item = WidgetView<'_>> {
        self.widgets.iter().enumerate().map(|(id, widget)| {
            let image = self.package.assets.images.get(id).and_then(Option::as_ref);
            let value = if let Some(control) = &widget.control {
                match &control.data {
                    widgets::Data::None => WidgetValue::None,
                    widgets::Data::Bool(value) => WidgetValue::Bool(*value),
                    widgets::Data::Number(value) => WidgetValue::Number(*value),
                    widgets::Data::Text(value) => WidgetValue::Text(value),
                    widgets::Data::Chart(value) => WidgetValue::Chart(value),
                    widgets::Data::Canvas => WidgetValue::Canvas(self.native.canvas.view(id)),
                }
            } else if let Some(progress) = &widget.progress {
                WidgetValue::Number(progress.value)
            } else {
                WidgetValue::None
            };
            WidgetView {
                id,
                parent: widget.parent,
                kind: widgets::NAMES[widget.kind as usize],
                text: &widget.text,
                style: widget.style.bytes(),
                style_revision: widget.style_revision,
                visible: widget.visible,
                enabled: widget.enabled,
                // Buttons were always clickable in the snapshot renderer; their
                // runtime input validation still checks for a handler.
                clickable: widget.kind == 2
                    || ((widget.kind == 5 || widget.kind >= 6)
                        && self.package.events[id].is_some()),
                value,
                variant: widget
                    .progress
                    .as_ref()
                    .map(|p| ["bar", "ring"][p.variant as usize]),
                config: widget
                    .control
                    .as_ref()
                    .map(|control| &*control.config),
                font_family: self
                    .package
                    .assets
                    .fonts
                    .references
                    .get(id)
                    .copied()
                    .flatten(),
                asset: image.map(|image| image.asset),
                fit: image.map(|image| ["contain", "cover", "stretch"][image.fit as usize]),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        tests::{encode, fixture},
        Package,
    };

    fn runtime(budget: u64) -> Runtime {
        Runtime::new(Package::from_bytes(&encode(&fixture())).unwrap(), budget).unwrap()
    }

    #[test]
    fn host_command_path_preserves_frame_protocol_and_state_boundaries() {
        let mut frame_runtime = runtime(0);
        let mut typed_runtime = runtime(0);
        for command in [
            "snapshot",
            "click 2",
            "click 2",
            "change 2 10",
            "input 0 null",
            "gpio 99 1",
            "spi 0 ff",
            "i2c 0 40 ff",
            "serial 0 ff",
            "assets",
            "asset 99",
            "asset x",
            "dispose",
            "click 2",
            "reset",
            "snapshot",
            "quit",
        ] {
            let expected = frame_runtime.command_frame(command);
            let actual = match typed_runtime.command_without_snapshot(command) {
                Ok(CommandResult::Updated) => Some(typed_runtime.snapshot_frame()),
                Ok(CommandResult::Reply(reply)) => Some(reply),
                Ok(CommandResult::Quit) => None,
                Err(error) => Some(crate::protocol::error_frame(&error)),
            };
            assert_eq!(expected, actual, "{command}");
            assert_eq!(
                frame_runtime.snapshot_frame(),
                typed_runtime.snapshot_frame(),
                "state after {command}"
            );
        }
    }

    #[test]
    fn typed_host_input_matches_text_commands() {
        let mut text = runtime(0);
        let mut typed = runtime(0);
        let cases = [
            ("click 2", HostInput::Click(2)),
            ("click 2", HostInput::Click(2)),
            ("click 1", HostInput::Click(1)),
            ("click 99", HostInput::Click(99)),
            ("change 2 10", HostInput::Change { widget: 2, value: 10.0 }),
            (
                "input 0 true",
                HostInput::Input { widget: 0, value: InputValue::Bool(true) },
            ),
            (
                "input 2 text a",
                HostInput::Input { widget: 2, value: InputValue::Text("a".into()) },
            ),
            ("serial 0 ff", HostInput::Serial { port: 0, bytes: &[0xff] }),
        ];
        let run = |text: &mut Runtime, typed: &mut Runtime| {
            for (command, input) in cases.clone() {
                let expected = text.command_without_snapshot(command).map(|_| ());
                assert_eq!(expected, typed.host_input(input), "{command}");
                assert_eq!(
                    text.snapshot_json().unwrap(),
                    typed.snapshot_json().unwrap(),
                    "state after {command}"
                );
            }
        };
        run(&mut text, &mut typed);
        for runtime in [&mut text, &mut typed] {
            runtime.command_without_snapshot("dispose").unwrap();
        }
        run(&mut text, &mut typed);
    }

    #[test]
    fn host_views_borrow_logs_widgets_and_preserve_fault_diagnostics() {
        let mut runtime = runtime(8);
        assert_eq!(runtime.host_widgets().nth(1).unwrap().text, "Count: 0");
        runtime
            .native
            .logs
            .extend(["first".into(), "second".into()]);
        runtime.native.log_levels.extend(["info", "warn"]);
        runtime.native.log_bytes = 11;
        runtime.live_strings += 11;
        let logs = runtime.host_logs().collect::<Vec<_>>();
        assert_eq!(
            logs,
            [
                LogView {
                    level: "info",
                    message: "first"
                },
                LogView {
                    level: "warn",
                    message: "second"
                }
            ]
        );
        assert_eq!(logs[0].message.as_ptr(), runtime.native.logs[0].as_ptr());
        assert_eq!(runtime.host_logs().count(), 2, "read does not consume logs");
        runtime.command_without_snapshot("click 2").unwrap();
        assert!(runtime
            .host_failure()
            .unwrap()
            .message
            .contains("budget exhausted"));
        assert_eq!(runtime.host_widgets().count(), 0);
        assert_eq!(
            runtime.host_logs().count(),
            0,
            "command clears earlier logs"
        );
        runtime.command_without_snapshot("reset").unwrap();
        assert!(runtime.host_failure().is_none());
        assert_eq!(runtime.host_widgets().nth(1).unwrap().text, "Count: 0");
    }
}
