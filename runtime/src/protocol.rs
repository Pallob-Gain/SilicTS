// SilicTS binary host protocol: snapshots and command replies.
// Project license not yet selected.
//! Hosts and testers exchange typed binary frames, never JSON. A frame is
//! `00 55 type:u8 length:u32 payload crc32:u32` (little-endian; the CRC-32 of
//! the package format covers type, length and payload). NUL never appears in
//! console text, so test-mode firmware can interleave frames with ordinary
//! logs. In-process hosts pass the typed `Snapshot` and never encode. Static package
//! metadata (application wiring, assets, fonts) is not repeated in snapshots;
//! desktop tools read it from the package. Layout: docs/spec/host-protocol-v1.md.
use super::{widgets, Runtime, Value};

pub const MAGIC: [u8; 2] = [0x00, 0x55];
pub const VERSION: u8 = 1;
/// Upper bound decoders accept for one payload.
pub const MAX_PAYLOAD: usize = 64 << 20;

pub const SNAPSHOT: u8 = 1;
pub const ERROR: u8 = 2;
pub const ASSET: u8 = 3;
pub const ASSETS: u8 = 4;
pub const BENCHMARK: u8 = 5;

/// Widget flags in snapshot records.
pub const WIDGET_VISIBLE_PRESENT: u8 = 1;
pub const WIDGET_VISIBLE: u8 = 2;
pub const WIDGET_ENABLED: u8 = 4;
pub const WIDGET_CLICKABLE: u8 = 8;
pub const WIDGET_FONT: u8 = 16;
pub const WIDGET_PROGRESS: u8 = 32;
pub const WIDGET_IMAGE: u8 = 64;
pub const WIDGET_CONTROL: u8 = 128;

/// Scalar tags shared by states and native control values.
pub const NULL: u8 = 0;
pub const FALSE: u8 = 1;
pub const TRUE: u8 = 2;
pub const NUMBER: u8 = 3;
pub const STRING: u8 = 4;
/// UVM24 typed number: kind byte and canonical bits.
pub const PRIMITIVE: u8 = 5;
pub const CHART: u8 = 6;
pub const CANVAS: u8 = 7;

/// Update property codes.
pub const UPDATE_TEXT: u8 = 0;
pub const UPDATE_VISIBLE: u8 = 1;
pub const UPDATE_VALUE: u8 = 2;
pub const UPDATE_ENABLED: u8 = 3;
pub const UPDATE_CONTROL: u8 = 4;
pub const UPDATE_STYLE: u8 = 5;

/// Log level codes.
pub const LOG_LEVELS: [&str; 5] = ["log", "info", "warn", "error", "debug"];

/// Little-endian payload writer.
pub struct Writer<'a>(pub &'a mut Vec<u8>);

impl Writer<'_> {
    pub fn u8(&mut self, value: u8) {
        self.0.push(value);
    }
    pub fn u16(&mut self, value: u16) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }
    pub fn u32(&mut self, value: u32) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }
    pub fn u64(&mut self, value: u64) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }
    pub fn f32(&mut self, value: f32) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }
    pub fn f64(&mut self, value: f64) {
        self.0.extend_from_slice(&value.to_le_bytes());
    }
    /// Counts and short names saturate at the field width; the runtime's own
    /// limits keep real values far below them.
    pub fn count(&mut self, value: usize) {
        self.u16(value.min(u16::MAX as usize) as u16);
    }
    pub fn name(&mut self, value: &str) {
        let bytes = &value.as_bytes()[..value.len().min(u16::MAX as usize)];
        self.u16(bytes.len() as u16);
        self.0.extend_from_slice(bytes);
    }
    pub fn bytes(&mut self, value: &[u8]) {
        self.u32(value.len() as u32);
        self.0.extend_from_slice(value);
    }
    pub fn text(&mut self, value: &str) {
        self.bytes(value.as_bytes());
    }
}

/// Wrap a payload in a stream frame.
pub fn frame(kind: u8, payload: &[u8], out: &mut Vec<u8>) {
    out.extend_from_slice(&MAGIC);
    let start = out.len();
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    let crc = super::crc32(&out[start..]);
    out.extend_from_slice(&crc.to_le_bytes());
}

/// A complete error frame.
pub fn error_frame(message: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(message.len() + 11);
    frame(ERROR, message.as_bytes(), &mut out);
    out
}

/// A state value as the protocol carries it: other values as their display text.
fn state_scalar(value: &Value) -> Scalar {
    match value {
        Value::Null => Scalar::Null,
        Value::Bool(value) => Scalar::Bool(*value),
        Value::Number(value) => Scalar::Number(*value),
        Value::Primitive(k, bits) => Scalar::Primitive {
            kind: *k,
            bits: bits.0,
        },
        other => Scalar::Text(other.display()),
    }
}

impl Runtime {
    /// The owned, typed snapshot of the live runtime. In-process hosts (the
    /// GTK simulator's worker) hand it across threads as is; only stream
    /// hosts encode it, and firmware mounts `host_widgets` without either.
    pub fn snapshot(&self) -> Snapshot {
        let hardware = self.package.hardware.as_ref();
        let states = self
            .states
            .iter()
            .enumerate()
            .map(|(id, value)| (self.package.states[id].name.to_string(), state_scalar(value)))
            .collect();
        let widgets = self
            .widgets
            .iter()
            .enumerate()
            .map(|(id, widget)| {
                let image = self.package.assets.images.get(id).and_then(Option::as_ref);
                WidgetRecord {
                    kind: widget.kind,
                    parent: widget.parent,
                    text: widget.text.to_string(),
                    style: widget.style.bytes().to_vec(),
                    style_revision: widget.style_revision,
                    visible: widget.visible,
                    enabled: widget.enabled,
                    clickable: widget.kind == 2
                        || ((widget.kind == 5 || widget.kind >= 6)
                            && self.package.events[id].is_some()),
                    font_family: self
                        .package
                        .assets
                        .fonts
                        .references
                        .get(id)
                        .copied()
                        .flatten(),
                    progress: widget
                        .progress
                        .as_ref()
                        .map(|progress| (progress.variant, progress.value)),
                    image: image.map(|image| (image.asset, image.fit)),
                    control: widget
                        .control
                        .as_ref()
                        .map(|control| (control.config.to_vec(), self.control_scalar(id, &control.data))),
                }
            })
            .collect();
        let updates = self
            .updates
            .iter()
            .map(|(id, property, _)| {
                let code = match property {
                    super::Property::Text => UPDATE_TEXT,
                    super::Property::Visible => UPDATE_VISIBLE,
                    super::Property::Value => UPDATE_VALUE,
                    super::Property::Enabled => UPDATE_ENABLED,
                    super::Property::Style(_) => UPDATE_STYLE,
                    _ => UPDATE_CONTROL,
                };
                (*id, code)
            })
            .collect();
        let gpio = match hardware {
            Some(hardware) => (0..self.native.gpio_values.len())
                .map(|id| Gpio {
                    pin: hardware.gpios[id].pin as u16,
                    mode: self.native.gpio_modes[id].as_u8(),
                    value: self.native.gpio_values[id],
                })
                .collect(),
            None => Vec::new(),
        };
        let logs = self
            .native
            .logs
            .iter()
            .enumerate()
            .map(|(index, message)| {
                let level = self.native.log_levels.get(index).copied().unwrap_or("log");
                Log {
                    level: LOG_LEVELS.iter().position(|name| *name == level).unwrap_or(0) as u8,
                    text: message.clone(),
                }
            })
            .collect();
        let serial = match hardware {
            Some(hardware) => self
                .native
                .serial
                .iter()
                .enumerate()
                .map(|(id, state)| Serial {
                    port: hardware.uarts[id].port,
                    rx_pending: state.rx.len() as u32,
                    tx: state.tx.clone(),
                })
                .collect(),
            None => Vec::new(),
        };
        let failure = self.failure.as_ref().map(|failure| Failure {
            kind: failure.kind.into(),
            name: failure.name.into(),
            message: failure.message.clone(),
            function: failure.function.clone(),
            pc: failure.pc as u32,
            phase: failure.phase.into(),
        });
        let (peripherals, wires) = self.native.peripherals.snapshot();
        Snapshot {
            disposed: self.disposed,
            faulted: self.faulted,
            states,
            widgets,
            updates,
            instructions: self.metrics.instructions,
            bindings_evaluated: self.metrics.bindings_evaluated as u32,
            subscriptions: self
                .dependencies
                .iter()
                .flatten()
                .map(|word| word.count_ones())
                .sum(),
            display_brightness: self.native.display_brightness,
            gpio,
            logs,
            serial,
            failure,
            peripherals,
            wires,
        }
    }

    fn control_scalar(&self, id: usize, data: &widgets::Data) -> Scalar {
        match data {
            widgets::Data::None => Scalar::Null,
            widgets::Data::Bool(value) => Scalar::Bool(*value),
            widgets::Data::Number(value) => Scalar::Number(*value),
            widgets::Data::Text(value) => Scalar::Text(value.to_string()),
            widgets::Data::Chart(series) => Scalar::Chart(series.to_vec()),
            widgets::Data::Canvas => {
                let view = self.native.canvas.view(id);
                Scalar::Canvas {
                    first_sequence: view.first_sequence,
                    commands: view.commands.to_vec(),
                }
            }
        }
    }

    /// Encode the snapshot payload (without a stream frame) into `out`.
    pub fn snapshot_payload(&self, out: &mut Vec<u8>) {
        self.snapshot().encode(out);
    }

    /// One complete snapshot stream frame.
    pub fn snapshot_frame(&self) -> Vec<u8> {
        let mut payload = Vec::with_capacity(256 + self.widgets.len() * 48);
        self.snapshot_payload(&mut payload);
        let mut out = Vec::with_capacity(payload.len() + 11);
        frame(SNAPSHOT, &payload, &mut out);
        out
    }

    /// Execute one console command and return its reply frame; None means quit.
    pub fn command_frame(&mut self, command: &str) -> Option<Vec<u8>> {
        use super::host_view::CommandResult;
        Some(match self.command_without_snapshot(command) {
            Ok(CommandResult::Quit) => return None,
            Ok(CommandResult::Reply(reply)) => reply,
            Ok(CommandResult::Updated) => self.snapshot_frame(),
            Err(error) => error_frame(&error),
        })
    }
}

/// Bounded little-endian payload reader.
pub struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, at: 0 }
    }
    fn take(&mut self, length: usize) -> Result<&'a [u8], String> {
        let end = self
            .at
            .checked_add(length)
            .filter(|end| *end <= self.bytes.len())
            .ok_or("Truncated protocol payload")?;
        let bytes = &self.bytes[self.at..end];
        self.at = end;
        Ok(bytes)
    }
    fn array<const N: usize>(&mut self) -> Result<[u8; N], String> {
        Ok(self.take(N)?.try_into().unwrap())
    }
    pub fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    pub fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.array()?))
    }
    pub fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.array()?))
    }
    pub fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(self.array()?))
    }
    pub fn f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_le_bytes(self.array()?))
    }
    pub fn f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_le_bytes(self.array()?))
    }
    pub fn name(&mut self) -> Result<&'a str, String> {
        let length = self.u16()? as usize;
        std::str::from_utf8(self.take(length)?).map_err(|_| "Invalid protocol text".into())
    }
    pub fn bytes(&mut self) -> Result<&'a [u8], String> {
        let length = self.u32()? as usize;
        self.take(length)
    }
    pub fn text(&mut self) -> Result<&'a str, String> {
        std::str::from_utf8(self.bytes()?).map_err(|_| "Invalid protocol text".into())
    }
    pub fn finish(&self) -> Result<(), String> {
        if self.at == self.bytes.len() {
            Ok(())
        } else {
            Err("Trailing protocol payload bytes".into())
        }
    }
}

/// Owned state or control value of a decoded snapshot.
#[derive(Clone, Debug, PartialEq)]
pub enum Scalar {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    /// UVM24 typed number: kind and canonical bits.
    Primitive { kind: u8, bits: u64 },
    Chart(Vec<Vec<f64>>),
    Canvas {
        first_sequence: u64,
        commands: Vec<super::canvas::Command>,
    },
}

impl Scalar {
    fn encode(&self, w: &mut Writer<'_>) {
        match self {
            Self::Null => w.u8(NULL),
            Self::Bool(value) => w.u8(if *value { TRUE } else { FALSE }),
            Self::Number(value) => {
                w.u8(NUMBER);
                w.f64(*value);
            }
            Self::Text(value) => {
                w.u8(STRING);
                w.text(value);
            }
            Self::Primitive { kind, bits } => {
                w.u8(PRIMITIVE);
                w.u8(*kind);
                w.u64(*bits);
            }
            Self::Chart(series) => {
                w.u8(CHART);
                w.u8(series.len() as u8);
                for points in series {
                    w.u16(points.len() as u16);
                    for point in points {
                        w.f64(*point);
                    }
                }
            }
            Self::Canvas {
                first_sequence,
                commands,
            } => {
                w.u8(CANVAS);
                w.u64(*first_sequence);
                w.u16(commands.len() as u16);
                for command in commands {
                    w.u32(command.opcode);
                    w.u32(command.flags);
                    for argument in command.args {
                        w.f32(argument);
                    }
                    w.u32(command.color);
                }
            }
        }
    }

    fn decode(reader: &mut Reader<'_>) -> Result<Self, String> {
        Ok(match reader.u8()? {
            NULL => Self::Null,
            FALSE => Self::Bool(false),
            TRUE => Self::Bool(true),
            NUMBER => Self::Number(reader.f64()?),
            STRING => Self::Text(reader.text()?.to_owned()),
            PRIMITIVE => Self::Primitive {
                kind: reader.u8()?,
                bits: reader.u64()?,
            },
            CHART => {
                let series = reader.u8()? as usize;
                let mut rows = Vec::with_capacity(series);
                for _ in 0..series {
                    let points = reader.u16()? as usize;
                    rows.push((0..points).map(|_| reader.f64()).collect::<Result<_, _>>()?);
                }
                Self::Chart(rows)
            }
            CANVAS => {
                let first_sequence = reader.u64()?;
                let count = reader.u16()? as usize;
                if count > super::canvas::MAX_COMMANDS {
                    return Err("Too many Canvas commands".into());
                }
                let mut commands = Vec::with_capacity(count);
                for _ in 0..count {
                    let (opcode, flags) = (reader.u32()?, reader.u32()?);
                    let mut args = [0.0; 8];
                    for arg in &mut args {
                        *arg = reader.f32()?;
                    }
                    commands.push(super::canvas::Command {
                        opcode,
                        flags,
                        args,
                        color: reader.u32()?,
                    });
                }
                Self::Canvas {
                    first_sequence,
                    commands,
                }
            }
            tag => return Err(format!("Invalid protocol value tag {tag}")),
        })
    }
}

/// One decoded widget record.
#[derive(Clone, Debug, PartialEq)]
pub struct WidgetRecord {
    pub kind: u8,
    pub parent: Option<usize>,
    pub text: String,
    /// Compiled UVM37 style record, including reactive style writes.
    pub style: Vec<u8>,
    pub style_revision: u32,
    pub visible: Option<bool>,
    pub enabled: bool,
    pub clickable: bool,
    pub font_family: Option<usize>,
    /// Progress variant and value.
    pub progress: Option<(u8, f64)>,
    /// Image asset and fit.
    pub image: Option<(usize, u8)>,
    /// Native control configuration record and value.
    pub control: Option<(Vec<u8>, Scalar)>,
}

impl Gpio {
    pub fn mode_name(&self) -> &'static str {
        GPIO_MODES.get(self.mode as usize).copied().unwrap_or("input")
    }
    pub fn is_input(&self) -> bool {
        self.mode < 3
    }
}

impl std::fmt::Display for Scalar {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Null => f.write_str("null"),
            Self::Bool(value) => write!(f, "{value}"),
            Self::Number(value) => write!(f, "{value}"),
            Self::Text(value) => write!(f, "{value:?}"),
            Self::Primitive { kind, bits } => {
                // Show the actual typed value in the desktop inspector without
                // changing the encoded kind, bit pattern or firmware formatter.
                #[cfg(not(target_os = "espidf"))]
                if let Ok(value) = crate::primitives::Primitive::new(*kind, *bits) {
                    return f.write_str(&value.display());
                }
                write!(f, "<numeric kind {kind}: {bits:#x}>")
            }
            Self::Chart(rows) => write!(f, "{rows:?}"),
            Self::Canvas { commands, .. } => write!(f, "<{} canvas commands>", commands.len()),
        }
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} {}: {} ({} in {}, pc {})",
            self.kind, self.name, self.message, self.phase, self.function, self.pc
        )
    }
}

impl WidgetRecord {
    pub fn kind_name(&self) -> &'static str {
        widgets::NAMES[self.kind as usize]
    }
}

pub const GPIO_MODES: [&str; 5] = [
    "input",
    "input-pullup",
    "input-pulldown",
    "output",
    "output-open-drain",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Gpio {
    pub pin: u16,
    /// `platform::GpioMode` code: input, input-pullup, input-pulldown,
    /// output, output-open-drain.
    pub mode: u8,
    pub value: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Log {
    /// Index into `LOG_LEVELS`.
    pub level: u8,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Serial {
    pub port: u8,
    pub rx_pending: u32,
    /// Bytes written since the previous snapshot.
    pub tx: Vec<u8>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Failure {
    pub kind: String,
    pub name: String,
    pub message: String,
    pub function: String,
    pub pc: u32,
    pub phase: String,
}

/// Live peripheral status; fields not reported by a kind stay zero.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Peripheral {
    /// 0 adc, 1 ledc, 2 pcnt, 3 mcpwm, 4 rmt, 5 encoder, 6 encoder-generator.
    pub kind: u8,
    pub pin: u16,
    pub pin_b: Option<u16>,
    pub raw: u16,
    pub duty: f64,
    pub count: i32,
    pub overflow: bool,
    pub transmissions: u64,
    pub symbol_count: u32,
    pub duration_us: f64,
    pub running: bool,
    pub direction: i32,
    pub frequency: u32,
}

pub const PERIPHERAL_KINDS: [&str; 7] = [
    "adc",
    "ledc",
    "pcnt",
    "mcpwm",
    "rmt",
    "encoder",
    "encoder-generator",
];

/// The owned, typed form of a snapshot: captured from a live runtime with
/// `Runtime::snapshot`, encoded with `encode` and read back with `decode`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    pub disposed: bool,
    pub faulted: bool,
    pub states: Vec<(String, Scalar)>,
    pub widgets: Vec<WidgetRecord>,
    /// Widget ID and update code of each property changed by the last command.
    pub updates: Vec<(usize, u8)>,
    pub instructions: u64,
    pub bindings_evaluated: u32,
    pub subscriptions: u32,
    pub display_brightness: Option<f64>,
    pub gpio: Vec<Gpio>,
    pub logs: Vec<Log>,
    pub serial: Vec<Serial>,
    pub failure: Option<Failure>,
    pub peripherals: Vec<Peripheral>,
    /// Simulated loopback wires: output pin, input pin.
    pub wires: Vec<(u16, u16)>,
}

impl Snapshot {
    /// Encode this snapshot as a protocol payload (docs/spec/host-protocol-v1.md).
    pub fn encode(&self, out: &mut Vec<u8>) {
        let mut w = Writer(out);
        w.u8(VERSION);
        w.u8(u8::from(self.disposed) | u8::from(self.faulted) << 1);
        w.count(self.states.len());
        for (name, value) in &self.states {
            w.name(name);
            value.encode(&mut w);
        }
        w.count(self.widgets.len());
        for widget in &self.widgets {
            w.u8(widget.kind);
            w.u16(widget.parent.map_or(u16::MAX, |parent| parent as u16));
            w.text(&widget.text);
            w.u8(widget.style.len() as u8);
            w.0.extend_from_slice(&widget.style);
            w.u32(widget.style_revision);
            let mut flags = 0;
            if let Some(visible) = widget.visible {
                flags |= WIDGET_VISIBLE_PRESENT | if visible { WIDGET_VISIBLE } else { 0 };
            }
            if widget.enabled {
                flags |= WIDGET_ENABLED;
            }
            if widget.clickable {
                flags |= WIDGET_CLICKABLE;
            }
            if widget.font_family.is_some() {
                flags |= WIDGET_FONT;
            }
            if widget.progress.is_some() {
                flags |= WIDGET_PROGRESS;
            }
            if widget.image.is_some() {
                flags |= WIDGET_IMAGE;
            }
            if widget.control.is_some() {
                flags |= WIDGET_CONTROL;
            }
            w.u8(flags);
            if let Some(family) = widget.font_family {
                w.u8(family as u8);
            }
            if let Some((variant, value)) = widget.progress {
                w.u8(variant);
                w.f64(value);
            }
            if let Some((asset, fit)) = widget.image {
                w.u16(asset as u16);
                w.u8(fit);
            }
            if let Some((config, value)) = &widget.control {
                w.u16(config.len() as u16);
                w.0.extend_from_slice(config);
                value.encode(&mut w);
            }
        }
        w.count(self.updates.len());
        for &(id, code) in &self.updates {
            w.u16(id as u16);
            w.u8(code);
        }
        w.u64(self.instructions);
        w.u32(self.bindings_evaluated);
        w.u32(self.subscriptions);
        // NaN means the display has no brightness control.
        w.f64(self.display_brightness.unwrap_or(f64::NAN));
        w.count(self.gpio.len());
        for gpio in &self.gpio {
            w.u16(gpio.pin);
            w.u8(gpio.mode);
            w.u8(u8::from(gpio.value));
        }
        w.count(self.logs.len());
        for log in &self.logs {
            w.u8(log.level);
            w.text(&log.text);
        }
        w.count(self.serial.len());
        for serial in &self.serial {
            w.u8(serial.port);
            w.u32(serial.rx_pending);
            w.bytes(&serial.tx);
        }
        match &self.failure {
            Some(failure) => {
                w.u8(1);
                w.name(&failure.kind);
                w.name(&failure.name);
                w.text(&failure.message);
                w.name(&failure.function);
                w.u32(failure.pc);
                w.name(&failure.phase);
            }
            None => w.u8(0),
        }
        w.count(self.peripherals.len());
        for p in &self.peripherals {
            w.u8(p.kind);
            w.u16(p.pin);
            w.u16(p.pin_b.unwrap_or(u16::MAX));
            match p.kind {
                0 => w.u16(p.raw),
                1 | 3 => w.f64(p.duty),
                2 | 5 => {
                    w.u32(p.count as u32);
                    if p.kind == 5 {
                        w.u8(u8::from(p.overflow));
                    }
                }
                4 => {
                    w.u64(p.transmissions);
                    w.u32(p.symbol_count);
                    w.f64(p.duration_us);
                }
                6 => {
                    w.u8(u8::from(p.running));
                    w.u32(p.direction as u32);
                    w.u32(p.frequency);
                    w.u64(p.transmissions);
                    w.f64(p.duration_us);
                }
                _ => {}
            }
        }
        w.count(self.wires.len());
        for &(output, input) in &self.wires {
            w.u16(output);
            w.u16(input);
        }
    }

    pub fn decode(payload: &[u8]) -> Result<Self, String> {
        let mut r = Reader::new(payload);
        if r.u8()? != VERSION {
            return Err("Unsupported snapshot version".into());
        }
        let flags = r.u8()?;
        let mut snapshot = Snapshot {
            disposed: flags & 1 != 0,
            faulted: flags & 2 != 0,
            ..Self::default()
        };
        for _ in 0..r.u16()? {
            let name = r.name()?.to_owned();
            snapshot.states.push((name, Scalar::decode(&mut r)?));
        }
        let count = r.u16()? as usize;
        for id in 0..count {
            let kind = r.u8()?;
            if kind as usize >= widgets::NAMES.len() {
                return Err("Invalid snapshot widget kind".into());
            }
            let parent = match r.u16()? {
                u16::MAX => None,
                parent if (parent as usize) < id => Some(parent as usize),
                _ => return Err("Invalid snapshot widget parent".into()),
            };
            let text = r.text()?.to_owned();
            let length = r.u8()? as usize;
            let style = r.take(length)?.to_vec();
            let style_revision = r.u32()?;
            let bits = r.u8()?;
            let font_family = if bits & WIDGET_FONT != 0 {
                Some(r.u8()? as usize)
            } else {
                None
            };
            let progress = if bits & WIDGET_PROGRESS != 0 {
                Some((r.u8()?, r.f64()?))
            } else {
                None
            };
            let image = if bits & WIDGET_IMAGE != 0 {
                Some((r.u16()? as usize, r.u8()?))
            } else {
                None
            };
            let control = if bits & WIDGET_CONTROL != 0 {
                let length = r.u16()? as usize;
                let config = r.take(length)?.to_vec();
                Some((config, Scalar::decode(&mut r)?))
            } else {
                None
            };
            snapshot.widgets.push(WidgetRecord {
                kind,
                parent,
                text,
                style,
                style_revision,
                visible: (bits & WIDGET_VISIBLE_PRESENT != 0).then_some(bits & WIDGET_VISIBLE != 0),
                enabled: bits & WIDGET_ENABLED != 0,
                clickable: bits & WIDGET_CLICKABLE != 0,
                font_family,
                progress,
                image,
                control,
            });
        }
        for _ in 0..r.u16()? {
            let id = r.u16()? as usize;
            if id >= count {
                return Err("Invalid snapshot update".into());
            }
            snapshot.updates.push((id, r.u8()?));
        }
        snapshot.instructions = r.u64()?;
        snapshot.bindings_evaluated = r.u32()?;
        snapshot.subscriptions = r.u32()?;
        let brightness = r.f64()?;
        snapshot.display_brightness = (!brightness.is_nan()).then_some(brightness);
        for _ in 0..r.u16()? {
            snapshot.gpio.push(Gpio {
                pin: r.u16()?,
                mode: r.u8()?,
                value: r.u8()? != 0,
            });
        }
        for _ in 0..r.u16()? {
            let level = r.u8()?;
            snapshot.logs.push(Log {
                level,
                text: r.text()?.to_owned(),
            });
        }
        for _ in 0..r.u16()? {
            snapshot.serial.push(Serial {
                port: r.u8()?,
                rx_pending: r.u32()?,
                tx: r.bytes()?.to_vec(),
            });
        }
        if r.u8()? != 0 {
            snapshot.failure = Some(Failure {
                kind: r.name()?.to_owned(),
                name: r.name()?.to_owned(),
                message: r.text()?.to_owned(),
                function: r.name()?.to_owned(),
                pc: r.u32()?,
                phase: r.name()?.to_owned(),
            });
        }
        for _ in 0..r.u16()? {
            let kind = r.u8()?;
            let pin = r.u16()?;
            let pin_b = Some(r.u16()?).filter(|pin| *pin != u16::MAX);
            let mut p = Peripheral {
                kind,
                pin,
                pin_b,
                ..Peripheral::default()
            };
            match kind {
                0 => p.raw = r.u16()?,
                1 | 3 => p.duty = r.f64()?,
                2 | 5 => {
                    p.count = r.u32()? as i32;
                    if kind == 5 {
                        p.overflow = r.u8()? != 0;
                    }
                }
                4 => {
                    p.transmissions = r.u64()?;
                    p.symbol_count = r.u32()?;
                    p.duration_us = r.f64()?;
                }
                6 => {
                    p.running = r.u8()? != 0;
                    p.direction = r.u32()? as i32;
                    p.frequency = r.u32()?;
                    p.transmissions = r.u64()?;
                    p.duration_us = r.f64()?;
                }
                _ => return Err("Invalid snapshot peripheral kind".into()),
            }
            snapshot.peripherals.push(p);
        }
        for _ in 0..r.u16()? {
            snapshot.wires.push((r.u16()?, r.u16()?));
        }
        r.finish()?;
        Ok(snapshot)
    }

    /// Typed widget views, identical in shape to `Runtime::host_widgets`, so
    /// hosts that receive snapshots mount the renderer exactly as firmware does.
    pub fn widget_views(&self) -> impl ExactSizeIterator<Item = super::host_view::WidgetView<'_>> {
        use super::host_view::{WidgetValue, WidgetView};
        self.widgets.iter().enumerate().map(|(id, widget)| {
            let value = match (&widget.control, widget.progress) {
                (Some((_, value)), _) => match value {
                    Scalar::Null | Scalar::Primitive { .. } => WidgetValue::None,
                    Scalar::Bool(value) => WidgetValue::Bool(*value),
                    Scalar::Number(value) => WidgetValue::Number(*value),
                    Scalar::Text(value) => WidgetValue::Text(value),
                    Scalar::Chart(rows) => WidgetValue::Chart(rows),
                    Scalar::Canvas {
                        first_sequence,
                        commands,
                    } => WidgetValue::Canvas(super::canvas::View {
                        first_sequence: *first_sequence,
                        commands,
                    }),
                },
                (None, Some((_, value))) => WidgetValue::Number(value),
                (None, None) => WidgetValue::None,
            };
            WidgetView {
                id,
                parent: widget.parent,
                kind: widget.kind_name(),
                text: &widget.text,
                style: &widget.style,
                style_revision: widget.style_revision,
                visible: widget.visible,
                enabled: widget.enabled,
                clickable: widget.clickable,
                value,
                variant: widget
                    .progress
                    .map(|(variant, _)| ["bar", "ring"][variant.min(1) as usize]),
                config: widget.control.as_ref().map(|(config, _)| &config[..]),
                font_family: widget.font_family,
                asset: widget.image.map(|(asset, _)| asset),
                fit: widget
                    .image
                    .map(|(_, fit)| ["contain", "cover", "stretch"][fit.min(2) as usize]),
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

    #[test]
    fn snapshot_payload_round_trips_through_the_typed_decoder() {
        let mut runtime =
            Runtime::new(Package::from_bytes(&encode(&fixture())).unwrap(), 100_000).unwrap();
        runtime.command_frame("click 2").unwrap();
        let mut payload = Vec::new();
        runtime.snapshot_payload(&mut payload);
        let snapshot = Snapshot::decode(&payload).unwrap();
        assert_eq!(snapshot, runtime.snapshot(), "the stream carries the typed capture");
        assert!(!snapshot.disposed && !snapshot.faulted);
        assert_eq!(snapshot.states.len(), runtime.states.len());
        assert_eq!(snapshot.widgets.len(), runtime.widgets.len());
        for (decoded, live) in snapshot.widget_views().zip(runtime.host_widgets()) {
            assert_eq!(decoded.kind, live.kind);
            assert_eq!(decoded.parent, live.parent);
            assert_eq!(decoded.text, live.text);
            assert_eq!(decoded.style, live.style);
            assert_eq!(decoded.style_revision, live.style_revision);
            assert_eq!(decoded.visible, live.visible);
            assert_eq!(decoded.enabled, live.enabled);
            assert_eq!(decoded.clickable, live.clickable);
            assert_eq!(format!("{:?}", decoded.value), format!("{:?}", live.value));
        }
        assert_eq!(snapshot.display_brightness, runtime.native.display_brightness);
        assert_eq!(snapshot.updates.len(), runtime.updates.len());
        // Frames carry the same payload behind the magic, type, length and CRC.
        let frame = runtime.snapshot_frame();
        assert_eq!(&frame[..3], &[0, 0x55, SNAPSHOT]);
        assert_eq!(&frame[7..frame.len() - 4], &payload[..]);
        let crc = u32::from_le_bytes(frame[frame.len() - 4..].try_into().unwrap());
        assert_eq!(crc, crate::crc32(&frame[2..frame.len() - 4]));
        for cut in [0, 1, payload.len() / 2, payload.len() - 1] {
            assert!(Snapshot::decode(&payload[..cut]).is_err());
        }
        let error = runtime.command_frame("bogus").unwrap();
        assert_eq!(error[2], ERROR);
    }
}
