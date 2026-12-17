// SilicTS owner-local Canvas2D capabilities and bounded native command batches.
// Drawing and persistent pixels belong to the renderer, never the VM heap.
#[cfg(feature = "canvas2d")]
use super::{native_async::NativeHandle, NativeState, Value};
use super::{Result, Widget};
#[cfg(feature = "canvas2d")]
use std::collections::BTreeMap;
#[cfg(test)]
use std::fmt::Write;

pub const HANDLE_KIND: u8 = 19;
pub const MAX_COMMANDS: usize = 1024;
pub const MAX_COMMAND_BYTES: usize = 128 * 1024;
#[cfg(feature = "canvas2d")]
const MAX_PATH: usize = 4096;
#[cfg(feature = "canvas2d")]
const MAX_STACK: usize = 32;
#[cfg(feature = "canvas2d")]
const MAX_CLIPS: usize = 16;
#[cfg(feature = "canvas2d")]
const COORD: f32 = 32768.0;

/// Fixed, pointer-free drawing record. Shared structurally with the native
/// renderer; application values never expose this memory or native pointers.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Command {
    pub opcode: u32,
    pub flags: u32,
    pub args: [f32; 8],
    pub color: u32,
}

/// Borrowed committed prefix. Sequence numbers start at one on each mount.
/// Hosts acknowledge only after successful native rendering. Repeated views
/// carry the same sequence identities, so an incremental renderer can dedupe.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View<'a> {
    pub first_sequence: u64,
    pub commands: &'a [Command],
}
impl View<'_> {
    pub fn through_sequence(self) -> u64 {
        self.first_sequence + self.commands.len() as u64 - 1
    }
    #[cfg(test)]
    pub(super) fn json(self, out: &mut String) {
        let _ = write!(
            out,
            "{{\"firstSequence\":{},\"commands\":[",
            self.first_sequence
        );
        for (index, command) in self.commands.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            let _ = write!(
                out,
                "{{\"opcode\":{},\"flags\":{},\"args\":[",
                command.opcode, command.flags
            );
            for (index, value) in command.args.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                let _ = write!(out, "{value}");
            }
            let _ = write!(out, "],\"color\":{}}}", command.color);
        }
        out.push_str("]}");
    }
}

#[cfg(feature = "canvas2d")]
mod context {
    use super::*;
    #[derive(Clone, Copy, Debug)]
    pub(crate) enum Operation {
        Acquire,
        Command,
        StrokeLines,
        Mounted,
    }
    impl Operation {
        pub const fn name(self) -> &'static str {
            match self {
                Self::Acquire => "silicts.canvas.acquire",
                Self::Command => "silicts.canvas.command",
                Self::Mounted => "silicts.canvas.mounted",
                Self::StrokeLines => "silicts.canvas.strokeLines",
            }
        }
        pub fn arity(self) -> usize {
            if matches!(self, Self::Command) {
                12
            } else if matches!(self, Self::StrokeLines) {
                2
            } else {
                1
            }
        }
        pub const fn lookup(name: &str, version: usize) -> Option<Self> {
            if version != 1 {
                return None;
            }
            let operations = [Self::Acquire, Self::Command, Self::Mounted, Self::StrokeLines];
            let mut i = 0;
            while i < operations.len() {
                let op = operations[i];
                if crate::native::same_name(op.name(), name) { return Some(op); }
                i += 1;
            }
            None
        }
    }

    fn integer(value: &Value, max: u32) -> Result<u32> {
        let value = value.number()?;
        if !value.is_finite() || value.fract() != 0.0 || !(0.0..=f64::from(max)).contains(&value) {
            return Err("Canvas argument must be a bounded nonnegative integer".into());
        }
        Ok(value as u32)
    }
    impl Command {
        fn parse(arguments: &[&Value]) -> Result<Self> {
            let opcode = integer(arguments[1], 30)?;
            let flags = integer(arguments[11], 2)?;
            let color = integer(arguments[10], 0xffffff)?;
            let mut args = [0.0f32; 8];
            for (out, argument) in args.iter_mut().zip(&arguments[2..10]) {
                let value = argument.number()?;
                if !value.is_finite() || value.abs() > 1_000_000.0 {
                    return Err("Canvas arguments must be finite and bounded".into());
                }
                *out = value as f32;
            }
            Ok(Self {
                opcode,
                flags,
                args,
                color,
            })
        }
        /// Validate the fixed record before touching any context state.
        pub fn validate(&self) -> Result<()> {
            let (used, max_flags) = match self.opcode {
                0 | 1 | 10 | 14 | 15 | 18 | 27 => (0, 0),
                2 | 3 | 28 | 30 => (2, 0),
                4 | 8 | 11..=13 => (4, 0),
                5 | 16 | 17 => (6, 0),
                6 => (5, 1),
                7 => (7, 1),
                9 | 26 => (0, 1),
                19..=22 | 25 | 29 => (1, 0),
                23 | 24 => (0, 2),
                _ => return Err("unsupported Canvas opcode".into()),
            };
            if self.flags > max_flags
                || self.color > 0xffffff
                || (!matches!(self.opcode, 19 | 20) && self.color != 0)
                || self.args.iter().any(|n| !n.is_finite())
                || self.args[used..].iter().any(|n| *n != 0.0)
            {
                return Err("invalid Canvas flags, color, or unused operands".into());
            }
            let a = &self.args;
            let geometry = match self.opcode {
                2 | 3 | 28 => a[..2].iter().all(|v| v.abs() <= COORD),
                4 | 8 | 11..=13 => a[..4].iter().all(|v| v.abs() <= COORD),
                5 => a[..6].iter().all(|v| v.abs() <= COORD),
                6 => {
                    a[..2].iter().all(|v| v.abs() <= COORD)
                        && (0.0..=COORD).contains(&a[2])
                        && a[3..5].iter().all(|v| v.abs() <= 1_000_000.0)
                }
                7 => {
                    a[..2].iter().all(|v| v.abs() <= COORD)
                        && a[2..4].iter().all(|v| (0.0..=COORD).contains(v))
                        && a[4..7].iter().all(|v| v.abs() <= 1_000_000.0)
                }
                16 | 17 => valid_matrix(a[..6].try_into().unwrap()),
                19..=21 => (0.0..=1.0).contains(&a[0]),
                22 | 25 => a[0] > 0.0 && a[0] <= 256.0,
                29 => a[0].abs() <= 1_000_000.0,
                30 => a[..2].iter().all(|v| v.abs() <= 4096.0),
                _ => true,
            };
            if !geometry {
                return Err("Canvas geometry or style is out of range".into());
            }
            Ok(())
        }
    }

    const IDENTITY: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    fn valid_matrix(matrix: &[f32; 6]) -> bool {
        matrix.iter().all(|v| v.is_finite())
            && matrix[..4].iter().all(|v| v.abs() <= 4096.0)
            && matrix[4..].iter().all(|v| v.abs() <= COORD)
    }
    fn multiply(m: [f32; 6], n: [f32; 6]) -> [f32; 6] {
        [
            m[0] * n[0] + m[2] * n[1],
            m[1] * n[0] + m[3] * n[1],
            m[0] * n[2] + m[2] * n[3],
            m[1] * n[2] + m[3] * n[3],
            m[0] * n[4] + m[2] * n[5] + m[4],
            m[1] * n[4] + m[3] * n[5] + m[5],
        ]
    }
    #[derive(Clone, Copy, Debug)]
    struct Saved {
        matrix: [f32; 6],
        clips: usize,
    }
    impl Default for Saved {
        fn default() -> Self {
            Self {
                matrix: IDENTITY,
                clips: 0,
            }
        }
    }
    #[derive(Default, Debug)]
    struct Validation {
        state: Saved,
        stack: Vec<Saved>,
        path: usize,
    }
    impl Validation {
        fn point(&self, x: f32, y: f32) -> Result<()> {
            let m = self.state.matrix;
            let x1 = m[0] * x + m[2] * y + m[4];
            let y1 = m[1] * x + m[3] * y + m[5];
            if !x1.is_finite() || !y1.is_finite() || x1.abs() > COORD || y1.abs() > COORD {
                return Err("Canvas transformed coordinates exceed bounds".into());
            }
            Ok(())
        }
        fn rect(&self, x: f32, y: f32, w: f32, h: f32) -> Result<()> {
            for (x, y) in [(x, y), (x + w, y), (x + w, y + h), (x, y + h)] {
                self.point(x, y)?;
            }
            Ok(())
        }
        // Every fallible check precedes the commit below; rejected commands leave
        // both validation state and the renderer queue unchanged.
        fn apply(&mut self, command: &Command) -> Result<()> {
            command.validate()?;
            let a = command.args;
            match command.opcode {
                2 | 3 => self.point(a[0], a[1])?,
                4 => {
                    self.point(a[0], a[1])?;
                    self.point(a[2], a[3])?;
                }
                5 => {
                    self.point(a[0], a[1])?;
                    self.point(a[2], a[3])?;
                    self.point(a[4], a[5])?;
                }
                6 | 7 => {
                    let r = if command.opcode == 6 {
                        a[2]
                    } else {
                        a[2].max(a[3])
                    };
                    self.rect(a[0] - r, a[1] - r, 2.0 * r, 2.0 * r)?;
                }
                8 | 11..=13 => self.rect(a[0], a[1], a[2], a[3])?,
                _ => {}
            }
            let path = match command.opcode {
                0 | 27 => 0,
                1..=5 => self.path + 1,
                6..=8 => self.path + 5,
                _ => self.path,
            };
            if path > MAX_PATH {
                return Err("Canvas path exceeds 4096 operations".into());
            }
            if command.opcode == 14 && self.stack.len() == MAX_STACK {
                return Err("Canvas save stack exceeds 32".into());
            }
            if command.opcode == 26 && self.state.clips == MAX_CLIPS {
                return Err("Canvas clip stack exceeds 16".into());
            }
            let matrix = match command.opcode {
                16 => a[..6].try_into().unwrap(),
                17 => multiply(self.state.matrix, a[..6].try_into().unwrap()),
                18 | 27 => IDENTITY,
                28 => multiply(self.state.matrix, [1.0, 0.0, 0.0, 1.0, a[0], a[1]]),
                29 => {
                    let (s, c) = a[0].sin_cos();
                    multiply(self.state.matrix, [c, s, -s, c, 0.0, 0.0])
                }
                30 => multiply(self.state.matrix, [a[0], 0.0, 0.0, a[1], 0.0, 0.0]),
                _ => self.state.matrix,
            };
            if !valid_matrix(&matrix) {
                return Err("Canvas accumulated transform exceeds bounds".into());
            }
            // Stack storage is reserved once when the Canvas capability is acquired.
            match command.opcode {
                14 => self.stack.push(self.state),
                15 => {
                    if let Some(state) = self.stack.pop() {
                        self.state = state;
                    }
                }
                26 => self.state.clips += 1,
                27 => {
                    self.stack.clear();
                    self.state = Saved::default();
                }
                _ => self.state.matrix = matrix,
            }
            self.path = path;
            Ok(())
        }
    }

    #[derive(Debug)]
    struct Slot {
        capacity: usize,
        acquired: bool,
        first_sequence: u64,
        committed: usize,
        commands: Vec<Command>,
        validation: Validation,
    }
    #[derive(Default, Debug)]
    pub(crate) struct State {
        slots: BTreeMap<usize, Slot>,
        allocated_bytes: usize,
    }
    impl State {
        pub fn configure(widgets: &[Widget]) -> Self {
            let slots = widgets
                .iter()
                .enumerate()
                .filter_map(|(id, widget)| {
                    let control = widget.control.as_ref()?;
                    if widget.kind != 16 || !matches!(control.data, crate::widgets::Data::Canvas) {
                        return None;
                    }
                    Some((
                        id,
                        Slot {
                            capacity: control.count,
                            acquired: false,
                            first_sequence: 1,
                            committed: 0,
                            commands: Vec::new(),
                            validation: Validation::default(),
                        },
                    ))
                })
                .collect();
            Self {
                slots,
                allocated_bytes: 0,
            }
        }
        pub fn storage_bytes(&self) -> usize {
            self.allocated_bytes
                + self.slots.len() * std::mem::size_of::<Slot>()
                + self
                    .slots
                    .values()
                    .map(|slot| slot.validation.stack.capacity() * std::mem::size_of::<Saved>())
                    .sum::<usize>()
        }
        fn acquire(&mut self, widget: usize) -> Result<NativeHandle> {
            let slot = self
                .slots
                .get_mut(&widget)
                .ok_or("Canvas acquire requires a mounted 2d Canvas widget")?;
            if !slot.acquired {
                let bytes = slot.capacity * std::mem::size_of::<Command>();
                if bytes > MAX_COMMAND_BYTES.saturating_sub(self.allocated_bytes) {
                    return Err("Canvas command storage exceeds 128 KiB".into());
                }
                let mut commands = Vec::new();
                let mut stack = Vec::new();
                commands
                    .try_reserve_exact(slot.capacity)
                    .map_err(|_| "could not allocate Canvas command storage")?;
                stack
                    .try_reserve_exact(MAX_STACK)
                    .map_err(|_| "could not allocate Canvas state stack")?;
                let bytes = commands.capacity() * std::mem::size_of::<Command>();
                if bytes > MAX_COMMAND_BYTES.saturating_sub(self.allocated_bytes) {
                    return Err("Canvas command storage exceeds 128 KiB".into());
                }
                slot.commands = commands;
                slot.validation.stack = stack;
                self.allocated_bytes += bytes;
                slot.acquired = true;
            }
            Ok(NativeHandle {
                kind: HANDLE_KIND,
                id: widget as u64 + 1,
                generation: 1,
            })
        }
        fn slot_id(&self, token: NativeHandle) -> Result<usize> {
            let id = usize::try_from(token.id)
                .ok()
                .and_then(|id| id.checked_sub(1))
                .ok_or("invalid Canvas capability")?;
            if token.kind != HANDLE_KIND
                || token.generation != 1
                || self.slots.get(&id).is_none_or(|slot| !slot.acquired)
            {
                return Err("Canvas capability is not mounted".into());
            }
            Ok(id)
        }
        fn command(&mut self, token: NativeHandle, command: Command) -> Result<()> {
            let id = self.slot_id(token)?;
            let slot = self.slots.get_mut(&id).unwrap();
            if slot.commands.len() >= slot.capacity {
                return Err("Canvas command batch capacity exceeded; yield for rendering".into());
            }
            if slot
                .first_sequence
                .checked_add(slot.commands.len() as u64 + 1)
                .is_none()
            {
                return Err("Canvas sequence exhausted".into());
            }
            slot.validation.apply(&command)?;
            slot.commands.push(command);
            Ok(())
        }
        fn stroke_lines(&mut self, token: NativeHandle, bytes: &[u8]) -> Result<()> {
            if bytes.is_empty() || bytes.len() % 16 != 0 || bytes.len() > 4096 {
                return Err("Canvas strokeLines requires 1..256 packed f32 segments".into());
            }
            let id = self.slot_id(token)?;
            let slot = self.slots.get_mut(&id).unwrap();
            let points = bytes.len() / 8;
            if slot.commands.len() + points + 2 > slot.capacity {
                return Err("Canvas command batch capacity exceeded; yield for rendering".into());
            }
            if slot.first_sequence.checked_add((slot.commands.len() + points + 2) as u64).is_none() {
                return Err("Canvas sequence exhausted".into());
            }
            // Validate every input before changing either queue or path. The
            // packed input is borrowed only here, never retained by the renderer.
            for point in bytes.chunks_exact(8) {
                let x = f32::from_le_bytes(point[..4].try_into().unwrap());
                let y = f32::from_le_bytes(point[4..].try_into().unwrap());
                if !x.is_finite() || !y.is_finite() || x.abs() > COORD || y.abs() > COORD {
                    return Err("Canvas geometry or style is out of range".into());
                }
                slot.validation.point(x, y)?;
            }
            let zero = Command { opcode: 0, flags: 0, args: [0.0; 8], color: 0 };
            slot.commands.push(zero);
            for (index, point) in bytes.chunks_exact(8).enumerate() {
                let mut command = zero;
                command.opcode = if index % 2 == 0 { 2 } else { 3 };
                command.args[0] = f32::from_le_bytes(point[..4].try_into().unwrap());
                command.args[1] = f32::from_le_bytes(point[4..].try_into().unwrap());
                slot.commands.push(command);
            }
            slot.commands.push(Command { opcode: 10, ..zero });
            slot.validation.path = points;
            Ok(())
        }
        pub fn publish(&mut self, mut changed: impl FnMut(usize)) {
            for (&id, slot) in &mut self.slots {
                if slot.committed != slot.commands.len() {
                    slot.committed = slot.commands.len();
                    changed(id);
                }
            }
        }
        pub fn view(&self, widget: usize) -> View<'_> {
            self.slots.get(&widget).map_or(
                View {
                    first_sequence: 1,
                    commands: &[],
                },
                |slot| View {
                    first_sequence: slot.first_sequence,
                    commands: &slot.commands[..slot.committed],
                },
            )
        }
        pub fn acknowledge(&mut self, widget: usize, through: u64) -> Result<()> {
            let slot = self
                .slots
                .get_mut(&widget)
                .ok_or("Canvas acknowledgement requires a 2d Canvas")?;
            if through < slot.first_sequence {
                return Ok(());
            }
            let count = through
                .checked_sub(slot.first_sequence)
                .and_then(|n| n.checked_add(1))
                .and_then(|n| usize::try_from(n).ok())
                .ok_or("invalid Canvas acknowledgement")?;
            if count > slot.committed {
                return Err("Canvas acknowledgement exceeds published commands".into());
            }
            slot.commands.drain(..count);
            slot.committed -= count;
            slot.first_sequence = through + 1;
            Ok(())
        }
    }

    pub(crate) fn invoke(
        operation: Operation,
        arguments: &[&Value],
        native: &mut NativeState,
    ) -> Result<Value> {
        match operation {
            Operation::Acquire => {
                let widget = integer(arguments[0], 4095)? as usize;
                let token = native.canvas.acquire(widget)?;
                native.native_async.capability(token)
            }
            Operation::Mounted => {
                let mounted = native
                    .native_async
                    .checked_capability(arguments[0], HANDLE_KIND)
                    .and_then(|token| native.canvas.slot_id(token))
                    .is_ok();
                Ok(Value::Bool(mounted))
            }
            Operation::StrokeLines => {
                let token = native.native_async.checked_capability(arguments[0], HANDLE_KIND)?;
                let bytes = crate::buffers::bytes(arguments[1])?;
                native.canvas.stroke_lines(token, bytes.as_ref())?;
                Ok(Value::Undefined)
            }
            Operation::Command => {
                let token = native
                    .native_async
                    .checked_capability(arguments[0], HANDLE_KIND)?;
                let command = Command::parse(arguments)?;
                native.canvas.command(token, command)?;
                Ok(Value::Undefined)
            }
        }
    }

    #[cfg(all(test, feature = "native-widgets"))]
    mod tests {
        use super::*;
        use crate::{
            native,
            tests::{function, instruction},
            Property, Runtime,
        };

        fn widget(capacity: usize) -> Widget {
            Widget {
                kind: 16,
                parent: Some(0),
                text: Default::default(),
                style: "{}".into(),
                style_revision: 0,
                visible: None,
                progress: None,
                enabled: true,
                control: Some(
                    crate::widgets::parse_json(
                        16,
                        format!(
                            r#"{{"mode":"2d","width":160,"height":160,"capacity":{capacity}}}"#
                        ),
                    )
                    .unwrap(),
                ),
            }
        }
        fn runtime(capacity: usize) -> Runtime {
            let mut package = crate::tests_v18::slider_package();
            package.widgets.truncate(1);
            package.widgets.push(widget(capacity));
            package.events = vec![None, None];
            package.bindings.clear();
            package.native_imports = vec![
                native::Import::Canvas(Operation::Acquire),
                native::Import::Canvas(Operation::Command),
                native::Import::Canvas(Operation::Mounted),
            ];
            package.functions = vec![function(
                vec![instruction(0, 0, 0, 0), instruction(16, 0, 0, 0)],
                1,
            )];
            package.startup = Some(0);
            package.callables = Some(vec![None]);
            Runtime::new(package, 0).unwrap()
        }
        fn call(runtime: &mut Runtime, op: Operation, args: &[Value]) -> Result<Value> {
            native::invoke(
                native::Import::Canvas(op),
                &args.iter().collect::<Vec<_>>(),
                &mut runtime.native,
                &runtime.package.assets,
            )
        }
        fn acquire(runtime: &mut Runtime) -> Value {
            call(runtime, Operation::Acquire, &[Value::Number(1.0)]).unwrap()
        }
        #[test]
        fn packed_strokes_validate_atomically_and_snapshot_coordinates() {
            let mut runtime = runtime(12);
            let handle = acquire(&mut runtime);
            let packed = |values: &[f32]| Value::Buffer(std::rc::Rc::from(values.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<_>>()));
            call(&mut runtime, Operation::StrokeLines, &[handle.clone(), packed(&[1.,2.,3.,4.])]).unwrap();
            let before = runtime.native.canvas.slots[&1].commands.clone();
            for values in [&[1.,2.,3.,f32::NAN][..], &[1.,2.,3.][..], &[1.,2.,3.,40000.][..]] {
                assert!(call(&mut runtime, Operation::StrokeLines, &[handle.clone(), packed(values)]).is_err());
                assert_eq!(runtime.native.canvas.slots[&1].commands, before);
            }
            assert_eq!(before.iter().map(|c|c.opcode).collect::<Vec<_>>(), vec![0,2,3,10]);
            assert_eq!(before[1].args[..2], [1.,2.]);
            assert!(call(&mut runtime, Operation::StrokeLines, &[handle.clone(), packed(&[1.;16])]).is_err());
            assert_eq!(runtime.native.canvas.slots[&1].commands, before);
        }

        fn command(opcode: u32, args: &[f32]) -> Command {
            let mut c = Command {
                opcode,
                flags: 0,
                args: [0.; 8],
                color: 0,
            };
            c.args[..args.len()].copy_from_slice(args);
            c
        }
        fn send(runtime: &mut Runtime, handle: &Value, c: Command) -> Result<Value> {
            let mut args = vec![handle.clone(), Value::Number(c.opcode as f64)];
            args.extend(c.args.map(|n| Value::Number(n as f64)));
            args.extend([Value::Number(c.color as f64), Value::Number(c.flags as f64)]);
            call(runtime, Operation::Command, &args)
        }
        fn publish(runtime: &mut Runtime) {
            runtime.flush(Some(&[])).unwrap();
        }

        #[test]
        fn canvas_capabilities_are_checked_owner_local_and_invalidated_on_reset() {
            let mut a = runtime(16);
            assert!(call(&mut a, Operation::Acquire, &[Value::Number(0.0)]).is_err());
            assert_eq!(
                call(&mut a, Operation::Mounted, &[Value::Number(1.0)]).unwrap(),
                Value::Bool(false)
            );
            let handle = acquire(&mut a);
            assert_eq!(
                call(&mut a, Operation::Mounted, std::slice::from_ref(&handle)).unwrap(),
                Value::Bool(true)
            );
            let mut b = runtime(16);
            let _ = acquire(&mut b);
            assert!(send(&mut b, &handle, command(0, &[])).is_err());
            a.reset();
            assert_eq!(
                call(&mut a, Operation::Mounted, std::slice::from_ref(&handle)).unwrap(),
                Value::Bool(false)
            );
            assert!(send(&mut a, &handle, command(0, &[])).is_err());
            let new = acquire(&mut a);
            assert!(send(&mut a, &new, command(0, &[])).is_ok());
            a.release();
            assert_eq!(
                call(&mut a, Operation::Mounted, &[new]).unwrap(),
                Value::Bool(false)
            );
        }

        #[test]
        fn canvas_batches_survive_multiple_boundaries_and_require_acknowledgement() {
            let mut r = runtime(4);
            let handle = acquire(&mut r);
            send(&mut r, &handle, command(0, &[])).unwrap();
            assert!(r.native.canvas.view(1).commands.is_empty());
            assert!(r.acknowledge_canvas(1, 1).is_err());
            publish(&mut r);
            assert_eq!(r.native.canvas.view(1).through_sequence(), 1);
            assert!(r
                .snapshot_json()
                .unwrap()
                .contains(r#""firstSequence":1,"commands":[{"opcode":0"#));
            r.clear_command();
            send(&mut r, &handle, command(2, &[1., 2.])).unwrap();
            publish(&mut r);
            assert_eq!(r.native.canvas.view(1).commands.len(), 2);
            assert_eq!(
                r.host_widgets().nth(1).unwrap().value,
                crate::host_view::WidgetValue::Canvas(r.native.canvas.view(1))
            );
            assert!(r.acknowledge_canvas(1, 3).is_err());
            r.acknowledge_canvas(1, 1).unwrap();
            let view = r.native.canvas.view(1);
            assert_eq!(view.first_sequence, 2);
            assert_eq!(view.commands.len(), 1);
            r.acknowledge_canvas(1, 1).unwrap();
            // Unpublished tail must survive acknowledgement of the published prefix.
            send(&mut r, &handle, command(3, &[3., 4.])).unwrap();
            r.acknowledge_canvas(1, 2).unwrap();
            assert!(r.native.canvas.view(1).commands.is_empty());
            publish(&mut r);
            let view = r.native.canvas.view(1);
            assert_eq!(view.first_sequence, 3);
            assert_eq!(view.commands.len(), 1);
            r.acknowledge_canvas(1, 3).unwrap();
            assert_eq!(r.native.canvas.view(1).through_sequence(), 3);
        }

        #[test]
        fn canvas_rejected_command_does_not_mutate_context_or_queue() {
            let mut r = runtime(2);
            let h = acquire(&mut r);
            send(&mut r, &h, command(28, &[32768., 0.])).unwrap();
            assert!(send(&mut r, &h, command(28, &[1., 0.]))
                .unwrap_err()
                .contains("transform"));
            assert_eq!(r.native.canvas.slots[&1].validation.state.matrix[4], 32768.);
            assert_eq!(r.native.canvas.slots[&1].commands.len(), 1);
            assert!(send(&mut r, &h, command(2, &[1., 0.]))
                .unwrap_err()
                .contains("transformed"));
            send(&mut r, &h, command(18, &[])).unwrap();
            assert!(send(&mut r, &h, command(14, &[]))
                .unwrap_err()
                .contains("capacity"));
            assert!(r.native.canvas.slots[&1].validation.stack.is_empty());
            publish(&mut r);
            r.acknowledge_canvas(1, 2).unwrap();
            send(&mut r, &h, command(2, &[1., 0.])).unwrap();
        }

        #[test]
        fn canvas_validation_preserves_stack_path_and_clip_semantics() {
            let mut v = Validation::default();
            v.apply(&command(15, &[])).unwrap(); // empty restore is a no-op
            v.apply(&command(2, &[1., 2.])).unwrap();
            v.apply(&command(14, &[])).unwrap();
            v.apply(&command(28, &[2., 3.])).unwrap();
            v.apply(&command(26, &[])).unwrap();
            v.apply(&command(15, &[])).unwrap();
            assert_eq!(v.state.matrix, IDENTITY);
            assert_eq!(v.state.clips, 0);
            assert_eq!(v.path, 1);
            for _ in 0..MAX_CLIPS {
                v.apply(&command(26, &[])).unwrap();
            }
            assert!(v.apply(&command(26, &[])).is_err());
            assert_eq!(v.state.clips, MAX_CLIPS);
            for _ in 0..MAX_STACK {
                v.apply(&command(14, &[])).unwrap();
            }
            assert!(v.apply(&command(14, &[])).is_err());
            assert_eq!(v.stack.len(), MAX_STACK);
            v.apply(&command(27, &[])).unwrap();
            assert!(v.stack.is_empty());
            assert_eq!(v.path, 0);
            assert_eq!(v.state.clips, 0);
            for _ in 0..MAX_PATH {
                v.apply(&command(3, &[1., 2.])).unwrap();
            }
            assert!(v.apply(&command(3, &[1., 2.])).is_err());
            assert_eq!(v.path, MAX_PATH);
            v.apply(&command(0, &[])).unwrap();
            assert_eq!(v.path, 0);
            v.apply(&command(8, &[0., 0., 10., 10.])).unwrap();
            assert_eq!(v.path, 5);
            v.apply(&command(11, &[0., 0., 10., 10.])).unwrap();
            assert_eq!(v.path, 5);
        }

        #[test]
        fn canvas_fixed_records_reject_forged_geometry_styles_and_unused_operands() {
            assert_eq!(std::mem::size_of::<Command>(), 44);
            for c in [
                command(31, &[]),
                command(2, &[f32::NAN, 0.]),
                command(2, &[32769., 0.]),
                command(6, &[0., 0., -1., 0., 1.]),
                command(7, &[0., 0., 1., -1., 0., 0., 1.]),
                command(21, &[1.1]),
                command(22, &[0.]),
                command(25, &[257.]),
                command(0, &[1.]),
                command(16, &[4097., 0., 0., 1., 0., 0.]),
            ] {
                assert!(c.validate().is_err(), "{c:?}");
            }
            let mut color = command(19, &[1.]);
            color.color = 0xffffff;
            assert!(color.validate().is_ok());
            color.color = 0x1000000;
            assert!(color.validate().is_err());
            let mut flags = command(6, &[0., 0., 1., 0., 1.]);
            flags.flags = 2;
            assert!(flags.validate().is_err());
            let mut v = Validation::default();
            assert!(v.apply(&command(8, &[32768., 0., 1., 1.])).is_err());
            assert_eq!(v.path, 0);
            v.apply(&command(30, &[4096., 4096.])).unwrap();
            assert!(v.apply(&command(30, &[2., 2.])).is_err());
            assert_eq!(v.state.matrix[0], 4096.);
        }

        #[test]
        fn canvas_command_storage_is_lazy_bounded_and_reused() {
            let widgets = vec![widget(1024), widget(1024), widget(1024)];
            let mut state = State::configure(&widgets);
            assert_eq!(state.allocated_bytes, 0);
            state.acquire(0).unwrap();
            state.acquire(1).unwrap();
            let allocated = state.allocated_bytes;
            assert!(state.acquire(2).unwrap_err().contains("128 KiB"));
            assert!(!state.slots[&2].acquired);
            assert_eq!(state.allocated_bytes, allocated);
            let token = state.acquire(0).unwrap();
            for _ in 0..3 {
                for _ in 0..1024 {
                    state.command(token, command(0, &[])).unwrap();
                }
                assert!(state.command(token, command(0, &[])).is_err());
                state.publish(|_| {});
                let through = state.view(0).through_sequence();
                state.acknowledge(0, through).unwrap();
                assert_eq!(state.allocated_bytes, allocated);
            }
        }

        #[test]
        fn canvas_context_metadata_rejects_legacy_versions_and_reactive_writers() {
            let r = runtime(16);
            let make = |version: u8, with_binding: bool| {
                let mut p = crate::tests_v18::slider_package();
                p.widgets = r.package.widgets.clone();
                p.events = vec![None, None];
                p.bindings.clear();
                p.native_imports.clear();
                if with_binding {
                    p.bindings.push(crate::Binding {
                        widget: 1,
                        function: 0,
                        property: Property::ChartData,
                    });
                }
                let mut bytes = crate::tests_v18::bytes(&p);
                let config = r#"{"mode":"2d","width":160,"height":160,"capacity":16}"#;
                bytes.extend_from_slice(&1u16.to_le_bytes());
                bytes.extend_from_slice(&1u16.to_le_bytes());
                bytes.extend_from_slice(&(config.len() as u32).to_le_bytes());
                bytes.extend_from_slice(config.as_bytes());
                bytes[..4].copy_from_slice(if version == 30 { b"UVMU" } else { b"UVMT" });
                bytes[4..8].copy_from_slice(&[version, 0, version, 0]);
                let length = (bytes.len() - 16) as u32;
                bytes[8..12].copy_from_slice(&length.to_le_bytes());
                let crc = crate::crc32(&bytes[16..]);
                bytes[12..16].copy_from_slice(&crc.to_le_bytes());
                bytes
            };
            assert!(crate::Package::from_bytes(&make(29, false))
                .unwrap_err()
                .contains("requires UVM30"));
            assert!(crate::Package::from_bytes(&make(30, true))
                .unwrap_err()
                .contains("reactive data"));
            for config in [
                r#"{"mode":"2d","capacity":0}"#,
                r#"{"mode":"2d","capacity":1025}"#,
                r#"{"mode":"2d","capacity":1.5}"#,
                r#"{"mode":"3d","capacity":1}"#,
                r#"{"mode":null,"capacity":1}"#,
            ] {
                assert!(crate::widgets::parse_json(16, config.into()).is_err());
            }
        }

        #[test]
        fn canvas_bitmap_geometry_and_aggregate_storage_are_bounded() {
            for (w, h) in [(0, 1), (1, 0), (1025, 1), (1, 1025), (1024, 1024)] {
                let config = format!(r#"{{"mode":"2d","capacity":16,"width":{w},"height":{h}}}"#);
                assert!(crate::widgets::parse_json(16, config).is_err());
            }
            let config = r#"{"mode":"2d","capacity":16,"width":1024,"height":512}"#;
            let mut widgets = vec![widget(16); 3];
            for widget in &mut widgets {
                widget.parent = None;
                widget.control = Some(crate::widgets::parse_json(16, config.into()).unwrap());
            }
            assert!(crate::widgets::validate_tree(&mut widgets[..2]).is_ok());
            assert!(crate::widgets::validate_tree(&mut widgets)
                .unwrap_err()
                .contains("4 MiB"));
            assert!(crate::widgets::parse_json(
                16,
                r#"{"mode":"2d","capacity":16,"width":800,"height":480}"#.into()
            )
            .is_ok());
        }

        #[test]
        fn canvas_twelve_argument_native_bridge_matches_aot_and_interpreter() {
            use crate::aot::*;
            unsafe extern "C" fn startup(ctx: *mut Context) -> i32 {
                if uvm_aot_tick(ctx, 0, 0) != OK
                    || uvm_aot_const(ctx, 0, 0, 0) != OK
                    || uvm_aot_tick(ctx, 0, 1) != OK
                    || uvm_aot_native_call(ctx, 0, 0, 1 << 16) != OK
                {
                    return TRAP;
                }
                for register in 1..=11u32 {
                    if uvm_aot_tick(ctx, 0, register + 1) != OK
                        || uvm_aot_const(ctx, register, 1, 0) != OK
                    {
                        return TRAP;
                    }
                }
                if uvm_aot_tick(ctx, 0, 13) != OK
                    || uvm_aot_native_call(ctx, 12, 1, 12 << 16) != OK
                    || uvm_aot_tick(ctx, 0, 14) != OK
                {
                    return TRAP;
                }
                uvm_aot_return(ctx, 12)
            }
            let make = || {
                let mut p = runtime(16).package;
                p.constants = vec![Value::Number(1.), Value::Number(0.)];
                let mut code = vec![instruction(0, 0, 0, 0), instruction(35, 0, 0, 1 << 16)];
                for register in 1..=11 {
                    code.push(instruction(0, register, 1, 0));
                }
                code.extend([instruction(35, 12, 1, 12 << 16), instruction(16, 12, 0, 0)]);
                p.functions = vec![function(code, 13)];
                p
            };
            let p = make();
            let compiled = unsafe { CompiledProgram::new(p.aot_ir().fingerprint, vec![startup]) };
            let mut aot = Runtime::new_aot(p, 0, compiled).unwrap();
            let mut vm = Runtime::new(make(), 0).unwrap();
            for _ in 0..2 {
                assert!(!aot.is_faulted(), "{}", aot.snapshot_json().unwrap());
                assert_eq!(aot.snapshot_json().unwrap(), vm.snapshot_json().unwrap());
                assert_eq!(aot.native.canvas.view(1).commands, &[command(0, &[])]);
                aot.acknowledge_canvas(1, 1).unwrap();
                vm.acknowledge_canvas(1, 1).unwrap();
                aot.reset();
                vm.reset();
            }
        }

        #[test]
        fn canvas_native_imports_remain_effectful_in_reactive_bindings() {
            let f = function(
                vec![instruction(35, 0, 0, 1 << 16), instruction(16, 0, 0, 0)],
                1,
            );
            assert!(crate::verify_binding_for(&f, Property::ChartData).is_err());
            assert!(crate::verify_binding_for(&f, Property::Text).is_err());
        }
    }
}
#[cfg(feature = "canvas2d")]
pub(super) use context::{invoke, Operation, State};

#[cfg(not(feature = "canvas2d"))]
#[derive(Default)]
pub(super) struct State;
#[cfg(not(feature = "canvas2d"))]
impl State {
    pub fn configure(_: &[Widget]) -> Self {
        Self
    }
    pub fn storage_bytes(&self) -> usize {
        0
    }
    pub fn publish(&mut self, _: impl FnMut(usize)) {}
    pub fn view(&self, _: usize) -> View<'_> {
        View {
            first_sequence: 1,
            commands: &[],
        }
    }
    pub fn acknowledge(&mut self, _: usize, _: u64) -> Result<()> {
        Err("Canvas 2d support is disabled in this runtime".into())
    }
}
impl crate::Runtime {
    /// Acknowledge successful application by the owner-thread renderer. Reading
    /// a snapshot never consumes drawing commands. An invalid acknowledgement
    /// cannot discard commands that have not crossed a completed event boundary.
    pub fn acknowledge_canvas(&mut self, widget: usize, through_sequence: u64) -> Result<()> {
        self.native.canvas.acknowledge(widget, through_sequence)
    }
}
