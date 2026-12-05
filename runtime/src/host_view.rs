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
    pub style: &'a str,
    pub visible: Option<bool>,
    pub enabled: bool,
    pub clickable: bool,
    pub value: WidgetValue<'a>,
    pub variant: Option<&'static str>,
    pub config: Option<&'a str>,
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

/// A command completed without encoding a full application snapshot.
#[derive(Debug, PartialEq, Eq)]
pub enum CommandResult {
    Updated,
    /// Explicit diagnostic asset queries still return their protocol response.
    Reply(String),
    Quit,
}

impl Runtime {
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

    /// Structure, style, configuration and asset/font references are immutable
    /// between mount/reset. Only text, visibility, enabled and value can change.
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
                style: &widget.style,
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
                    .map(|control| control.config.as_str()),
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
    fn host_command_path_preserves_json_protocol_and_state_boundaries() {
        let mut json_runtime = runtime(0);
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
            let expected = json_runtime.command(command);
            let actual = match typed_runtime.command_without_snapshot(command) {
                Ok(CommandResult::Updated) => Some(typed_runtime.snapshot_json().unwrap()),
                Ok(CommandResult::Reply(reply)) => Some(reply),
                Ok(CommandResult::Quit) => None,
                Err(error) => Some(crate::error_json(&error)),
            };
            assert_eq!(expected, actual, "{command}");
            assert_eq!(
                json_runtime.snapshot_json().unwrap(),
                typed_runtime.snapshot_json().unwrap(),
                "state after {command}"
            );
        }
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
