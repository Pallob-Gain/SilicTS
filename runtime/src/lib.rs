// uVM prototype. Project license has not yet been selected.
//! Verified scalar bytecode, bounded execution, and renderer-independent reactivity.
// Xtensa firmware loads control and counter words with one inline `l32i`
// instead of an atomic libcall (system::acquire_word). Other targets are unaffected.
#![cfg_attr(target_arch = "xtensa", feature(asm_experimental_arch))]

use std::collections::VecDeque;
use std::fmt::Write;
use std::io::{Read, Seek, SeekFrom};
use std::rc::Rc;

pub mod aot;
pub mod kernel;
mod async_state;
#[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
mod bigint;
mod buffers;
#[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
mod regexp;
pub use buffers::{valid_buffer_operation, MAX_BUFFER_BYTES};
pub mod canvas;
mod collections;
#[cfg(any(not(target_os = "espidf"), feature = "generators"))]
mod generator_state;
pub mod host_view;
mod object_shapes;
#[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
mod record_dict;
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
mod record_layout;
#[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
mod regexp_strings;

pub mod protocol;
mod typed;
#[cfg(feature = "native-widgets")]
mod ui_events;
mod values;
pub mod video;
mod widget_records;
mod widgets;
pub use values::valid_value_operation;
pub fn valid_promise_operation(operation: usize, count: usize) -> bool {
    match operation {
        0 => count == 3,
        1 => count == 2,
        2..=5 => count == 1,
        _ => false,
    }
}
pub mod audio;
mod date;
mod execution;
pub mod filesystem;
mod gc;
pub use gc::{CollectionStats, MemoryStatistics};
mod board_policy;
mod gpio;
mod hardware;
#[cfg(not(target_os = "espidf"))]
pub mod host_services;
mod io;
pub mod native;
pub mod native_async;
pub mod network;
mod peripherals;
mod primitives;
pub mod profiling;
pub use primitives::valid_operation as valid_primitive_operation;
#[cfg(feature = "threading")]
mod frozen;
pub mod platform;
mod storage_config;
#[cfg(any(not(target_os = "espidf"), feature = "string-switch"))]
mod string_switch;
mod fixed_constants;
mod fixed_metadata;
mod text;
use text::Str;
mod system;
#[cfg(feature = "threading")]
mod threading;
#[cfg(all(feature = "threading", not(target_os = "espidf")))]
mod threading_host;
use hardware::Hardware;
pub use system::ExecutionControl;
#[cfg(feature = "threading")]
pub use threading::Wake as ThreadWake;
mod assets;
mod font_validation;
mod fonts;
pub use font_validation::validate_true_type as validate_font;
pub use fonts::{
    valid_font_path, FontBytes, FontDescriptor, FontFamily, FontStorage, ValidatedFont, MAX_FONTS,
    MAX_FONT_BYTES,
};
mod fixed_sections;
mod resources;
use assets::Assets;
pub use assets::{
    AssetDescriptor, AssetStorage, ExternalAssetSource, PixelFormat, MAX_ASSETS, MAX_ASSET_BYTES,
    MAX_EXTERNAL_ASSET_BYTES,
};

pub const MAX_PACKAGE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_EXECUTABLE_BYTES: usize = 1024 * 1024;
pub const MAX_STRING_BYTES: usize = 65536;
pub const MAX_STRING_STORAGE_BYTES: usize = 4 * 1024 * 1024;
/// Zero disables the optional instruction budget. Memory and stack limits remain.
pub const DEFAULT_BUDGET: u64 = 0;
pub const MAX_SERIAL_CHUNK_BYTES: usize = 256;
pub const MAX_SERIAL_RX_BYTES: usize = 4096;
pub const MAX_SERIAL_TX_BYTES: usize = 65536;
pub const MAX_CALL_DEPTH: usize = 32;
pub const MAX_CALL_ARGUMENTS: usize = 32;
pub const MAX_RECORD_FIELDS: usize = 64;
type Result<T> = std::result::Result<T, String>;

/// Whole microseconds in `duration`, rounded up and saturated at `u64::MAX`,
/// exactly like `as_nanos().div_ceil(1000)`. Firmware owners convert sleep
/// timeouts with this: `as_nanos` needs a software 128-bit division there.
pub fn ceil_micros(duration: std::time::Duration) -> u64 {
    duration
        .as_secs()
        .saturating_mul(1_000_000)
        .saturating_add(u64::from(duration.subsec_nanos().div_ceil(1000)))
}

#[cfg(test)]
#[test]
fn ceil_micros_matches_the_128_bit_conversion() {
    use std::time::Duration;
    let reference = |d: Duration| d.as_nanos().div_ceil(1000).min(u128::from(u64::MAX)) as u64;
    for duration in [
        Duration::ZERO,
        Duration::from_nanos(1),
        Duration::from_nanos(999),
        Duration::from_nanos(1000),
        Duration::from_nanos(1001),
        Duration::new(1, 999_999_999),
        Duration::new(18_446_744_073_709, 551_615_000),
        Duration::new(18_446_744_073_709, 551_615_001),
        Duration::new(u64::MAX / 1_000_000, 999_999_999),
        Duration::MAX,
    ] {
        assert_eq!(ceil_micros(duration), reference(duration), "{duration:?}");
    }
}

#[derive(Debug)]
struct ErrorValue {
    name: &'static str,
    message: String,
    errors: Option<Value>,
}

// Optional features may change only private tags above the ABI prefix.
#[repr(u8)]
#[derive(Clone, Debug)]
enum Value {
    Number(f64) = 1,
    Bool(bool) = 2,
    String(Str) = 3,
    Null = 4,
    Undefined = 5,
    Primitive(u8, primitives::Bits) = 6,
    Buffer(Rc<[u8]>) = 7,
    ArrayBuffer(Rc<buffers::Backing>) = 8,
    ByteView(Rc<buffers::View>) = 9,
    Uninitialized = 16,
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    BigInt(bigint::BigInt),
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    JsonSchema(Rc<typed::decode::Schema>),
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    LinkedSchema(u16, &'static aot::FixedJsonSchema),
    #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
    RegExpProgram(regexp::ProgramRef),
    #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
    RegExp(Rc<std::cell::RefCell<regexp::Instance>>),
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    RecordLayout(record_layout::LayoutRef),
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    Heap(typed::heap::ObjRef),
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    List(Rc<typed::list::List>),
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    PrimitiveList(typed::list::PrimitiveList),
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    Symbol(u8),
    #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
    RegExpReplacePlan(Rc<std::cell::RefCell<regexp_strings::ReplacePlan>>),
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    Generator(Rc<std::cell::RefCell<generator_state::Generator>>),
    Error(Rc<ErrorValue>),
    Gpio(Rc<native::GpioHandle>),
    Peripheral(Rc<peripherals::Handle>),
    Watchdog(Rc<system::WatchdogHandle>),
    Cell(Rc<std::cell::RefCell<Value>>),
    Callable(Rc<async_state::Callable>),
    Promise(Rc<std::cell::RefCell<async_state::Promise>>),
    Date(Rc<f64>),
    Object(Rc<std::cell::RefCell<values::Object>>),
    Array(Rc<std::cell::RefCell<values::Array>>),
    Map(Rc<std::cell::RefCell<collections::Table>>),
    Set(Rc<std::cell::RefCell<collections::Table>>),
    Iterator(Rc<std::cell::RefCell<collections::Iterator>>),
    Io(Rc<io::Handle>),
    NativeHandle(Rc<native_async::ManagedHandle>),
    #[cfg(feature = "threading")]
    ThreadHandle(std::sync::Arc<threading::Handle>),
    /// Read-only plain data received from another thread, shared in place.
    #[cfg(feature = "threading")]
    Frozen(frozen::Frozen),
}

impl PartialEq for Value {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            (Self::BigInt(a), Self::BigInt(b)) => a == b,
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            (Self::RegExp(a), Self::RegExp(b)) => Rc::ptr_eq(a, b),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
            (Self::JsonSchema(a), Self::JsonSchema(b)) => Rc::ptr_eq(a, b),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
            (Self::LinkedSchema(a, x), Self::LinkedSchema(b, y)) => a == b && std::ptr::eq(*x, *y),
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            (Self::RegExpProgram(a), Self::RegExpProgram(b)) => std::ptr::eq(&**a, &**b),
            (Self::Primitive(..), _) | (_, Self::Primitive(..)) => {
                primitives::compare(self, other) == Some(std::cmp::Ordering::Equal)
            }
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            (Self::RecordLayout(a), Self::RecordLayout(b)) => a.same(b),
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            (Self::Symbol(a), Self::Symbol(b)) => a == b,
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            (Self::Generator(a), Self::Generator(b)) => Rc::ptr_eq(a, b),
            #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
            (Self::RegExpReplacePlan(a), Self::RegExpReplacePlan(b)) => Rc::ptr_eq(a, b),
            (Self::Null, Self::Null) => true,
            (Self::Undefined, Self::Undefined) => true,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            (Self::Heap(a), Self::Heap(b)) => a.same(b),
            (Self::Object(a), Self::Object(b)) => Rc::ptr_eq(a, b),
            (Self::Array(a), Self::Array(b)) => Rc::ptr_eq(a, b),
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            (Self::List(a), Self::List(b)) => Rc::ptr_eq(a, b),
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            (Self::PrimitiveList(a), Self::PrimitiveList(b)) => a.same(b),
            (Self::Map(a), Self::Map(b)) => Rc::ptr_eq(a, b),
            (Self::Set(a), Self::Set(b)) => Rc::ptr_eq(a, b),
            (Self::Iterator(a), Self::Iterator(b)) => Rc::ptr_eq(a, b),
            (Self::Io(a), Self::Io(b)) => Rc::ptr_eq(a, b),
            (Self::NativeHandle(a), Self::NativeHandle(b)) => Rc::ptr_eq(a, b),
            #[cfg(feature = "threading")]
            (Self::ThreadHandle(a), Self::ThreadHandle(b)) => std::sync::Arc::ptr_eq(a, b),
            #[cfg(feature = "threading")]
            (Self::Frozen(a), Self::Frozen(b)) => a.same(b),
            (Self::Number(a), Self::Number(b)) => a == b,
            (Self::Bool(a), Self::Bool(b)) => a == b,
            (Self::String(a), Self::String(b)) => a == b,
            (Self::Error(a), Self::Error(b)) => Rc::ptr_eq(a, b),
            (Self::Buffer(a), Self::Buffer(b)) => Rc::ptr_eq(a, b),
            (Self::ArrayBuffer(a), Self::ArrayBuffer(b)) => Rc::ptr_eq(a, b),
            (Self::ByteView(a), Self::ByteView(b)) => Rc::ptr_eq(a, b),
            (Self::Gpio(a), Self::Gpio(b)) => Rc::ptr_eq(a, b),
            (Self::Peripheral(a), Self::Peripheral(b)) => Rc::ptr_eq(a, b),
            (Self::Watchdog(a), Self::Watchdog(b)) => Rc::ptr_eq(a, b),
            (Self::Cell(a), Self::Cell(b)) => Rc::ptr_eq(a, b),
            (Self::Callable(a), Self::Callable(b)) => Rc::ptr_eq(a, b),
            (Self::Promise(a), Self::Promise(b)) => Rc::ptr_eq(a, b),
            (Self::Date(a), Self::Date(b)) => Rc::ptr_eq(a, b),
            _ => false,
        }
    }
}

impl Value {
    fn is_frozen(&self) -> bool {
        #[cfg(feature = "threading")]
        return matches!(self, Self::Frozen(_));
        #[cfg(not(feature = "threading"))]
        false
    }
    fn string_bytes(&self) -> usize {
        match self {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::RecordLayout(_) => 0,
            Self::String(value) => value.byte_len(),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            Self::BigInt(value) => value.storage_bytes(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
            Self::JsonSchema(value) => value.storage_bytes(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
            Self::LinkedSchema(_, plan) => plan.storage,
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            Self::RegExpProgram(value) => value.storage_bytes(),
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            // Mutable RegExp payloads are charged by the owning values registry.
            Self::RegExp(_) => 0,
            Self::Error(value) => value.message.len(),
            // Conservatively charge each live alias against the existing
            // aggregate value-storage budget, despite sharing immutable bytes.
            Self::Buffer(value) => value.len(),
            Self::NativeHandle(_) => native_async::HANDLE_BYTES,
            #[cfg(feature = "threading")]
            Self::ThreadHandle(_) => std::mem::size_of::<threading::Handle>(),
            // Each live reference is charged its subtree, like Buffer aliases.
            #[cfg(feature = "threading")]
            Self::Frozen(value) => value.bytes(),
            _ => 0,
        }
    }
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    fn schema<'a>(&'a self, assets: &'a Assets) -> Option<&'a typed::decode::Schema> {
        match self {
            Self::JsonSchema(local) => Some(local),
            Self::LinkedSchema(slot, _) => assets.schemas.get(*slot as usize),
            _ => None,
        }
    }
    fn same_type(&self, other: &Self) -> bool {
        if let (Self::Primitive(a, _), Self::Primitive(b, _)) = (self, other) {
            return a == b;
        }
        std::mem::discriminant(self) == std::mem::discriminant(other)
    }

    // State changes use SameValue semantics: signed zeros are observable through
    // arithmetic, while writing NaN repeatedly should not dirty subscriptions.
    // Instruction EQ continues to use strict scalar equality via PartialEq.
    fn same_value(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Primitive(a, left), Self::Primitive(b, right)) => {
                left.unpack(*a).same_value(right.unpack(*b))
            }
            (Self::Number(left), Self::Number(right)) => {
                (left.is_nan() && right.is_nan()) || left.to_bits() == right.to_bits()
            }
            _ => self == other,
        }
    }

    fn display(&self) -> String {
        match self {
            Self::Primitive(k, bits) => bits.unpack(*k).display(),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            Self::BigInt(value) => value.display(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
            Self::JsonSchema(_) | Self::LinkedSchema(..) => "<JSON schema>".into(),
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            Self::RegExpProgram(_) => "<compiled RegExp>".into(),
            #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
            Self::RegExp(value) => value.borrow().display(),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::RecordLayout(_) => "<record layout>".into(),
            #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
            Self::Symbol(id) => if *id == 1 {
                "Symbol(Symbol.iterator)"
            } else {
                "Symbol(Symbol.asyncIterator)"
            }
            .into(),
            #[cfg(any(not(target_os = "espidf"), feature = "regexp-strings"))]
            Self::RegExpReplacePlan(_) => "<RegExp replacement>".into(),
            #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
            Self::Generator(_) => "[object Generator]".into(),
            Self::Undefined => "undefined".into(),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Heap(_) => "[object Object]".into(),
            Self::Object(_) => "[object Object]".into(),
            Self::Array(array) => format!("[Array length={}]", array.borrow().items.len()),
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            Self::List(list) => format!("[Array length={}]", list.len()),
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            Self::PrimitiveList(list) => format!("[Array length={}]", list.len()),
            Self::Map(_) => "[object Map]".into(),
            Self::Set(_) => "[object Set]".into(),
            Self::Iterator(_) => "[object Iterator]".into(),
            Self::Io(handle) => handle.display(),
            Self::NativeHandle(_) => "[NativeHandle]".into(),
            #[cfg(feature = "threading")]
            Self::ThreadHandle(_) => "[ThreadHandle]".into(),
            #[cfg(feature = "threading")]
            Self::Frozen(value) => value.display(),
            Self::Gpio(handle) => handle.display(),
            Self::Peripheral(handle) => handle.display(),
            Self::Watchdog(_) => "<Watchdog>".into(),
            Self::Cell(_) => "<Cell>".into(),
            Self::Callable(_) => "[Function]".into(),
            Self::Promise(_) => "[object Promise]".into(),
            Self::Date(time) => date::iso(**time).unwrap_or_else(|_| "Invalid Date".into()),
            Self::ArrayBuffer(value) => {
                format!("<ArrayBuffer byteLength={}>", value.bytes.borrow().len())
            }
            Self::ByteView(value) => value.display(),
            Self::Uninitialized => "<uninitialized>".into(),
            Self::Null => "null".into(),
            Self::Bool(value) => value.to_string(),
            Self::String(value) => value.as_str().to_owned(),
            Self::Error(value) if value.message.is_empty() => value.name.into(),
            Self::Error(value) => format!("{}: {}", value.name, value.message),
            Self::Buffer(value) => {
                let mut output = String::from("<Buffer");
                for byte in value.iter() {
                    let _ = write!(output, " {byte:02x}");
                }
                output.push('>');
                output
            }
            Self::Number(value) => primitives::format_f64(*value),
        }
    }

    fn number(&self) -> Result<f64> {
        if let Self::Primitive(k, bits) = self {
            return bits.unpack(*k).lossless_number();
        }
        if let Self::Number(value) = self {
            Ok(*value)
        } else {
            Err("expected a number".into())
        }
    }

    fn boolean(&self) -> Result<bool> {
        if let Self::Bool(value) = self {
            Ok(*value)
        } else {
            Err("expected a boolean".into())
        }
    }

    #[cfg(test)]
    fn json(&self, output: &mut String) {
        match self {
            Self::Null => output.push_str("null"),
            Self::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
            Self::Number(value) if value.is_finite() => {
                let _ = write!(output, "{value}");
            }
            Self::Primitive(k, bits) if *k <= 8 || bits.unpack(*k).float().is_finite() => {
                output.push_str(&bits.unpack(*k).display())
            }
            _ => json_string(output, &self.display()),
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Instruction {
    opcode: u8,
    a: usize,
    b: usize,
    c: usize,
}

// UVM40 CALL.c bit 31 is independent of all AOT argument-window hints.
// Never pass the wire flag to helpers interpreting native ownership flags.
const CALL_DISCARD: usize = 1 << 31;

impl Instruction {
    fn discards_result(&self) -> bool {
        self.opcode == 33 && self.c & CALL_DISCARD != 0
    }

    fn window_operand(&self) -> usize {
        if self.opcode == 33 { self.c & !CALL_DISCARD } else { self.c }
    }
}

#[derive(Clone, Copy, Debug)]
struct Handler {
    start: usize,
    end: usize,
    catch_pc: usize,
    register: usize,
}

#[derive(Clone, Debug)]
struct Function {
    arity: usize,
    captures: usize,
    is_async: bool,
    is_generator: bool,
    receives_this: bool,
    rest_index: Option<usize>,
    modern_values: bool,
    #[cfg(test)]
    machine_numbers: bool,
    name: std::borrow::Cow<'static, str>,
    registers: usize,
    #[cfg(not(target_os = "espidf"))]
    register_reps: Option<Box<[typed::Rep]>>,
    #[cfg(not(target_os = "espidf"))]
    final_moves: Box<[u64]>,
    #[cfg(not(target_os = "espidf"))]
    suspension_masks: Box<[aot::SuspendMask]>,
    #[cfg(not(target_os = "espidf"))]
    releases: Box<[aot::SuspendMask]>,
    // Empty for fixed-execution images, which carry no instruction bytes.
    code: Vec<Instruction>,
    // Native checkpoints use this count directly; fixed images keep only it.
    instruction_count: usize,
    fixed: Option<&'static aot::FixedFunction>,
    handlers: Vec<Handler>,
    handler_at: Vec<Option<usize>>,
}

// All runnable packages use machine numbers. Only unit fixtures model
// earlier register semantics, so production hot paths need no mode load.
#[inline(always)]
fn machine_numbers(_functions: &[Function]) -> bool {
    #[cfg(not(test))]
    { true }
    #[cfg(test)]
    { _functions.first().is_some_and(|function| function.machine_numbers) }
}

impl Function {
    // The yielded value or awaited promise has its own root before this
    // runs. Drop only registers absent from *all* possible continuations.
    fn release_at_suspension(&self, pc: usize, slots: &mut [Option<Value>]) {
        let _ = Self::release_suspended::<false>(self.suspensions_from(pc), pc, slots, None);
    }

    // Start at the first possible row for this suspension. Both the inline
    // child frame and the general transfer use the verified continuation.
    fn suspensions_from(&self, pc: usize) -> &[aot::SuspendMask] {
        let rows: &[aot::SuspendMask] = match self.fixed {
            Some(metadata) => metadata.suspensions,
            #[cfg(not(target_os = "espidf"))]
            None => &self.suspension_masks,
            #[cfg(target_os = "espidf")]
            None => &[],
        };
        &rows[rows.partition_point(|row| (row.pc as usize) < pc)..]
    }

    // A queued scalar or non-Promise object is already in this frame.
    // Move its owner directly into the continuation when the verified
    // suspension mask kills it. Clone only if both slots must survive.
    fn release_suspended<const FORWARD: bool>(
        rows: &[aot::SuspendMask], pc: usize, slots: &mut [Option<Value>], source: Option<usize>,
    ) -> Option<Value> {
        let mut forwarded = None;
        for row in rows {
            if row.pc as usize != pc {
                break;
            }
            // Suspension masks are dense (all slots except live-ins). On
            // Xtensa, trailing_zeros expands to a software bit count per
            // dead slot. Walk forward in drop order with one shift instead.
            let mut bits = row.dead;
            let mut slot = row.first as usize;
            while bits != 0 {
                if bits & 1 != 0 {
                    let entry = &mut slots[slot];
                    if FORWARD && Some(slot) == source {
                        forwarded = entry.take();
                    } else if entry.is_some() {
                        *entry = None;
                    }
                }
                slot += 1;
                bits >>= 1;
            }
        }
        if FORWARD { forwarded.or_else(|| slots[source?].clone()) } else { None }
    }

    fn handler_count(&self) -> usize {
        self.fixed
            .map_or(self.handlers.len(), |metadata| metadata.handlers.len())
    }

    fn handler(&self, index: usize) -> Handler {
        match self.fixed {
            None => self.handlers[index],
            Some(metadata) => {
                let handler = metadata.handlers[index];
                Handler {
                    start: handler.start,
                    end: handler.end,
                    catch_pc: handler.catch_pc,
                    register: handler.register,
                }
            }
        }
    }

    fn handler_index(&self, pc: usize) -> Option<usize> {
        match self.fixed {
            None => self.handler_at[pc],
            Some(metadata) => metadata.handler_at(pc),
        }
    }

    fn exception_handler(&self, pc: usize) -> Option<Handler> {
        self.handler_index(pc).map(|id| self.handler(id))
    }
}

#[derive(Debug)]
struct State {
    name: std::borrow::Cow<'static, str>,
    initial: Value,
}

#[derive(Clone, Debug)]
struct Progress {
    variant: u8,
    value: f64,
}

#[derive(Clone, Debug)]
struct Widget {
    kind: u8,
    parent: Option<usize>,
    text: std::borrow::Cow<'static, str>,
    style: widget_records::StyleRecord,
    /// Changes whenever a style binding rewrites `style`; 0 is the compiled record.
    style_revision: u32,
    visible: Option<bool>,
    progress: Option<Progress>,
    enabled: bool,
    control: Option<widgets::Control>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Property {
    Text,
    Visible,
    Value,
    Enabled,
    Checked,
    Selected,
    InputText,
    Date,
    ChartData,
    GaugeValue,
    /// Reactive style property id 1..=16 (UVM37 binding codes 17..=32).
    Style(u8),
}

impl Property {
    #[cfg(test)]
    fn name(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Visible => "visible",
            Self::Enabled => "enabled",
            Self::Style(_) => "style",
            Self::Value
            | Self::Checked
            | Self::Selected
            | Self::InputText
            | Self::Date
            | Self::ChartData
            | Self::GaugeValue => "value",
        }
    }
}

#[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
type WidgetTable<T> = std::borrow::Cow<'static, [T]>;
#[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
type WidgetTable<T> = Vec<T>;

#[derive(Clone, Copy, Debug)]
struct Binding {
    widget: usize,
    function: usize,
    property: Property,
}

// One root list for the verifier and fixed native registration. These
// functions are entered by number, without a bytecode call instruction.
#[cfg(not(target_os = "espidf"))]
fn external_entries<'a>(
    startup: Option<usize>, events: &'a [Option<usize>], bindings: &'a [Binding],
    on_data: Option<&'a [Option<usize>]>, hardware: Option<&'a Hardware>,
) -> impl Iterator<Item = usize> + 'a {
    startup.into_iter()
        .chain(events.iter().flatten().copied())
        .chain(bindings.iter().map(|binding| binding.function))
        .chain(on_data.into_iter().flatten().flatten().copied())
        .chain(hardware.into_iter().flat_map(|board| {
            board.uarts.iter().filter_map(|uart| uart.on_readable)
                .chain(board.interrupts.iter().map(|irq| irq.function))
        }))
}

/// Verified bytecode and metadata with immutable or indexed pixel backing.
/// External pixels are validated on demand. Fields stay private so invalid
/// bytecode cannot be constructed through the public execution API.
#[derive(Debug)]
pub struct Package {
    identity: aot::Identity,
    #[cfg(not(target_os = "espidf"))]
    filesystem_source: Option<std::path::PathBuf>,
    constants: Vec<Value>,
    fixed_constants: Option<&'static [Value]>,
    states: Vec<State>,
    functions: Vec<Function>,
    widgets: Vec<Widget>,
    bindings: WidgetTable<Binding>,
    events: WidgetTable<Option<usize>>,
    startup: Option<usize>,
    hardware: Option<Hardware>,
    assets: Assets,
    // None preserves the pre-UVM7 metadata shape; Some includes null entries.
    on_data: Option<Vec<Option<usize>>>,
    callables: Option<Vec<Option<usize>>>,
    native_imports: native::ImportTable,
}

trait PackageRead: Read + Seek {}
impl<T: Read + Seek> PackageRead for T {}

struct Reader<'a> {
    source: &'a mut dyn PackageRead,
    position: usize,
    limit: usize,
    boundary_error: &'static str,
    indexed_pixels: bool,
    /// Body of a stripped fixed-execution image: reads do not accumulate the
    /// package checksum, because the trusted builder verified the bytes and the
    /// bootloader's image hash covers them. Payload parsers receive the same
    /// choice as a const (`CHECKED`), so fixed firmware links no payload
    /// checksum code. Parsing stays bounded.
    fixed_image: bool,
    checksum: u32,
}

impl Reader<'_> {
    fn read_exact(&mut self, bytes: &mut [u8]) -> Result<()> {
        let end = self
            .position
            .checked_add(bytes.len())
            .ok_or("length overflow")?;
        if end > self.limit {
            return Err(self.boundary_error.into());
        }
        self.source
            .read_exact(bytes)
            .map_err(|error| format!("cannot read package: {error}"))?;
        self.position = end;
        if !self.fixed_image {
            crc32_update(&mut self.checksum, bytes);
        }
        Ok(())
    }

    fn bytes(&mut self, count: usize) -> Result<Vec<u8>> {
        if count > self.limit.saturating_sub(self.position) {
            return Err(self.boundary_error.into());
        }
        let mut bytes = vec![0; count];
        self.read_exact(&mut bytes)?;
        Ok(bytes)
    }

    // Body positions exclude the header. Keep the current section limit
    // even when the whole linked image is addressable, including its assets.
    fn payload(&mut self, count: usize, image: Option<&'static [u8]>) -> Result<std::borrow::Cow<'static, [u8]>> {
        let Some(image) = image else {
            return self.bytes(count).map(std::borrow::Cow::Owned);
        };
        let start = self.position;
        self.skip(count)?;
        let body = image.get(16..).ok_or(self.boundary_error)?;
        Ok(std::borrow::Cow::Borrowed(body.get(start..self.position).ok_or(self.boundary_error)?))
    }

    /// Step over an embedded payload of a fixed-execution image, within bounds.
    fn skip(&mut self, count: usize) -> Result<()> {
        let end = self.position.checked_add(count).ok_or("length overflow")?;
        if end > self.limit {
            return Err(self.boundary_error.into());
        }
        self.source
            .seek(SeekFrom::Current(count as i64))
            .map_err(|error| format!("cannot seek fixed image: {error}"))?;
        self.position = end;
        Ok(())
    }

    fn u8(&mut self) -> Result<u8> {
        let mut bytes = [0; 1];
        self.read_exact(&mut bytes)?;
        Ok(bytes[0])
    }

    fn u16(&mut self) -> Result<usize> {
        let mut bytes = [0; 2];
        self.read_exact(&mut bytes)?;
        Ok(u16::from_le_bytes(bytes) as usize)
    }

    fn u32(&mut self) -> Result<usize> {
        let mut bytes = [0; 4];
        self.read_exact(&mut bytes)?;
        Ok(u32::from_le_bytes(bytes) as usize)
    }

    fn count(&mut self, maximum: usize, label: &str) -> Result<usize> {
        let count = self.u16()?;
        if count > maximum {
            return Err(format!("too many {label}"));
        }
        Ok(count)
    }

    fn string(&mut self) -> Result<String> {
        let count = self.u32()?;
        if count > MAX_STRING_BYTES {
            return Err("string exceeds 65536 bytes".into());
        }
        String::from_utf8(self.bytes(count)?).map_err(|_| "invalid UTF-8".into())
    }

    fn pixel_checksum(&mut self, mut count: usize) -> Result<u32> {
        let mut buffer = [0; 8192];
        let mut checksum = u32::MAX;
        while count > 0 {
            let amount = count.min(buffer.len());
            self.read_exact(&mut buffer[..amount])?;
            crc32_update(&mut checksum, &buffer[..amount]);
            count -= amount;
        }
        Ok(!checksum)
    }
}

fn constant_string(constants: &[Value], index: usize) -> Result<Str> {
    match constants.get(index) {
        Some(Value::String(value)) => Ok(value.clone()),
        _ => Err("expected a string constant reference".into()),
    }
}

fn add_string_storage(total: &mut usize, amount: usize) -> Result<()> {
    if amount > MAX_STRING_STORAGE_BYTES.saturating_sub(*total) {
        return Err("string storage exceeds 4 MiB".into());
    }
    *total += amount;
    Ok(())
}

fn crc32_update(value: &mut u32, bytes: &[u8]) {
    for byte in bytes {
        *value ^= u32::from(*byte);
        for _ in 0..8 {
            *value = (*value >> 1) ^ (0xedb88320 & (0u32.wrapping_sub(*value & 1)));
        }
    }
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut value = u32::MAX;
    crc32_update(&mut value, bytes);
    !value
}

const PACKAGE_MAGIC: [u8; 4] = *b"UVMe";
const LATEST_PACKAGE_VERSION: usize = typed::numeric_bytecode::VERSION;

fn package_version(header: &mut Reader<'_>) -> Result<usize> {
    let mut magic = [0; 4];
    header.read_exact(&mut magic)?;
    // Historical hand-assembled unit fixtures exercise individual parser
    // invariants. No alternate format reader is linked into a product.
    #[cfg(test)]
    if magic.as_slice() != PACKAGE_MAGIC {
        return tests::fixture_version(&magic, header);
    }
    if magic.as_slice() != PACKAGE_MAGIC {
        return Err("invalid package magic: expected UVM40, rebuild from source".into());
    }
    if header.u16()? != LATEST_PACKAGE_VERSION || header.u16()? != LATEST_PACKAGE_VERSION {
        return Err("unsupported package version or native ABI: expected UVM40".into());
    }
    Ok(LATEST_PACKAGE_VERSION)
}

// UVM40 permits storage code 10 for f64 fields, but the only runtime
// representation of these values is Number (scalar ABI tag 11). Compare
// the entire wire kind so reserved high bits still fail validation.
fn loaded_field_kind(version: usize, kind: usize) -> usize {
    if version == typed::numeric_bytecode::VERSION && kind == 10 { 11 } else { kind }
}

/// Copy a checked package without its `elided` body ranges (instruction bytes,
/// record layout and RegExp bodies, exception records and the typed register and signature
/// tables) behind a fixed-image header:
/// magic, source package version, `FIXED_EXECUTION_VERSION`, body length and the
/// source package's CRC32. Body offsets of retained sections shift, and the
/// fixed loader recomputes every embedded offset from its own parse position.
#[cfg(not(target_os = "espidf"))]
fn fixed_image(
    package: &[u8],
    elided: &[std::ops::Range<usize>],
    linked_offsets: Option<&mut [usize; 2]>,
) -> Result<Vec<u8>> {
    let body = package.get(16..).ok_or("truncated package")?;
    let mut image = Vec::with_capacity(package.len());
    image.extend_from_slice(&aot::FIXED_IMAGE_MAGIC);
    image.extend_from_slice(&package[4..6]);
    image.extend_from_slice(&(aot::FIXED_EXECUTION_VERSION as u16).to_le_bytes());
    image.extend_from_slice(&[0; 4]);
    image.extend_from_slice(&crc32(package).to_le_bytes());
    let mut at = 0;
    for range in elided {
        if range.start < at || range.end > body.len() {
            return Err("invalid fixed AOT image range".into());
        }
        image.extend_from_slice(&body[at..range.start]);
        at = range.end;
    }
    image.extend_from_slice(&body[at..]);
    // The offsets already account for removed ranges. Aligned text headers
    // grow the constant section before both linked tables by the same amount.
    let before_alignment = image.len();
    let mut image = text::align_literals(image)?;
    if let Some(offsets) = linked_offsets {
        let growth = image.len().checked_sub(before_alignment).ok_or("invalid literal alignment")?;
        for offset in offsets {
            *offset = offset.checked_add(growth).ok_or("fixed metadata offset overflow")?;
        }
    }
    let length = u32::try_from(image.len() - 16).map_err(|_| "fixed AOT image too large")?;
    image[8..12].copy_from_slice(&length.to_le_bytes());
    Ok(image)
}

impl Package {
    #[inline]
    fn constants(&self) -> &[Value] {
        self.fixed_constants.unwrap_or(&self.constants)
    }

    /// Validated, immutable wiring for a platform host.
    pub fn hardware(&self) -> Option<&platform::HardwareDescription> {
        self.hardware.as_ref()
    }
    /// Validated metadata only: does not allocate application resources or run
    /// startup. Hosts can select a renderer without executing the program twice.
    pub fn description_json(&self) -> String {
        let mut output = String::from("{\"type\":\"package\",\"application\":");
        if let Some(hardware) = &self.hardware {
            hardware.json_with_policy(&mut output, self.on_data.as_deref(), true);
        } else {
            output.push_str("null");
        }
        // Build-time native dependency selection consumes verified selectors;
        // it never executes startup to discover which helpers may be needed.
        // Startup itself is async even in synchronous programs. Select the
        // IDLE handshake only for surviving await or Promise operations.
        if self.functions.iter().any(|function| {
            function.code.iter().any(|op| matches!(op.opcode, 42 | 59))
        }) {
            output.push_str(",\"asyncCheckpoints\":true");
        }
        #[cfg(not(target_os = "espidf"))]
        {
            // Only these opcodes create timer/frame and Promise reaction
            // jobs. An await or an adoption alone uses neither queue.
            if matches!(self.identity, aot::Identity::Checked(_, true)) {
                let uses = |code| self.functions.iter().any(|function| {
                    function.code.iter().any(|op| op.opcode == code)
                });
                let _ = write!(output, ",\"ownerJobs\":{{\"timers\":{},\"reactions\":{}}}", uses(46), uses(59));
                // Every owner turn polls asynchronous completions and flushes
                // reactive bindings, and every external callback enters through
                // one event path. Fixed firmware omits each when its count is 0.
                let events = self.events.iter().flatten().count()
                    + self.on_data.iter().flatten().flatten().count()
                    + self.hardware.as_ref().map_or(0, |hardware| {
                        hardware
                            .uarts
                            .iter()
                            .filter(|uart| uart.on_readable.is_some())
                            .count()
                            + hardware.interrupts.len()
                    });
                let asynchronous = self
                    .native_imports
                    .iter()
                    .filter(|import| import.is_asynchronous())
                    .count();
                let _ = write!(output, ",\"ownerTurn\":{{\"version\":1,\"bindings\":{},\"events\":{events},\"asyncImports\":{asynchronous}}}",
                    self.bindings.len());
                self.fixed_sections_json(&mut output);
                self.machine_libm_json(&mut output);
            }
            let direct = self.aot_direct_only();
            if direct.contains(&true) {
                output.push_str(",\"directCallsOnly\":[");
                let mut separator = "";
                for (id, &only) in direct.iter().enumerate() {
                    if only {
                        output.push_str(separator);
                        output.push_str(&id.to_string());
                        separator = ",";
                    }
                }
                output.push(']');
            }
        }
        output.push_str(",\"valueOperations\":[");
        let operations: std::collections::BTreeSet<_> = self
            .functions
            .iter()
            .flat_map(|function| function.code.iter())
            .filter(|instruction| instruction.opcode == 55)
            .map(|instruction| instruction.b)
            .collect();
        for (index, operation) in operations.iter().enumerate() {
            if index != 0 {
                output.push(',');
            }
            let _ = write!(output, "{operation}");
        }
        output.push(']');
        output.push_str(",\"languageFeatures\":[");
        let mut language_features: Vec<&str> = Vec::new();
        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
        if self
            .constants()
            .iter()
            .any(|value| matches!(value, Value::BigInt(_)))
        {
            language_features.push("bigint");
        }
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        if self
            .constants()
            .iter()
            .any(|value| matches!(value, Value::RegExpProgram(_)))
        {
            language_features.push("regexp");
        }
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if self
            .constants()
            .iter()
            .any(|value| {
                // An unprojected typed JSON schema can own its own layout
                // even when no STRUCT_NEW instruction needs a separate one.
                #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                if value.schema(&self.assets).is_some_and(|s| s.has_packed_layout()) {
                    return true;
                }
                matches!(value, Value::RecordLayout(_))
            })
        {
            language_features.push("packed-records");
            if self.functions.iter().any(|f| f.code.iter().any(|op|
                matches!(op.opcode, 73 | 74) && op.c >> 16 == 13))
            {
                language_features.push("rooted-fields");
            }
            if self.constants().iter().any(|value| matches!(value, Value::RecordLayout(layout) if layout.wide())) {
                language_features.push("wide-records");
            }
        }
        #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
        if self
            .constants()
            .iter()
            .any(|value| matches!(value, Value::Symbol(_)))
            || self.functions.iter().any(|function| {
                function.code.iter().any(|instruction| {
                    instruction.opcode == 55 && (220..=224).contains(&instruction.b)
                })
            })
        {
            language_features.push("iterator-protocols");
        }
        if self.functions.iter().any(|function| {
            function.is_generator
                || function
                    .code
                    .iter()
                    .any(|instruction| (61..=64).contains(&instruction.opcode))
        }) {
            language_features.push("generators");
        }
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
        if self.constants().iter().any(|value| value.schema(&self.assets).is_some()) {
            language_features.push("json-decode");
            if self.constants().iter().any(|value| value.schema(&self.assets).is_some_and(|s| s.has_base64())) {
                language_features.push("json-base64");
            }
            if self.constants().iter().any(|value| value.schema(&self.assets).is_some_and(|s| s.projected())) {
                language_features.push("json-projection");
            }
            if self.constants().iter().any(|value| value.schema(&self.assets).is_some_and(|s| s.has_record())) {
                language_features.push("json-record");
            }
        }
        for (index, feature) in language_features.iter().enumerate() {
            if index != 0 {
                output.push(',');
            }
            json_string(&mut output, feature);
        }
        output.push(']');
        #[cfg(not(target_os = "espidf"))]
        if let Some(proof) = self.collector_proof_kind() {
            let _ = write!(output, ",\"collectorProof\":{{\"kind\":\"{proof}\",\"nativeImportCount\":{}{}{}}}",
                self.native_imports.len(), if self.screen_roots() { ",\"screen\":true" } else { "" },
                if self.timer_roots() { ",\"timers\":true" } else { "" });
        }
        #[cfg(not(target_os = "espidf"))]
        if let Some((cells, tables)) = self.collector_leaves() {
            let _ = write!(output, ",\"collectorLeaves\":{{\"version\":1,\"cells\":{cells},\"tables\":{tables}}}");
        }
        // Include every retained widget, including initially hidden tabs. Build
        // tooling must select native controls without executing startup or bindings.
        output.push_str(",\"widgets\":[");
        for (id, widget) in self.widgets.iter().enumerate() {
            if id != 0 {
                output.push(',');
            }
            output.push_str("{\"kind\":");
            json_string(&mut output, widgets::NAMES[widget.kind as usize]);
            output.push_str(",\"config\":");
            if let Some(control) = &widget.control {
                widget_records::config_json(widget.kind, &control.config, &mut output);
            } else {
                output.push_str("null");
            }
            if let Some(family) = self.assets.fonts.references.get(id).copied().flatten() {
                let _ = write!(output, ",\"fontFamily\":{family}");
            }
            // A Progress bar and ring use different native widgets (bar, arc).
            if let (4, Some(progress)) = (widget.kind, &widget.progress) {
                output.push_str(if progress.variant == 1 {
                    ",\"variant\":\"ring\""
                } else {
                    ",\"variant\":\"bar\""
                });
            }
            output.push('}');
        }
        output.push(']');
        output.push_str(",\"assets\":");
        self.assets.json(&mut output);
        if self.assets.fonts.default_family.is_some() {
            self.assets.fonts.metadata_json(&mut output);
            // Faces a style can select: the builder links exactly these.
            #[cfg(not(target_os = "espidf"))]
            {
                let bold = self.widgets.iter().any(|widget| widget_records::selects_bold(widget.style.bytes()))
                    || self.bindings.iter().any(|binding| binding.property == Property::Style(15));
                let _ = write!(output, ",\"fontSelection\":{{\"version\":1,\"bold\":{bold}}}");
            }
        }
        if !self.assets.resources.is_empty() {
            output.push_str(",\"resources\":");
            self.assets.resources_json(&mut output);
        }
        if let Some(callables) = &self.callables {
            output.push_str(",\"callables\":[");
            let mut comma = false;
            for (function, arity) in callables.iter().enumerate() {
                if let Some(arity) = arity {
                    if comma {
                        output.push(',');
                    }
                    comma = true;
                    let _ = write!(output, "{{\"function\":{function},\"arity\":{arity}}}");
                }
            }
            output.push_str("],\"nativeImports\":[");
            for (id, import) in self.native_imports.iter().enumerate() {
                if id != 0 {
                    output.push(',');
                }
                output.push_str("{\"name\":");
                json_string(&mut output, import.name());
                let _ = write!(output, ",\"version\":{}}}", import.version());
            }
            output.push(']');
            #[cfg(not(target_os = "espidf"))]
            if !self.native_imports.is_empty() && matches!(self.identity, aot::Identity::Checked(_, true)) {
                let required = self.native_imports.iter().any(native::Import::requires_native_data);
                let _ = write!(output, ",\"nativeDataProof\":{{\"version\":1,\"importCount\":{},\"required\":{required}}}",
                    self.native_imports.len());
            }
        }
        output.push('}');
        output
    }

    // Every surviving instruction matters, including cold branches, callbacks
    // and the body duplicated by a native fast path. No proof is available for
    // a fixed image that has already discarded its verified instructions.
    #[cfg(not(target_os = "espidf"))]
    fn machine_libm_json(&self, output: &mut String) {
        if !machine_numbers(&self.functions) {
            return;
        }
        let (mut single, mut double) = (0u8, 0u8);
        for function in &self.functions {
            if function.fixed.is_some() || function.code.len() != function.instruction_count {
                return;
            }
            for op in function.code.iter().filter(|op| op.opcode == 60) {
                let selector = (op.c >> 8) & 255;
                if !matches!(selector, 31..=33 | 35..=37) {
                    continue;
                }
                // Bit zero is sin. Bit three is reserved for sqrt, which
                // uses a separate intrinsic. The high word is the RHS slot.
                let bit = 1u8 << (selector - 31);
                match op.c & 255 {
                    9 => single |= bit,
                    0 => double |= bit,
                    _ => return,
                }
            }
        }
        let _ = write!(output, ",\"machineLibm\":{{\"version\":1,\"f32\":{single},\"f64\":{double}}}");
    }

    /// Counts of the sections a fixed image can omit (runtime/src/fixed_sections.rs).
    /// The trusted builder selects an absent-section reader for each zero.
    #[cfg(not(target_os = "espidf"))]
    fn fixed_sections_json(&self, output: &mut String) {
        let hardware = self.hardware.as_ref();
        let _ = write!(
            output,
            ",\"fixedSections\":{{\"version\":1,\"assets\":{},\"imageReferences\":{},\"resources\":{},\"drives\":{},\"fontFaces\":{},\"audio\":{},\"peripherals\":{},\"interrupts\":{},\"widgets\":{},\"touch\":{},\"display\":{}}}",
            self.assets.items.len(),
            self.assets.images.iter().flatten().count(),
            self.assets.resources.len(),
            hardware.map_or(0, |hardware| hardware.drives.len()),
            self.assets.fonts.descriptors().len(),
            hardware.is_some_and(|hardware| hardware.audio.is_some()),
            hardware.map_or(0, |hardware| hardware.peripherals.len()),
            hardware.map_or(0, |hardware| hardware.interrupts.len()),
            self.widgets.len(),
            hardware.is_some_and(|hardware| hardware.touch.is_some()),
            hardware.is_some_and(|hardware| hardware.display.is_some()),
        );
    }

    /// Metadata is always available without loading pixels or executing code.
    pub fn asset_descriptors(&self) -> Vec<AssetDescriptor> {
        self.assets.descriptors()
    }

    pub fn font_descriptors(&self) -> Vec<FontDescriptor> {
        self.assets.fonts.descriptors()
    }
    pub fn font_families(&self) -> &[FontFamily] {
        &self.assets.fonts.families
    }
    pub fn default_font_family(&self) -> Option<usize> {
        self.assets.fonts.default_family
    }
    pub fn load_font(&self, id: usize) -> Result<ValidatedFont> {
        self.assets.load_font(id)
    }
    /// Load one build-validated font without linking the general TrueType validator.
    /// Size checks and immutable byte ownership are always enforced. CRC32 is
    /// checked for external faces and for packages loaded by
    /// `from_fixed_aot_bytes_with_registries`; embedded faces of a stripped fixed
    /// image are linked, builder-verified bytes covered by the bootloader's
    /// application image hash, so their CRC is not recomputed.
    ///
    /// # Safety
    /// This package must come from an unsafe fixed-AOT loader and every
    /// font's exact bytes must already have passed `load_font` in the trusted build.
    /// External asset providers must resolve only that build's frozen, validated
    /// font payloads, retained immutably for the returned owner's lifetime. CRC32
    /// and the image hash detect accidental corruption; they do not authenticate
    /// untrusted fonts. Never use this path for downloaded or application-supplied
    /// font data.
    pub unsafe fn load_fixed_font(&self, id: usize) -> Result<ValidatedFont> {
        // SAFETY: forwarded exact-byte validation and ownership contract.
        unsafe { self.assets.load_fixed_font(id) }
    }
    pub fn read_font(&self, id: usize) -> Result<Vec<u8>> {
        Ok(self.load_font(id)?.as_ref().to_vec())
    }

    pub fn set_asset_source(&mut self, source: Box<dyn ExternalAssetSource>) {
        self.assets.invalidate_resources();
        self.assets.external_source = Some(source);
    }

    /// Confine simulated volumes beside this package/executable. Configuring the
    /// source does not create or format storage; providers start only on use.
    #[cfg(not(target_os = "espidf"))]
    pub fn set_filesystem_source(&mut self, origin: &std::path::Path) -> Result<()> {
        let origin = std::fs::canonicalize(origin).map_err(|error| error.to_string())?;
        let mut source = origin.into_os_string();
        source.push(".storage");
        self.filesystem_source = Some(source.into());
        Ok(())
    }

    /// Loads exactly one verified image; no image cache is held by the VM.
    pub fn read_asset(&self, id: usize) -> Result<Vec<u8>> {
        self.assets.load(id)
    }

    pub fn load_asset(&self, id: usize) -> Result<Vec<u8>> {
        self.read_asset(id)
    }

    /// Reply frame for the `assets` (None) or `asset ID` console command.
    pub fn assets_frame(&self, id: Option<usize>) -> Vec<u8> {
        let mut payload = Vec::new();
        match self
            .assets
            .encode_data(id, &mut protocol::Writer(&mut payload))
        {
            Ok(()) => {
                let mut out = Vec::with_capacity(payload.len() + 11);
                let kind = if id.is_some() {
                    protocol::ASSET
                } else {
                    protocol::ASSETS
                };
                protocol::frame(kind, &payload, &mut out);
                out
            }
            Err(error) => protocol::error_frame(&error),
        }
    }

    #[cfg(test)]
    pub fn assets_json(&self) -> String {
        self.assets
            .data_json(None)
            .unwrap_or_else(|error| error_json(&error))
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self> {
        Self::from_bytes_with_registry(bytes, &[])
    }

    /// Native bindings are supplied by the trusted host before package validation.
    pub fn from_bytes_with_registry(
        bytes: &[u8],
        registry: &'static [native::Binding],
    ) -> Result<Self> {
        Self::from_bytes_with_registries(bytes, registry, &[])
    }

    /// Synchronous and asynchronous native capabilities are independently trusted.
    pub fn from_bytes_with_registries(
        bytes: &[u8],
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
    ) -> Result<Self> {
        Self::from_source::<true>(
            &mut std::io::Cursor::new(bytes),
            false,
            registry,
            async_registry,
        )
    }

    /// Streams verification and retains an indexed source for lazy image reads.
    /// The source must remain readable and seekable for the package lifetime.
    pub fn from_reader<R: Read + Seek + 'static>(source: R) -> Result<Self> {
        Self::from_reader_with_registry(source, &[])
    }

    pub fn from_reader_with_registry<R: Read + Seek + 'static>(
        source: R,
        registry: &'static [native::Binding],
    ) -> Result<Self> {
        Self::from_reader_with_registries(source, registry, &[])
    }

    pub fn from_reader_with_registries<R: Read + Seek + 'static>(
        source: R,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
    ) -> Result<Self> {
        let mut source = source;
        let mut package =
            Self::from_source::<true>(&mut source, true, registry, async_registry)?;
        package.assets.package_source = Some(std::cell::RefCell::new(Box::new(source)));
        Ok(package)
    }

    /// Load the immutable package linked with one fixed, host-validated AOT image.
    ///
    /// General board/resource policy validation is performed by the trusted build
    /// instead of being linked into this loader. Bounded decoding, bytecode checks,
    /// lazy asset checks and live-operation validation remain enabled.
    ///
    /// # Safety
    /// The caller must derive these exact bytes and their native registration from
    /// a package fully accepted by the ordinary checked loader and firmware build
    /// validation. The bytes and registry must remain immutable and match the
    /// linked native code and selected board/drivers. `expected_length` and
    /// `expected_crc32` must be emitted by that trusted build from the complete
    /// package bytes, including the header; the guard detects corruption or build
    /// mixups but is not authentication or proof of hardware validity. Never use
    /// this entry point for downloaded packages or application-supplied data.
    pub unsafe fn from_fixed_aot_bytes_with_registries(
        bytes: &'static [u8],
        expected_length: usize,
        expected_crc32: u32,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
    ) -> Result<Self> {
        if bytes.len() != expected_length
            || bytes.len() > MAX_PACKAGE_BYTES
            || crc32(bytes) != expected_crc32
        {
            return Err("fixed AOT package identity mismatch".into());
        }
        let mut package = Self::from_source::<false>(
            &mut std::io::Cursor::new(bytes), true, registry, async_registry,
        )?;
        package.assets.static_package_bytes = Some(bytes);
        package.assets.fixed_aot = true;
        Ok(package)
    }

    /// Fully verify `bytes` with the ordinary checked loader and derive the
    /// stripped fixed-execution image that fixed AOT firmware embeds.
    ///
    /// The image omits per-function instructions, exception records (carried by
    /// `aot::FixedExecution`), build-only board policy and typed proofs. Its `aot::FIXED_IMAGE_MAGIC`
    /// header is rejected by every package loader. Only the trusted firmware
    /// builder calls this. The returned
    /// package is the checked, indexed package used to generate native code.
    #[cfg(not(target_os = "espidf"))]
    pub fn from_bytes_with_fixed_image(
        bytes: Vec<u8>,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
    ) -> Result<(Self, Vec<u8>)> {
        let mut source = std::io::Cursor::new(bytes);
        let mut elided = Vec::new();
        let mut package = Self::from_execution_source::<true, true, false, false>(
            &mut source,
            true,
            registry,
            async_registry,
            None,
            None,
            &[],
            Some(&mut elided),
        )?;
        let image = fixed_image(source.get_ref(), &elided, package.assets.linked_offsets.as_mut())?;
        package.assets.package_source = Some(std::cell::RefCell::new(Box::new(source)));
        Ok((package, image))
    }

    /// Load one fixed AOT program from its stripped fixed-execution image, with
    /// no instruction bytes, exception records or checksum passes on the MCU.
    ///
    /// # Safety
    /// `image` must be exactly the image `from_bytes_with_fixed_image` derived
    /// from a package that the trusted firmware builder fully verified with the
    /// same registries, and `execution` and the linked native code must come from
    /// that same verified package (fingerprint, instruction counts, handlers and
    /// innermost exception segments). The generated registration asserts at
    /// compile time that it targets a supported runtime AOT ABI and
    /// `FIXED_EXECUTION_VERSION`, and that the linked image has the length and
    /// header (including the source package CRC32) it was generated with, which
    /// guards `include_bytes!` input replacement (it is not authentication). The
    /// image is linked into the application image, whose integrity the
    /// bootloader checks with the appended SHA-256 before the application runs;
    /// the loader therefore performs bounded parsing only and re-proves nothing.
    /// Image, tables, registries and native functions must stay immutable. Never
    /// use this loader for downloaded or application-controlled data. Only
    /// execution through the matching compiled registration is permitted.
    pub unsafe fn from_fixed_aot_execution_with_registries(
        image: &'static [u8],
        execution: &'static aot::FixedExecution,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
    ) -> Result<Self> {
        Self::from_linked_image::<false, false>(image, execution, registry, async_registry, None, &[])
    }

    /// Load a fixed image with its compile-time scalar, string and layout pool.
    ///
    /// # Safety
    /// The contract of `from_fixed_aot_execution_with_registries` applies.
    /// The pool must be derived from the same image, strings, record layouts
    /// and linked native registries (including any external descriptors).
    pub unsafe fn from_fixed_aot_with_constants<const N: usize>(
        image: &'static [u8],
        execution: &'static aot::FixedExecution,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
        constants: &'static aot::FixedConstants<N>,
    ) -> Result<Self> {
        Self::from_linked_image::<true, false>(image, execution, registry, async_registry, Some(constants.linked()), &[])
    }

    /// Load fixed firmware with the host's typed JSON node and field tables.
    ///
    /// # Safety
    /// The contract of `from_fixed_aot_execution_with_registries` applies.
    /// Every plan must come from the checked schema at the same image offset.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub unsafe fn from_fixed_aot_with_schemas(
        image: &'static [u8],
        execution: &'static aot::FixedExecution,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
        schemas: &'static [aot::FixedJsonSchema],
    ) -> Result<Self> {
        Self::from_linked_image::<false, true>(image, execution, registry, async_registry, None, schemas)
    }

    fn from_linked_image<const FLASH_POOL: bool, const JSON_PLANS: bool>(
        image: &'static [u8],
        execution: &'static aot::FixedExecution,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
        pool: Option<fixed_constants::LinkedConstants>,
        schemas: &'static [aot::FixedJsonSchema],
    ) -> Result<Self> {
        let mut package = Self::from_execution_source::<false, false, FLASH_POOL, JSON_PLANS>(
            &mut std::io::Cursor::new(image),
            true,
            registry,
            async_registry,
            Some((execution, image)),
            pool,
            schemas,
            None,
        )?;
        if let Some(pool) = pool { pool.attach(&mut package.assets); }
        package.assets.static_package_bytes = Some(image);
        package.assets.fixed_aot = true;
        package.assets.fixed_image = true;
        Ok(package)
    }

    fn from_source<const CHECK_HARDWARE: bool>(
        source: &mut dyn PackageRead,
        indexed_pixels: bool,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
    ) -> Result<Self> {
        Self::from_execution_source::<CHECK_HARDWARE, true, false, false>(
            source,
            indexed_pixels,
            registry,
            async_registry,
            None,
            None,
            &[],
            None,
        )
    }

    /// `CHECK_CODE` parses and verifies a complete `.uvm` package; otherwise the
    /// source is a stripped fixed-execution image described by `fixed`. In checked
    /// mode `elided` collects the body ranges a fixed image omits.
    fn from_execution_source<const CHECK_HARDWARE: bool, const CHECK_CODE: bool, const FLASH_POOL: bool, const JSON_PLANS: bool>(
        source: &mut dyn PackageRead,
        indexed_pixels: bool,
        registry: &'static [native::Binding],
        async_registry: &'static [native_async::Binding],
        linked: Option<(&'static aot::FixedExecution, &'static [u8])>,
        pool: Option<fixed_constants::LinkedConstants>,
        schemas: &'static [aot::FixedJsonSchema],
        mut elided: Option<&mut Vec<std::ops::Range<usize>>>,
    ) -> Result<Self> {
        let image = linked.map(|(_, image)| image);
        let file_length = if let Some(image) = image {
            // from_linked_image always supplies a fresh cursor at offset 0.
            image.len() as u64
        } else {
            source.seek(SeekFrom::End(0)).map_err(|error| error.to_string())?
        };
        if file_length > MAX_PACKAGE_BYTES as u64 {
            return Err("package exceeds 8 MiB".into());
        }
        if image.is_none() {
            source.seek(SeekFrom::Start(0)).map_err(|error| error.to_string())?;
        }
        let mut header = Reader {
            source,
            position: 0,
            limit: file_length as usize,
            boundary_error: "truncated package",
            indexed_pixels,
            fixed_image: !CHECK_CODE,
            checksum: u32::MAX,
        };
        let version = if CHECK_CODE {
            package_version(&mut header)?
        } else {
            // Stripped fixed-execution image: its own magic, the source package
            // format version and the image/descriptor version.
            let mut magic = [0; 4];
            header.read_exact(&mut magic)?;
            if magic != aot::FIXED_IMAGE_MAGIC {
                return Err("invalid fixed AOT image magic".into());
            }
            let version = header.u16()?;
            if (version != LATEST_PACKAGE_VERSION && !(cfg!(test) && (1..LATEST_PACKAGE_VERSION).contains(&version)))
                || header.u16()? != aot::FIXED_EXECUTION_VERSION as usize
            {
                return Err("unsupported fixed AOT image version".into());
            }
            version
        };
        let length = header.u32()?;
        // A fixed image records its source package's CRC32 here for build
        // tooling; the device never checks it.
        let checksum = header.u32()? as u32;
        if length > (file_length as usize).saturating_sub(16) {
            return Err("truncated package".into());
        }
        if length + 16 != file_length as usize {
            return Err("trailing package bytes".into());
        }
        if CHECK_CODE {
            if header.pixel_checksum(length)? != checksum {
                return Err("package checksum mismatch".into());
            }
            header.source.seek(SeekFrom::Start(16)).map_err(|error| error.to_string())?;
        }
        let mut reader = Reader {
            source: header.source,
            position: 0,
            limit: length.min(MAX_EXECUTABLE_BYTES - 16),
            boundary_error: if length > MAX_EXECUTABLE_BYTES - 16 {
                "package executable prefix exceeds 1 MiB"
            } else {
                "truncated package"
            },
            indexed_pixels,
            fixed_image: !CHECK_CODE,
            checksum: u32::MAX,
        };
        // The generated pool includes borrowed state and function rows.
        // Skip the complete prefix in one bounded seek.
        let mut decoded_strings = 0;
        let (fixed_constants, prefix) = if FLASH_POOL {
            let pool = pool.ok_or("missing linked constant pool")?;
            reader.skip(pool.prefix.bytes)?;
            add_string_storage(&mut decoded_strings, pool.prefix.string_bytes)?;
            (Some(pool.values), Some(pool.prefix))
        } else {
            (None, None)
        };
        let constant_count = if FLASH_POOL { 0 } else { reader.u16()? };
        if !FLASH_POOL && constant_count == 0 {
            return Err("constant pool is empty".into());
        }
        let mut constants = if CHECK_CODE {
            Vec::new()
        } else {
            Vec::with_capacity(constant_count)
        };
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        let mut record_layout_bytes = 0usize;
        let fixed = linked.map(|(execution, _)| execution);
        let mut linked_strings = fixed.map_or(&[][..], |descriptor| descriptor.strings).iter();
        let mut linked_layouts = fixed.map_or(&[][..], |descriptor| descriptor.layouts).iter();
        let mut linked_patterns = fixed.map_or(&[][..], |descriptor| descriptor.patterns).iter();
        let mut linked_schemas = schemas.iter();
        for _ in 0..constant_count {
            let value = match reader.u8()? {
                0 => Value::Null,
                1 => {
                    let mut encoded = [0; 8];
                    reader.read_exact(&mut encoded)?;
                    let value = f64::from_le_bytes(encoded);
                    if !value.is_finite() {
                        return Err("non-finite numeric constant".into());
                    }
                    Value::Number(value)
                }
                2 => match reader.u8()? {
                    0 => Value::Bool(false),
                    1 => Value::Bool(true),
                    _ => return Err("invalid boolean constant".into()),
                },
                3 if !CHECK_CODE => {
                    let literal = Str::fixed(linked_strings.next().ok_or("fixed string count mismatch")?);
                    let pad = reader.position.next_multiple_of(4) - reader.position;
                    reader.skip(pad + 8)?;
                    let n = reader.u32()?;
                    reader.skip(8)?;
                    if n > MAX_STRING_BYTES || n != literal.len() {
                        return Err("fixed string length mismatch".into());
                    }
                    reader.skip(n)?;
                    Value::String(literal)
                }
                3 => Value::String(reader.string()?.into()),
                4 if version >= 13 => Value::Undefined,
                5 if version >= 24 => {
                    let kind = reader.u8()? as u8;
                    let mut bits = [0; 8];
                    reader.read_exact(&mut bits)?;
                    let primitive = typed::numeric_bytecode::constant(
                        version, kind, u64::from_le_bytes(bits),
                    )?;
                    Value::primitive(primitive)
                }
                #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                6 if version >= 33 => {
                    let sign = reader.u8()? as u8;
                    let length = reader.u16()?;
                    if length > 512 {
                        return Err("BigInt constant exceeds 4096 bits".into());
                    }
                    Value::BigInt(bigint::BigInt::from_bytes(sign, &reader.payload(length, image)?)?)
                }
                #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
                7 if version >= 33 && !CHECK_CODE => {
                    let pattern = linked_patterns.next().ok_or("fixed pattern count mismatch")?;
                    Value::RegExpProgram(regexp::ProgramRef::Fixed(&pattern.0))
                }
                #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
                7 if version >= 33 => {
                    let start = reader.position;
                    let length = reader.u32()?;
                    if length > 65536 {
                        return Err("RegExp program exceeds 65536 bytes".into());
                    }
                    let program = regexp::Program::decode(&reader.bytes(length)?)?;
                    if let Some(ranges) = elided.as_mut() {
                        ranges.push(start..reader.position);
                    }
                    Value::RegExpProgram(regexp::ProgramRef::local(program))
                }
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                8 if version >= 34 && !CHECK_CODE => {
                    let linked = linked_layouts.next().ok_or("fixed layout count mismatch")?;
                    Value::RecordLayout(record_layout::LayoutRef::Fixed(&linked.layout))
                }
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                8 if version >= 34 => {
                    let start = reader.position;
                    let header = reader.u8()? as usize;
                    let count = header & 0x7f;
                    if !(1..=MAX_RECORD_FIELDS).contains(&count) {
                        return Err("invalid packed record field count".into());
                    }
                    let class_id = if header & 0x80 != 0 {
                        if version < 38 { return Err("class layouts require UVM38".into()); }
                        let id = reader.u16()? as u16;
                        if id == 0 { return Err("invalid packed record class ID".into()); }
                        id
                    } else { 0 };
                    let mut fields = Vec::with_capacity(count);
                    let mut total = 0usize;
                    for _ in 0..count {
                        let kind = reader.u8()?;
                        let kind = loaded_field_kind(version, kind.into()) as u8;
                        if kind == 13 && version < 38 {
                            return Err("mixed record layouts require UVM38".into());
                        }
                        let len = reader.u16()?;
                        total = total.checked_add(len).ok_or("record key length overflow")?;
                        if total > 4096 {
                            return Err("record keys exceed 4096 bytes".into());
                        }
                        let key = String::from_utf8(reader.bytes(len)?)
                            .map_err(|_| "invalid record key UTF-8")?;
                        fields.push((key, kind));
                    }
                    let layout = record_layout::Layout::checked(fields, class_id)?;
                    if let Some(ranges) = elided.as_mut() {
                        ranges.push(start..reader.position);
                    }
                    record_layout_bytes = record_layout_bytes
                        .checked_add(32 + count * 40 + total)
                        .ok_or("record layout metadata overflow")?;
                    if record_layout_bytes > 65536 {
                        return Err("record layouts exceed 64 KiB".into());
                    }
                    Value::RecordLayout(record_layout::LayoutRef::new(layout))
                }
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                9 if version >= 34 => {
                    let id = reader.u8()? as u8;
                    if !(1..=2).contains(&id) {
                        return Err("invalid well-known Symbol".into());
                    }
                    Value::Symbol(id)
                }
                #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                10 if version >= 38 && JSON_PLANS => {
                    let plan = linked_schemas.next().ok_or("fixed schema count mismatch")?;
                    let length = reader.u32()?;
                    let start = 16 + reader.position;
                    reader.skip(length)?;
                    // Two evaluations of a Rust const can have different addresses.
                    if start != plan.offset || length != plan.wire.len() {
                        return Err("fixed schema offset mismatch".into());
                    }
                    Value::JsonSchema(Rc::new(plan.instantiate()))
                }
                #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                10 if version >= 38 => {
                    let length = reader.u32()?;
                    if !(5..=65536).contains(&length) {
                        return Err("invalid JSON schema length".into());
                    }
                    let wire = reader.payload(length, image)?;
                    Value::JsonSchema(Rc::new(typed::decode::Schema::from_wire(wire)?))
                }
                _ => return Err("unknown constant tag".into()),
            };
            add_string_storage(&mut decoded_strings, value.string_bytes())?;
            constants.push(value);
        }
        if !FLASH_POOL && linked_strings.next().is_some() {
            return Err("fixed string count mismatch".into());
        }
        if !FLASH_POOL && linked_layouts.next().is_some() {
            return Err("fixed layout count mismatch".into());
        }
        if !FLASH_POOL && linked_patterns.next().is_some() {
            return Err("fixed pattern count mismatch".into());
        }
        if JSON_PLANS && linked_schemas.next().is_some() {
            return Err("fixed schema count mismatch".into());
        }
        let owned_constants = constants;
        let constants = fixed_constants.unwrap_or(&owned_constants);
        let state_count = match prefix {
            Some(p) => p.states.len(),
            None => reader.count(1024, "states")?,
        };
        let mut states = if FLASH_POOL { Vec::with_capacity(state_count) } else { Vec::new() };
        for id in 0..state_count {
            let row = prefix.map(|p| p.states[id]);
            let name = constant_string(&constants, match row {
                Some([a, b, ..]) => u16::from_le_bytes([a, b]) as usize,
                None => reader.u16()?,
            })?.into_name();
            let initial = constants
                .get(match row {
                    Some([.., a, b]) => u16::from_le_bytes([a, b]) as usize,
                    None => reader.u16()?,
                })
                .ok_or("invalid state constant")?
                .clone();
            add_string_storage(&mut decoded_strings, name.len() + initial.string_bytes())?;
            states.push(State { name, initial });
        }
        let function_count = match prefix {
            Some(p) => p.functions.len(),
            None => reader.count(4096, "functions")?,
        };
        if !CHECK_CODE && fixed.unwrap().functions.len() != function_count {
            return Err("fixed AOT function count mismatch".into());
        }
        let mut functions = if FLASH_POOL { Vec::with_capacity(function_count) } else { Vec::new() };
        for id in 0..function_count {
            let row = prefix.map(|p| p.functions[id]);
            let name = constant_string(&constants, match row {
                Some([a, b, ..]) => u16::from_le_bytes([a, b]) as usize,
                None => reader.u16()?,
            })?.into_name();
            add_string_storage(&mut decoded_strings, name.len())?;
            let registers = match row {
                Some([_, _, a, b, ..]) => u16::from_le_bytes([a, b]) as usize,
                None => reader.u16()?,
            };
            if !(1..=256).contains(&registers) {
                return Err("function register count must be 1..256".into());
            }
            let count = match row {
                Some([.., a, b, c, d]) => u32::from_le_bytes([a, b, c, d]) as usize,
                None => reader.u32()?,
            };
            if !(1..=65536).contains(&count) {
                return Err("function instruction count must be 1..65536".into());
            }
            let (code, metadata) = if CHECK_CODE {
                // Reject impossible counts before allocating instruction storage.
                if count > (reader.limit - reader.position) / 8 {
                    return Err("truncated function instructions".into());
                }
                if let Some(ranges) = elided.as_mut() {
                    ranges.push(reader.position..reader.position + count * 8);
                }
                let mut code = Vec::with_capacity(count);
                for _ in 0..count {
                    let opcode = reader.u8()?;
                    let a = reader.u8()? as usize;
                    let b = reader.u16()?;
                    let c = reader.u32()?;
                    let c = if matches!(opcode, 73 | 74) {
                        (loaded_field_kind(version, c >> 16) << 16) | (c & 0xffff)
                    } else { c };
                    code.push(Instruction { opcode, a, b, c });
                }
                (code, None)
            } else {
                // Fixed images keep the count but no instruction bytes.
                let metadata = &fixed.unwrap().functions[id];
                metadata.validate(count, registers)?;
                (Vec::new(), Some(metadata))
            };
            let function = Function {
                arity: 0,
                captures: 0,
                is_async: false,
                is_generator: false,
                receives_this: false,
                rest_index: None,
                modern_values: version >= 13,
                #[cfg(test)]
                machine_numbers: version == typed::numeric_bytecode::VERSION,
                name,
                registers,
                #[cfg(not(target_os = "espidf"))]
                register_reps: None,
                #[cfg(not(target_os = "espidf"))]
                final_moves: Box::default(),
                #[cfg(not(target_os = "espidf"))]
                suspension_masks: Box::default(),
                #[cfg(not(target_os = "espidf"))]
                releases: Box::default(),
                code,
                instruction_count: count,
                fixed: metadata,
                handlers: Vec::new(),
                handler_at: if CHECK_CODE {
                    vec![None; count]
                } else {
                    Vec::new()
                },
            };
            functions.push(function);
        }
        let ui = prefix.and_then(|p| p.ui.as_ref());
        let links = prefix.and_then(|p| p.links.as_ref());
        let widget_count = match ui {
            Some(rows) => rows.styles.len(),
            None => reader.count(4096, "widgets")?,
        };
        // Headless fixed firmware links no style record or widget tree parser.
        #[cfg(all(target_os = "espidf", feature = "fixed-no-widget-records"))]
        if widget_count != 0 {
            return Err("fixed firmware omits widget records".into());
        }
        if widget_count == 0 && version == 1 {
            return Err("package needs a root View".into());
        }
        let mut widgets: Vec<Widget> = Vec::with_capacity(widget_count);
        let mut rows = ui.map_or(&[][..], |rows| rows.data);
        for id in 0..widget_count {
            let (kind, parent, text_id, linked_style) = if let Some(ui) = ui {
                let (k, p, t, s) = fixed_constants::WidgetRows::next(&mut rows, ui.styles[id]);
                (k, p, t, Some(s))
            } else {
                (reader.u8()?, reader.u16()?, reader.u16()?, None)
            };
            let text = constant_string(&constants, text_id)?.into_name();
            let style = if let Some(style) = linked_style {
                widget_records::StyleRecord::linked(style)
            } else if version >= 37 {
                let count = reader.u8()?;
                let mut record = vec![count];
                for _ in 0..count.min(16) {
                    let tag = reader.u8()?;
                    record.push(tag);
                    let start = record.len();
                    record.resize(start + widget_records::style_payload(tag)?, 0);
                    reader.read_exact(&mut record[start..])?;
                }
                widget_records::StyleRecord::new(record)?
            } else {
                legacy_style(&constant_string(&constants, reader.u16()?)?)?
            };
            add_string_storage(&mut decoded_strings, text.len() + style.len())?;
            if kind > 17
                || (kind == 17 && version < 31)
                || (kind >= 6 && version < 19)
                || (kind == 16 && version < 29)
                || (kind == 3 && version < 5)
                || (kind == 4 && version < 6)
                || (kind == 5 && version < 18)
            {
                return Err("invalid widget kind".into());
            }
            if kind >= 3 && !text.is_empty() {
                return Err("Image, Progress and Slider widgets cannot contain text".into());
            }
            let parent = if id == 0 {
                if kind != 0 || parent != 65535 {
                    return Err("widget 0 must be the root View".into());
                }
                None
            } else {
                if parent >= id || !widgets::container(widgets[parent].kind) {
                    return Err("widget parent must be an earlier View".into());
                }
                Some(parent)
            };
            widgets.push(Widget {
                kind,
                parent,
                text,
                style,
                style_revision: 0,
                visible: None,
                progress: None,
                enabled: true,
                control: None,
            });
        }
        let binding_count = match ui {
            Some(_) if links.is_some() => 0,
            Some(rows) => rows.text.len(),
            None => reader.count(4096, "bindings")?,
        };
        let mut bindings = Vec::with_capacity(binding_count);
        let mut bound = if CHECK_CODE { vec![false; widget_count] } else { Vec::new() };
        for i in 0..binding_count {
            let (widget, function) = match ui {
                Some(rows) => fixed_constants::WidgetRows::pair(rows.text[i]),
                None => (reader.u16()?, reader.u16()?),
            };
            if widget >= widget_count || !matches!(widgets[widget].kind, 1 | 2) || (CHECK_CODE && bound[widget]) {
                return Err("invalid or duplicate text binding".into());
            }
            let function_record = functions.get(function).ok_or("invalid binding function")?;
            if CHECK_CODE {
                verify_binding(function_record)?;
            }
            if CHECK_CODE { bound[widget] = true; }
            bindings.push(Binding {
                widget,
                function,
                property: Property::Text,
            });
        }
        let event_count = match ui {
            Some(_) if links.is_some() => 0,
            Some(rows) => rows.events.len(),
            None => reader.count(4096, "events")?,
        };
        let mut events = if links.is_some() { Vec::new() } else { vec![None; widget_count] };
        for i in 0..event_count {
            let (widget, function) = match ui {
                Some(rows) => fixed_constants::WidgetRows::pair(rows.events[i]),
                None => (reader.u16()?, reader.u16()?),
            };
            if widget >= widget_count
                || !widgets::interactive(widgets[widget].kind)
                || events[widget].is_some()
            {
                return Err(if version < 18 {
                    "invalid or duplicate click event"
                } else {
                    "invalid or duplicate widget event"
                }
                .into());
            }
            if function >= functions.len() {
                return Err("invalid event function".into());
            }
            events[widget] = Some(function);
        }
        let (startup, mut hardware) = if version >= 2 {
            let startup = reader.u16()?;
            if startup >= functions.len() {
                return Err("invalid startup function".into());
            }
            let hardware = Hardware::read::<CHECK_HARDWARE>(
                &mut reader,
                &mut decoded_strings,
                widget_count,
                version,
                functions.len(),
            )?;
            (Some(startup), Some(hardware))
        } else {
            (None, None)
        };
        // Fixed images omit the exception records: the generated descriptor
        // carries the same verified handlers and innermost-handler segments.
        if version >= 4 && CHECK_CODE {
            let start = reader.position;
            for _ in 0..reader.count(4096, "exception handlers")? {
                let id = reader.u16()?;
                let function = functions
                    .get_mut(id)
                    .ok_or("invalid exception handler function")?;
                function.handlers.push(Handler {
                    start: reader.u32()?,
                    end: reader.u32()?,
                    catch_pc: reader.u32()?,
                    register: reader.u16()?,
                });
            }
            if let Some(ranges) = elided.as_mut() {
                ranges.push(start..reader.position);
            }
        } else if version < 4
            && !CHECK_CODE
            && functions
                .iter()
                .any(|function| function.handler_count() != 0)
        {
            return Err("fixed AOT legacy package contains exception metadata".into());
        }
        // Only pixel records may extend beyond the original executable budget.
        reader.limit = length;
        reader.boundary_error = "truncated package";
        let mut assets = if version >= 5 {
            fixed_sections::assets::<CHECK_CODE>(&mut reader, &widgets, version)?
        } else {
            Assets::default()
        };
        if version >= 6 {
            let count = reader.count(4096 - bindings.len(), "combined property bindings")?;
            let count = if let Some(table) = links {
                if count + table.text != table.bindings.len() {
                    return Err("fixed property binding count mismatch".into());
                }
                reader.skip(count * 5)?;
                for b in &table.bindings[table.text..] {
                    if b.property == Property::Visible { widgets[b.widget].visible = Some(true); }
                }
                0
            } else { count };
            bindings.reserve_exact(count);
            let mut properties = if CHECK_CODE { vec![0u64; widget_count] } else { Vec::new() };
            for _ in 0..count {
                let widget = reader.u16()?;
                let property = reader.u8()?;
                let function = reader.u16()?;
                let record = widgets
                    .get_mut(widget)
                    .ok_or("invalid property binding widget")?;
                if (CHECK_CODE && version < 19 && bound[widget])
                    || (property > 8 && (version < 37 || !(17..=32).contains(&property)))
                    || (CHECK_CODE && properties[widget] & (1 << property) != 0)
                {
                    return Err("duplicate or invalid property binding".into());
                }
                if CHECK_CODE { properties[widget] |= 1 << property; }
                let property = match property {
                    0 if (record.kind == 0
                        || (version >= 19 && widgets::container(record.kind)))
                        && widget != 0 =>
                    {
                        record.visible = Some(true);
                        Property::Visible
                    }
                    1 if matches!(record.kind, 4 | 5) => Property::Value,
                    2 if version >= 19 && widgets::interactive(record.kind) => Property::Enabled,
                    3 if version >= 19 && matches!(record.kind, 7 | 8) => Property::Checked,
                    4 if version >= 19 && matches!(record.kind, 9 | 14) => Property::Selected,
                    5 if version >= 19 && record.kind == 6 => Property::InputText,
                    6 if version >= 19 && record.kind == 10 => Property::Date,
                    7 if version >= 19 && matches!(record.kind, 11 | 16) => Property::ChartData,
                    8 if version >= 19 && record.kind == 12 => Property::GaugeValue,
                    17..=32 if widgets::style_binding(record.kind, property - 16) => {
                        Property::Style(property - 16)
                    }
                    _ => return Err("invalid property binding kind or target".into()),
                };
                if CHECK_CODE {
                    verify_binding_for(
                        functions
                            .get(function)
                            .ok_or("invalid property binding function")?,
                        property,
                    )?;
                } else if function >= functions.len() {
                    return Err("invalid property binding function".into());
                }
                if CHECK_CODE { bound[widget] = true; }
                bindings.push(Binding {
                    widget,
                    function,
                    property,
                });
            }
            for _ in 0..reader.count(4096, "Progress descriptors")? {
                let widget = reader.u16()?;
                let variant = reader.u8()?;
                let record = widgets
                    .get_mut(widget)
                    .ok_or("invalid Progress descriptor widget")?;
                if !matches!(record.kind, 4 | 5)
                    || record.progress.is_some()
                    || variant > 1
                    || (record.kind == 5 && variant != 0)
                {
                    return Err("invalid or duplicate Progress descriptor".into());
                }
                record.progress = Some(Progress {
                    variant,
                    value: 0.0,
                });
            }
            if CHECK_CODE && widgets.iter().enumerate().any(|(id, widget)| {
                matches!(widget.kind, 4 | 5)
                    && (properties[id] & 2 == 0 || widget.progress.is_none())
            }) {
                return Err(
                    "every Progress or Slider requires one value binding and descriptor".into(),
                );
            }
        }
        // Host builds keep independently owned tables for fixture mutation.
        // Fixed firmware borrows both static slices, including on reset.
        let (bindings, events): (WidgetTable<_>, WidgetTable<_>) = match links {
            Some(table) => (table.bindings.into(), table.events.into()),
            None => (bindings.into(), events.into()),
        };
        let on_data = if version >= 7 {
            let hardware = hardware
                .as_ref()
                .ok_or("onData requires hardware metadata")?;
            let mut callbacks = vec![None; hardware.uarts.len()];
            for _ in 0..reader.count(3, "onData callbacks")? {
                let uart = reader.u16()?;
                let function = reader.u16()?;
                let slot = callbacks
                    .get_mut(uart)
                    .ok_or("invalid onData UART resource")?;
                if slot.is_some() || hardware.uarts[uart].on_readable.is_some() {
                    return Err("UART cannot have duplicate or mixed receive callbacks".into());
                }
                if function >= functions.len() {
                    return Err("invalid UART onData function".into());
                }
                if startup == Some(function)
                    || events.contains(&Some(function))
                    || bindings.iter().any(|binding| binding.function == function)
                    || hardware
                        .uarts
                        .iter()
                        .any(|uart| uart.on_readable == Some(function))
                {
                    return Err(
                        "onData function cannot be shared with another callback kind or startup"
                            .into(),
                    );
                }
                *slot = Some(function);
            }
            Some(callbacks)
        } else {
            None
        };
        // Earlier ranges (code, handlers, layout payloads) have already
        // shifted both suffix sections by the same checked byte count.
        #[cfg(not(target_os = "espidf"))]
        let shift = elided.as_ref().map(|ranges| ranges.iter().map(|r| r.len()).sum::<usize>());
        let linked_metadata = prefix.and_then(|p| p.metadata.as_ref());
        let (callables, native_imports): (_, native::ImportTable) = if version >= 9 {
            let mut callables = vec![None; functions.len()];
            for _ in 0..reader.count(4096, "callable functions")? {
                let id = reader.u16()?;
                let arity = reader.u8()? as usize;
                let function = functions.get(id).ok_or("invalid callable function")?;
                if callables[id].is_some() {
                    return Err("duplicate callable function".into());
                }
                if arity > MAX_CALL_ARGUMENTS || arity > function.registers {
                    return Err("invalid callable arity".into());
                }
                if startup == Some(id)
                    || (version < 30
                        && events
                            .iter()
                            .enumerate()
                            .any(|(widget, event)| *event == Some(id) && widgets[widget].kind == 2))
                    || bindings.iter().any(|binding| binding.function == id)
                    || hardware.as_ref().is_some_and(|hardware| {
                        hardware
                            .uarts
                            .iter()
                            .any(|uart| uart.on_readable == Some(id))
                    })
                    || on_data
                        .as_ref()
                        .is_some_and(|callbacks| callbacks.contains(&Some(id)))
                {
                    return Err(
                        "callable function cannot also be an application callback or startup"
                            .into(),
                    );
                }
                callables[id] = Some(arity);
            }
            #[cfg(not(target_os = "espidf"))]
            if let Some(n) = shift { assets.linked_offsets = Some([reader.position + 16 - n, 0]); }
            let imports = match linked_metadata {
                Some(rows) => rows.imports(&mut reader, registry, async_registry)?,
                None if FLASH_POOL && cfg!(all(target_os = "espidf", feature = "fixed-aot")) =>
                    return Err("missing linked native imports".into()),
                None => native::read_imports(&mut reader, registry, async_registry)?.into(),
            };
            (Some(callables), imports)
        } else {
            (None, Default::default())
        };
        if version >= 10 {
            if reader.u16()? != functions.len() {
                return Err("invalid async function metadata count".into());
            }
            for function in &mut functions {
                function.captures = reader.u8()? as usize;
                let flags = reader.u8()?;
                if flags > (if version >= 34 { 2 } else { 1 }) {
                    return Err("invalid async function flags".into());
                }
                function.is_async = flags == 1;
                function.is_generator = flags == 2;
                if function.is_generator
                    && !cfg!(any(not(target_os = "espidf"), feature = "generators"))
                {
                    return Err("generator support is not linked".into());
                }
            }
        }
        if version >= 12 {
            let description = hardware
                .as_mut()
                .ok_or("peripherals require hardware metadata")?;
            fixed_sections::peripherals(&mut reader, description, version)?;
            if CHECK_HARDWARE && version < 26 {
                description.validate(widgets.len(), functions.len())?;
            }
            let mut callbacks = std::collections::BTreeSet::new();
            for irq in &description.interrupts {
                let id = irq.function;
                if id >= functions.len() {
                    return Err("invalid GPIO interrupt function".into());
                }
                if !callbacks.insert(id)
                    || startup == Some(id)
                    || events.contains(&Some(id))
                    || bindings.iter().any(|binding| binding.function == id)
                    || callables.as_ref().is_some_and(|table| table[id].is_some())
                    || on_data
                        .as_ref()
                        .is_some_and(|table| table.contains(&Some(id)))
                    || description
                        .uarts
                        .iter()
                        .any(|uart| uart.on_readable == Some(id))
                    || functions[id].is_async
                    || functions[id].captures != 0
                {
                    return Err("GPIO interrupt function cannot be shared, async, or capture runtime locals".into());
                }
            }
        } else if native_imports.iter().any(|import| {
            matches!(
                import,
                native::Import::Peripheral(_)
                    | native::Import::GpioRemoveInterrupt
                    | native::Import::GpioSetMode
                    | native::Import::GpioGetMode
            )
        }) {
            return Err("peripheral native imports require UVM12".into());
        }
        if version < 22
            && native_imports.iter().any(|import| {
                matches!(
                    import,
                    native::Import::Peripheral(
                        peripherals::Operation::EncoderGenerate
                            | peripherals::Operation::EncoderStart
                            | peripherals::Operation::EncoderStop
                    )
                )
            })
        {
            return Err("encoder native imports require UVM22".into());
        }
        #[cfg(feature = "threading")]
        if version < 23
            && native_imports
                .iter()
                .any(|import| matches!(import, native::Import::Thread(_)))
        {
            return Err("thread native imports require UVM23".into());
        }
        for (id, function) in functions.iter_mut().enumerate() {
            function.arity = callables
                .as_deref()
                .and_then(|v| v.get(id))
                .copied()
                .flatten()
                .unwrap_or(0);
            if function.captures > function.arity {
                return Err("invalid closure capture count".into());
            }
        }
        if version >= 13 {
            if reader.u16()? != functions.len() {
                return Err("invalid library function metadata count".into());
            }
            for function in &mut functions {
                let flags = reader.u8()?;
                let rest = reader.u8()? as usize;
                if flags > 1 {
                    return Err("invalid library function flags".into());
                }
                function.receives_this = flags == 1;
                function.rest_index = (rest != 255).then_some(rest);
                let leading = function.captures + usize::from(function.receives_this);
                if leading > function.arity
                    || function
                        .rest_index
                        .is_some_and(|rest| rest < leading || rest + 1 != function.arity)
                {
                    return Err("invalid receiver or rest parameter metadata".into());
                }
            }
        } else if native_imports
            .iter()
            .any(|import| matches!(import, native::Import::Io(_)))
        {
            return Err("bus and UART runtime handle imports require UVM13".into());
        }
        if version < 14
            && native_imports
                .iter()
                .any(|import| matches!(import, native::Import::Async(_)))
        {
            return Err("asynchronous native imports require UVM14".into());
        }
        if version >= 15 {
            #[cfg(not(target_os = "espidf"))]
            if let (Some(offsets), Some(n)) = (&mut assets.linked_offsets, shift) {
                offsets[1] = reader.position + 16 - n;
            }
            assets.resources = match linked_metadata {
                Some(rows) => rows.resources(&mut reader)?,
                None if FLASH_POOL && cfg!(all(target_os = "espidf", feature = "fixed-aot")) =>
                    return Err("missing linked resource table".into()),
                None => fixed_sections::resources::<CHECK_CODE>(&mut reader)?.into(),
            };
        } else if native_imports.iter().any(|import| {
            matches!(
                import,
                native::Import::ResourceInfo
                    | native::Import::ResourceRead
                    | native::Import::ResourceReadOwned
            )
        }) {
            return Err("raw resource imports require UVM15".into());
        }
        if version >= 16 {
            let description = hardware
                .as_mut()
                .ok_or("touch metadata requires hardware metadata")?;
            fixed_sections::touch(description, &mut reader, &mut decoded_strings)?;
            if CHECK_HARDWARE && version < 26 {
                description.validate(widgets.len(), functions.len())?;
            }
        }
        if version >= 17 {
            let description = hardware
                .as_mut()
                .ok_or("display orientation requires hardware metadata")?;
            fixed_sections::display_orientation(description, &mut reader)?;
            if CHECK_HARDWARE && version < 26 {
                description.validate(widgets.len(), functions.len())?;
            }
        }
        #[cfg(all(target_os = "espidf", feature = "fixed-no-widget-records"))]
        if version >= 19 {
            fixed_sections::absent(&mut reader, "native widget descriptors")?;
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-widget-records")))]
        if version >= 19 {
            let mut storage = 0usize;
            for _ in 0..reader.count(4096, "native widget descriptors")? {
                let id = reader.u16()?;
                let length = if version >= 37 {
                    reader.u16()?
                } else {
                    reader.u32()?
                };
                if length > widgets::MAX_CONFIG_BYTES
                    || length > widgets::MAX_CONFIG_STORAGE.saturating_sub(storage)
                {
                    return Err("native widget configuration storage limit exceeded".into());
                }
                storage += length;
                let config = reader.payload(length, image)?;
                let widget = widgets
                    .get_mut(id)
                    .ok_or("invalid native widget descriptor target")?;
                if widget.control.is_some() {
                    return Err("duplicate native widget descriptor".into());
                }
                widget.control = Some(if version >= 37 {
                    widgets::parse(widget.kind, &config)?
                } else {
                    legacy_config(widget.kind, config.into_owned())?
                });
                if widget
                    .control
                    .as_ref()
                    .is_some_and(|control| matches!(control.data, widgets::Data::Canvas))
                {
                    if version < 30 {
                        return Err("Canvas 2d context requires UVM30".into());
                    }
                    if bindings.iter().any(|binding| {
                        binding.widget == id && binding.property == Property::ChartData
                    }) {
                        return Err("Canvas 2d context cannot have a reactive data binding".into());
                    }
                }
            }
            widgets::validate_tree(&mut widgets)?;
            for (id, widget) in widgets.iter().enumerate() {
                if let Some(property) = widgets::property(widget.kind) {
                    if property != Property::ChartData
                        && !bindings
                            .iter()
                            .any(|binding| binding.widget == id && binding.property == property)
                    {
                        return Err(
                            "native value widget requires one matching value binding".into()
                        );
                    }
                }
            }
        }
        #[cfg(feature = "canvas2d")]
        if version < 30
            && native_imports
                .iter()
                .any(|import| matches!(import, native::Import::Canvas(_)))
        {
            return Err("Canvas context imports require UVM30".into());
        }
        if version < 31
            && native_imports
                .iter()
                .any(|import| import.name().starts_with("silicts.video."))
        {
            return Err("Video imports require UVM31".into());
        }
        if version >= 20 {
            let description = hardware
                .as_mut()
                .ok_or("touch orientation requires hardware metadata")?;
            fixed_sections::touch_orientation(description, &mut reader, version >= 26)?;
            if CHECK_HARDWARE && version < 26 {
                description.validate(widgets.len(), functions.len())?;
            }
        }
        if version >= 21 {
            let description = hardware.as_mut().ok_or("storage requires hardware metadata")?;
            description.drives = fixed_sections::drives(&mut reader, &mut decoded_strings)?;
            if CHECK_HARDWARE && version < 26 {
                description.validate(widgets.len(), functions.len())?;
            }
        } else if native_imports.iter().any(|import| matches!(import, native::Import::Async(binding) if binding.name.starts_with("silicts.fs."))) {
            return Err("filesystem imports require UVM21 storage metadata".into());
        }
        // SFXI stores the verified connections themselves. Only the full
        // package carries capabilities, driver hashes and selection limits.
        if CHECK_CODE && version >= 26 {
            let start = reader.position;
            let description = hardware
                .as_mut()
                .ok_or("board policy requires hardware metadata")?;
            description.board_policy = Some(Box::new(board_policy::BoardPolicy::read(
                &mut reader,
                &mut decoded_strings,
            )?));
            if let Some(ranges) = elided.as_mut() {
                ranges.push(start..reader.position);
            }
            if version < 28
                && description.board_policy.as_ref().is_some_and(|p| {
                    p.version == 2 || p.drivers.iter().any(|driver| driver.kind == 2)
                })
            {
                return Err("audio board policy requires UVM28".into());
            }
            if CHECK_HARDWARE && version < 28 {
                description.validate(widgets.len(), functions.len())?;
            }
        } else if version >= 26 {
            if let Some(touch) = hardware.as_mut().and_then(|h| h.touch.as_mut()) {
                touch.fixed_connection = true;
            }
        }
        if version >= 27 {
            assets.fonts =
                fixed_sections::fonts::<CHECK_CODE>(&mut reader, widgets.len(), version >= 28)?;
        }
        let uses_audio = native_imports.iter().any(|import| {
            matches!(import, native::Import::AudioIsSimulated)
                || matches!(import,
                native::Import::Async(binding) if binding.name.starts_with("silicts.audio."))
        });
        if version >= 28 {
            let description = hardware
                .as_mut()
                .ok_or("audio requires hardware metadata")?;
            description.audio = fixed_sections::audio(&mut reader, &mut decoded_strings)?;
            if description.audio.is_some() != uses_audio {
                return Err("audio metadata must match selected native imports".into());
            }
            if CHECK_HARDWARE {
                description.validate(widgets.len(), functions.len())?;
            }
        } else if uses_audio {
            return Err("audio imports require UVM28 audio metadata".into());
        }
        // Firmware without the completion bridge resolves no asynchronous import.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
        if version < 15 && native_imports.iter().any(|import| matches!(import, native::Import::Async(binding) if binding.parameters.contains(&native::Type::Handle) || binding.result == native::Type::Handle || network::BINDINGS.iter().any(|item| std::ptr::eq(item, *binding)))) {
            return Err("network capabilities require UVM15".into());
        }
        if version < 24 && native_imports.iter().any(|import| matches!(import,
            native::Import::External(binding) if binding.parameters.iter().chain(std::iter::once(&binding.result))
                .any(|kind| matches!(kind, native::Type::Primitive(_))))) {
            return Err("primitive native signatures require UVM24".into());
        }
        // The builder verifies this suffix before registration and omits it
        // entirely from the instruction-free fixed image.
        let _contracts = if CHECK_CODE && version >= 38 {
            let start = reader.position;
            let contracts = typed::read(&mut reader, &mut functions, &constants, version)?;
            if let Some(ranges) = elided.as_mut() {
                ranges.push(start..reader.position);
            }
            Some(contracts)
        } else {
            None
        };
        if reader.position != length {
            return Err("trailing payload bytes".into());
        }
        if CHECK_CODE && !reader.checksum != checksum {
            return Err("package checksum mismatch during parsing".into());
        }
        for (widget, event) in events.iter().enumerate() {
            let Some(id) = *event else { continue };
            let function = &functions[id];
            let expected = usize::from(widgets[widget].kind != 2);
            if function.arity != expected + function.captures
                || (version < 30 && function.captures != 0)
                || (function.captures > 0
                    && callables
                        .as_ref()
                        .is_none_or(|items| items[id] != Some(function.arity)))
                || function.receives_this
                || function.rest_index.is_some()
            {
                return Err("widget event callback has invalid parameter metadata".into());
            }
        }
        #[cfg(feature = "native-widgets")]
        if version < 30 && native_imports.contains(&native::Import::UiBindEvent) {
            return Err("captured widget event imports require UVM30".into());
        }
        if version < 18 && native_imports.contains(&native::Import::DisplayBrightness) {
            return Err("display brightness imports require UVM18".into());
        }
        if CHECK_CODE {
            for (id, function) in functions.iter_mut().enumerate() {
                if function
                    .code
                    .iter()
                    .any(|instruction| instruction.opcode == 29)
                    && !on_data
                        .as_ref()
                        .is_some_and(|callbacks| callbacks.contains(&Some(id)))
                {
                    return Err("SERIAL_DATA is only valid in a registered onData function".into());
                }
                prepare_handlers(function)?;
                verify_function_full(
                    function,
                    constants.len(),
                    states.len(),
                    hardware.as_ref(),
                    version,
                    callables
                        .as_deref()
                        .unwrap_or(&[])
                        .get(id)
                        .copied()
                        .flatten()
                        .unwrap_or(0),
                    callables.as_deref().unwrap_or(&[]),
                    &native_imports,
                )?;
            }
            if version >= 9 {
                verify_binding_calls(&functions, &bindings)?;
            }
        }
        for binding in bindings.iter() {
            if functions[binding.function].is_async || functions[binding.function].is_generator {
                return Err("reactive bindings cannot be async".into());
            }
        }
        if CHECK_CODE {
            for function in &functions {
                for instruction in &function.code {
                    match instruction.opcode {
                        33 if functions[instruction.b].is_async
                            || functions[instruction.b].is_generator
                            || functions[instruction.b].captures != 0 =>
                        {
                            return Err(
                                "ordinary CALL requires a synchronous function without captures"
                                    .into(),
                            )
                        }
                        41 if !functions[instruction.b].is_async
                            || functions[instruction.b].captures != 0 =>
                        {
                            return Err(
                                "ASYNC_CALL requires an async function without captures".into()
                            )
                        }
                        61 if !functions[instruction.b].is_generator
                            || functions[instruction.b].captures != 0 =>
                        {
                            return Err("GENERATOR_CALL requires an uncaptured generator".into());
                        }
                        36 if arguments(instruction.c, function.registers).unwrap().len()
                            != functions[instruction.b].captures =>
                        {
                            return Err("closure capture count mismatch".into())
                        }
                        _ => {}
                    }
                }
            }
        }
        // Every instruction window and target must be valid before solving
        // interprocedural contracts. Include both text and property bindings.
        #[cfg(not(target_os = "espidf"))]
        if let Some(contracts) = _contracts {
            let external = external_entries(startup, &events, &bindings, on_data.as_deref(), hardware.as_ref());
            typed::verify_program(&functions, &constants, external, &contracts, version)?;
            if version == typed::numeric_bytecode::VERSION {
                native::exact::verify_machine_imports(&functions, &native_imports)?;
            }
            for function in &mut functions {
                function.prepare_final_moves();
                function.prepare_suspensions();
                function.prepare_releases();
            }
        }
        Ok(Self {
            identity: if CHECK_CODE {
                aot::Identity::Checked(aot::fingerprint, matches!(version, 38 | typed::numeric_bytecode::VERSION) && cfg!(not(target_os = "espidf")))
            } else {
                aot::Identity::Fixed(fixed.unwrap().fingerprint, matches!(version, 38 | typed::numeric_bytecode::VERSION))
            },
            #[cfg(not(target_os = "espidf"))]
            filesystem_source: None,
            constants: owned_constants,
            fixed_constants,
            states,
            functions,
            widgets,
            bindings,
            events,
            startup,
            hardware,
            assets,
            on_data,
            callables,
            native_imports,
        })
    }
}

type Registers = [u64; 4];

fn impure_instruction(instruction: &Instruction) -> bool {
    matches!(instruction.opcode, 2 | 18..=23 | 27..=29 | 34..=54 | 56..=59 | 72 | 74 | 82)
        || (instruction.opcode == 84 && instruction.c != 0)
}

fn verify_binding(function: &Function) -> Result<()> {
    if function.code.iter().any(|instruction| {
        impure_instruction(instruction)
            || (instruction.opcode == 55
                && !matches!(instruction.b,32..=44 | 47 | 64..=75 | 77..=79 | 96..=115 | 130 | 134..=139 | 175..=177))
    }) {
        return Err("binding functions cannot STORE_STATE or use native instructions".into());
    }
    Ok(())
}

fn verify_binding_for(function: &Function, property: Property) -> Result<()> {
    if property != Property::ChartData {
        return verify_binding(function);
    }
    for instruction in &function.code {
        if impure_instruction(instruction)
            || (instruction.opcode == 55
                && !matches!(instruction.b, 5 | 6 | 32..=44 | 47 | 64..=75 | 77..=79 | 96..=115 | 130 | 134..=139 | 175..=177))
        {
            return Err("Chart binding contains an impure operation".into());
        }
    }
    // ARRAY/PUSH are accepted only for arrays allocated within this binding.
    // Intersection at control-flow joins prevents an existing mutable value
    // from being mistaken for an owned array on a different branch.
    let mut states: Vec<Option<Registers>> = vec![None; function.code.len()];
    let mut queue = VecDeque::from([0usize]);
    states[0] = Some([0; 4]);
    while let Some(pc) = queue.pop_front() {
        let instruction = &function.code[pc];
        let mut fresh = states[pc].unwrap();
        let is_fresh = |register: usize| {
            register < function.registers && fresh[register / 64] & (1 << (register % 64)) != 0
        };
        let allocated = match (instruction.opcode, instruction.b) {
            (55, 5) if instruction.c == 0 => true,
            (55, 6) => {
                let args = arguments(instruction.c, function.registers)
                    .ok_or("invalid Chart constructor arguments")?;
                if args.len() != 2 || !is_fresh(args.start) {
                    return Err(
                        "Chart binding can only append to a freshly constructed array".into(),
                    );
                }
                false
            }
            (3 | 69, source) => is_fresh(source),
            _ => {
                if impure_instruction(instruction)
                    || (instruction.opcode == 55
                        && !matches!(instruction.b,32..=44 | 47 | 64..=75 | 77..=79 | 96..=115 | 130 | 134..=139 | 175..=177))
                {
                    return Err("Chart binding contains an impure operation".into());
                }
                false
            }
        };
        if let Some(destination) = writes(instruction) {
            if destination >= function.registers {
                return Err("invalid Chart binding register".into());
            }
            fresh[destination / 64] &= !(1 << (destination % 64));
            if allocated {
                fresh[destination / 64] |= 1 << (destination % 64);
            }
        }
        for successor in successors(function, pc).into_iter().flatten() {
            if successor >= function.code.len() {
                continue;
            }
            let merged = match states[successor] {
                Some(previous) => std::array::from_fn(|i| previous[i] & fresh[i]),
                None => fresh,
            };
            if states[successor] != Some(merged) {
                states[successor] = Some(merged);
                queue.push_back(successor);
            }
        }
    }
    // A mutation needs an actual dataflow proof, even in unreachable code.
    for (pc, state) in states.iter().enumerate() {
        if state.is_none() && function.code[pc].opcode == 55 && function.code[pc].b == 6 {
            return Err("Chart binding contains an unproven unreachable array mutation".into());
        }
    }
    Ok(())
}

fn verify_binding_calls(functions: &[Function], bindings: &[Binding]) -> Result<()> {
    let mut callers: Vec<Vec<usize>> = vec![Vec::new(); functions.len()];
    let mut impure = vec![false; functions.len()];
    let mut queue = VecDeque::new();
    for (id, function) in functions.iter().enumerate() {
        impure[id] = verify_binding(function).is_err();
        if impure[id] {
            queue.push_back(id);
        }
        for instruction in &function.code {
            if instruction.opcode == 33 {
                callers[instruction.b].push(id);
            }
        }
    }
    while let Some(id) = queue.pop_front() {
        for caller in &callers[id] {
            if !impure[*caller] {
                impure[*caller] = true;
                queue.push_back(*caller);
            }
        }
    }
    if bindings.iter().any(|binding| {
        if binding.property == Property::ChartData {
            verify_binding_for(&functions[binding.function], binding.property).is_err()
                || functions[binding.function]
                    .code
                    .iter()
                    .any(|instruction| instruction.opcode == 33 && impure[instruction.b])
        } else {
            impure[binding.function]
        }
    }) {
        return Err(
            "binding call graph cannot STORE_STATE, throw, log, or use native instructions".into(),
        );
    }
    Ok(())
}

fn arguments(c: usize, registers: usize) -> Option<std::ops::Range<usize>> {
    register_window(c, registers, MAX_CALL_ARGUMENTS)
}

// STRUCT_NEW consumes its register slice in place. Ordinary calls and
// operations that stage arguments on the stack retain their smaller bound.
fn struct_inputs(c: usize, registers: usize) -> Option<std::ops::Range<usize>> {
    register_window(c, registers, MAX_RECORD_FIELDS + 1).filter(|args| args.len() >= 2)
}

fn register_window(c: usize, registers: usize, limit: usize) -> Option<std::ops::Range<usize>> {
    let base = c & 0xffff;
    let count = c >> 16;
    (count <= limit
        && (count != 0 || base == 0)
        && base <= registers
        && count <= registers - base)
        .then_some(base..base + count)
}

fn prepare_handlers(function: &mut Function) -> Result<()> {
    let mut order: Vec<_> = (0..function.handlers.len()).collect();
    order.sort_by_key(|id| {
        (
            function.handlers[*id].start,
            std::cmp::Reverse(function.handlers[*id].end),
        )
    });
    let mut stack: Vec<usize> = Vec::new();
    for &id in &order {
        let handler = &function.handlers[id];
        if handler.start >= handler.end
            || handler.end > function.code.len()
            || handler.catch_pc >= function.code.len()
            || (handler.start..handler.end).contains(&handler.catch_pc)
            || handler.register >= function.registers
        {
            return Err("invalid exception handler range, target, or register".into());
        }
        while stack
            .last()
            .is_some_and(|parent| function.handlers[*parent].end <= handler.start)
        {
            stack.pop();
        }
        if let Some(&parent) = stack.last() {
            let outer = &function.handlers[parent];
            if handler.end > outer.end || (handler.start == outer.start && handler.end == outer.end)
            {
                return Err("exception handler ranges must be disjoint or properly nested".into());
            }
        }
        stack.push(id);
        if stack.len() > 32 {
            return Err("exception handler nesting exceeds 32".into());
        }
    }
    stack.clear();
    let mut next = 0;
    function.handler_at.fill(None);
    for pc in 0..function.code.len() {
        while stack
            .last()
            .is_some_and(|id| function.handlers[*id].end <= pc)
        {
            stack.pop();
        }
        while next < order.len() && function.handlers[order[next]].start == pc {
            stack.push(order[next]);
            next += 1;
        }
        function.handler_at[pc] = stack.last().copied();
    }
    Ok(())
}

fn writes(instruction: &Instruction) -> Option<usize> {
    match instruction.opcode {
        0 | 1 | 3..=13 | 17 | 20 | 21 | 23..=26 | 29..=38 | 40..=46 | 48..=61 | 63..=64 | 68..=70 | 72 | 73 | 81 | 83 | 84 => {
            Some(instruction.a)
        }
        _ => None,
    }
}

fn reads(instruction: &Instruction) -> [Option<usize>; 2] {
    match instruction.opcode {
        2 | 15 | 16 | 18 | 19 | 22 | 27 | 28 | 67 => [Some(instruction.a), None],
        3 | 12 | 13 | 17 | 23..=26 | 30 | 32 | 68..=70 | 73 => [Some(instruction.b), None],
        4..=11 | 31 | 81 | 83 => [Some(instruction.b), Some(instruction.c)],
        // SEQ_SET also reads c, included alongside the argument windows below.
        74 | 82 => [Some(instruction.a), Some(instruction.b)],
        84 => [Some(instruction.b), (instruction.c & 0xffff).checked_sub(1)],
        37 if instruction.b == 65535 => [None, None],
        37 | 38 | 40 | 42..=45 | 50..=52 => [Some(instruction.b), None],
        39 => [Some(instruction.a), Some(instruction.b)],
        46 => [Some(instruction.b), Some(instruction.c & 65535)],
        56 => [Some(instruction.b), Some(instruction.c)],
        57 | 58 | 63 => [Some(instruction.b), None],
        47 => [Some(instruction.a), None],
        60 => [
            Some(instruction.b),
            (!typed::numeric_bytecode::unary((instruction.c >> 8) & 255)).then_some(instruction.c >> 16),
        ],
        _ => [None, None],
    }
}

// Operand validation precedes both definite assignment and lifetime analysis.
// Keep implicit windows and the third SEQ_SET source in the same read set.
fn instruction_reads(instruction: &Instruction, registers: usize) -> impl Iterator<Item = usize> {
    let window = match instruction.opcode {
        72 => struct_inputs(instruction.c, registers).expect("verified record window"),
        33 | 35 | 36 | 40 | 41 | 53 | 54 | 55 | 57 | 58 | 59 | 61 | 64 =>
            arguments(instruction.window_operand(), registers).expect("verified argument window"),
        _ => 0..0,
    };
    reads(instruction)
        .into_iter()
        .flatten()
        .chain(window)
        .chain((instruction.opcode == 82).then_some(instruction.c))
}

// A schema failure is an application SyntaxError. The result form (210)
// returns an ordinary value and has no exceptional edge.
fn can_throw(instruction: &Instruction) -> bool {
    matches!(instruction.opcode, 33 | 40 | 42 | 43 | 56..=58 | 61 | 64)
        || (instruction.opcode == 55 && instruction.b == 209)
}

fn successors(function: &Function, pc: usize) -> [Option<usize>; 2] {
    let instruction = &function.code[pc];
    let count = function.code.len();
    match instruction.opcode {
        14 => [Some(instruction.c), None],
        15 => [Some(instruction.c), Some(pc + 1)],
        16 | 66 => [None, None],
        27 => [
            function.handler_at[pc].map(|id| function.handlers[id].catch_pc),
            None,
        ],
        _ if can_throw(instruction) => [
            Some(pc + 1),
            function.handler_at[pc].map(|id| function.handlers[id].catch_pc),
        ],
        _ => [Some((pc + 1).min(count)), None],
    }
}

// Called only for existing successors. A throwing instruction has not
// assigned its ordinary destination on the edge entering a handler. YIELD
// instead assigns both the value and the resume kind on its single edge.
fn edge_writes(function: &Function, pc: usize, edge: usize) -> [Option<usize>; 2] {
    let op = &function.code[pc];
    if op.opcode == 27 || edge == 1 && can_throw(op) {
        let handler = function.handler_at[pc].expect("verified exception edge");
        [Some(function.handlers[handler].register), None]
    } else {
        [writes(op), (op.opcode == 63).then_some(op.c & 65535)]
    }
}

#[cfg(test)]
fn verify_function(function: &Function, constants: usize, states: usize) -> Result<()> {
    verify_function_with_hardware(function, constants, states, None, 1)
}

#[cfg(test)]
fn verify_function_with_hardware(
    function: &Function,
    constants: usize,
    states: usize,
    hardware: Option<&Hardware>,
    version: usize,
) -> Result<()> {
    verify_function_full(function, constants, states, hardware, version, 0, &[], &[])
}

// All instruction operands are already bounded here. A sink is a spare
// destination inaccessible on every edge, including exception and loop
// edges. The ordinary verifier still checks its slot and type just like a
// normal call, independently of the optional native result optimization.
fn verify_discard_sinks(function: &Function, parameters: usize) -> Result<()> {
    let mut sinks = [0; 4];
    for op in &function.code {
        if op.discards_result() {
            set_bit(&mut sinks, op.a);
        }
    }
    let sink = |r: usize| r < function.registers && sinks[r / 64] & (1 << (r % 64)) != 0;
    if function.is_async || function.is_generator || (0..parameters).any(sink)
        || function.handlers.iter().any(|h| sink(h.register))
        || function.code.iter().any(|op| {
            (!op.discards_result() && writes(op).is_some_and(sink))
                || (op.opcode == 63 && sink(op.c & 65535))
                || instruction_reads(op, function.registers).any(sink)
        })
    {
        return Err(format!("invalid discarded CALL destination in {}", function.name));
    }
    Ok(())
}

fn verify_function_full(
    function: &Function,
    constants: usize,
    states: usize,
    hardware: Option<&Hardware>,
    version: usize,
    parameters: usize,
    callables: &[Option<usize>],
    imports: &[native::Import],
) -> Result<()> {
    let count = function.code.len();
    for (pc, instruction) in function.code.iter().enumerate() {
        let Instruction { opcode, a, b, c } = *instruction;
        let valid = match opcode {
            60 => {
                version >= 24
                    && a < function.registers
                    && b < function.registers
                    && typed::numeric_bytecode::valid_primitive(version, c, function.registers)
            }
            0 => a < function.registers && b < constants && c == 0,
            1 | 2 => a < function.registers && b < states && c == 0,
            3 | 12 | 13 | 17 => a < function.registers && b < function.registers && c == 0,
            4..=11 => a < function.registers && b < function.registers && c < function.registers,
            14 => a == 0 && b == 0 && c < count,
            15 => a < function.registers && b == 0 && c < count,
            16 => a < function.registers && b == 0 && c == 0,
            18 => hardware.is_some() && a < function.registers && b == 0 && c == 0,
            19 => {
                a < function.registers
                    && c == 0
                    && hardware
                        .and_then(|hardware| hardware.gpios.get(b))
                        .is_some_and(|gpio| {
                            gpio.direction == 1 || imports.contains(&native::Import::GpioSetMode)
                        })
            }
            20 => {
                a < function.registers
                    && c == 0
                    && hardware.is_some_and(|hardware| b < hardware.gpios.len())
            }
            21 | 22 => {
                a < function.registers
                    && c == 0
                    && hardware.is_some_and(|hardware| b < hardware.uarts.len())
            }
            23..=26 => version >= 4 && a < function.registers && b < function.registers && c == 0,
            27 | 28 => version >= 4 && a < function.registers && b == 0 && c == 0,
            29 => version >= 7 && a < function.registers && b == 0 && c == 0,
            30 => version >= 7 && a < function.registers && b < function.registers && c == 0,
            31 => {
                version >= 7
                    && a < function.registers
                    && b < function.registers
                    && c < function.registers
            }
            32 => version >= 7 && a < function.registers && b < function.registers && c <= 1,
            33 => {
                version >= 9
                    && a < function.registers
                    && (!instruction.discards_result() || version == typed::numeric_bytecode::VERSION)
                    && arguments(instruction.window_operand(), function.registers).is_some_and(|arguments| {
                        callables.get(b).copied().flatten() == Some(arguments.len())
                    })
            }
            34 => {
                version >= 9
                    && a < function.registers
                    && c == 0
                    && hardware.is_some_and(|hardware| b < hardware.gpios.len())
            }
            35 => {
                version >= 9
                    && a < function.registers
                    && arguments(c, function.registers).is_some_and(|arguments| {
                        imports
                            .get(b)
                            .is_some_and(|import| import.arity() == arguments.len())
                    })
            }
            36 => {
                version >= 10
                    && a < function.registers
                    && arguments(c, function.registers).is_some()
                    && callables.get(b).is_some_and(Option::is_some)
            }
            37 => {
                version >= 10
                    && a < function.registers
                    && (b == 65535 || b < function.registers)
                    && c == 0
            }
            38..=39 | 43..=45 | 50 | 52 => {
                version >= 10 && a < function.registers && b < function.registers && c == 0
            }
            40 => {
                version >= 10
                    && a < function.registers
                    && b < function.registers
                    && arguments(c, function.registers).is_some()
            }
            41 => {
                version >= 10
                    && a < function.registers
                    && arguments(c, function.registers)
                        .is_some_and(|args| callables.get(b).copied().flatten() == Some(args.len()))
            }
            42 => {
                version >= 10
                    && function.is_async
                    && a < function.registers
                    && b < function.registers
                    && c == 0
            }
            46 => {
                version >= 10
                    && a < function.registers
                    && b < function.registers
                    && (c & 65535) < function.registers
                    // 0 timeout, 1 interval; UVM35 adds 2, an animation frame.
                    && ((c >> 16) <= 1 || (version >= 35 && (c >> 16) == 2))
            }
            47..=49 => version >= 10 && a < function.registers && b == 0 && c == 0,
            51 => version >= 10 && a < function.registers && b < function.registers && c <= 11,
            53 => {
                version >= 10
                    && a < function.registers
                    && b == 0
                    && arguments(c, function.registers).is_some_and(|v| (1..=7).contains(&v.len()))
            }
            54 => {
                version >= 11
                    && (b < 31 || version >= 25)
                    && (b < 34 || version >= 34)
                    && (b < 36 || version >= 38)
                    && a < function.registers
                    && arguments(c, function.registers)
                        .is_some_and(|v| typed::numeric_bytecode::valid_buffer(version, b, v.len()))
            }
            55 => {
                version >= 13
                    && (!(130..=133).contains(&b) || version >= 32)
                    && (!matches!(b, 209..=217) || version >= 38)
                    && (!matches!(b, 219 | 225..=235) || version == typed::numeric_bytecode::VERSION)
                    && (!(134..=139).contains(&b) && !(192..=199).contains(&b) || version >= 33)
                    && (b < 200 || version >= 34)
                    && (b < 160 || version >= 14)
                    && a < function.registers
                    && arguments(c, function.registers)
                        .is_some_and(|args| valid_value_operation(b, args.len()))
            }
            56 => {
                version >= 13
                    && a < function.registers
                    && b < function.registers
                    && c < function.registers
            }
            57 | 58 => {
                version >= 13
                    && a < function.registers
                    && b < function.registers
                    && arguments(c, function.registers).is_some_and(|args| {
                        if opcode == 58 {
                            args.len() == 2
                        } else {
                            !args.is_empty()
                        }
                    })
            }
            61 => {
                version >= 34
                    && cfg!(any(not(target_os = "espidf"), feature = "generators"))
                    && a < function.registers
                    && arguments(c, function.registers)
                        .is_some_and(|args| callables.get(b).copied().flatten() == Some(args.len()))
            }
            62 => {
                version >= 34
                    && cfg!(any(not(target_os = "espidf"), feature = "generators"))
                    && function.is_generator
                    && a == 0
                    && b == 0
                    && c == 0
            }
            63 => {
                version >= 34
                    && cfg!(any(not(target_os = "espidf"), feature = "generators"))
                    && function.is_generator
                    && a < function.registers
                    && b < function.registers
                    && (c & 65535) < function.registers
                    && c >> 16 <= 1
                    && a != (c & 65535)
            }
            64 => {
                version >= 34
                    && cfg!(any(not(target_os = "espidf"), feature = "generators"))
                    && a < function.registers
                    && arguments(c, function.registers).is_some_and(|args| match b {
                        0..=2 => args.len() == 2,
                        3 | 4 => version >= 38 && args.len() == 1,
                        _ => false,
                    })
            }
            65 => version >= 38 && a == 0 && b == 0 && c == 0,
            66 => version >= 38 && typed::panic::valid(a) && b == 0 && c == 0,
            67 => version >= 38 && a < function.registers && b == 0 && c == 0,
            68..=70 => {
                version >= 38
                    && a < function.registers
                    && b < function.registers
                    && match instruction.opcode {
                        68 if version == typed::numeric_bytecode::VERSION => (1..=0x7fff).contains(&c),
                        68 => (1..=0xffff).contains(&c), // nonempty set of runtime tags
                        69 => c == 0,
                        70 if version == typed::numeric_bytecode::VERSION => (1..=14).contains(&c),
                        _ => (1..=15).contains(&c), // exact scalar, never Dyn
                    }
            }
            72 => {
                version >= 38
                    && a < function.registers
                    && b < constants
                    && struct_inputs(c, function.registers).is_some()
            }
            73 | 74 => {
                version >= 38
                    && a < function.registers
                    && b < function.registers
                    && (c & 0xffff) < constants
                    && (1..=13).contains(&(c >> 16))
            }
            81..=83 => {
                version >= 38 && a < function.registers && b < function.registers && c < function.registers
            }
            // c is zero for length, otherwise mode plus one-based input register.
            84 => version >= 38 && a < function.registers && b < function.registers
                && (c == 0 || (c >> 16 <= 1 && (1..=function.registers).contains(&(c & 0xffff)))),
            59 => {
                version >= 13
                    && a < function.registers
                    && arguments(c, function.registers)
                        .is_some_and(|args| valid_promise_operation(b, args.len()))
            }
            _ => false,
        };
        if !valid {
            return Err(format!("invalid instruction in {} at {pc}", function.name));
        }
    }
    if function.code.iter().any(Instruction::discards_result) {
        verify_discard_sinks(function, parameters)?;
    }
    if version >= 38 {
        typed::verify_polls(function)?;
    }
    // A monotone intersection analysis handles back edges and branch merges.
    // None means unreachable, rather than an initialized or uninitialized set.
    let mut inputs: Vec<Option<Registers>> = vec![None; count];
    let mut initial = [0; 4];
    for register in 0..parameters {
        initial[register / 64] |= 1 << (register % 64);
    }
    inputs[0] = Some(initial);
    let mut queue = VecDeque::from([0]);
    let mut queued = vec![false; count];
    queued[0] = true;
    while let Some(pc) = queue.pop_front() {
        queued[pc] = false;
        let input = inputs[pc].expect("only reachable instructions are queued");
        for (edge, successor) in successors(function, pc).into_iter().enumerate() {
            let Some(successor) = successor else {
                continue;
            };
            if successor >= count {
                return Err(format!("reachable fallthrough in {}", function.name));
            }
            let mut edge_output = input;
            for register in edge_writes(function, pc, edge).into_iter().flatten() {
                set_bit(&mut edge_output, register);
            }
            let merged = if let Some(previous) = inputs[successor] {
                std::array::from_fn(|i| previous[i] & edge_output[i])
            } else {
                edge_output
            };
            if inputs[successor] != Some(merged) {
                inputs[successor] = Some(merged);
                if !queued[successor] {
                    queued[successor] = true;
                    queue.push_back(successor);
                }
            }
        }
    }

    for (pc, input) in inputs.iter().enumerate() {
        if let Some(input) = input {
            let instruction = &function.code[pc];
            for register in instruction_reads(instruction, function.registers) {
                if input[register / 64] & (1 << (register % 64)) == 0 {
                    return Err(format!(
                        "uninitialized register in {} at {pc}",
                        function.name
                    ));
                }
            }
        }
    }
    Ok(())
}

fn set_bit(bits: &mut [u64], id: usize) {
    bits[id / 64] |= 1 << (id % 64);
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-bindings")))]
fn intersects(left: &[u64], right: &[u64]) -> bool {
    left.iter().zip(right).any(|(a, b)| a & b != 0)
}

#[derive(Default)]
struct Metrics {
    instructions: u64,
    bindings_evaluated: usize,
}

impl Metrics {
    /// Charge completed instructions. Only test-mode snapshots and profiling
    /// read this count on a device. Fixed firmware without console input has
    /// no reader, so its builder selects `fixed-no-instruction-count` and the
    /// charge compiles to nothing (explicit budgets are rejected there).
    #[inline(always)]
    fn charge(&mut self, instructions: u64) {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-instruction-count")))]
        {
            self.instructions = self.instructions.saturating_add(instructions);
        }
        #[cfg(all(target_os = "espidf", feature = "fixed-no-instruction-count"))]
        let _ = instructions;
    }
}

#[derive(Default)]
struct SerialState {
    rx: VecDeque<u8>,
    tx: Vec<u8>,
    committed: usize,
}

#[derive(Default)]
struct NativeState {
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
    gc: gc::State,
    #[cfg(feature = "profiling")]
    profiler: profiling::State,
    system: system::SystemState,
    #[cfg(feature = "threading")]
    threading: threading::State,
    asynchronous: async_state::Scheduler,
    #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
    generators: generator_state::Registry,
    native_async: native_async::State,
    #[cfg(not(target_os = "espidf"))]
    host_provider: Option<host_services::Shared>,
    #[cfg(not(target_os = "espidf"))]
    network: network::Service,
    #[cfg(not(target_os = "espidf"))]
    filesystem: filesystem::Service,
    #[cfg(not(target_os = "espidf"))]
    audio: audio::Service,
    canvas: canvas::State,
    #[cfg(feature = "native-widgets")]
    video: video::State,
    #[cfg(feature = "native-widgets")]
    ui_events: ui_events::State,
    buffers: buffers::Registry,
    values: values::Registry,
    io: io::State,
    platform: Option<platform::SharedHardware>,
    clock_hook: Option<platform::ClockHook>,
    async_due: Option<platform::AsyncCheckpointDue>,
    // None also represents an unmounted/disposed display. A fresh mount starts
    // at full brightness; hardware shutdown releases physical backlight state.
    display_brightness: Option<f64>,
    gpio_pins: Vec<u16>,
    external_states: native::ExternalState,
    gpio_values: Vec<bool>,
    gpio_modes: Vec<gpio::GpioMode>,
    gpio_latches: Vec<bool>,
    gpio_handles: Vec<Rc<native::GpioHandle>>,
    peripherals: peripherals::State,
    logs: Vec<String>,
    log_levels: Vec<&'static str>,
    log_bytes: usize,
    serial: Vec<SerialState>,
    serial_ports: Vec<u8>,
    serial_tx_bytes: usize,
    serial_data: Option<Rc<[u8]>>,
}

impl NativeState {
    fn retained_storage_bytes(&self) -> usize {
        self.owner_retained_storage_bytes() + self.external_retained_storage_bytes()
    }

    // Builders of ordinary values need every other retained payload without
    // first traversing and subtracting the ordinary-value registry twice.
    fn non_value_storage_bytes(&self) -> usize {
        self.asynchronous.storage_bytes()
            + self.generator_storage_bytes()
            + self.buffers.storage_bytes()
            + self.io.storage_bytes()
            + self.canvas.storage_bytes()
            + self.ui_callback_storage_bytes()
            + self.external_retained_storage_bytes()
    }

    // Only owner-local payloads can use a Machine's conservative cached bound.
    // Completion producers and real workers may grow their queues concurrently.
    fn owner_retained_storage_bytes(&self) -> usize {
        self.asynchronous.storage_bytes()
            + self.generator_storage_bytes()
            + self.buffers.storage_bytes()
            + self.values.storage_bytes()
            + self.io.storage_bytes()
            + self.canvas.storage_bytes()
            + self.ui_callback_storage_bytes()
    }

    // The same owner payloads, with ordinary values at their maintained upper
    // bound instead of a walk over every object and array. Callers that cannot
    // prove room with it refresh to the exact figure.
    fn owner_retained_storage_bound(&self) -> usize {
        self.asynchronous.storage_bound()
            + self.generator_storage_bytes()
            + self.buffers.storage_bytes()
            + self.values.storage_bound()
            + self.io.storage_bytes()
            + self.canvas.storage_bytes()
            + self.ui_callback_storage_bytes()
    }

    fn generator_storage_bytes(&self) -> usize {
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        {
            self.generators.storage_bytes()
        }
        #[cfg(not(any(not(target_os = "espidf"), feature = "generators")))]
        {
            0
        }
    }

    fn ui_callback_storage_bytes(&self) -> usize {
        #[cfg(feature = "native-widgets")]
        {
            self.ui_events.storage_bytes() + self.video.storage_bytes()
        }
        #[cfg(not(feature = "native-widgets"))]
        {
            0
        }
    }

    // A closed native span can omit repeated quota checks only when no
    // producer can increase the external charge between two instructions.
    #[inline]
    fn external_storage_stable(&self) -> bool {
        if self.native_async.pending() { return false; }
        #[cfg(feature = "threading")]
        if self.threading.worker() || self.threads_pending() { return false; }
        #[cfg(not(target_os = "espidf"))]
        if self.host_provider.is_some() { return false; }
        true
    }

    fn external_retained_storage_bytes(&self) -> usize {
        self.native_async.storage_bytes()
            + self.network_storage_bytes()
            + self.thread_storage_bytes()
    }

    fn retained_storage_bound(&self, owner_bound: &mut Option<usize>) -> usize {
        *owner_bound.get_or_insert_with(|| self.owner_retained_storage_bound())
            + self.external_retained_storage_bytes()
    }

    fn refresh_retained_storage_bound(&self, owner_bound: &mut Option<usize>) -> usize {
        let owner = self.owner_retained_storage_bytes();
        *owner_bound = Some(owner);
        owner + self.external_retained_storage_bytes()
    }

    fn thread_storage_bytes(&self) -> usize {
        #[cfg(feature = "threading")]
        {
            self.threading.storage_bytes()
        }
        #[cfg(not(feature = "threading"))]
        {
            0
        }
    }

    /// Worker output or failures ready now, and joins that must be retried
    /// shortly because a finished worker's thread is still exiting.
    fn threads_ready(&self) -> (bool, bool) {
        #[cfg(feature = "threading")]
        {
            (self.threading.owner_ready(), self.threading.owner_retry())
        }
        #[cfg(not(feature = "threading"))]
        {
            (false, false)
        }
    }

    fn threads_pending(&self) -> bool {
        #[cfg(feature = "threading")]
        {
            self.threading.pending()
        }
        #[cfg(not(feature = "threading"))]
        {
            false
        }
    }

    fn network_storage_bytes(&self) -> usize {
        #[cfg(not(target_os = "espidf"))]
        {
            self.network.storage_bytes()
                + self.filesystem.storage_bytes()
                + self.audio.storage_bytes()
                + self
                    .host_provider
                    .as_ref()
                    .map_or(0, |p| p.borrow().storage_bytes())
        }
        #[cfg(target_os = "espidf")]
        {
            0
        }
    }
}

fn register(registers: &[Option<Value>], id: usize) -> Result<&Value> {
    registers
        .get(id)
        .and_then(Option::as_ref)
        .ok_or_else(|| crate::typed::panic::UNASSIGNED_REGISTER.into())
}

#[derive(Debug)]
enum ExecutionError {
    Trap(String),
    Thrown(Value),
}

impl From<String> for ExecutionError {
    fn from(message: String) -> Self {
        Self::Trap(message)
    }
}

impl From<&str> for ExecutionError {
    fn from(message: &str) -> Self {
        Self::Trap(message.into())
    }
}

#[derive(Debug)]
struct ExecutionFailure {
    error: ExecutionError,
    function: String,
    pc: usize,
}

#[derive(Debug)]
struct Failure {
    kind: &'static str,
    name: &'static str,
    message: String,
    function: String,
    pc: usize,
    phase: &'static str,
}

impl Failure {
    fn execution(failure: ExecutionFailure, phase: &'static str) -> Self {
        let (kind, name, mut message) = match failure.error {
            ExecutionError::Trap(message) => ("runtime", "RuntimeError", message),
            ExecutionError::Thrown(Value::Error(error)) => {
                ("exception", error.name, error.message.clone())
            }
            ExecutionError::Thrown(value) => ("exception", "ThrownValue", value.display()),
        };
        // Diagnostic storage is independent of the exhausted application quota.
        if message.len() > MAX_STRING_BYTES {
            let mut end = MAX_STRING_BYTES;
            while !message.is_char_boundary(end) {
                end -= 1;
            }
            message.truncate(end);
        }
        Self {
            kind,
            name,
            message,
            function: failure.function,
            pc: failure.pc,
            phase,
        }
    }
}

#[cfg(test)]
fn execute(
    function: &Function,
    constants: &[Value],
    states: &mut [Value],
    changed: &mut [u64],
    budget: u64,
    metrics: &mut Metrics,
    live_strings: &mut usize,
    native: &mut NativeState,
) -> std::result::Result<(Value, Vec<u64>, usize), ExecutionFailure> {
    execution::execute(
        std::slice::from_ref(function),
        0,
        &[],
        constants,
        states,
        changed,
        budget,
        metrics,
        live_strings,
        native,
        &Assets::default(),
        None,
    )
}

fn execute_entry(
    package: &Package,
    entry: usize,
    inputs: execution::Inputs<'_>,
    states: &mut [Value],
    changed: &mut [u64],
    budget: u64,
    metrics: &mut Metrics,
    live_strings: &mut usize,
    native: &mut NativeState,
    compiled: Option<&aot::CompiledProgram>,
) -> std::result::Result<(Value, Vec<u64>, usize), ExecutionFailure> {
    execution::execute_bound(
        &package.functions,
        entry,
        inputs,
        &package.native_imports,
        package.constants(),
        states,
        changed,
        budget,
        metrics,
        live_strings,
        native,
        &package.assets,
        compiled,
    )
}

/// One mounted application. Native resource ownership stays in the platform host.
pub struct Runtime {
    // Rust drops fields in declaration order. Invalidate managed edges while
    // application roots still exist, before their Rc values are released.
    native: NativeState,
    package: Package,
    compiled: Option<aot::CompiledProgram>,
    platform: Option<platform::SharedHardware>,
    #[cfg(not(target_os = "espidf"))]
    host_provider: Option<host_services::Shared>,
    /// Wakes the host's owner loop when a worker completes an owner wait.
    #[cfg(feature = "threading")]
    thread_wake: Option<threading::Wake>,
    budget: u64,
    control: ExecutionControl,
    states: Vec<Value>,
    widgets: Vec<Widget>,
    dependencies: Vec<Vec<u64>>,
    // The mask length is fixed for a mount. Its old capacity word
    // now holds the optional entry spare, at no extra Runtime size.
    change_mask: Box<[u64]>,
    entry_scratch: execution::EntryScratch,
    updates: Vec<(usize, Property, Value)>,
    /// Last style revision handed out; never reset, so hosts comparing a
    /// widget's revision cannot confuse records across resets. Only style
    /// bindings advance it.
    #[cfg_attr(
        all(target_os = "espidf", feature = "fixed-no-bindings"),
        allow(dead_code)
    )]
    style_revision: u32,
    metrics: Metrics,
    disposed: bool,
    faulted: bool,
    failure: Option<Failure>,
    live_strings: usize,
}

impl Runtime {
    pub fn font_descriptors(&self) -> Vec<FontDescriptor> {
        self.package.font_descriptors()
    }
    pub fn font_families(&self) -> &[FontFamily] {
        self.package.font_families()
    }
    pub fn default_font_family(&self) -> Option<usize> {
        self.package.default_font_family()
    }
    pub fn load_font(&self, id: usize) -> Result<ValidatedFont> {
        self.package.load_font(id)
    }
    /// # Safety
    /// Requires the exact trusted, immutable font payload contract documented by
    /// `Package::load_fixed_font`; safe/VM packages cannot use this entry point.
    pub unsafe fn load_fixed_font(&self, id: usize) -> Result<ValidatedFont> {
        // SAFETY: caller supplies Package::load_fixed_font's build provenance.
        unsafe { self.package.load_fixed_font(id) }
    }
    pub fn read_font(&self, id: usize) -> Result<Vec<u8>> {
        self.package.read_font(id)
    }
    pub fn asset_descriptors(&self) -> Vec<AssetDescriptor> {
        self.package.asset_descriptors()
    }
    pub fn read_asset(&self, id: usize) -> Result<Vec<u8>> {
        self.package.read_asset(id)
    }
    pub fn load_asset(&self, id: usize) -> Result<Vec<u8>> {
        self.read_asset(id)
    }
    pub fn new(package: Package, budget: u64) -> Result<Self> {
        Self::new_controlled(package, budget, ExecutionControl::default())
    }

    /// Construct and execute on an owned worker, with out-of-thread cancellation.
    pub fn new_controlled(
        package: Package,
        budget: u64,
        control: ExecutionControl,
    ) -> Result<Self> {
        Self::mount(package, budget, None, None, control)
    }

    /// Execute statically linked native functions for this verified package.
    /// The unsafe CompiledProgram constructor establishes the native ABI contract.
    pub fn new_aot(package: Package, budget: u64, compiled: aot::CompiledProgram) -> Result<Self> {
        Self::new_aot_controlled(package, budget, compiled, ExecutionControl::default())
    }

    pub fn new_aot_controlled(
        package: Package,
        budget: u64,
        compiled: aot::CompiledProgram,
        control: ExecutionControl,
    ) -> Result<Self> {
        compiled.validate(&package)?;
        Self::mount(package, budget, Some(compiled), None, control)
    }

    /// Mount a package with physical hardware. Simulator mounts use `new`/`new_aot`.
    pub fn new_platform(
        package: Package,
        budget: u64,
        compiled: Option<aot::CompiledProgram>,
        hardware: Box<dyn platform::PlatformHardware>,
    ) -> Result<Self> {
        Self::new_platform_controlled(
            package,
            budget,
            compiled,
            hardware,
            ExecutionControl::default(),
        )
    }

    pub fn new_platform_controlled(
        package: Package,
        budget: u64,
        compiled: Option<aot::CompiledProgram>,
        hardware: Box<dyn platform::PlatformHardware>,
        control: ExecutionControl,
    ) -> Result<Self> {
        if let Some(program) = &compiled {
            program.validate(&package)?;
        }
        if package.hardware.is_none() {
            return Err("physical execution requires an explicit hardware profile".into());
        }
        Self::mount(
            package,
            budget,
            compiled,
            Some(Rc::new(std::cell::RefCell::new(hardware))),
            control,
        )
    }

    fn mount(
        package: Package,
        budget: u64,
        compiled: Option<aot::CompiledProgram>,
        platform: Option<platform::SharedHardware>,
        control: ExecutionControl,
    ) -> Result<Self> {
        if (cfg!(all(target_os = "espidf", feature = "fixed-aot"))
            || matches!(package.identity, aot::Identity::Fixed(..)))
            && compiled.is_none()
        {
            return Err("fixed AOT execution requires matching native registration".into());
        }
        // Fast-only native code has no per-instruction strict
        // path, so it cannot enforce an explicit budget. Workers inherit this
        // budget, so rejecting it here also covers every thread they start.
        // Fixed ESP-IDF firmware relies on this unconditionally: its native
        // checkpoints omit the budget trap (execution::FIXED_FIRMWARE).
        if budget != 0
            && (execution::FIXED_FIRMWARE
                || compiled
                    .as_ref()
                    .is_some_and(aot::CompiledProgram::is_fast_only))
        {
            return Err("fast-only AOT requires an unlimited instruction budget (0); explicit budgets need the interpreter or a dual-dispatch desktop AOT build".into());
        }
        // The builder selects these from the same verified package. Check
        // them once here so a mismatched image fails before it executes.
        #[cfg(all(target_os = "espidf", feature = "fixed-no-bindings"))]
        if !package.bindings.is_empty() {
            return Err("firmware omitted reactive bindings that this package uses".into());
        }
        #[cfg(all(target_os = "espidf", feature = "fixed-no-events"))]
        if package.events.iter().any(Option::is_some)
            || package.on_data.iter().flatten().any(Option::is_some)
            || package.hardware.as_ref().is_some_and(|hardware| {
                !hardware.interrupts.is_empty()
                    || hardware.uarts.iter().any(|uart| uart.on_readable.is_some())
            })
        {
            return Err("firmware omitted event callbacks that this package uses".into());
        }
        let mut runtime = Self {
            #[cfg(not(target_os = "espidf"))]
            host_provider: if platform.is_none() {
                host_services::current()
            } else {
                None
            },
            #[cfg(feature = "threading")]
            thread_wake: None,
            package,
            compiled,
            platform,
            budget,
            control,
            states: Vec::new(),
            widgets: Vec::new(),
            dependencies: Vec::new(),
            change_mask: Box::default(),
            entry_scratch: Default::default(),
            updates: Vec::new(),
            style_revision: 0,
            metrics: Metrics::default(),
            disposed: true,
            faulted: false,
            failure: None,
            live_strings: 0,
            native: NativeState::default(),
        };
        runtime.reset();
        Ok(runtime)
    }

    /// Replace the cancellation generation only on the execution owner while
    /// idle, immediately before reset. The previous watchdog is disposed first.
    pub fn set_execution_control(&mut self, control: ExecutionControl) {
        self.release();
        self.control = control.clone();
        self.native.system = system::SystemState::with_control(control);
    }

    /// Poll between commands so an armed watchdog also expires while idle.
    /// Returns true only when this call transitions the application to a fault.
    pub fn poll_system(&mut self) -> bool {
        if !self.disposed && !self.faulted {
            if let Some(error) = self.control.failure() {
                self.platform_failure(error.into(), "system");
                return true;
            }
        }
        false
    }

    /// Run ready timer callbacks and promise continuations on the VM owner thread.
    pub fn poll_events(&mut self) -> bool {
        if self.poll_system() {
            return true;
        }
        if self.disposed || self.faulted {
            return false;
        }
        self.native.collect_cycles_if_needed();
        let peripheral_events = self.poll_encoders();
        if peripheral_events {
            self.clear_command();
        }
        #[cfg(not(target_os = "espidf"))]
        self.native.network.poll();
        #[cfg(not(target_os = "espidf"))]
        self.native.filesystem.poll();
        #[cfg(not(target_os = "espidf"))]
        self.native.audio.poll();
        #[cfg(not(target_os = "espidf"))]
        if let Some(provider) = self.native.host_provider.clone() {
            let result = provider.borrow_mut().poll();
            if let Err(error) = result {
                self.platform_failure(error, "host service");
                return true;
            }
        }
        // Firmware without asynchronous imports has no provider to drain.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-native-async")))]
        {
            let provider_result = self
                .native
                .platform
                .as_ref()
                .map(|platform| platform.borrow_mut().native_async_poll());
            if let Some(Err(error)) = provider_result {
                self.platform_failure(error, "native async");
                return true;
            }
        }
        let native_events = self.poll_native_async() || peripheral_events;
        if self.disposed || self.faulted {
            return native_events;
        }
        if self.poll_gpio() {
            return true;
        }
        // GPIO callbacks own their command snapshot. Drain worker output only
        // after that early return so it cannot be cleared by the GPIO dispatch.
        #[cfg(feature = "threading")]
        let thread_events = self.poll_threads();
        #[cfg(not(feature = "threading"))]
        let thread_events = false;
        let native_events = native_events || thread_events;
        if self.disposed || self.faulted {
            return native_events;
        }
        if !self.native.asynchronous.ready() {
            if let Some(value) = self.native.asynchronous.rejected() {
                if !thread_events {
                    self.clear_command();
                }
                self.fail(Failure::execution(
                    ExecutionFailure {
                        error: ExecutionError::Thrown(value),
                        function: "<promise>".into(),
                        pc: 0,
                    },
                    "async",
                ));
                return true;
            }
            return native_events;
        }
        if !thread_events {
            self.clear_command();
        }
        let mut changed = self.take_change_mask();
        let result = execution::poll_with_scratch(
            &self.package,
            &mut self.states,
            &mut changed,
            self.budget,
            &mut self.metrics,
            &mut self.live_strings,
            &mut self.native,
            self.compiled.as_ref(),
            &mut self.entry_scratch,
        );
        self.native.values.finish_json_turn();
        if let Err(error) = result {
            self.fail(Failure::execution(error, "async"));
        } else if let Err(error) = self.flush(Some(&changed)) {
            self.fail(Failure::execution(error, "binding"));
        } else if let Err(error) = self.commit_platform_serial() {
            self.platform_failure(error, "async");
        } else {
            self.change_mask = changed;
        }
        true
    }
    /// How long a host may sleep before this runtime has work, provided the
    /// host wakes for input, native completions and worker changes.
    /// `Some(ZERO)`: work is ready now (a microtask or settled await, a due
    /// timer, a queued GPIO callback, queued completions or worker output).
    /// `Some(d)`: the earliest timer, or a short retry, is due in `d`.
    /// `None`: only such a wake can create work. Hosts schedule animation
    /// frames separately through `has_animation_frames`.
    pub fn idle_timeout(&self) -> Option<std::time::Duration> {
        use std::time::{Duration, Instant};
        /// A finished worker's thread or a simulated generator needs a
        /// prompt recheck but no notification exists for it.
        const RETRY: Duration = Duration::from_millis(1);
        if self.disposed || self.faulted {
            return None;
        }
        let (threads_ready, threads_retry) = self.native.threads_ready();
        if self.native.asynchronous.ready()
            || self.native.peripherals.pending()
            || self.native.native_async.has_completions()
            || threads_ready
            || self.control.failure().is_some()
        {
            return Some(Duration::ZERO);
        }
        let timer = self
            .native
            .asynchronous
            .next_deadline()
            .map(|deadline| deadline.saturating_duration_since(Instant::now()));
        let retry = threads_retry || self.simulated_generators();
        match (timer, retry) {
            (Some(timer), true) => Some(timer.min(RETRY)),
            (None, true) => Some(RETRY),
            (timer, false) => timer,
        }
    }

    /// True while animation frame callbacks wait for the next display frame.
    /// A display host renders a frame when this is true and the panel can
    /// take one; a frame callback alone does not keep a headless host alive.
    pub fn has_animation_frames(&self) -> bool {
        !self.disposed && !self.faulted && self.native.asynchronous.frames_requested()
    }

    /// Start a display frame: run every animation frame callback requested so
    /// far, in request order, with the monotonic time in milliseconds, then
    /// apply bindings. Callbacks requested meanwhile wait for the next frame.
    /// Returns whether any callback ran. Render the frame afterwards.
    pub fn animation_frame(&mut self) -> bool {
        if self.disposed || self.faulted || !self.native.asynchronous.frames_requested() {
            return false;
        }
        let time = match self.native.monotonic_us() {
            Ok(micros) => micros / 1000.,
            Err(error) => {
                self.platform_failure(error, "animation frame");
                return true;
            }
        };
        self.native.asynchronous.begin_frame(time);
        // A poll may first deliver GPIO or worker events; the frame's callbacks
        // still run before the host renders it.
        let mut ran = false;
        for _ in 0..4 {
            ran |= self.poll_events();
            if !self.native.asynchronous.frame_pending() {
                break;
            }
        }
        ran
    }

    /// An unresolved promise alone does not keep a host alive.
    pub fn has_pending_events(&self) -> bool {
        !self.disposed
            && !self.faulted
            && (self.native.asynchronous.pending()
                || self.native.threads_pending()
                || self.native.native_async.pending()
                || self.native.peripherals.pending()
                || self.native.peripherals.running_generator())
    }

    pub fn is_faulted(&self) -> bool {
        self.faulted
    }

    /// False once disposed or faulted: nothing polls the platform's native
    /// services until a reset.
    pub fn is_live(&self) -> bool {
        !self.disposed && !self.faulted
    }

    /// Instruction accounting for the most recent command (including bindings).
    pub fn instruction_count(&self) -> u64 {
        self.metrics.instructions
    }

    /// Run a repeatable workload without including JSON serialization in timings.
    /// Uses the same command boundaries, resource cleanup, and budget as the
    /// interactive protocol. Only reset and click are benchmark operations.
    pub fn benchmark_command(&mut self, command: &str) -> Result<()> {
        let mut parts = command.split_whitespace();
        let verb = parts.next();
        let argument = parts.next();
        if parts.next().is_some() {
            return Err("benchmark command must be reset or click ID".into());
        }
        let click = match (verb, argument) {
            (Some("reset"), None) => None,
            (Some("click"), Some(id))
                if !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()) =>
            {
                Some(id.parse::<usize>().map_err(|_| "invalid widget ID")?)
            }
            _ => return Err("benchmark command must be reset or click ID".into()),
        };
        self.clear_command();
        if let Some(id) = click {
            self.click(id)?;
        } else {
            self.reset();
        }
        if self.faulted {
            return Err(self
                .failure
                .as_ref()
                .map_or("application faulted", |failure| failure.message.as_str())
                .into());
        }
        Ok(())
    }

    fn clear_command(&mut self) {
        self.metrics = Metrics::default();
        self.live_strings -= self
            .updates
            .iter()
            .map(|(_, _, value)| value.string_bytes())
            .sum::<usize>();
        self.updates.clear();
        self.live_strings -= self.native.log_bytes;
        self.native.logs.clear();
        self.native.log_levels.clear();
        self.native.log_bytes = 0;
        for serial in &mut self.native.serial {
            serial.tx.clear();
            serial.committed = 0;
        }
        self.native.serial_tx_bytes = 0;
        self.native.serial_data = None;
    }

    fn release(&mut self) {
        #[cfg(feature = "threading")]
        self.native.threading.shutdown();
        let platform = self.native.platform.take();
        self.native.native_async.shutdown(platform.as_ref());
        #[cfg(not(target_os = "espidf"))]
        self.native.network.shutdown();
        #[cfg(not(target_os = "espidf"))]
        self.native.filesystem.shutdown();
        #[cfg(not(target_os = "espidf"))]
        self.native.audio.shutdown();
        #[cfg(not(target_os = "espidf"))]
        if let Some(provider) = self.native.host_provider.take() {
            provider.borrow_mut().shutdown();
        }
        #[cfg(feature = "native-widgets")]
        self.native.ui_events.clear();
        self.native.release_managed_values();
        self.states.clear();
        self.widgets.clear();
        self.dependencies.clear();
        self.change_mask = Box::default();
        self.entry_scratch = Default::default();
        self.updates.clear();
        self.disposed = true;
        self.live_strings = 0;
        #[cfg(feature = "profiling")]
        let profiler = std::mem::take(&mut self.native.profiler);
        #[cfg(feature = "profiling")]
        let awaits = std::mem::take(&mut self.native.asynchronous.await_profile);
        self.native = NativeState::default();
        #[cfg(feature = "profiling")]
        {
            self.native.profiler = profiler;
            self.native.asynchronous.await_profile = awaits;
        }
        if let Some(platform) = platform {
            platform.borrow_mut().shutdown();
        }
    }

    fn fail(&mut self, failure: Failure) {
        let logs = std::mem::take(&mut self.native.logs);
        let log_levels = std::mem::take(&mut self.native.log_levels);
        let log_bytes = self.native.log_bytes;
        self.release();
        self.faulted = true;
        self.failure = Some(failure);
        self.native.logs = logs;
        self.native.log_levels = log_levels;
        self.native.log_bytes = log_bytes;
        self.live_strings = log_bytes;
    }

    fn reset(&mut self) {
        self.release();
        #[cfg(not(target_os = "espidf"))]
        {
            self.native.host_provider = self.host_provider.clone();
            self.native.gc.acyclic = self.package.acyclic_collector_proof();
        }
        self.reset_profile();
        self.control.clear_watchdog();
        self.native.system = system::SystemState::with_control(self.control.clone());
        self.clear_command();
        self.faulted = false;
        self.failure = None;
        self.states = self
            .package
            .states
            .iter()
            .map(|state| state.initial.clone())
            .collect();
        self.widgets = self.package.widgets.clone();
        self.native.canvas = canvas::State::configure(&self.widgets);
        #[cfg(feature = "native-widgets")]
        {
            self.native.video = video::State::configure(&self.widgets);
        }
        #[cfg(feature = "native-widgets")]
        {
            self.native.ui_events = ui_events::State::configure(&self.package);
        }
        self.live_strings = self.states.iter().map(Value::string_bytes).sum::<usize>()
            + self
                .widgets
                .iter()
                .map(|widget| widget.text.len() + widget.style.len())
                .sum::<usize>();
        if self.live_strings > MAX_STRING_STORAGE_BYTES {
            self.fail(Failure::execution(
                ExecutionFailure {
                    error: "live string storage exceeds 4 MiB".into(),
                    function: "<mount>".into(),
                    pc: 0,
                },
                "startup",
            ));
            return;
        }
        self.dependencies =
            vec![vec![0; self.states.len().div_ceil(64)]; self.package.bindings.len()];
        self.disposed = false;
        if let Some(hardware) = &self.package.hardware {
            #[cfg(not(target_os = "espidf"))]
            self.native
                .filesystem
                .configure(self.package.filesystem_source.clone(), &hardware.drives);
            #[cfg(not(target_os = "espidf"))]
            self.native.audio.configure(hardware.audio.as_ref());
            self.native.display_brightness = hardware.display.as_ref().map(|_| 100.0);
            self.native.gpio_values = hardware.gpios.iter().map(|gpio| gpio.initial).collect();
            self.native.gpio_modes = hardware
                .gpios
                .iter()
                .map(gpio::GpioMode::declared)
                .collect();
            self.native.gpio_latches = hardware
                .gpios
                .iter()
                .map(|gpio| gpio.direction == 1 && gpio.initial)
                .collect();
            self.native.gpio_pins = hardware.gpios.iter().map(|gpio| gpio.pin as u16).collect();
            self.native.gpio_handles = native::gpio_handles(hardware);
            self.native.peripherals = peripherals::State::configure(hardware);
            self.native.io = io::State::configure(hardware);
            self.native.serial = hardware
                .uarts
                .iter()
                .map(|_| SerialState::default())
                .collect();
            self.native.serial_ports = hardware.uarts.iter().map(|uart| uart.port).collect();
            if let Some(platform) = &self.platform {
                self.native.platform = Some(platform.clone());
                let configured = platform.borrow_mut().configure(hardware);
                if let Err(error) = configured {
                    self.platform_failure(error, "startup");
                    return;
                }
                self.native.clock_hook = platform.borrow().clock_hook();
                self.native.async_due = platform.borrow().async_checkpoint_due();
                self.native.peripherals.physical_events();
                for irq in &hardware.interrupts {
                    let level = platform
                        .borrow_mut()
                        .gpio_read(hardware.gpios[irq.gpio].pin as u16);
                    match level {
                        Ok(level) => self.native.gpio_values[irq.gpio] = level,
                        Err(error) => {
                            self.platform_failure(error, "startup");
                            return;
                        }
                    }
                }
            }
        }
        #[cfg(feature = "threading")]
        if let Err(error) = self.configure_threads() {
            self.platform_failure(error, "thread startup");
            return;
        }
        if let Some(startup) = self.package.startup {
            // Initial refresh evaluates every binding regardless of writes.
            if let Err(error) = execute_entry(
                &self.package,
                startup,
                execution::Inputs::default(),
                &mut self.states,
                &mut [],
                self.budget,
                &mut self.metrics,
                &mut self.live_strings,
                &mut self.native,
                self.compiled.as_ref(),
            ) {
                self.fail(Failure::execution(error, "startup"));
                return;
            }
        }
        if let Err(error) = self.flush(None) {
            self.fail(Failure::execution(error, "binding"));
        } else if let Err(error) = self.commit_platform_serial() {
            self.platform_failure(error, "startup");
        }
    }

    fn platform_failure(&mut self, message: String, phase: &'static str) {
        self.fail(Failure::execution(
            ExecutionFailure {
                error: ExecutionError::Trap(message),
                function: "<platform>".into(),
                pc: 0,
            },
            phase,
        ));
    }

    fn commit_platform_serial(&mut self) -> Result<()> {
        self.native.commit_serial()
    }

    fn flush(&mut self, changed: Option<&[u64]>) -> std::result::Result<(), ExecutionFailure> {
        // Fixed firmware for a package without reactive bindings omits their
        // evaluation (mount rejects a package with bindings). Canvas command
        // publication below is independent of bindings and always runs.
        #[cfg(all(target_os = "espidf", feature = "fixed-no-bindings"))]
        let _ = changed;
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-bindings")))]
        self.evaluate_bindings(changed)?;
        self.publish_canvases();
        Ok(())
    }

    /// Re-evaluate every binding (`None`) or those whose dependencies changed.
    /// Out of line, so firmware verification can tell whether it was linked.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-bindings")))]
    #[inline(never)]
    fn evaluate_bindings(
        &mut self,
        changed: Option<&[u64]>,
    ) -> std::result::Result<(), ExecutionFailure> {
        for (id, binding) in self.package.bindings.iter().enumerate() {
            if changed.is_some_and(|changed| !intersects(&self.dependencies[id], changed)) {
                continue;
            }
            self.metrics.bindings_evaluated += 1;
            // Recompute dependencies in their original allocation. Pure
            // bindings have no write mask and a failure aborts the flush.
            let mut dependencies = std::mem::take(&mut self.dependencies[id]);
            dependencies.fill(0);
            let (value, dependencies, return_pc) = execute_entry(
                &self.package,
                binding.function,
                execution::Inputs { dependencies, scratch: Some(&mut self.entry_scratch), ..Default::default() },
                &mut self.states,
                &mut [],
                self.budget,
                &mut self.metrics,
                &mut self.live_strings,
                &mut self.native,
                self.compiled.as_ref(),
            )?;
            self.dependencies[id] = dependencies;
            let binding_failure = |message: &str| ExecutionFailure {
                error: message.into(),
                function: self.package.functions[binding.function].name.to_string(),
                pc: return_pc,
            };
            match binding.property {
                Property::Text => {
                    // JSX text bindings already produce a string. Transfer
                    // that allocation to the update instead of formatting
                    // it again. Keep the usual spelling for scalar results.
                    let text = match value {
                        Value::String(text) => text,
                        other => other.display().into(),
                    };
                    let current = &mut self.widgets[binding.widget].text;
                    if changed.is_none() || current.as_ref() != text.as_str() {
                        let next = self.live_strings - current.len() + text.len() * 2;
                        if next > MAX_STRING_STORAGE_BYTES {
                            return Err(binding_failure("live string storage exceeds 4 MiB"));
                        }
                        // Keep the allocation for same-size refreshes (e.g.
                        // counters), never pin an oversized previous label.
                        match current {
                            slot if text.as_fixed().is_some() => *slot = text.clone().into_name(),
                            std::borrow::Cow::Owned(buffer) if buffer.capacity() == text.len() => {
                                buffer.clear();
                                buffer.push_str(&text);
                            }
                            slot => *slot = std::borrow::Cow::Owned(text.to_string()),
                        }
                        self.updates
                            .push((binding.widget, Property::Text, Value::String(text)));
                        self.live_strings = next;
                    }
                }
                Property::Visible => {
                    let Value::Bool(visible) = value else {
                        return Err(binding_failure("visible binding must return a boolean"));
                    };
                    let previous = self.widgets[binding.widget].visible;
                    if changed.is_none() || previous != Some(visible) {
                        self.widgets[binding.widget].visible = Some(visible);
                        self.updates.push((
                            binding.widget,
                            Property::Visible,
                            Value::Bool(visible),
                        ));
                    }
                }
                Property::Enabled => {
                    let Value::Bool(enabled) = value else {
                        return Err(binding_failure("enabled binding must return a boolean"));
                    };
                    if changed.is_none() || self.widgets[binding.widget].enabled != enabled {
                        self.widgets[binding.widget].enabled = enabled;
                        self.updates.push((
                            binding.widget,
                            Property::Enabled,
                            Value::Bool(enabled),
                        ));
                    }
                }
                Property::Checked
                | Property::Selected
                | Property::InputText
                | Property::Date
                | Property::ChartData
                | Property::GaugeValue => {
                    let widget = &self.widgets[binding.widget];
                    let control = widget
                        .control
                        .as_ref()
                        .expect("verified native widget descriptor");
                    let data = control
                        .value(widget.kind, &value)
                        .map_err(|error| binding_failure(&error))?;
                    // validate_tree established the bound. Only a growing
                    // payload can exceed it. Bool and number updates cost
                    // zero bytes and never need a widget-wide scan.
                    let growth = data.bytes().saturating_sub(control.data.bytes());
                    if growth != 0 {
                        let retained: usize = self
                            .widgets
                            .iter()
                            .filter_map(|widget| widget.control.as_ref())
                            .map(|control| control.data.bytes())
                            .sum();
                        if retained + growth > widgets::MAX_CONFIG_STORAGE {
                            return Err(binding_failure(
                                "native widget value storage exceeds 128 KiB",
                            ));
                        }
                    }
                    if changed.is_none() || control.data != data {
                        self.widgets[binding.widget].control.as_mut().unwrap().data = data;
                        self.updates
                            .push((binding.widget, binding.property, Value::Null));
                    }
                }
                Property::Style(id) => {
                    let kind = self.widgets[binding.widget].kind;
                    let (entry, length) = value
                        .number()
                        .map_err(|_| "style bindings must return a number".to_string())
                        .and_then(|n| {
                            if matches!(kind, 3..=5)
                                && id <= 2
                                && (n.fract() != 0.0 || !(1.0..=1024.0).contains(&n))
                            {
                                return Err("Image, Progress and Slider size bindings must return integer logical pixels from 1 to 1024".into());
                            }
                            widget_records::style_entry(id, n)
                        })
                        .map_err(|error| binding_failure(&error))?;
                    let restyled = self.widgets[binding.widget].style.set(&entry[..length]);
                    if restyled {
                        self.style_revision = self.style_revision.wrapping_add(1).max(1);
                        self.widgets[binding.widget].style_revision = self.style_revision;
                    }
                    if restyled || changed.is_none() {
                        self.updates
                            .push((binding.widget, Property::Style(id), Value::Null));
                    }
                }
                Property::Value => {
                    let Ok(value) = value.number() else {
                        return Err(binding_failure(
                            "Progress value binding must return a finite number from 0 to 100",
                        ));
                    };
                    if !value.is_finite() || !(0.0..=100.0).contains(&value) {
                        return Err(binding_failure(
                            "Progress value binding must return a finite number from 0 to 100",
                        ));
                    }
                    let progress = self.widgets[binding.widget]
                        .progress
                        .as_mut()
                        .expect("verified Progress descriptor");
                    if changed.is_none() || progress.value != value {
                        progress.value = value;
                        self.updates
                            .push((binding.widget, Property::Value, Value::Number(value)));
                    }
                }
            }
        }
        Ok(())
    }

    fn publish_canvases(&mut self) {
        self.native.canvas.publish(|id| {
            if !self
                .updates
                .iter()
                .any(|(widget, property, _)| *widget == id && *property == Property::ChartData)
            {
                self.updates.push((id, Property::ChartData, Value::Null));
            }
        });
    }

    fn click(&mut self, widget: usize) -> Result<()> {
        if self.faulted {
            return Err("application faulted; reset required".into());
        }
        if self.disposed {
            return Err("application is disposed; reset required".into());
        }
        if self
            .widgets
            .get(widget)
            .is_none_or(|widget| widget.kind != 2)
        {
            return Err("widget is not a Button".into());
        }
        self.check_widget_input(widget)?;
        let function = self
            .package
            .events
            .get(widget)
            .copied()
            .flatten()
            .ok_or("widget has no click handler")?;
        let mut ancestor = self.widgets[widget].parent;
        while let Some(id) = ancestor {
            if self.widgets[id].visible == Some(false) {
                return Err("widget is hidden by an ancestor View".into());
            }
            ancestor = self.widgets[id].parent;
        }
        self.widget_event(widget, function, "click", &[]);
        Ok(())
    }

    fn change(&mut self, widget: usize, value: f64) -> Result<()> {
        if self.faulted {
            return Err("application faulted; reset required".into());
        }
        if self.disposed {
            return Err("application is disposed; reset required".into());
        }
        if !value.is_finite() || !(0.0..=100.0).contains(&value) {
            return Err("Slider value must be a finite number from 0 to 100".into());
        }
        if self
            .widgets
            .get(widget)
            .is_none_or(|widget| widget.kind != 5)
        {
            return Err("widget is not a Slider".into());
        }
        self.check_widget_input(widget)?;
        let function = self.package.events[widget].ok_or("Slider has no change handler")?;
        let mut ancestor = self.widgets[widget].parent;
        while let Some(id) = ancestor {
            if self.widgets[id].visible == Some(false) {
                return Err("widget is hidden by an ancestor View".into());
            }
            ancestor = self.widgets[id].parent;
        }
        // Native sliders report whole percentages. Validate the console path
        // too before exposing the SDK's int to either callback representation.
        let value = if machine_numbers(&self.package.functions) {
            if value.fract() != 0.0 {
                return Err("Slider value must be an integer from 0 to 100".into());
            }
            Value::from(value as i32)
        } else {
            Value::Number(value)
        };
        self.widget_event(widget, function, "change", &[value]);
        Ok(())
    }

    fn check_widget_input(&self, widget: usize) -> Result<()> {
        if self.faulted {
            return Err("application faulted; reset required".into());
        }
        if self.disposed {
            return Err("application is disposed; reset required".into());
        }
        let mut current = Some(widget);
        while let Some(id) = current {
            let item = self.widgets.get(id).ok_or("invalid widget ID")?;
            if !item.enabled {
                return Err("widget is disabled".into());
            }
            if item.visible == Some(false) {
                return Err("widget is hidden by an ancestor View".into());
            }
            if item.kind == 15 {
                let parent = item.parent.expect("verified Tab parent");
                let selected = match self.widgets[parent].control.as_ref().map(|c| &c.data) {
                    Some(widgets::Data::Number(value)) => *value as usize,
                    _ => return Err("invalid TabView selection".into()),
                };
                let index = self.widgets[..id]
                    .iter()
                    .filter(|w| w.parent == Some(parent))
                    .count();
                if index != selected {
                    return Err("widget belongs to an inactive Tab".into());
                }
            }
            current = item.parent;
        }
        Ok(())
    }

    fn input(&mut self, widget: usize, json: &str) -> Result<()> {
        let value = widgets::input(json)?;
        self.input_value(widget, value)
    }

    fn input_value(&mut self, widget: usize, value: Value) -> Result<()> {
        self.check_widget_input(widget)?;
        let item = &self.widgets[widget];
        if item.kind < 6 || !widgets::interactive(item.kind) {
            return Err("widget has no native input event".into());
        }
        if let Value::String(text) = &value {
            if text.len() > 8192 {
                return Err("native input exceeds 8192 bytes".into());
            }
        }
        // Without event callbacks every input fails below; firmware that also
        // omits bindings then links no native value conversion at all.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-events")))]
        item.control
            .as_ref()
            .ok_or("missing native widget configuration")?
            .value(item.kind, &value)?;
        let function = self.package.events[widget].ok_or("widget has no input handler")?;
        // Control::value already checked the Dropdown/TabView selection
        // against the widget's small, integral option range.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-events")))]
        let value = if matches!(item.kind, 9 | 14) && machine_numbers(&self.package.functions) {
            Value::from(value.number()? as i32)
        } else {
            value
        };
        self.widget_event(widget, function, "input", &[value]);
        Ok(())
    }

    fn widget_event(
        &mut self,
        widget: usize,
        function: usize,
        phase: &'static str,
        arguments: &[Value],
    ) {
        #[cfg(feature = "native-widgets")]
        if let Some(callback) = self.native.ui_events.callback(widget) {
            let mut slot = [const { Value::Undefined }; 2];
            let Some((function, captures)) = callback.function(&mut slot) else {
                unreachable!("verified widget callback")
            };
            self.event_arguments(*function, phase, captures, arguments);
            return;
        }
        #[cfg(not(feature = "native-widgets"))]
        let _ = widget;
        // An unbound captured callback fails the existing exact-arity guard.
        self.event_arguments(function, phase, &[], arguments);
    }

    // All external application callbacks share this execution/flush boundary.
    // No native output is exposed to the host until both have completed.
    fn event(&mut self, function: usize, phase: &'static str) {
        self.event_arguments(function, phase, &[], &[]);
    }

    // Callbacks and async turns are serialized by the execution owner.
    // One scratch mask per owner is bounded by 1024 state slots (128 B).
    fn take_change_mask(&mut self) -> Box<[u64]> {
        let mut bits = std::mem::take(&mut self.change_mask);
        let words = self.states.len().div_ceil(64);
        if bits.len() != words { return vec![0; words].into_boxed_slice(); }
        bits.fill(0);
        bits
    }

    /// Fixed firmware for a package with no widget events, GPIO interrupts or
    /// serial callbacks has no external callback to deliver: mount rejects a
    /// package that declares one, so no input can reach this path.
    #[cfg(all(target_os = "espidf", feature = "fixed-no-events"))]
    #[inline(always)]
    fn event_arguments(&mut self, _: usize, phase: &'static str, _: &[Value], _: &[Value]) {
        self.platform_failure("event callbacks were not linked".into(), phase);
    }

    /// Out of line, so firmware verification can tell whether it was linked.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-events")))]
    #[inline(never)]
    fn event_arguments(&mut self, function: usize, phase: &'static str, captures: &[Value], arguments: &[Value]) {
        let mut changed = self.take_change_mask();
        let result = execute_entry(
            &self.package,
            function,
            execution::Inputs { captures, arguments, scratch: Some(&mut self.entry_scratch), ..Default::default() },
            &mut self.states,
            &mut changed,
            self.budget,
            &mut self.metrics,
            &mut self.live_strings,
            &mut self.native,
            self.compiled.as_ref(),
        );
        // A delivered chunk exists only for this synchronous callback. Bindings
        // cannot observe it, and faults/reset/disposal release the same context.
        self.native.serial_data = None;
        if let Err(error) = result {
            self.fail(Failure::execution(error, phase));
        } else if let Err(error) = self.flush(Some(&changed)) {
            self.fail(Failure::execution(error, "binding"));
        } else if let Err(error) = self.commit_platform_serial() {
            self.platform_failure(error, phase);
        } else {
            self.change_mask = changed;
        }
    }

    #[cfg(feature = "simulation")]
    fn set_input(&mut self, pin: usize, value: bool) -> Result<()> {
        if self.platform.is_some() {
            return Err("physical GPIO inputs must be driven by the connected hardware".into());
        }
        if self.faulted {
            return Err("application faulted; reset required".into());
        }
        if self.disposed {
            return Err("application is disposed; reset required".into());
        }
        let hardware = self
            .package
            .hardware
            .as_ref()
            .ok_or("application has no GPIO resources")?;
        let id = hardware
            .gpios
            .iter()
            .position(|gpio| gpio.pin == pin)
            .filter(|id| {
                self.native
                    .gpio_modes
                    .get(*id)
                    .is_some_and(|mode| !mode.is_output())
            })
            .ok_or("pin is not a declared input GPIO in its current mode")?;
        let old = self.native.gpio_values[id];
        self.native.gpio_values[id] = value;
        let timestamp_us = self.native.monotonic_us()? as u64;
        if let Err(error) = self.native.peripherals.enqueue(
            id,
            old,
            peripherals::GpioEvent {
                pin: pin as u16,
                level: value,
                timestamp_us,
            },
        ) {
            self.platform_failure(error, "gpio");
            return Ok(());
        }
        self.deliver_gpio();
        Ok(())
    }

    /// The text command form: even-length hexadecimal for 1..=256 bytes.
    fn serial_input(&mut self, port: usize, hex: &str) -> Result<()> {
        self.serial_target(port)?;
        if hex.is_empty()
            || hex.len() > MAX_SERIAL_CHUNK_BYTES * 2
            || hex.len() % 2 != 0
            || !hex.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err("serial input requires 1..256 bytes of even-length hexadecimal".into());
        }
        let nibble = |byte: u8| match byte {
            b'0'..=b'9' => byte - b'0',
            b'a'..=b'f' => byte - b'a' + 10,
            _ => byte - b'A' + 10,
        };
        let mut bytes = [0u8; MAX_SERIAL_CHUNK_BYTES];
        let count = hex.len() / 2;
        for (byte, pair) in bytes.iter_mut().zip(hex.as_bytes().chunks_exact(2)) {
            *byte = (nibble(pair[0]) << 4) | nibble(pair[1]);
        }
        self.serial_bytes(port, &bytes[..count])
    }

    /// The declared UART for a physical port, and its readable handler.
    fn serial_target(&self, port: usize) -> Result<(usize, Option<usize>)> {
        if self.faulted {
            return Err("application faulted; reset required".into());
        }
        if self.disposed {
            return Err("application is disposed; reset required".into());
        }
        self.package
            .hardware
            .as_ref()
            .and_then(|hardware| {
                hardware.uarts.iter().enumerate().find_map(|(id, uart)| {
                    (usize::from(uart.port) == port).then_some((id, uart.on_readable))
                })
            })
            .ok_or_else(|| "port is not a declared UART".into())
    }

    /// Deliver bytes received on a declared UART port (1..=256 per call).
    fn serial_bytes(&mut self, port: usize, bytes: &[u8]) -> Result<()> {
        let (id, handler) = self.serial_target(port)?;
        if bytes.is_empty() || bytes.len() > MAX_SERIAL_CHUNK_BYTES {
            return Err("serial input requires 1..256 bytes".into());
        }
        let on_data = self
            .package
            .on_data
            .as_ref()
            .and_then(|callbacks| callbacks[id]);
        let serial = &mut self.native.serial[id];
        // Check the whole chunk against the FIFO before changing it.
        if on_data.is_none() && bytes.len() > MAX_SERIAL_RX_BYTES - serial.rx.len() {
            return Err("UART RX FIFO exceeds 4096 bytes".into());
        }
        if let Some(function) = on_data {
            self.native.serial_data = Some(bytes.into());
            self.event(function, "serial");
        } else {
            serial.rx.extend(bytes.iter().copied());
            if let Some(function) = handler {
                self.event(function, "serial");
            }
        }
        Ok(())
    }

    /// Initial snapshot includes mount updates; the `snapshot` command clears
    /// command metrics and updates before producing its reply.
    /// Unit-test view of the snapshot; hosts and testers use the binary
    /// protocol (`snapshot_frame`, `snapshot_payload`).
    #[cfg(test)]
    pub fn snapshot_json(&self) -> Result<String> {
        let mut output = String::from("{\"type\":\"snapshot\",\"states\":[");
        for (id, value) in self.states.iter().enumerate() {
            if id != 0 {
                output.push(',');
            }
            let _ = write!(output, "{{\"id\":{id},\"name\":");
            json_string(&mut output, &self.package.states[id].name);
            output.push_str(",\"value\":");
            value.json(&mut output);
            output.push('}');
        }
        output.push_str("],\"widgets\":[");
        for (id, widget) in self.widgets.iter().enumerate() {
            if id != 0 {
                output.push(',');
            }
            let _ = write!(
                output,
                "{{\"id\":{id},\"kind\":\"{}\",\"parent\":",
                widgets::NAMES[widget.kind as usize]
            );
            if let Some(parent) = widget.parent {
                let _ = write!(output, "{parent}");
            } else {
                output.push_str("null");
            }
            output.push_str(",\"text\":");
            json_string(&mut output, &widget.text);
            output.push_str(",\"style\":");
            json_string(&mut output, &widget.style.json());
            if let Some(family) = self
                .package
                .assets
                .fonts
                .references
                .get(id)
                .copied()
                .flatten()
            {
                let _ = write!(output, ",\"fontFamily\":{family}");
            }
            if let Some(visible) = widget.visible {
                let _ = write!(output, ",\"visible\":{visible}");
            }
            if let Some(progress) = &widget.progress {
                let _ = write!(
                    output,
                    ",\"value\":{},\"variant\":\"{}\"",
                    progress.value,
                    ["bar", "ring"][progress.variant as usize]
                );
            }
            if widget.kind >= 6 {
                let control = widget.control.as_ref().expect("verified native widget");
                output.push_str(",\"config\":");
                widget_records::config_json(widget.kind, &control.config, &mut output);
                output.push_str(",\"value\":");
                if matches!(control.data, widgets::Data::Canvas) {
                    self.native.canvas.view(id).json(&mut output);
                } else {
                    control.data.json(&mut output);
                }
            }
            if widget.control.is_some() || !widget.enabled {
                let _ = write!(output, ",\"enabled\":{}", widget.enabled);
            }
            if widget.kind == 5 || widget.kind >= 6 {
                let _ = write!(
                    output,
                    ",\"clickable\":{}",
                    self.package.events[id].is_some()
                );
            }
            if let Some(image) = self.package.assets.images.get(id).and_then(Option::as_ref) {
                let _ = write!(
                    output,
                    ",\"asset\":{},\"fit\":\"{}\"",
                    image.asset,
                    ["contain", "cover", "stretch"][image.fit as usize]
                );
            }
            output.push('}');
        }
        output.push_str("],\"updates\":[");
        for (index, (id, property, value)) in self.updates.iter().enumerate() {
            if index != 0 {
                output.push(',');
            }
            let _ = write!(
                output,
                "{{\"id\":{id},\"property\":\"{}\",\"value\":",
                property.name()
            );
            if matches!(
                property,
                Property::ChartData
                    | Property::Checked
                    | Property::Selected
                    | Property::InputText
                    | Property::Date
                    | Property::GaugeValue
            ) {
                let data = &self.widgets[*id]
                    .control
                    .as_ref()
                    .expect("verified native widget")
                    .data;
                if matches!(data, widgets::Data::Canvas) {
                    self.native.canvas.view(*id).json(&mut output);
                } else {
                    data.json(&mut output);
                }
            } else if let Property::Style(_) = property {
                output.push_str(&self.widgets[*id].style.json());
            } else {
                value.json(&mut output);
            }
            output.push('}');
        }
        let subscriptions: u32 = self
            .dependencies
            .iter()
            .flatten()
            .map(|word| word.count_ones())
            .sum();
        let _ = write!(output, "],\"metrics\":{{\"instructions\":{},\"bindingsEvaluated\":{},\"subscriptions\":{},\"widgetCount\":{}}},\"disposed\":{}",
            self.metrics.instructions, self.metrics.bindings_evaluated, subscriptions, self.widgets.len(), self.disposed);
        output.push_str(",\"application\":");
        if let Some(hardware) = &self.package.hardware {
            hardware.json(&mut output, self.package.on_data.as_deref());
        } else {
            output.push_str("null");
        }
        output.push_str(",\"displayBrightness\":");
        if let Some(percent) = self.native.display_brightness {
            let _ = write!(output, "{percent}");
        } else {
            output.push_str("null");
        }
        output.push_str(",\"gpio\":[");
        if let Some(hardware) = &self.package.hardware {
            for (id, value) in self.native.gpio_values.iter().enumerate() {
                if id != 0 {
                    output.push(',');
                }
                let gpio = &hardware.gpios[id];
                let _ = write!(
                    output,
                    "{{\"id\":{id},\"pin\":{},\"direction\":\"{}\",\"value\":{value},\"mode\":\"{}\",\"pull\":\"{}\"}}",
                    gpio.pin,
                    if self.native.gpio_modes[id].is_output() {
                        "output"
                    } else {
                        "input"
                    },
                    self.native.gpio_modes[id].name(),
                    self.native.gpio_modes[id].pull()
                );
            }
        }
        output.push_str("],\"logs\":[");
        for (index, message) in self.native.logs.iter().enumerate() {
            if index != 0 {
                output.push(',');
            }
            json_string(&mut output, message);
        }
        output.push_str("],\"logLevels\":[");
        for (index, level) in self.native.log_levels.iter().enumerate() {
            if index != 0 {
                output.push(',');
            }
            json_string(&mut output, level);
        }
        output.push_str("],\"serial\":[");
        if let Some(hardware) = &self.package.hardware {
            for (id, serial) in self.native.serial.iter().enumerate() {
                if id != 0 {
                    output.push(',');
                }
                let _ = write!(
                    output,
                    "{{\"id\":{id},\"port\":{},\"rxPending\":{}}}",
                    hardware.uarts[id].port,
                    serial.rx.len()
                );
            }
        }
        output.push_str("],\"serialTx\":[");
        if let Some(hardware) = &self.package.hardware {
            let mut first = true;
            for (id, serial) in self.native.serial.iter().enumerate() {
                if serial.tx.is_empty() {
                    continue;
                }
                if !first {
                    output.push(',');
                }
                first = false;
                let _ = write!(output, "{{\"port\":{},\"data\":\"", hardware.uarts[id].port);
                for byte in &serial.tx {
                    let _ = write!(output, "{byte:02x}");
                }
                output.push_str("\"}");
            }
        }
        let _ = write!(output, "],\"faulted\":{},\"failure\":", self.faulted);
        if let Some(failure) = &self.failure {
            output.push_str("{\"kind\":");
            json_string(&mut output, failure.kind);
            output.push_str(",\"name\":");
            json_string(&mut output, failure.name);
            output.push_str(",\"message\":");
            json_string(&mut output, &failure.message);
            output.push_str(",\"function\":");
            json_string(&mut output, &failure.function);
            let _ = write!(output, ",\"pc\":{},\"phase\":", failure.pc);
            json_string(&mut output, failure.phase);
            output.push('}');
        } else {
            output.push_str("null");
        }
        self.native.peripherals.json(&mut output);
        output.push_str(",\"assets\":");
        self.package.assets.json(&mut output);
        if self.package.assets.fonts.default_family.is_some() {
            self.package.assets.fonts.metadata_json(&mut output);
        }
        output.push('}');
        Ok(output)
    }

    /// Unit tests: None means quit; other inputs produce one JSON reply.
    #[cfg(test)]
    pub fn command(&mut self, command: &str) -> Option<String> {
        use host_view::CommandResult;
        Some(match self.command_without_snapshot(command) {
            Ok(CommandResult::Quit) => return None,
            Ok(CommandResult::Reply(reply)) => match reply.get(2) {
                Some(&protocol::ERROR) => {
                    error_json(&String::from_utf8_lossy(&reply[7..reply.len() - 4]))
                }
                _ => match command.trim().strip_prefix("asset ").map(str::trim) {
                    Some(id) => self
                        .package
                        .assets
                        .data_json(id.parse().ok())
                        .unwrap_or_else(|error| error_json(&error)),
                    None => self.package.assets_json(),
                },
            },
            Ok(CommandResult::Updated) => self
                .snapshot_json()
                .unwrap_or_else(|error| error_json(&error)),
            Err(error) => error_json(&error),
        })
    }

    /// Execute on the owner without encoding a full snapshot. Static diagnostic
    /// asset queries retain their explicit replies; `snapshot` yields Updated.
    pub fn command_without_snapshot(&mut self, command: &str) -> Result<host_view::CommandResult> {
        use host_view::CommandResult;
        self.poll_system();
        self.poll_encoders();
        if command
            .split_whitespace()
            .next()
            .is_some_and(|verb| verb == "spi" || verb == "i2c")
        {
            self.clear_command();
            let parts: Vec<_> = command.split_whitespace().collect();
            let result: Result<()> = match parts.as_slice() {
                ["spi", port, hex] => port
                    .parse::<usize>()
                    .map_err(|_| "invalid SPI port".to_string())
                    .and_then(|port| self.bus_input(0, port, 0, hex)),
                ["i2c", port, address, hex] => port
                    .parse::<usize>()
                    .and_then(|port| address.parse::<usize>().map(|address| (port, address)))
                    .map_err(|_| "invalid I2C port/address".to_string())
                    .and_then(|(port, address)| self.bus_input(1, port, address, hex)),
                _ => Err("invalid bus simulation command".into()),
            };
            result?;
            return Ok(CommandResult::Updated);
        }
        if command.trim() == "assets" {
            return Ok(CommandResult::Reply(self.package.assets_frame(None)));
        }
        if let Some(id) = command
            .trim()
            .strip_prefix("asset")
            .filter(|suffix| suffix.is_empty() || suffix.starts_with(char::is_whitespace))
        {
            let id = id.trim();
            let parsed = (!id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()))
                .then(|| id.parse::<usize>().ok())
                .flatten();
            return Ok(CommandResult::Reply(match parsed {
                Some(id) => self.package.assets_frame(Some(id)),
                None => protocol::error_frame("invalid asset ID"),
            }));
        }
        self.clear_command();
        if let Some(payload) = command
            .trim()
            .strip_prefix("input")
            .filter(|tail| tail.starts_with(char::is_whitespace))
        {
            let result = payload
                .trim_start()
                .split_once(char::is_whitespace)
                .ok_or("invalid native input command".to_string())
                .and_then(|(id, json)| {
                    if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_digit()) {
                        return Err("invalid widget ID".into());
                    }
                    let id = id.parse::<usize>().map_err(|_| "invalid widget ID")?;
                    self.input(id, json.trim())
                });
            result?;
            return Ok(CommandResult::Updated);
        }
        let mut parts = command.split_whitespace();
        let verb = parts.next().unwrap_or("");
        let first = parts.next();
        let extra = parts.next();
        let result = if parts.next().is_some() {
            Err("invalid command".into())
        } else {
            match (verb, first, extra) {
                ("quit", None, None) => return Ok(CommandResult::Quit),
                ("snapshot", None, None) => Ok(()),
                // Hosts without a display, and tests, advance animation frames explicitly.
                ("frame", None, None) => {
                    self.animation_frame();
                    Ok(())
                }
                ("reset", None, None) => {
                    self.reset();
                    Ok(())
                }
                ("dispose", None, None) => {
                    self.release();
                    self.faulted = false;
                    self.failure = None;
                    Ok(())
                }
                ("click", Some(id), None)
                    if !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()) =>
                {
                    match id.parse::<usize>() {
                        Ok(id) => self.click(id),
                        Err(_) => Err("invalid widget ID".into()),
                    }
                }
                #[cfg(feature = "simulation")]
                ("gpio", Some(pin), Some(value))
                    if !pin.is_empty()
                        && pin.bytes().all(|byte| byte.is_ascii_digit())
                        && matches!(value, "0" | "1") =>
                {
                    match pin.parse::<usize>() {
                        Ok(pin) => self.set_input(pin, value == "1"),
                        Err(_) => Err("invalid GPIO pin".into()),
                    }
                }
                ("change", Some(id), Some(value))
                    if !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()) =>
                {
                    match (id.parse::<usize>(), value.parse::<f64>()) {
                        (Ok(id), Ok(value)) => self.change(id, value),
                        _ => Err("invalid Slider ID or value".into()),
                    }
                }
                #[cfg(feature = "simulation")]
                ("encoder", Some(pin), Some(value)) => {
                    match (pin.parse::<usize>(), value.parse::<i32>()) {
                        (Ok(pin), Ok(edges)) => self.encoder_input(pin, edges),
                        _ => Err("invalid encoder pin or signed edge count".into()),
                    }
                }
                #[cfg(feature = "simulation")]
                ("adc" | "pcnt" | "wire" | "encoder-wire", Some(pin), Some(value))
                    if pin.bytes().all(|b| b.is_ascii_digit())
                        && value.bytes().all(|b| b.is_ascii_digit()) =>
                {
                    match (pin.parse::<usize>(), value.parse::<usize>()) {
                        (Ok(pin), Ok(value)) => self.peripheral_command(verb, pin, Some(value)),
                        _ => Err("invalid peripheral value".into()),
                    }
                }
                #[cfg(feature = "simulation")]
                ("unwire" | "encoder-unwire", Some(pin), None) => match pin.parse::<usize>() {
                    Ok(pin) => self.peripheral_command(verb, pin, None),
                    _ => Err("invalid peripheral pin".into()),
                },
                ("serial", Some(port), Some(hex))
                    if !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit()) =>
                {
                    match port.parse::<usize>() {
                        Ok(port) => self.serial_input(port, hex),
                        Err(_) => Err("invalid UART port".into()),
                    }
                }
                _ => Err("invalid command".into()),
            }
        };
        result?;
        Ok(CommandResult::Updated)
    }
}

fn json_string(output: &mut String, value: &str) {
    output.push('"');
    for character in value.chars() {
        match character {
            '"' => output.push_str("\\\""),
            '\\' => output.push_str("\\\\"),
            '\n' => output.push_str("\\n"),
            '\r' => output.push_str("\\r"),
            '\t' => output.push_str("\\t"),
            '\u{08}' => output.push_str("\\b"),
            '\u{0c}' => output.push_str("\\f"),
            value if value < '\u{20}' => {
                let _ = write!(output, "\\u{:04x}", value as u32);
            }
            value => output.push(value),
        }
    }
    output.push('"');
}

impl Drop for NativeState {
    fn drop(&mut self) {
        #[cfg(feature = "threading")]
        self.threading.shutdown();
        self.native_async.shutdown(self.platform.as_ref());
        #[cfg(not(target_os = "espidf"))]
        self.network.shutdown();
        #[cfg(not(target_os = "espidf"))]
        self.filesystem.shutdown();
        #[cfg(not(target_os = "espidf"))]
        self.audio.shutdown();
        #[cfg(not(target_os = "espidf"))]
        if let Some(provider) = self.host_provider.take() {
            provider.borrow_mut().shutdown();
        }
        self.release_managed_values();
        // Library destructors may still need the physical driver. Release their
        // state before shutting down the application's hardware resources.
        drop(std::mem::take(&mut self.external_states));
        if let Some(platform) = self.platform.take() {
            platform.borrow_mut().shutdown();
        }
    }
}

#[cfg(test)]
pub fn error_json(message: &str) -> String {
    let mut output = String::from("{\"type\":\"error\",\"message\":");
    json_string(&mut output, message);
    output.push('}');
    output
}

// Pre-UVM37 GUI packages carry JSON style constants and configuration strings.
// Every shipped host (desktop and firmware) rejects them; only hand-built
// unit-test fixtures still use that layout.
#[cfg(test)]
fn legacy_style(text: &str) -> Result<widget_records::StyleRecord> {
    widget_records::legacy::style(text)
}
#[cfg(not(test))]
fn legacy_style(_text: &str) -> Result<widget_records::StyleRecord> {
    Err("GUI packages before UVM37 are no longer supported; rebuild the package".into())
}
#[cfg(test)]
fn legacy_config(kind: u8, config: Vec<u8>) -> Result<widgets::Control> {
    let config = String::from_utf8(config).map_err(|_| "invalid widget configuration UTF-8")?;
    widgets::parse_json(kind, config)
}
#[cfg(not(test))]
fn legacy_config(_kind: u8, _config: Vec<u8>) -> Result<widgets::Control> {
    Err("GUI packages before UVM37 are no longer supported; rebuild the package".into())
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod tests_v2;

#[cfg(test)]
mod tests_v3;

#[cfg(test)]
mod tests_v4;

#[cfg(test)]
mod tests_v5;

#[cfg(test)]
mod tests_v6;

#[cfg(test)]
mod tests_v7;

#[cfg(test)]
mod tests_finally;

#[cfg(test)]
mod tests_v8;

#[cfg(test)]
mod tests_v9;

#[cfg(test)]
mod tests_aot;

#[cfg(test)]
mod tests_fixed_aot;

#[cfg(test)]
mod tests_platform;

#[cfg(test)]
mod tests_v13;

#[cfg(test)]
mod tests_v18;
#[cfg(all(test, feature = "native-widgets"))]
mod tests_v19;
