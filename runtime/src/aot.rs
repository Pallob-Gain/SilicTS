// uVM native execution contract. Project license has not yet been selected.
//! Versioned, opaque ABI shared by the LLVM backend and the portable runtime.
//!
//! Compiled code is trusted executable code, not a sandbox boundary. The package
//! verifier runs on the trusted build host before fixed native generation. The
//! unsafe fixed-execution loader reads a stripped image the builder derived from
//! that verified package (no instruction bytes or exception records) plus
//! precomputed exception tables; the bootloader's application image hash, not a
//! runtime CRC, protects those linked bytes. Native ABI/identity and live-operation
//! checks remain enabled. Safe loaders retain full on-device validation.
//! Neither Rust value layouts nor pointers to application-managed objects cross
//! this interface.

use super::{execution::Machine, Package};

/// Legacy ABI and the version of the raw public inspection IR.
pub const ABI_VERSION: u32 = 8;

/// Reuse the checked instruction grammar in the AOT structural pass.
#[cfg(not(target_os = "espidf"))]
pub fn valid_machine_primitive(operand: usize, registers: usize) -> bool {
    use crate::typed::numeric_bytecode as n;
    n::valid_primitive(operand, registers)
}

#[cfg(not(target_os = "espidf"))]
pub fn valid_machine_buffer(selector: usize, argc: usize) -> bool {
    use crate::typed::numeric_bytecode as n;
    n::valid_buffer(selector, argc)
}
/// Additive registration contract for independently verified typed code.
/// This feature word is separate from the package's type-section flags.
pub const TYPED_ABI_VERSION: u32 = 10;
/// Fixed typed lowering only. Bit 31 of the first register operand (or
/// cursor slots) in class, collection, numeric lookup, buffer/value
/// scalar and cursor projection calls certifies that the incoming cycle
/// collection point is redundant. Register IDs occupy only bits 0..7 and
/// cursor slots bits 0..24. Never accepted in package instructions.
pub const GC_FRESH: usize = 1 << 31;
/// Only for the two fixed i32 insertion calls. Every incoming path
/// already owns the same receiver in the source and result registers.
pub const SAME_RECEIVER: usize = 1 << 30;

/// Fixed firmware registrations must agree with the runtime about whether
/// an instruction count is observable. Control checkpoints always remain.
pub const INSTRUCTION_COUNT: bool =
    !cfg!(all(target_os = "espidf", feature = "fixed-no-instruction-count"));

/// Flags for a verified clock sample. Zero selects monotonic microseconds
/// and skips a collection point proven redundant by the AOT compiler.
pub const CLOCK_WALL: u32 = 1;
pub const CLOCK_POLL: u32 = 2;
pub const FEATURE_TYPED: u32 = 1;
pub const FEATURE_HEAP: u32 = 1 << 1;
pub const FEATURE_STRINGS: u32 = 1 << 2;
/// The caller of `uvm_aot_record_view` drops the address before any operation
/// that can replace the body of an ordinary object.
pub const RECORD_VIEW_OPEN: u32 = 1 << 24;
/// Generated code also reads the references of the record behind its scalar
/// words. Bit 0 of the address is set if they have another place there.
pub const RECORD_VIEW_ROOTS: u32 = 1 << 25;
const TYPED_STRINGS: u32 = FEATURE_TYPED | FEATURE_STRINGS;
const TYPED_HEAP: u32 = TYPED_STRINGS | FEATURE_HEAP;
pub const PANIC_UNWRAP: u8 = super::typed::panic::UNWRAP;

/// Match the package verifier's panic table without exposing diagnostic storage.
pub fn valid_panic_kind(kind: usize) -> bool {
    super::typed::panic::valid(kind)
}

pub const OK: i32 = 0;
pub const THROWN: i32 = 1;
pub const TRAP: i32 = 2;
pub const SUSPENDED: i32 = 3;
pub const YIELDED: i32 = 5;
/// Maximum completed pure instructions between optimized native checkpoints.
/// Effectful operations still enter through the ordinary checked ABI.
pub const MAX_CHECKPOINT_INSTRUCTIONS: u32 = 256;

/// Only pointers to this opaque, invocation-scoped object cross the native ABI.
#[repr(C)]
pub struct Context {
    _private: [u8; 0],
}

/// A compiled function operates on the current managed frame in `Context`.
pub type NativeFunction = unsafe extern "C" fn(*mut Context) -> i32;

/// Diagnostic position of the most recently charged original instruction.
///
/// This plain record is the only runtime storage generated code may write
/// directly. `uvm_aot_enter` returns its address for the current invocation
/// with `function` set to it; unlimited-budget native code stores only the PC
/// before every effectful helper instead of calling `uvm_aot_tick`. A helper
/// that returns to that frame (OK, or an exception caught through
/// `uvm_aot_catch`) leaves `function` naming the frame again even when a
/// callee, scalar kernel or property kernel ran on the same Machine. Traps,
/// awaits, yields and inline-cache sites read it exactly as they read a tick's
/// position.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Position {
    pub function: u32,
    pub pc: u32,
}

impl Position {
    /// Function IDs and PCs of verified packages fit in 32 bits.
    pub const fn at(function: usize, pc: usize) -> Self {
        Self {
            function: function as u32,
            pc: pc as u32,
        }
    }
}

/// Invocation-scoped mirror of the register arena. Position remains the
/// prefix returned to v9 callers. The paired compiler reloads slots after
/// any operation that can change the arena. No Rust reference crosses one.
#[repr(C)]
pub struct Invocation {
    pub(super) position: Position,
    pub(super) slots: *mut Option<super::Value>,
    pub(super) base: u32,
    /// Word a countdown checkpoint polls. It is nonzero whenever
    /// `uvm_aot_checkpoint` could fail, and constant for this invocation.
    pub(super) control: *const std::sync::atomic::AtomicU32,
    pub(super) register_strings: usize,
    pub(super) constants: *const super::Value,
    /// The state cells and this invocation's two masks, one bit per state.
    /// A mask is null when the invocation records nothing. Bindings record
    /// what they read. Events and owner turns record what they change.
    pub(super) states: *mut super::Value,
    pub(super) reads: *mut u64,
    pub(super) writes: *mut u64,
}

impl Invocation {
    #[inline]
    pub(super) fn new(function: usize, pc: usize, register_strings: usize) -> Self {
        Self {
            position: Position::at(function, pc),
            slots: std::ptr::null_mut(),
            base: 0,
            control: std::ptr::null(),
            register_strings,
            constants: std::ptr::null(),
            states: std::ptr::null_mut(),
            reads: std::ptr::null_mut(),
            writes: std::ptr::null_mut(),
        }
    }
}

const _: () = {
    use std::mem::{offset_of, size_of};
    use super::kernel::layout::TARGET as L;
    assert!(size_of::<Invocation>() == L.invocation_size as usize);
    assert!(offset_of!(Invocation, position.function) == L.invocation_function as usize);
    assert!(offset_of!(Invocation, position.pc) == L.invocation_pc as usize);
    assert!(offset_of!(Invocation, slots) == L.invocation_slots as usize);
    assert!(offset_of!(Invocation, base) == L.invocation_base as usize);
    assert!(offset_of!(Invocation, control) == L.invocation_control as usize);
    assert!(offset_of!(Invocation, register_strings) == L.invocation_register_strings as usize);
    assert!(offset_of!(Invocation, constants) == L.invocation_constants as usize);
    assert!(offset_of!(Invocation, states) == L.invocation_states as usize);
    assert!(offset_of!(Invocation, reads) == L.invocation_reads as usize);
    assert!(offset_of!(Invocation, writes) == L.invocation_writes as usize);
};

/// Stable scalar-call wire representation. Tags 1..10 are primitive kinds,
/// 11 is an ordinary Number, and 12 is a Boolean; reserved must be zero.
#[repr(C, align(8))]
#[derive(Clone, Copy, Debug, Default)]
pub struct RawScalar {
    pub bits: u64,
    pub tag: u32,
    /// Zero on input and fixed-cost output. Counted adapters return the
    /// exact number of executed instructions here.
    pub reserved: u32,
}

pub type ScalarFunction = unsafe extern "C" fn(*const RawScalar, *mut RawScalar) -> i32;
pub const SCALAR_KERNEL_VERSION: u32 = 2;
pub const SCALAR_COUNTED_KERNEL_VERSION: u32 = 3;
/// Adapter-only async scalar leaf. Its caller must reserve and settle the
/// original completion promise; it is never a synchronous scalar call.
pub const SCALAR_ASYNC: u32 = 1 << 8;
pub const MAX_SCALAR_KERNEL_DEPTH: usize = 8;
/// A size-limited native module may decline an optional adapter without effects.
pub const SCALAR_DECLINED: i32 = 4;
/// A producer completed successfully and wrote the managed result. Unlike
/// SCALAR_DECLINED, the operation must never be repeated on this status.
pub const SCALAR_MISMATCH: i32 = 4;
/// The kind that `uvm_aot_return_scalar_counted` takes for a function without
/// a result. Its bits are zero. No scalar adapter uses this value.
pub const RETURN_UNDEFINED: u32 = 13;
/// Request a distinct outcome for null and undefined from a scalar producer.
pub const SCALAR_OPTIONAL: u32 = 0x100;
/// The managed result is null or undefined. This status belongs only to
/// flagged synchronous producers and never escapes as a generator yield.
pub const SCALAR_NULLISH: i32 = 5;

#[inline]
pub(super) fn scalar_parts(value: &super::Value) -> (u8, u64) {
    match value {
        super::Value::Number(n) => (11, n.to_bits()),
        super::Value::Bool(b) => (12, u64::from(*b)),
        super::Value::Primitive(k, bits) => (*k, bits.0),
        _ => (0, 0),
    }
}

#[inline]
pub(super) fn scalar_bits(value: &super::Value, expected: u32) -> Option<u64> {
    let (tag, bits) = scalar_parts(value);
    (tag != 0 && u32::from(tag) == expected).then_some(bits)
}

/// Validate the scalar before its owner moves it to the destination. A tag
/// mismatch still publishes the managed result, including null and undefined.
#[inline]
pub(super) fn produced_scalar(value: &super::Value, expected: u32) -> Result<u64, i32> {
    match scalar_bits(value, expected & !SCALAR_OPTIONAL) {
        Some(bits) => Ok(bits),
        None if expected & SCALAR_OPTIONAL != 0
            && matches!(value, super::Value::Null | super::Value::Undefined) => Err(SCALAR_NULLISH),
        None => Err(SCALAR_MISMATCH),
    }
}

pub const MAX_SCALAR_KERNEL_INSTRUCTIONS: usize = 128;

/// Trusted adapter for a checked, pure scalar function with a single return PC.
#[derive(Clone, Copy, Debug)]
pub struct ScalarKernel {
    pub version: u32,
    pub parameters: &'static [u32],
    pub result: u32,
    /// Expanded original instruction count, an upper bound for counted adapters.
    pub instructions: u32,
    /// Original source return instruction; distinct from expanded work.
    pub return_pc: u32,
    /// Maximum simultaneously entered functions, including this callee.
    pub depth: u32,
    pub invoke: ScalarFunction,
}

/// Trusted compiler proof of the complete canonical property helper. The fast
/// native path accepts only guarded own scalar data slots; all other receivers
/// and explicit instruction budgets execute the original compiled function.
/// Fields describe the original data branch and its peak temporary key roots.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PropertyKernel {
    pub version: u32,
    /// 1 = read, 2 = assignment.
    pub operation: u32,
    pub instructions: u32,
    pub operation_pc: u32,
    pub return_pc: u32,
    pub key_copies: u32,
}

#[derive(Clone, Debug)]
pub struct Instruction {
    pub opcode: u8,
    pub a: usize,
    pub b: usize,
    pub c: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct Handler {
    pub start: usize,
    pub end: usize,
    pub catch_pc: usize,
    pub register: usize,
}

#[derive(Clone, Debug)]
pub struct Function {
    pub arity: usize,
    pub captures: usize,
    pub is_async: bool,
    pub is_generator: bool,
    pub receives_this: bool,
    pub rest_index: Option<usize>,
    pub name: String,
    pub registers: usize,
    pub code: Vec<Instruction>,
    pub handlers: Vec<Handler>,
    pub handler_at: Vec<Option<usize>>,
}

/// Format of trusted build-time execution metadata and of the stripped image it
/// describes, independent of the AOT ABI. Version 2 removed instruction bytes,
/// exception records and identity checksums from the embedded image.
/// Version 3 also moves packed record descriptors to linked static tables.
/// Version 4 links the immutable matcher programs and omits their wire payloads.
/// Version 5 aligns and embeds complete immortal UTF-8 records.
/// Version 6 omits host-validated board capability and driver metadata.
pub const FIXED_EXECUTION_VERSION: u32 = 7;

#[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
pub use super::regexp::{FixedRegExp, Instruction as FixedRegExpOp};
#[cfg(all(target_os = "espidf", not(feature = "regexp")))]
#[derive(Debug)]
pub enum FixedRegExp {}

/// The build host derives the offsets from the same checked layout as the
/// interpreter. Linked fields borrow their names and entire table from flash.
#[derive(Clone, Debug)]
pub struct FixedField {
    pub(crate) key: std::borrow::Cow<'static, str>,
    pub(crate) kind: u8,
    pub(crate) offset: u16,
}

impl FixedField {
    pub const fn new(key: &'static str, kind: u8, offset: u16) -> Self {
        Self { key: std::borrow::Cow::Borrowed(key), kind, offset }
    }

    // Kind 13 has its own ordinal in the managed side of a mixed record.
    // It is never a native byte offset, scalar opcode kind, or raw pointer.
    pub(crate) const fn place(kind: u8, bytes: usize, roots: u8) -> Option<(u16, usize, u8)> {
        if kind == 13 {
            if roots >= 64 { return None; }
            return Some((roots as u16, bytes, roots + 1));
        }
        let Some(width) = Self::width(kind) else { return None };
        let offset = (bytes + width - 1) & !(width - 1);
        Some((offset as u16, offset + width, roots))
    }

    pub(crate) const fn wide(bytes: usize, roots: u8) -> bool {
        roots > 2 || (roots != 0 && bytes > 32)
    }

    pub(crate) const fn width(kind: u8) -> Option<usize> {
        match kind {
            1 | 2 | 12 => Some(1),
            3 | 4 => Some(2),
            5 | 6 | 9 => Some(4),
            7 | 8 | 10 | 11 => Some(8),
            _ => None,
        }
    }
}

/// The fixed host generator creates a callback only for small ordered
/// layouts and only if the image actually uses JSON.stringify.
#[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
pub use super::values::json_encode::RecordWriter;
#[derive(Debug)]
pub struct FixedEncoder {
    pub(crate) fields: &'static [FixedField],
    #[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
    pub(crate) write: fn(&mut RecordWriter<'_>) -> Result<(), String>,
}

#[derive(Debug)]
pub struct FixedLayout {
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(crate) layout: super::record_layout::Layout,
}

impl FixedLayout {
    /// Generated static initializers check the invariants required by the
    /// native loads here, at Rust compile time. No check runs on the device.
    pub const fn new(fields: &'static [FixedField]) -> Self {
        Self::build(fields, 0, None)
    }

    /// Closed classes share a nonzero identity across scalar or mixed bodies.
    pub const fn with_class(fields: &'static [FixedField], tag: u16) -> Self {
        assert!(tag != 0);
        Self::build(fields, tag, None)
    }

    #[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
    pub const fn encoded(plan: &'static FixedEncoder, class_id: u16) -> Self {
        Self::build(plan.fields, class_id, Some(plan))
    }

    const fn build(fields: &'static [FixedField], class_id: u16, _encoder: Option<&'static FixedEncoder>) -> Self {
        #[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
        let _ = class_id;
        assert!(!fields.is_empty() && fields.len() <= crate::MAX_RECORD_FIELDS);
        let (mut bytes, mut roots) = (0, 0);
        let mut i = 0;
        while i < fields.len() {
            let Some((offset, next, count)) = FixedField::place(fields[i].kind, bytes, roots) else {
                panic!("invalid fixed layout kind");
            };
            assert!(fields[i].offset == offset);
            bytes = next;
            roots = count;
            i += 1;
        }
        assert!(bytes <= 512);
        #[cfg(all(target_os = "espidf", not(feature = "wide-records")))]
        assert!(!FixedField::wide(bytes, roots));
        Self {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            layout: super::record_layout::Layout::linked(fields, ((bytes + 7) & !7) as u16, roots, class_id, _encoder),
        }
    }

    /// Used by registration generation and host readback only.
    #[cfg(not(target_os = "espidf"))]
    pub fn offsets(fields: &[(String, u8)]) -> Result<Vec<u16>, String> {
        let checked = super::record_layout::Layout::new(fields.to_vec())?;
        Ok(checked.fields().iter().map(|field| field.offset).collect())
    }

    /// The distance of each field from the address of a record view. A
    /// reference has `stride` bytes.
    #[cfg(not(target_os = "espidf"))]
    pub fn places(fields: &[(String, u8)], stride: u16) -> Result<Vec<u16>, String> {
        let checked = super::record_layout::Layout::new(fields.to_vec())?;
        let words = checked.byte_len() as u16;
        Ok(checked.fields().iter().map(|field| match field.kind {
            13 => words + field.offset * stride,
            _ => field.offset,
        }).collect())
    }

    /// The host readback probe needs the same 'static lifetime as firmware.
    /// The one-shot builder and test fixtures own these tables until exit.
    #[cfg(not(target_os = "espidf"))]
    pub fn leak_for_probe(constants: &[Constant]) -> Result<&'static [Self], String> {
        let mut layouts = Vec::new();
        for constant in constants {
            if let Constant::RecordLayout(fields, class_id) = constant {
                let checked = super::record_layout::Layout::checked(fields.clone(), *class_id)?;
                let table = Box::leak(checked.fields().to_vec().into_boxed_slice());
                layouts.push(Self::build(table, *class_id, None));
            }
        }
        Ok(Box::leak(layouts.into_boxed_slice()))
    }
}

#[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
pub use super::typed::decode::{Action as FixedJsonAction, linked_json::{FixedJsonSchema, FixedJsonNode}};
#[cfg(all(target_os = "espidf", not(feature = "json-decode")))]
pub enum FixedJsonSchema {}

pub use super::fixed_constants::FixedConstants;
pub use super::fixed_metadata::{FixedMetadata, FixedWidgetLinks};
pub use super::text::{FixedImage, FixedString};

/// Magic of a stripped fixed-execution image. It is not a `.uvm` magic, so no
/// package loader accepts the image and the fixed loader accepts nothing else.
pub const FIXED_IMAGE_MAGIC: [u8; 4] = *b"SFXI";

/// A nonoverlapping range whose innermost exception handler is known at build
/// time. Empty/unprotected ranges have no entry; handler-free functions use no
/// exception table at all. These records stay in flash, shared by every worker.
#[derive(Clone, Copy, Debug)]
pub struct FixedCatch {
    pub start: u32,
    pub end: u32,
    pub handler: u16,
}

/// Dead managed registers in a 32-slot window at a suspension boundary.
/// Rows are ordered by (pc, first), derived from both continuation edges.
/// The verifier uses aligned windows. Fixed emission can shift the start
/// to the first clear while preserving the exact ordered slot sequence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SuspendMask {
    pub pc: u16,
    pub first: u8,
    pub dead: u32,
}

#[derive(Debug)]
pub struct FixedFunction {
    pub instructions: u32,
    pub suspensions: &'static [SuspendMask],
    /// The register lists of the `AWAIT_READY_OWNERS` sites.
    pub owners: &'static [u8],
    pub handlers: &'static [Handler],
    pub catches: &'static [FixedCatch],
}

/// This descriptor is trusted only through Package's unsafe fixed-execution
/// loader. A descriptor or fingerprint alone never establishes bytecode safety.
/// Generated registrations assert their AOT ABI and `FIXED_EXECUTION_VERSION`
/// at compile time, so the descriptor carries no version fields to compare.
#[derive(Debug)]
pub struct FixedExecution {
    pub fingerprint: u64,
    pub strings: &'static [FixedString],
    pub functions: &'static [FixedFunction],
    pub layouts: &'static [FixedLayout],
    pub patterns: &'static [FixedRegExp],
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Identity {
    // The checked loader owns this reference, so fixed-only firmware does not
    // retain the general executable fingerprint scanner through native attach.
    // The flag identifies a verified typed source, even for a stripped
    // image where the original proof table is deliberately unavailable.
    Checked(fn(&Package, u32) -> u64, bool),
    Fixed(u64, bool),
}

impl Identity {
    pub(crate) fn get(self, package: &Package) -> u64 {
        match self {
            Self::Checked(calculate, _) => calculate(package, 0),
            Self::Fixed(value, _) => value,
        }
    }

    fn typed(self, package: &Package, requested: Option<u32>) -> Option<u64> {
        match self {
            #[cfg(not(target_os = "espidf"))]
            Self::Checked(calculate, true) => {
                // Desktop profiling can discard the register proof after loading.
                // Keep the checked identity for import validation, but never
                // fingerprint or attach a typed body without its proof.
                if package.functions.iter().any(|f| f.register_reps.is_none()) {
                    return None;
                }
                let features = if package.functions.iter().any(|function|
                    function.code.iter().any(|op| (72..=74).contains(&op.opcode)))
                { TYPED_HEAP } else { TYPED_STRINGS };
                if requested.is_some_and(|mask| mask != features) { return None; }
                Some(calculate(package, features))
            }
            #[cfg(target_os = "espidf")]
            Self::Checked(_, true) => { let _ = (package, requested); None },
            Self::Fixed(value, true) => Some(value),
            _ => None,
        }
    }
}

impl FixedFunction {
    /// The checked host loader and the generated registration's const assertions
    /// share this predicate. The immutable linked table needs no boot-time scan.
    #[doc(hidden)]
    pub const fn valid_suspensions(&self, registers: usize) -> bool {
        let mut i = 0;
        while i < self.suspensions.len() {
            let row = self.suspensions[i];
            if row.pc as u32 >= self.instructions || row.dead == 0
                || (row.first % 32 != 0 && row.dead & 1 == 0)
                || row.first as usize + (32 - row.dead.leading_zeros()) as usize > registers
            {
                return false;
            }
            if i > 0 {
                let prev = self.suspensions[i - 1];
                // Shifted rows need not start 32 positions apart. They
                // must still be disjoint and preserve forward drop order.
                let end = prev.first as usize + (32 - prev.dead.leading_zeros()) as usize;
                if row.pc < prev.pc || (row.pc == prev.pc && (row.first as usize) < end) {
                    return false;
                }
            }
            i += 1;
        }
        i = 0;
        while i < self.owners.len() {
            if self.owners[i] as usize >= registers {
                return false;
            }
            i += 1;
        }
        true
    }

    pub(crate) fn validate(&self, instructions: usize, registers: usize) -> Result<(), String> {
        if self.instructions as usize != instructions
            || self.handlers.len() > 4096
            || self.catches.len() > self.handlers.len().saturating_mul(2)
        {
            return Err("fixed AOT function metadata mismatch".into());
        }
        for handler in self.handlers {
            if handler.start >= handler.end
                || handler.end > instructions
                || handler.catch_pc >= instructions
                || handler.register >= registers
                || (handler.start..handler.end).contains(&handler.catch_pc)
            {
                return Err("invalid fixed AOT exception handler".into());
            }
        }
        #[cfg(not(target_os = "espidf"))]
        if !self.valid_suspensions(registers) {
            return Err("invalid fixed AOT suspension mask".into());
        }
        let mut previous_end = 0;
        for segment in self.catches {
            let handler = self
                .handlers
                .get(segment.handler as usize)
                .ok_or("invalid fixed AOT exception index")?;
            if segment.start < previous_end
                || segment.start >= segment.end
                || segment.end as usize > instructions
                || (segment.start as usize) < handler.start
                || segment.end as usize > handler.end
            {
                return Err("invalid fixed AOT exception segment".into());
            }
            previous_end = segment.end;
        }
        Ok(())
    }

    pub(crate) fn handler_at(&self, pc: usize) -> Option<usize> {
        let index = self
            .catches
            .partition_point(|segment| segment.start as usize <= pc);
        let segment = self.catches.get(index.checked_sub(1)?)?;
        (pc < segment.end as usize).then_some(segment.handler as usize)
    }
}

/// An owned inspection snapshot. Editing it cannot change a verified package.
#[derive(Clone, Debug, PartialEq)]
pub enum Constant {
    Undefined,
    Null,
    Number(f64),
    Primitive { kind: u8, bits: u64 },
    BigInt(String),
    RegExp(Vec<u8>),
    JsonSchema(Vec<u8>),
    /// Verified field names, kinds and optional class ID (zero for plain layouts).
    RecordLayout(Vec<(String, u8)>, u16),
    Symbol(u8),
    Bool(bool),
    String(String),
}

#[cfg(not(target_os = "espidf"))]
fn propagate_depths(edges: &[Vec<usize>], depths: &mut [usize]) {
    use super::MAX_CALL_DEPTH;
    let mut queue: std::collections::VecDeque<_> = (0..edges.len()).collect();
    let mut queued = vec![true; edges.len()];
    while let Some(from) = queue.pop_front() {
        queued[from] = false;
        let next = (depths[from] + 1).min(MAX_CALL_DEPTH);
        for &to in &edges[from] {
            if depths[to] >= next { continue; }
            depths[to] = next;
            if !queued[to] {
                queued[to] = true;
                queue.push_back(to);
            }
        }
    }
}

#[test]
#[cfg(not(target_os = "espidf"))]
fn static_depth_saturates_recursive_and_indirect_paths_only() {
    let max = super::MAX_CALL_DEPTH;
    let edges = [vec![1, 2], vec![2], vec![3], vec![], vec![5], vec![4, 6], vec![], vec![8], vec![]];
    let mut depths = [1, 1, 1, 1, 1, 1, 1, max, 1];
    propagate_depths(&edges, &mut depths);
    assert_eq!(depths, [1, 2, 3, 4, max, max, max, max, max]);
}

/// An owned inspection snapshot. Editing it cannot change a verified package.
#[derive(Clone, Debug)]
pub struct Program {
    pub abi_version: u32,
    pub fingerprint: u64,
    pub constants: Vec<Constant>,
    pub functions: Vec<Function>,
}

// A function-ID lookup stays O(1). Most functions have no scalar adapter,
// so store only a nullable pointer per ID and omit the trailing empty suffix.
#[derive(Clone, Debug)]
pub(crate) enum ScalarAdapters {
    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    Owned(Vec<Option<ScalarKernel>>),
    Linked(&'static [Option<&'static ScalarKernel>]),
}

impl ScalarAdapters {
    #[cfg(test)]
    pub(crate) fn owned_mut(&mut self) -> &mut Vec<Option<ScalarKernel>> {
        let Self::Owned(table) = self else { panic!("expected owned adapters") };
        table
    }
    #[inline]
    pub(crate) fn get(&self, id: usize) -> Option<&ScalarKernel> {
        match self {
            #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
            Self::Owned(entries) => entries.get(id)?.as_ref(),
            Self::Linked(entries) => *entries.get(id)?,
        }
    }
    fn valid_length(&self, count: usize) -> bool {
        match self {
            #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
            Self::Owned(entries) => entries.len() == count,
            Self::Linked(entries) => entries.len() <= count,
        }
    }
}

/// Trusted, statically linked native functions for one verified program.
#[derive(Clone, Debug)]
pub struct CompiledProgram {
    pub(crate) fingerprint: u64,
    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    pub(crate) functions: std::borrow::Cow<'static, [NativeFunction]>,
    #[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
    pub(crate) functions: &'static [NativeFunction],
    pub(crate) scalar_kernels: ScalarAdapters,
    // Sparse immutable metadata remains in flash and is shared by thread clones.
    property_kernels: &'static [(u32, PropertyKernel)],
    // Zero selects ABI v8. The ABI v10 feature word is checked at attach.
    features: u32,
    // Native code without the explicit-budget strict path (fixed firmware).
    fast_only: bool,
    pub(crate) closures: Closures,
}

/// The native body of a function that a closure names. It gets the open frame
/// of the function, the position record of the running owner and eight bytes
/// for a result. It returns a status with its deferred charges above the low
/// byte (`ClosureEntry::result`).
pub type ClosureBody = unsafe extern "C" fn(*mut Context, *mut Position, *mut u64) -> i32;

/// What `uvm_aot_open_closure` and `uvm_aot_close_closure` need for such a
/// function. The generated module has one per function, in read-only data.
#[repr(C)]
#[derive(Debug)]
pub struct ClosureEntry {
    pub(crate) body: ClosureBody,
    /// The registers that can own something, as for uvm_aot_close_call.
    pub(crate) owned: *const u8,
    pub(crate) registers: u8,
    pub(crate) captures: u8,
    pub(crate) arity: u8,
    /// Bits 0..6: the function only reads this parameter, so the caller can
    /// keep its owner. A captured variable never has a bit. Bit 7: the
    /// function reads `this`.
    pub(crate) lend: u8,
    /// A body that ended well returns OK and has written the canonical bits
    /// of this scalar kind, or nothing for RETURN_UNDEFINED. Otherwise it
    /// returns RETURN_SLOT, and the value is in its register `source`, or in
    /// the register that it has written.
    pub(crate) result: u8,
    pub(crate) source: u8,
}

/// `ClosureEntry::result` of a value in one register.
pub const CLOSURE_SOURCE: u8 = 14;
/// `ClosureEntry::result` of a body that names the register of its value.
pub const CLOSURE_REGISTER: u8 = 15;

// SAFETY: an entry is immutable data of the program.
unsafe impl Send for ClosureEntry {}
unsafe impl Sync for ClosureEntry {}

/// Bit 7 of `ClosureEntry::lend`.
pub const CLOSURE_THIS: u8 = 1 << CALL_OWNER_BITS;

impl ClosureEntry {
    #[inline(always)]
    pub(crate) fn receives_this(&self) -> bool { self.lend & CLOSURE_THIS != 0 }

    #[inline(always)]
    pub(crate) fn lent(&self) -> u8 { self.lend & !CLOSURE_THIS }
}

/// The exported table `uvm_aot_closures` of a generated module: the entries,
/// and for each function id the index of its entry, or NO_CLOSURE. A missing
/// suffix of the ids has no entries.
#[repr(C)]
pub struct ClosureTable {
    entries: *const ClosureEntry,
    index: *const u16,
    entry_count: u32,
    index_count: u32,
}

/// Never the index of an entry, because every entry has a function id.
pub const NO_CLOSURE: u16 = u16::MAX;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Closures {
    pub(crate) entries: &'static [ClosureEntry],
    pub(crate) index: &'static [u16],
}

impl Closures {
    const NONE: Self = Self { entries: &[], index: &[] };

    #[inline(always)]
    pub(crate) fn get(&self, function: usize) -> Option<&'static ClosureEntry> {
        self.entries.get(usize::from(*self.index.get(function)?))
    }
}

impl CompiledProgram {
    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    pub(super) fn typed_native(&self) -> bool {
        self.features & FEATURE_TYPED != 0
    }

    /// Attach trusted native code generated for the indicated executable IR.
    ///
    /// # Safety
    /// Every function must implement the registration's ABI (v8 by default or
    /// v10 with matching typed features), use only its matching verified
    /// instructions/registers, account for every executed original instruction,
    /// preserve frame/exception ownership, and return an ABI status. Explicit
    /// budgets use one tick before each original instruction (unless the program
    /// is declared `fast_only`, which rejects explicit budgets). Unlimited native
    /// execution may keep proven scalar values in native locals. It stores the
    /// exact diagnostic `Position` PC before every effectful helper, defers
    /// instruction charges in a native counter of at most 256, and charges them
    /// through `uvm_aot_checkpoint`, `uvm_aot_return_counted` or, on every
    /// other exit and before a strict continuation, `uvm_aot_account`. It
    /// observes control on entry (`uvm_aot_enter`) and at checkpoints placed on
    /// every loop and at most 256 instructions apart on every path, including
    /// weighted pure scalar calls with their original depth checks and
    /// infinite loops. Function IDs must
    /// match `Package::aot_ir()`. Native pointers must remain valid for the entire
    /// runtime lifetime. The fingerprint detects mistakes; it authenticates
    /// neither native code nor untrusted packages.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    pub unsafe fn new(fingerprint: u64, functions: Vec<NativeFunction>) -> Self {
        Self {
            fingerprint,
            scalar_kernels: ScalarAdapters::Owned(vec![None; functions.len()]),
            property_kernels: &[],
            functions: functions.into(),
            features: 0,
            fast_only: false,
            closures: Closures::NONE,
        }
    }

    /// Attach optional scalar adapters derived from the same verified package.
    /// # Safety
    /// The `new` contract applies. Each adapter must have the declared exact
    /// scalar signature and execute the complete indicated nontrapping prefix,
    /// ending at RETURN, without allocation, callbacks, cell reads or side effects.
    /// Verified immutable capture scalars, if any, prefix the adapter parameters.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    pub unsafe fn new_with_scalar_kernels(
        fingerprint: u64,
        functions: Vec<NativeFunction>,
        scalar_kernels: Vec<Option<ScalarKernel>>,
    ) -> Self {
        Self {
            fingerprint,
            property_kernels: &[],
            functions: functions.into(),
            scalar_kernels: ScalarAdapters::Owned(scalar_kernels),
            features: 0,
            fast_only: false,
            closures: Closures::NONE,
        }
    }

    /// Attach optional scalar and own-data property proofs for the same package.
    /// # Safety
    /// The `new_with_scalar_kernels` contract applies. Every property descriptor
    /// must come from a host proof of the complete canonical accessor-aware
    /// helper, including its fallback branch. Runtime guards preserve aliases,
    /// descriptors, quotas, cancellation and original instruction accounting.
    /// Matching a source name or TypeScript annotation is not a valid proof.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-aot")))]
    pub unsafe fn new_with_kernels(
        fingerprint: u64,
        functions: Vec<NativeFunction>,
        scalar_kernels: Vec<Option<ScalarKernel>>,
        property_kernels: &'static [(u32, PropertyKernel)],
    ) -> Self {
        Self {
            fingerprint,
            functions: functions.into(),
            scalar_kernels: ScalarAdapters::Owned(scalar_kernels),
            property_kernels,
            features: 0,
            fast_only: false,
            closures: Closures::NONE,
        }
    }

    /// Link the firmware's immutable call tables directly from flash.
    ///
    /// # Safety
    /// The same contract as new_with_kernels applies to every function and
    /// adapter. An omitted suffix of the adapter table means no adapters.
    /// For verified direct-only IDs the paired emitter may put a shared
    /// trap at the same index. All calls to those IDs must use direct
    /// symbols or verified substitutions, never this table.
    pub unsafe fn new_with_fixed_kernels(
        fingerprint: u64,
        functions: &'static [NativeFunction],
        scalar_kernels: &'static [Option<&'static ScalarKernel>],
        property_kernels: &'static [(u32, PropertyKernel)],
    ) -> Self {
        Self {
            fingerprint,
            functions: functions.into(),
            scalar_kernels: ScalarAdapters::Linked(scalar_kernels),
            property_kernels,
            features: 0,
            fast_only: true,
            closures: Closures::NONE,
        }
    }

    /// Select ABI v10 for native functions generated with the matching typed
    /// fingerprint. Missing and unknown bits must never fall back to ABI v8.
    pub fn with_typed_features(mut self, features: u32) -> Result<Self, String> {
        if !matches!(features, TYPED_STRINGS | TYPED_HEAP) {
            return Err("unsupported typed AOT features".into());
        }
        self.features = features;
        Ok(self)
    }

    /// Declare that these native functions implement only unlimited-budget
    /// execution: each calls its fast body directly, with no
    /// `uvm_aot_fast_enabled` dispatch and no strict per-instruction copy
    /// except where fast code itself continues in one. Mounting such a program
    /// with a nonzero instruction budget is rejected. Fixed firmware
    /// registrations generated by `uvm-aot --fixed-firmware` always declare it.
    /// The declaration only removes the explicit-budget capability, so it is
    /// safe; omitting it from fast-only code would not be.
    pub fn fast_only(mut self) -> Self {
        self.fast_only = true;
        self
    }

    pub fn is_fast_only(&self) -> bool {
        self.fast_only
    }

    /// Attach the native entries of the functions that closures name.
    ///
    /// # Safety
    /// The table must come from the module that holds these native functions.
    /// Each body must run its complete function on the frame that
    /// uvm_aot_open_closure has opened. The body writes every register
    /// except its parameters before it reads it, and never writes, releases
    /// or takes a parameter that its entry lends.
    pub unsafe fn with_closures(mut self, table: &'static ClosureTable) -> Self {
        // A table without entries has null pointers.
        if table.entry_count != 0 {
            self.closures = Closures {
                entries: std::slice::from_raw_parts(table.entries, table.entry_count as usize),
                index: std::slice::from_raw_parts(table.index, table.index_count as usize),
            };
        }
        self
    }

    pub(crate) fn property_kernel(&self, function: usize) -> Option<PropertyKernel> {
        let function = u32::try_from(function).ok()?;
        self.property_kernels
            .binary_search_by_key(&function, |(id, _)| *id)
            .ok()
            .map(|index| self.property_kernels[index].1)
    }

    pub(crate) fn validate(&self, package: &Package) -> Result<(), String> {
        if self.functions.len() != package.functions.len()
            || !self.scalar_kernels.valid_length(self.functions.len())
            || self.property_kernels.len() > self.functions.len()
            || match self.features {
                0 => self.fingerprint != package.identity.get(package),
                TYPED_STRINGS | TYPED_HEAP => {
                    Some(self.fingerprint) != package.identity.typed(package, Some(self.features))
                }
                _ => true,
            }
        {
            return Err("native code does not match the verified package".into());
        }
        for (id, function) in package.functions.iter().enumerate() {
            let Some(kernel) = self.scalar_kernels.get(id) else {
                continue;
            };
            let count = kernel.instructions as usize;
            let version = kernel.version & !SCALAR_ASYNC;
            if !matches!(version, SCALAR_KERNEL_VERSION | SCALAR_COUNTED_KERNEL_VERSION)
                || (kernel.version & SCALAR_ASYNC != 0) != function.is_async
                || (function.is_async && (self.features & FEATURE_TYPED == 0
                    || function.code.iter().any(|ins| matches!(ins.opcode, 42 | 62 | 63))))
                || (version == SCALAR_COUNTED_KERNEL_VERSION
                    && (self.features & FEATURE_TYPED == 0 || count < 2))
                || kernel.parameters.len() != function.arity
                || kernel
                    .parameters
                    .iter()
                    .any(|kind| !(1..=12).contains(kind))
                || !(1..=12).contains(&kernel.result)
                || count == 0
                || count > MAX_SCALAR_KERNEL_INSTRUCTIONS
                || kernel.return_pc as usize >= function.instruction_count
                || kernel.return_pc as usize >= count
                // Fixed images carry no instructions; their builder checked RETURN.
                || (function.fixed.is_none()
                    && function.code[kernel.return_pc as usize].opcode != 16)
                || kernel.depth == 0
                || kernel.depth as usize > MAX_SCALAR_KERNEL_DEPTH
                || (kernel.depth == 1 && count != kernel.return_pc as usize + 1)
                || (kernel.depth > 1 && count <= kernel.return_pc as usize + 1)
                || function.is_generator
                || (function.captures != 0 && self.features & FEATURE_TYPED == 0)
                || function.receives_this
                || function.rest_index.is_some()
                || function.handler_count() != 0
            {
                return Err("invalid native scalar kernel metadata".into());
            }
        }
        if self.closures.index.len() > package.functions.len() {
            return Err("invalid native closure metadata".into());
        }
        for (id, function) in package.functions.iter().enumerate() {
            let Some(entry) = self.closures.get(id) else { continue };
            if entry.registers as usize != function.registers
                || entry.arity as usize != function.arity
                || entry.captures as usize != function.captures
                || entry.receives_this() != function.receives_this
                || function.is_async
                || function.is_generator
                || function.rest_index.is_some()
            {
                return Err("invalid native closure metadata".into());
            }
        }
        // This validates the trusted descriptor envelope, not arbitrary helper
        // bytecode on the MCU. The unsafe constructor requires the full proof
        // from the exact immutable package on the build host.
        let mut previous = None;
        for &(id, kernel) in self.property_kernels {
            if previous.is_some_and(|previous| id <= previous) {
                return Err("invalid native property kernel metadata".into());
            }
            previous = Some(id);
            let function = package
                .functions
                .get(id as usize)
                .ok_or("invalid native property kernel metadata")?;
            let (arity, registers, instructions, operation_pc, return_pc, total) =
                match kernel.operation {
                    1 => (2, 12, 10, 8, 9, 13),
                    2 => (3, 15, 11, 9, 10, 15),
                    _ => return Err("invalid native property kernel metadata".into()),
                };
            if kernel.version != 1
                || kernel.key_copies != 3
                || kernel.instructions != instructions
                || kernel.operation_pc != operation_pc
                || kernel.return_pc != return_pc
                || function.arity != arity
                || function.registers != registers
                || function.instruction_count != total
                || function.is_async
                || function.is_generator
                || function.captures != 0
                || function.receives_this
                || function.rest_index.is_some()
                || function.handler_count() != 0
            {
                return Err("invalid native property kernel metadata".into());
            }
        }
        Ok(())
    }
}

impl Package {
    /// Match the fixed-image Cargo feature selection before any AOT pruning.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_requires_bigint(&self) -> bool {
        self.constants().iter().any(|value| matches!(value, super::Value::BigInt(_)))
            || self.functions.iter().flat_map(|f| &f.code)
                .any(|op| op.opcode == 55 && (134..=138).contains(&op.b))
    }

    /// Derived from the package version, never inferred from the instructions.
    pub fn aot_machine_numbers(&self) -> bool {
        crate::machine_numbers(&self.functions)
    }

    /// Only the checked loader can supply the ABI v10 identity to the emitter.
    /// The fixed loader accepts a host-derived identity and cannot issue one.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_typed_fingerprint(&self) -> Option<u64> {
        match self.identity {
            Identity::Checked(_, true) => self.identity.typed(self, None),
            _ => None,
        }
    }

    /// Compiler-only proof. A synchronous CALL uses a direct LLVM symbol
    /// even on fallback. An ordinary call table slot must still be retained
    /// if the same target can escape, resume or be invoked by the host.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_direct_only(&self) -> Vec<bool> {
        let mut direct = vec![false; self.functions.len()];
        if !matches!(self.identity, Identity::Checked(_, true)) {
            return direct;
        }
        for op in self.functions.iter().flat_map(|f| &f.code) {
            if op.opcode == 33 { direct[op.b] = true; }
        }
        for id in super::external_entries(self.startup, &self.events, &self.bindings,
            self.on_data.as_deref(), self.hardware.as_ref())
        {
            direct[id] = false;
        }
        // A closure can be called far from its construction (e.g. timer,
        // worker or SDK callback). Exclusions always win over direct calls.
        for op in self.functions.iter().flat_map(|f| &f.code) {
            if matches!(op.opcode, 36 | 41 | 61) { direct[op.b] = false; }
        }
        direct
    }

    /// Upper bound on the depth at entry to each verified body. A callback
    /// or resumed generator can have an arbitrary parent stack. An async body
    /// starts one level below its caller. After a wait the scheduler continues
    /// it at depth 1, or at 2 while it holds the turn of its caller, so a
    /// resumption is never deeper than the call.
    /// Relaxing the direct edges to saturation marks recursive components
    /// and all of their descendants without recursively walking the graph.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_depth_bounds(&self) -> Vec<usize> {
        use super::MAX_CALL_DEPTH;
        let mut bounds = vec![1; self.functions.len()];
        if !matches!(self.identity, Identity::Checked(_, true)) {
            bounds.fill(MAX_CALL_DEPTH);
            return bounds;
        }
        let mut edges = vec![Vec::new(); self.functions.len()];
        for (i, function) in self.functions.iter().enumerate() {
            for op in &function.code {
                match op.opcode {
                    33 | 41 => edges[i].push(op.b),
                    36 | 61 => bounds[op.b] = MAX_CALL_DEPTH,
                    _ => {}
                }
            }
        }
        propagate_depths(&edges, &mut bounds);
        bounds
    }

    /// For a fixed, uncounted owner only. No asynchronous producer may
    /// change the retained quota, cancel a call or expire a watchdog between
    /// two calls of a pure scalar callback from the same native entry.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_plain_callback_arity(&self, id: usize) -> Option<usize> {
        use crate::native::{Import, Invoke, Type};
        if !matches!(self.identity, Identity::Checked(_, true))
            || self.native_imports.iter().any(|import| {
                #[cfg(feature = "threading")]
                if matches!(import, Import::Thread(_)) { return true; }
                import.is_asynchronous() || matches!(import, Import::WatchdogStart)
            })
        {
            return None;
        }
        let Import::External(binding) = self.native_imports.get(id)? else { return None };
        (matches!(binding.invoke, Invoke::V2(_))
            && binding.parameters.last() == Some(&Type::CallbackI32I32))
            .then_some(binding.parameters.len())
    }

    /// Host-only binding selection. Generated Rust resolves these descriptors
    /// again at compile time against the linked registry, never the host stubs.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_exact_imports(&self) -> impl Iterator<Item = (usize, &'static crate::native::Binding)> + '_ {
        self.native_imports.iter().enumerate().filter_map(|(id, import)| match import {
            crate::native::Import::External(binding)
                // Callback arguments enter the application and cannot use the
                // scalar ABI adapter, which borrows the caller's registers.
                if matches!(binding.invoke, crate::native::Invoke::V2(_))
                    && !binding.parameters.last().is_some_and(|p| p.is_callback()) => Some((id, *binding)),
            _ => None,
        })
    }

    /// Resolve the SDK clock by its verified native binding. User functions
    /// with similar source names have no effect on this choice.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_clock_import(&self) -> Option<usize> {
        self.native_imports.iter().position(|import| {
            matches!(import, super::native::Import::ClockMicroseconds)
        })
    }

    /// Host-only proof that this function has a verified representation table.
    /// Individual registers can still be opaque.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_has_verified_tags(&self, function: usize) -> bool {
        self.functions.get(function).is_some_and(|f| f.register_reps.is_some())
    }

    /// Only exact host-verified scalar facts can discharge a tag check.
    /// An opaque register may hold a scalar at runtime, so never report tag 0.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_register_tag(&self, function: usize, register: usize) -> Option<u8> {
        let rep = *self.functions.get(function)?.register_reps.as_deref()?.get(register)?;
        (!rep.managed()).then(|| rep.id())
    }

    /// Verified sink positions are separate from the ordinary AOT argument
    /// window. The latter may use its high bits for independent loan proofs.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_discard_calls(&self, function: usize) -> Vec<usize> {
        self.functions[function].code.iter().enumerate()
            .filter_map(|(pc, op)| op.discards_result().then_some(pc)).collect()
    }

    /// The construction descriptor identifies a candidate slot, not a
    /// guarantee that aliases have preserved the current physical layout.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_record_layout(&self, function: usize, register: usize) -> Option<usize> {
        let rep = *self.functions.get(function)?.register_reps.as_deref()?.get(register)?;
        let super::typed::Rep::Record(index) = rep else { return None };
        Some(usize::from(index))
    }

    /// Return true for an always-present register and false for an always-nullish
    /// one. Only the host's independently verified representation is usable here.
    /// Legacy packages, opaque registers and stripped images have no such proof.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_register_presence(&self, function: usize, register: usize) -> Option<bool> {
        use super::typed::Rep;
        match self.functions.get(function)?.register_reps.as_ref()?.get(register)? {
            Rep::Dyn => None,
            Rep::Null | Rep::Undefined => Some(false),
            Rep::Number | Rep::Bool | Rep::String | Rep::Primitive(_) | Rep::Record(_) => Some(true),
        }
    }

    /// Export verified code for an AOT backend without exposing mutable runtime
    /// internals or reading image pixels. All supported package versions use the
    /// same executable IR. A fixed-execution image carries no bytecode: its IR has
    /// empty `code` (and cannot be lowered) but keeps every other field.
    pub fn aot_ir(&self) -> Program {
        Program {
            abi_version: ABI_VERSION,
            fingerprint: self.identity.get(self),
            constants: self
                .constants()
                .iter()
                .map(|constant| match constant {
                    super::Value::Undefined => Constant::Undefined,
                    super::Value::Null => Constant::Null,
                    super::Value::Number(value) => Constant::Number(*value),
                    super::Value::Primitive(k, bits) => Constant::Primitive {
                        kind: *k,
                        bits: bits.0,
                    },
                    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                    super::Value::BigInt(value) => Constant::BigInt(value.display()),
                    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                    super::Value::JsonSchema(value) => Constant::JsonSchema(value.bytes().to_vec()),
                    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                    super::Value::LinkedSchema(_, plan) => Constant::JsonSchema(plan.wire.to_vec()),
                    #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
                    super::Value::RegExpProgram(value) => Constant::RegExp(value.encode()),
                    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                    super::Value::RecordLayout(value) => Constant::RecordLayout(
                        value
                            .fields()
                            .iter()
                            .map(|field| (field.key.to_string(), field.kind))
                            .collect(),
                        value.class_id,
                    ),
                    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                    super::Value::Symbol(id) => Constant::Symbol(*id),
                    super::Value::Bool(value) => Constant::Bool(*value),
                    super::Value::String(value) => Constant::String(value.to_string()),
                    _ => unreachable!("verified package literals are scalar values"),
                })
                .collect(),
            functions: self
                .functions
                .iter()
                .map(|function| Function {
                    arity: function.arity,
                    captures: function.captures,
                    is_async: function.is_async,
                    is_generator: function.is_generator,
                    receives_this: function.receives_this,
                    rest_index: function.rest_index,
                    name: function.name.to_string(),
                    registers: function.registers,
                    code: function
                        .code
                        .iter()
                        .map(|instruction| Instruction {
                            opcode: instruction.opcode,
                            a: instruction.a,
                            b: instruction.b,
                            c: instruction.window_operand(),
                        })
                        .collect(),
                    handlers: (0..function.handler_count())
                        .map(|id| {
                            let handler = function.handler(id);
                            Handler {
                                start: handler.start,
                                end: handler.end,
                                catch_pc: handler.catch_pc,
                                register: handler.register,
                            }
                        })
                        .collect(),
                    handler_at: (0..function.instruction_count)
                        .map(|pc| function.handler_index(pc))
                        .collect(),
                })
                .collect(),
        }
    }
}

// Stable, architecture-independent identity of executable metadata and literal
// values. This is an accidental-mismatch guard, not a cryptographic signature.
pub(crate) fn fingerprint(package: &Package, features: u32) -> u64 {
    struct Identity(u64, bool);
    impl Identity {
        fn bytes(&mut self, bytes: &[u8]) {
            for byte in bytes {
                self.0 ^= u64::from(*byte);
                self.0 = self.0.wrapping_mul(0x100000001b3);
            }
        }
        fn number(&mut self, value: usize) {
            self.bytes(&(value as u64).to_le_bytes());
        }
        fn text(&mut self, value: &str) {
            self.number(value.len());
            self.bytes(value.as_bytes());
        }
        fn value(&mut self, value: &super::Value) {
            match value {
                super::Value::Null => self.number(0),
                super::Value::Undefined => self.number(4),
                super::Value::Number(number) => {
                    self.number(1);
                    self.bytes(&number.to_bits().to_le_bytes());
                }
                super::Value::Primitive(k, bits) => {
                    self.number(5);
                    self.number(*k as usize);
                    self.bytes(&bits.0.to_le_bytes());
                }
                #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                super::Value::BigInt(value) => {
                    self.number(6);
                    self.text(&value.display());
                }
                #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                super::Value::LinkedSchema(_, plan) => {
                    self.number(10);
                    self.number(plan.wire.len());
                    self.bytes(plan.wire);
                }
                #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                super::Value::JsonSchema(value) => {
                    self.number(10);
                    self.number(value.bytes().len());
                    self.bytes(value.bytes());
                }
                #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
                super::Value::RegExpProgram(value) => {
                    self.number(7);
                    let encoded = value.encode();
                    self.number(encoded.len());
                    self.bytes(&encoded);
                }
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                super::Value::RecordLayout(value) => {
                    self.number(8);
                    // Both legacy and typed execution observe the class ID.
                    let branded = value.class_id != 0;
                    self.number(value.len() | if branded { 0x80 } else { 0 });
                    if branded { self.number(usize::from(value.class_id)); }
                    if self.1 { self.number(value.byte_len()); }
                    for field in value.fields() {
                        if self.1 { self.number(usize::from(field.offset)); }
                        self.number(field.kind as usize);
                        self.text(&field.key);
                    }
                }
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                super::Value::Symbol(id) => {
                    self.number(9);
                    self.number(*id as usize);
                }
                super::Value::Bool(value) => {
                    self.number(2);
                    self.number(usize::from(*value));
                }
                super::Value::String(text) => {
                    self.number(3);
                    self.text(text);
                }
                _ => unreachable!("verified package literals are scalar values"),
            }
        }
    }
    let mut hash = Identity(0xcbf29ce484222325, features & FEATURE_HEAP != 0);
    // Identical instruction bytes can have different result representations.
    if package.aot_machine_numbers() {
        hash.bytes(&crate::PACKAGE_MAGIC);
    }
    if features & FEATURE_TYPED != 0 {
        hash.number(TYPED_ABI_VERSION as usize);
        hash.number(features as usize);
        for layout in crate::kernel::layout::IDENTITIES {
            hash.bytes(&layout.to_le_bytes());
        }
    } else {
        // Preserve the v8 identity byte for byte, including rollback builds.
        hash.number(ABI_VERSION as usize);
    }
    hash.number(package.constants().len());
    for value in package.constants() {
        hash.value(value);
    }
    hash.number(package.states.len());
    for state in &package.states {
        hash.text(&state.name);
        hash.value(&state.initial);
    }
    hash.number(package.functions.len());
    for function in &package.functions {
        hash.text(&function.name);
        hash.number(function.arity);
        hash.number(function.captures);
        hash.number(usize::from(function.is_async));
        hash.number(usize::from(function.is_generator));
        hash.number(13);
        hash.number(usize::from(function.receives_this));
        hash.number(function.rest_index.unwrap_or(255));
        hash.number(function.registers);
        #[cfg(not(target_os = "espidf"))]
        if features & FEATURE_TYPED != 0 {
            let reps = function.register_reps.as_deref().expect("verified register table");
            hash.number(reps.len());
            for rep in reps {
                hash.number(rep.wire_id());
            }
        }
        hash.number(function.code.len());
        for instruction in &function.code {
            hash.number(instruction.opcode as usize);
            hash.number(instruction.a);
            hash.number(instruction.b);
            hash.number(instruction.c);
        }
        hash.number(function.handlers.len());
        for handler in &function.handlers {
            hash.number(handler.start);
            hash.number(handler.end);
            hash.number(handler.catch_pc);
            hash.number(handler.register);
        }
    }
    hash.number(package.native_imports.len());
    for import in package.native_imports.iter() {
        hash.text(import.name());
        hash.number(import.arity());
        hash.text(&import.signature_identity());
    }
    if let Some(callables) = &package.callables {
        hash.number(callables.len());
        for callable in callables {
            hash.number(callable.map_or(0, |arity| arity + 1));
        }
    } else {
        hash.number(0);
    }
    if let Some(hardware) = &package.hardware {
        if !hardware.peripherals.is_empty() || !hardware.interrupts.is_empty() {
            let mut metadata = String::new();
            hardware.json(&mut metadata, package.on_data.as_deref());
            hash.text(&metadata);
        }
    }
    hash.0
}

// All entry points below have one safety contract: ctx is the live, exclusive
// invocation pointer supplied to a trusted NativeFunction; indices and ordering
// come from that function's validated IR. Helpers never retain ctx. They return
// explicit status values and never use language unwinding for application throws.
// Keep only the raw context, never a reference into a register slot.
// The debug guard checks both sides of each export, including early exits.
struct Access<'a>(*mut Machine<'a>);

impl<'a> std::ops::Deref for Access<'a> {
    type Target = Machine<'a>;
    #[inline(always)]
    fn deref(&self) -> &Self::Target {
        // SAFETY: machine() requires an exclusive, live invocation.
        unsafe { &*self.0 }
    }
}

impl std::ops::DerefMut for Access<'_> {
    #[inline(always)]
    fn deref_mut(&mut self) -> &mut Self::Target {
        // SAFETY: the lease is exclusive and cannot escape the export.
        unsafe { &mut *self.0 }
    }
}

#[cfg(any(test, debug_assertions))]
impl Drop for Access<'_> {
    fn drop(&mut self) {
        self.assert_invocation();
    }
}

#[inline(always)]
unsafe fn machine<'a>(ctx: *mut Context) -> Access<'a> {
    let current = Access(ctx.cast());
    #[cfg(any(test, debug_assertions))]
    current.assert_invocation();
    current
}

/// Check a frame charge increase before native code replaces a string.
/// Returns available bytes after the write or the negated trap status.
/// # Safety
/// The verified caller supplies the next total charge for this frame,
/// retaining the old value until the growth succeeds. Do not keep unused
/// headroom across a checkpoint or any storage-changing operation.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_strings_grow(ctx: *mut Context, next: usize) -> i64 {
    let mut current = machine(ctx);
    match current.grow_register_strings(next) {
        Ok(room) => room as i64,
        Err(error) => -i64::from(current.scalar_trap(error)),
    }
}

/// Resolve one existing writable scalar on the first executed loop store.
/// The caller writes the native bits, without reading the Rust Value layout.
/// A null result already raised a fatal typed trap at the original store.
///
/// # Safety
/// In addition to the native invocation contract, the owner must keep the
/// receiver register live and unchanged. No other heap access, invocation,
/// suspension or re-entry is allowed until the last use of this address.
/// The loop may only execute local scalar operations, scalar writeback and
/// non-reentrant control checkpoints. No reference may escape the region.
/// Store exactly the native width encoded by the high half of `operand`:
/// 1/2/4/8 bytes for a primitive, 8 for Number, 1 (zero or one) for Bool.
/// The address is aligned to at least min(width, 4) bytes.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_scalar_field_slot(
    ctx: *mut Context,
    receiver: u32,
    operand: u32,
) -> *mut u8 {
    let mut current = machine(ctx);
    match current.scalar_field_slot(receiver as usize, operand as usize) {
        Some(slot) => slot,
        None => {
            current.scalar_trap(super::typed::panic::typed_violation());
            std::ptr::null_mut()
        }
    }
}

/// Try to borrow a scalar for one immediate native load. A null result
/// leaves the machine untouched. FIELD_GET can also read data that has
/// no writable lease, including a read-only dictionary property.
///
/// # Safety
/// The receiver remains rooted. Read only the exact width and alignment
/// described by uvm_aot_scalar_field_slot, before any other ABI call.
/// Do not store through the returned address or let it escape.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_scalar_field(
    ctx: *mut Context,
    receiver: u32,
    operand: u32,
) -> *const u8 {
    machine(ctx).scalar_field_slot(receiver as usize, operand as usize)
        .map_or(std::ptr::null(), |slot| slot.cast_const())
}

/// Return the scalar words of a record, or null. This call has no effect.
/// `layout` names a record layout constant in its low 16 bits. The next
/// eight bits count its leading fields the caller may access. A record with
/// this very layout matches, and so does one with the same leading fields.
/// Only `RECORD_VIEW_OPEN` also admits an ordinary object, whose fields must
/// still be in their packed body. `RECORD_VIEW_ROOTS` sets bit 0 of an address
/// that is not null, unless the record has every field of the constant in its
/// place, with the same number of scalar words.
///
/// # Safety
/// Access only the scalar fields among those, at the offsets and widths of
/// the constant's layout, with at most four byte alignment. The address lasts
/// while the receiver register keeps this record: until it is assigned,
/// released, moved out or passed to an operation that can consume it, or
/// until the invocation suspends or returns. With `RECORD_VIEW_OPEN` it also
/// ends at every operation that can add, remove or redefine a property of any
/// object, which includes each call of application code.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_record_view(
    ctx: *mut Context, receiver: u32, layout: u32,
) -> *mut u8 {
    machine(ctx).record_view(receiver as usize, layout).unwrap_or(std::ptr::null_mut())
}

/// Return the elements of a list that stores values, or null and zero for
/// any other representation. Each one has the layout of a register slot.
///
/// # Safety
/// The output must point to an aligned u32. Generated code may only read the
/// elements, and only until any operation that can store, remove or move an
/// element of any list, and while the receiver register keeps this list. An
/// element with a public scalar tag or one of the object tags of the layout
/// can stand for its own copy in a register until then.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_value_window(ctx: *mut Context, receiver: u32, length: *mut u32) -> *const u8 {
    let (slots, count) = machine(ctx).value_window(receiver as usize).unwrap_or((std::ptr::null(), 0));
    length.write(count);
    slots
}

/// What `uvm_aot_record_view` returns for the record in an element of a value
/// window. This call has no effect.
///
/// # Safety
/// `element` must name an element of an open window. The rules of
/// `uvm_aot_record_view` apply, with that element as the owner.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_slot_view(ctx: *mut Context, element: *const u8, want: u32) -> *mut u8 {
    machine(ctx).slot_view(&*element.cast::<Option<super::Value>>(), want).unwrap_or(std::ptr::null_mut())
}

/// Open what `want` asks for in an element of a value window, as
/// `uvm_aot_seq_get_open` does for the element that it stores.
///
/// # Safety
/// The rules of `uvm_aot_seq_get_open` apply. Something must keep the element
/// alive for as long as generated code uses the contents of `out`.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_slot_open(ctx: *mut Context, element: *const u8, want: u32, out: *mut OpenElement) {
    out.write(machine(ctx).slot_open(&*element.cast::<Option<super::Value>>(), want));
}

/// The class ID of an element of a value window, or zero for a value without
/// one. `uvm_aot_class_id` then reports the trap.
///
/// # Safety
/// `element` must be a slot of a window that no operation has closed.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_slot_class(element: *const u8) -> u32 {
    (*element.cast::<Option<super::Value>>()).as_ref().and_then(|value| super::values::class_id(value).ok()).unwrap_or(0)
}

/// Give a register its own reference to an element of a value window. The old
/// value of the register is dropped. This cannot fail, because text has no
/// place in a borrowed element.
///
/// # Safety
/// `element` must name an element of an open window with a tag that generated
/// code can borrow.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_hold(ctx: *mut Context, destination: u32, element: *const u8) {
    machine(ctx).hold(destination as usize, &*element.cast::<Option<super::Value>>());
}

/// Return dense, writable number slots or a null, empty window for all
/// other representations. This operation does not allocate or advance the PC.
/// # Safety
/// The output must point to an aligned u32. Generated code may access
/// only existing elements before any resize, receiver change, aliasing
/// operation, re-entry or suspension. No heap references are stored here.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_number_window(
    _ctx: *mut Context,
    _receiver: u32,
    length: *mut u32,
) -> *mut f64 {
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    if let Some((address, size)) = machine(_ctx).number_window(_receiver as usize) {
        length.write(size);
        return address;
    }
    length.write(0);
    std::ptr::null_mut()
}

/// Return read-only little-endian element storage, or null and zero.
/// # Safety
/// The same ownership and output rules as `uvm_aot_lane_list_window`
/// apply. The length counts elements. The base may be byte-aligned.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_machine_view_window(
    ctx: *mut Context, receiver: u32, kind: u32, length: *mut u32,
) -> *const u8 {
    let (bytes, count) = machine(ctx).machine_view_window(receiver as usize, kind)
        .unwrap_or((std::ptr::null(), 0));
    length.write(count);
    bytes
}

/// Return a primitive list window, or null and zero on a mismatch.
/// # Safety
/// The context must be live and length must point to an aligned output.
/// Access only in-bounds cells of the verified lane width while the
/// owner remains pinned. f32 lanes use native-order u32 bit patterns.
/// No alias writes, resizing, re-entry or suspension are allowed.
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_lane_list_window(
    ctx: *mut Context, receiver: u32, kind: u32, length: *mut u32,
) -> *const u8 {
    let (words, count) = machine(ctx).machine_list_window(receiver as usize, kind)
        .unwrap_or((std::ptr::null(), 0));
    length.write(count);
    words
}

/// What `uvm_aot_seq_get_open` or `uvm_aot_field_get_open` found in the value
/// that it stored.
#[repr(C)]
pub struct OpenElement {
    /// The body of a record, or the elements of a list or view. Null without a match.
    pub address: *mut u8,
    /// The number of elements. Zero without a match and for a record.
    pub length: u32,
}
impl OpenElement {
    pub(crate) const NONE: Self = Self { address: std::ptr::null_mut(), length: 0 };
}
/// Asks for a list of the lane kind in the low byte instead of a layout.
pub const OPEN_LANES: u32 = 1 << 31;
/// Asks for a byte view instead: a window as `uvm_aot_machine_view_window`
/// gives for the element kind in the low byte, or with `OPEN_WRITE` one as
/// `uvm_aot_numeric_window` gives for the view kind there.
pub const OPEN_VIEW: u32 = 1 << 30;
pub const OPEN_WRITE: u32 = 1 << 8;
/// Marks a destination whose index is a u32 and not an i32.
pub const OPEN_UNSIGNED: u32 = 1 << 31;
/// Marks a destination of SEQ_AT, which counts a negative index from the end
/// and gives undefined where the list has no element.
pub const OPEN_OPTIONAL: u32 = 1 << 30;

#[inline(always)]
pub(crate) fn open_index(destination: u32, index: u32) -> i64 {
    if destination & OPEN_UNSIGNED != 0 { i64::from(index) } else { i64::from(index as i32) }
}

/// SEQ_GET or SEQ_AT with a native index. After OK the destination register holds the
/// element, and `out` a view of it as `uvm_aot_record_view` gives for the
/// layout in `want` (with or without `RECORD_VIEW_OPEN`), or a window as `uvm_aot_lane_list_window` or
/// `uvm_aot_number_window` gives. `want` zero asks for neither.
/// # Safety
/// `out` must be aligned and writable. The rules of those windows apply to
/// its contents, with the destination register as the owner.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_seq_get_open(
    ctx: *mut Context, destination: u32, receiver: u32, index: u32, want: u32, out: *mut OpenElement,
) -> i32 {
    machine(ctx).open_element(destination, receiver as usize, index, want, &mut *out)
}

/// FIELD_GET of a reference, which also opens what `want` asks for in it as
/// `uvm_aot_seq_get_open` does.
/// # Safety
/// The rules of `uvm_aot_seq_get_open` apply.
#[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_field_get_open(
    ctx: *mut Context, destination: u32, receiver: u32, operand: u32, want: u32, out: *mut OpenElement,
) -> i32 {
    machine(ctx).open_field(destination as usize, receiver as usize, operand as usize, want, &mut *out)
}

/// Construct a primitive list without the general argument window.
/// # Safety
/// The operands must describe a verified VALUE_OP 219. A nonzero length
/// register immediately follows the exemplar register.
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_primitive_list_new(
    ctx: *mut Context, destination: u32, source: u32, length: u32,
) -> i32 {
    machine(ctx).primitive_list_new(destination as usize, source as usize, length as usize)
}

/// SEQ_OP push of a native value whose result is never read. `bits` has the
/// element kind `kind`, where 10 is a Number.
/// # Safety
/// The verified operation must push a value of this kind.
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_seq_push_bits(ctx: *mut Context, receiver: u32, kind: u32, bits: u64) -> i32 {
    machine(ctx).push_bits(receiver as usize, kind, bits)
}

/// A list literal of machine constants, emitted once per literal.
#[repr(C)]
pub struct ListTable {
    /// Aligned native-order lanes of the element kind.
    pub words: *const u8,
    /// PCs of the POLL instructions inside the literal, ascending.
    pub polls: *const u32,
    pub length: u32,
    pub poll_count: u32,
    /// PC of the list constructor. Its constants and pushes follow in order.
    pub pc: u32,
    pub kind: u32,
}

/// Execute a complete list literal. The list borrows its elements from the
/// table unless a storage limit is near. The caller charges the instructions
/// after OK. A failure has charged those that ran and holds the exact PC.
/// # Safety
/// `ctx` must be live and `table` must describe the literal at its PC for the
/// life of the program. The verified program must have no instruction that
/// can change the list. `value` and `length` must be registers without
/// storage that are dead after the literal.
#[cfg(any(not(target_os = "espidf"), feature = "flash-lists"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_list_table(
    ctx: *mut Context, table: *const ListTable, list: u32, value: u32, length: u32,
) -> i32 {
    machine(ctx).list_table(&*table, list as usize, value as usize, length as usize)
}

/// Recheck external storage before forwarding a proven neutral list pair.
/// # Safety
/// `ctx` must be an active compiled invocation. Generated code establishes
/// available capacity and unchanged receiver identity in the same loop.
/// Zero poll requires an earlier successful probe with no intervening
/// owner effects. Every checkpoint expires its external headroom.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_list_pair_room2(_ctx: *mut Context, _poll: u32) -> i32 {
    #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
    { i32::from(machine(_ctx).list_pair_room(_poll != 0)) }
    #[cfg(all(target_os = "espidf", not(feature = "number-lists")))]
    { 0 }
}

/// Return a read-only window after the first successful checked byte read.
/// Other representations decline without changing the frame or trap position.
/// # Safety
/// The owner must keep the receiver register live and unchanged through the
/// last load. No mutation of the backing (including via aliases), suspension,
/// other heap effects, calls or re-entry in that interval. Non-reentrant
/// checkpoints and scalar arithmetic are allowed. The output pointer must
/// address one aligned, writable u32 and only indices below it may be loaded.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_byte_window(
    ctx: *mut Context,
    receiver: u32,
    length: *mut u32,
) -> *const u8 {
    let (ptr, size) = machine(ctx).byte_window(receiver as usize)
        .unwrap_or((std::ptr::null(), 0));
    length.write(size);
    ptr
}

/// Borrow an exact-width PackedArray after its checked read and tag check.
/// # Safety
/// The same lifetime, aliasing and output requirements as uvm_aot_byte_window
/// apply. Length counts elements. Use unaligned native-endian loads of the
/// requested primitive type and keep every index strictly below length.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_packed_window(
    ctx: *mut Context,
    receiver: u32,
    kind: u32,
    length: *mut u32,
) -> *const u8 {
    let (ptr, count) = machine(ctx).packed_window(receiver as usize, kind)
        .unwrap_or((std::ptr::null(), 0));
    length.write(count);
    ptr
}

/// One kind byte per transform channel. Primitive tags 1..=10 retain
/// their exact packed representation. Set this bit for a numeric view
/// and store the view kind in the low bits, including clamped writes.
pub const TRANSFORM_NUMERIC: u8 = 0x80;
/// UVM40 reads identify the exact machine element, regardless of whether
/// it comes from a PackedArray or a typed array. Never authorize a write
/// from this flag, since ordinary and clamped u8 reads are indistinguishable.
pub const TRANSFORM_MACHINE: u8 = 0x40;
/// A read-only byte channel accepts Uint8, Uint8Clamped and Buffer.
pub const TRANSFORM_BYTE: u8 = 0xff;

#[repr(C)]
pub struct PackedWindows {
    input: *mut u8,
    output: *mut u8,
    input_len: u32,
    output_len: u32,
}

/// Acquire an ordered pair of possibly overlapping packed or numeric views.
/// # Safety
/// Both receivers stay rooted and unchanged. Access elements in program
/// order, unaligned and within each respective length. No other backing
/// access, heap effect, suspension or reentry may intervene. Both windows
/// expire before any checked operation. Pure arithmetic and non-reentrant
/// checkpoints may run between direct accesses. The output must point to writable
/// aligned PackedWindows storage disjoint from the context and the views.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_packed_windows(
    ctx: *mut Context, src: u32, dst: u32, kinds: u32, windows: *mut PackedWindows,
) {
    let (input, output, input_len, output_len) = machine(ctx)
        .packed_windows(src as usize, dst as usize, kinds)
        .unwrap_or((std::ptr::null_mut(), std::ptr::null_mut(), 0, 0));
    windows.write(PackedWindows { input, output, input_len, output_len });
}

#[repr(C)]
pub struct PackedMix {
    addresses: [*mut u8; 3],
    lengths: [u32; 3],
}

/// Acquire all three windows or decline the whole transform. Kind bytes,
/// addresses and element counts are in left, right, destination order.
/// # Safety
/// Same lifetime and program-order contract as `uvm_aot_packed_windows`
/// for all three views. The output must point to aligned writable PackedMix
/// storage disjoint from the context and the views.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_packed_mix(
    ctx: *mut Context, left: u32, right: u32, dst: u32, kinds: u32, windows: *mut PackedMix,
) {
    let (addresses, lengths) = machine(ctx)
        .packed_mix(left as usize, right as usize, dst as usize, kinds)
        .unwrap_or(([std::ptr::null_mut(); 3], [0; 3]));
    windows.write(PackedMix { addresses, lengths });
}

/// Exact typed-view lease. A mismatch returns a null pointer and length zero.
/// # Safety
/// The caller must keep the owner rooted and unchanged, with exclusive access
/// until the next checked access or region exit. No calls, heap effects,
/// suspension or reentry may intervene except non-reentrant checkpoints.
/// Only native-endian unaligned accesses of the given kind at in-range
/// element indices are permitted. Length must point to a writable u32.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_numeric_window(
    ctx: *mut Context, receiver: u32, kind: u32, length: *mut u32,
) -> *mut u8 {
    let (ptr, count) = machine(ctx).numeric_window(receiver as usize, kind)
        .unwrap_or((std::ptr::null_mut(), 0));
    length.write(count);
    ptr
}

/// Acquire a writable numeric Buffer/DataView window after a checked write.
/// # Safety
/// Keep the receiver register rooted and immutable. No other access to the
/// backing, suspension, re-entry or heap effects except the next checked
/// store, which expires this lease before re-borrowing. Pure arithmetic and
/// non-reentrant checkpoints may run between direct stores. Write only
/// within the returned byte count. The length pointer must accept one u32.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_byte_store_window(
    ctx: *mut Context,
    receiver: u32,
    length: *mut u32,
) -> *mut u8 {
    let (ptr, size) = machine(ctx).byte_store_window(receiver as usize)
        .unwrap_or((std::ptr::null_mut(), 0));
    length.write(size);
    ptr
}

/// Charge one original instruction and record its diagnostic position.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_tick(ctx: *mut Context, function: u32, pc: u32) -> i32 {
    machine(ctx).tick(function as usize, pc as usize)
}

/// Release a compiler-proven set of dead owning slots.
/// # Safety
/// The caller must pass a live native frame and its verified register mask.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_release(ctx: *mut Context, first: u32, mask: u32) {
    machine(ctx).release_slots(first as usize, mask);
}

/// Enter an unlimited-budget native frame at `pc` (0, or a verified
/// continuation): a zero-instruction checkpoint that records the position and
/// observes thread failure and cancellation. Returns the invocation's
/// `Position` record, or null after a trap. The record stays valid, and
/// owned by this invocation, until the native function returns.
/// # Safety
/// See the module's native execution contract. Generated code may only store
/// verified PCs of its own function in the returned record's `pc` field (and
/// its own function ID in `function`, which already holds it).
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_enter(ctx: *mut Context, function: u32, pc: u32) -> *mut Position {
    if machine(ctx).checkpoint(function as usize, pc as usize, 0) != OK {
        return std::ptr::null_mut();
    }
    #[cfg(feature = "profiling")]
    machine(ctx).profile_resume_entry(function as usize, pc as usize);
    Machine::position(ctx.cast::<Machine<'_>>())
}

/// Preserve the collection point of a directly lowered string operation.
/// # Safety
/// The caller holds the active native invocation and has published its roots.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_collect_if_due(ctx: *mut Context) {
    machine(ctx).gc_operand(0);
}

/// Add deferred instruction charges without observing control or failing.
/// Generated code calls this on every non-OK exit and before a strict
/// continuation, so totals match per-instruction ticks at every observation.
/// # Safety
/// See the module's native execution contract. Each completed instruction is
/// charged exactly once, through one of checkpoint, return_counted or account.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_account(ctx: *mut Context, executed: u32) {
    machine(ctx).account(executed)
}

/// Enter a fresh or resumed fixed frame and deliver selected scalars in register
/// order. Tag zero denotes an absent or non-scalar argument. The native body
/// tests each tag at its own original check, preserving first-failure order.
/// # Safety
/// Same invocation contract as uvm_aot_enter. Both output arrays must have
/// mask.count_ones() aligned elements and be disjoint from each other and ctx.
/// They are valid for reading only if the returned position is non-null.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_enter_scalars(
    ctx: *mut Context,
    function: u32,
    mut mask: u32,
    bits: *mut u64,
    tags: *mut u8,
) -> *mut Position {
    let mut frame = machine(ctx);
    let pc = frame.resume_pc();
    if frame.checkpoint(function as usize, pc, 0) != OK {
        return std::ptr::null_mut();
    }
    let mut slot = 0;
    while mask != 0 {
        let (tag, value) = frame.input_scalar(mask.trailing_zeros() as usize);
        tags.add(slot).write(tag);
        bits.add(slot).write(value);
        mask &= mask - 1;
        slot += 1;
    }
    #[cfg(feature = "profiling")]
    frame.profile_resume_entry(function as usize, pc);
    Machine::position(ctx.cast())
}

/// Enter a fixed frame with an ordered register list instead of a 32-bit mask.
/// Slot i receives the bits and tag for registers[i]. Uninitialized, missing
/// and non-scalar inputs yield zero bits and tag zero.
/// # Safety
/// Same invocation contract as uvm_aot_enter. For counts from 1 through 256,
/// registers must contain count readable bytes and both output arrays must
/// have count aligned writable elements. All arrays and ctx must be disjoint.
/// A zero count needs no arrays. Read outputs only after a non-null return.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_enter_slots(
    ctx: *mut Context,
    function: u32,
    registers: *const u8,
    count: u32,
    bits: *mut u64,
    tags: *mut u8,
) -> *mut Position {
    let mut frame = machine(ctx);
    let pc = frame.resume_pc();
    if frame.checkpoint(function as usize, pc, 0) != OK {
        return std::ptr::null_mut();
    }
    if count > u32::from(u8::MAX) + 1 {
        frame.scalar_trap(super::typed::panic::SCALAR_ENTRY_LIMIT.into());
        return std::ptr::null_mut();
    }
    for slot in 0..count as usize {
        let (tag, value) = frame.input_scalar(usize::from(registers.add(slot).read()));
        tags.add(slot).write(tag);
        bits.add(slot).write(value);
    }
    #[cfg(feature = "profiling")]
    frame.profile_resume_entry(function as usize, pc);
    Machine::position(ctx.cast())
}

/// Charge a native frame's deferred instructions, including this RETURN, and
/// move the return register into the result slot (as `uvm_aot_return`).
/// # Safety
/// See the module's native execution contract. `executed` is at most
/// MAX_CHECKPOINT_INSTRUCTIONS and requires an unlimited budget.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_return_counted(
    ctx: *mut Context,
    register: u32,
    executed: u32,
) -> i32 {
    machine(ctx).return_counted(register as usize, executed)
}

/// Return the native bits of a checked scalar without a temporary owner.
///
/// # Safety
/// Same accounting contract as uvm_aot_return_counted. The generated
/// path must preserve all live roots until frame exit and pass canonical
/// zero-extended bits for the corresponding RawScalar kind, or
/// RETURN_UNDEFINED with zero bits.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_return_scalar_counted(
    ctx: *mut Context,
    kind: u32,
    bits: u64,
    executed: u32,
) -> i32 {
    machine(ctx).return_scalar_counted(kind, bits, executed)
}

/// Return 1 when this invocation permits bounded native checkpoints, otherwise 0.
/// Explicit instruction budgets must use the strict per-instruction path.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_fast_enabled(ctx: *mut Context) -> i32 {
    i32::from(machine(ctx).fast_enabled())
}

#[no_mangle]
pub unsafe extern "C" fn uvm_aot_call_depth(ctx: *mut Context) -> u32 {
    unsafe { machine(ctx).call_depth() }
}

#[no_mangle]
pub unsafe extern "C" fn uvm_aot_call_depth_trap(ctx: *mut Context, function: u32, pc: u32) -> i32 {
    unsafe { machine(ctx).call_depth_trap(function as usize, pc as usize) }
}

/// A native function without a frame cannot go on by itself. `deep` states
/// that its call at `pc` exceeds the depth limit. Otherwise it has seen a
/// request at its first instruction, which does not have to end it.
/// # Safety
/// `function` and `pc` must name an instruction of the package. See the
/// module's native execution contract.
#[no_mangle]
#[cold]
pub unsafe extern "C" fn uvm_aot_attend(ctx: *mut Context, function: u32, pc: u32, deep: u32) -> i32 {
    machine(ctx).attend(function as usize, pc as usize, deep != 0)
}

/// Account for completed pure instructions and poll control before `next_pc`.
/// This never charges a pending effect or feeds an application watchdog.
/// # Safety
/// The caller must account for each completed instruction exactly once, flush
/// live scalar locals before a managed operation observes them, and execute no
/// more than MAX_CHECKPOINT_INSTRUCTIONS between checks. See the module contract.
#[no_mangle]
#[cfg_attr(all(target_os = "espidf", feature = "async-hot-path"), link_section = ".uvm_async_hot.checkpoint")]
pub unsafe extern "C" fn uvm_aot_checkpoint(
    ctx: *mut Context,
    function: u32,
    next_pc: u32,
    executed: u32,
) -> i32 {
    machine(ctx).checkpoint(function as usize, next_pc as usize, executed)
}

/// Copy a numeric managed register to caller-owned native scalar storage.
/// # Safety
/// `out` must be writable, aligned storage for one f64 for the duration of this
/// call; it must not alias `ctx` or runtime-owned storage. See the module contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_get_number(
    ctx: *mut Context,
    register: u32,
    out: *mut f64,
) -> i32 {
    let mut machine = machine(ctx);
    match machine.get_number(register as usize) {
        Ok(value) => {
            out.write(value);
            OK
        }
        Err(error) => machine.scalar_trap(error),
    }
}

/// Nontrapping register presence query: 1=initialized, 0=absent or invalid.
/// Undefined and Null are initialized values. This distinguishes missing locals
/// from initialized values of the wrong scalar type when restoring async frames.
/// It changes neither runtime error state nor instruction accounting.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_register_initialized(ctx: *mut Context, register: u32) -> i32 {
    i32::from(machine(ctx).register_initialized(register as usize))
}

/// Nontrapping default-parameter guard: 1=the register holds `undefined`,
/// 0=any other value or absent. An omitted direct-call argument is absent, not
/// undefined; callers pad source-function calls with explicit undefined. It
/// changes neither runtime error state nor instruction accounting.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_is_undefined(ctx: *mut Context, register: u32) -> i32 {
    i32::from(machine(ctx).is_undefined(register as usize))
}

/// The function whose closure a register holds, or u32::MAX for any other
/// value. It changes no runtime state, so the caller can compare one answer
/// with several functions.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_closure_function(ctx: *mut Context, register: u32) -> u32 {
    machine(ctx).closure_function(register as usize).map_or(u32::MAX, |function| function as u32)
}

/// The function of the closure at an index of an ordinary list, or u32::MAX for
/// anything else. The list keeps the closure, and the register loses its value.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_list_function(ctx: *mut Context, register: u32, list: u32, index: i32) -> u32 {
    machine(ctx).list_function(register as usize, list as usize, index).map_or(u32::MAX, |function| function as u32)
}

/// CLOSURE_CAPTURE of the closure that `uvm_aot_list_function` has found.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_list_capture(ctx: *mut Context, destination: u32, list: u32, index: i32, capture: u32) -> i32 {
    machine(ctx).list_capture(destination as usize, list as usize, index, capture as usize)
}

/// Nontrapping scalar specialization guard: 1=number copied, 0=not a number.
/// A failed guard changes no runtime state and leaves `out` untouched. Guards
/// must precede all effects when failure selects a generic function entry.
/// # Safety
/// `out` has the same storage contract as uvm_aot_get_number.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_get_number(
    ctx: *mut Context,
    register: u32,
    out: *mut f64,
) -> i32 {
    match machine(ctx).try_number(register as usize) {
        Some(value) => {
            out.write(value);
            1
        }
        None => 0,
    }
}

/// Nontrapping scalar specialization guard: 1=Boolean copied, 0=not Boolean.
/// Output uses 0=false and 1=true. Mismatch leaves runtime and output unchanged.
/// # Safety
/// `out` must address writable aligned u32 caller storage, disjoint from ctx and
/// runtime-owned storage. Guards selecting a generic entry precede all effects.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_get_bool(
    ctx: *mut Context,
    register: u32,
    out: *mut u32,
) -> i32 {
    match machine(ctx).try_bool(register as usize) {
        Some(value) => {
            out.write(u32::from(value));
            1
        }
        None => 0,
    }
}

/// Read one exact microsecond or epoch-millisecond sample into a native local.
/// # Safety
/// The operation must be a verified zero-argument clock read. Only CLOCK_WALL
/// and CLOCK_POLL are defined. Omitting CLOCK_POLL requires compiler proof.
/// Output must be aligned, writable and independent of the live context.
/// Read it only on success. See the module's execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_clock_i64(ctx: *mut Context, flags: u32, out: *mut i64) -> i32 {
    if flags & CLOCK_WALL != 0 {
        return wall_clock_i64(ctx, flags, out);
    }
    read_clock::<false>(ctx, flags, out)
}

// Keep the calendar path out of the monotonic helper's cache lines.
#[inline(never)]
unsafe fn wall_clock_i64(ctx: *mut Context, flags: u32, out: *mut i64) -> i32 {
    read_clock::<true>(ctx, flags, out)
}

#[inline(always)]
unsafe fn read_clock<const WALL: bool>(ctx: *mut Context, flags: u32, out: *mut i64) -> i32 {
    let mut time = 0;
    let status = machine(ctx).read_clock_i64::<WALL>(flags & CLOCK_POLL != 0, &mut time);
    if status == OK {
        out.write(time);
    }
    status
}

/// Materialize a native numeric local in a managed register.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_set_number(ctx: *mut Context, register: u32, value: f64) -> i32 {
    machine(ctx).set_scalar(register as usize, super::Value::Number(value))
}

/// Read exact fixed-width bits without trapping or coercing a different kind.
/// # Safety
/// `out` must be writable aligned u64 storage, separate from the context.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_get_primitive(
    ctx: *mut Context,
    register: u32,
    kind: u32,
    out: *mut u64,
) -> i32 {
    if kind > 255 {
        return 0;
    }
    match machine(ctx).try_primitive(register as usize, kind as u8) {
        Some(bits) => {
            out.write(bits);
            1
        }
        None => 0,
    }
}

/// Store canonical fixed-width bits in an opaque managed register.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_set_primitive(
    ctx: *mut Context,
    register: u32,
    kind: u32,
    bits: u64,
) -> i32 {
    let mut machine = machine(ctx);
    if kind > 255 {
        return machine.scalar_trap("invalid primitive numeric kind".into());
    }
    match super::primitives::Primitive::new(kind as u8, bits) {
        Ok(value) => machine.set_scalar(register as usize, super::Value::primitive(value)),
        Err(error) => machine.scalar_trap(error),
    }
}

/// Materialize a native Boolean local; only 0 and 1 are valid Boolean encodings.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_set_bool(ctx: *mut Context, register: u32, value: u32) -> i32 {
    let mut machine = machine(ctx);
    match value {
        0 | 1 => machine.set_scalar(register as usize, super::Value::Bool(value == 1)),
        _ => machine.scalar_trap(super::typed::panic::BAD_NATIVE_BOOL.into()),
    }
}

/// Read a strict Boolean: 0=false, 1=true, 2=trap.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_condition(ctx: *mut Context, register: u32) -> i32 {
    machine(ctx).condition(register as usize)
}

/// Move the return register into the invocation's managed result slot.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_return(ctx: *mut Context, register: u32) -> i32 {
    machine(ctx).return_value(register as usize)
}

/// Private ABI 9 THROW register bit. The throw has no local handler, so
/// an owned source can become the outstanding exception without a retain.
pub const THROW_ESCAPE: usize = 1 << 31;

/// Create an explicit application throw.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_throw(ctx: *mut Context, register: u32) -> i32 {
    machine(ctx).throw_value(register as usize)
}

/// Transfer the outstanding exception into a statically selected catch slot.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_catch(ctx: *mut Context, register: u32) -> i32 {
    machine(ctx).catch_value(register as usize)
}

/// Host-emitted ABI 9 hint only. Never a package operand. Borrow the
/// argument roots through a synchronous call. A suffix overlaps in
/// place, a middle window is restored before return or unwind.
pub const BORROW_SUFFIX: usize = 1 << 31;

/// Bits 24..30 in prepare_call, never a raw or projected call operand.
/// With BORROW_SUFFIX the whole window is lent. A set bit allows returning
/// that argument by transfer when its caller slot dies at the next PC.
/// Without BORROW_SUFFIX only the selected arguments are lent.
pub const CALL_OWNER_SHIFT: usize = 24;
pub const CALL_OWNER_BITS: usize = 7;
pub const CALL_OWNER_MASK: usize = ((1 << CALL_OWNER_BITS) - 1) << CALL_OWNER_SHIFT;

/// For prepare_call only. When a partial loan can transfer every lent
/// argument on a normal return, reuse its loan mask as the take mask.
/// Projected calls use this bit separately for FORWARD_CHAIN.
pub const CALL_TAKE_MIXED: usize = 1 << 23;

/// Private fixed-call proof. The base fits in one byte, count in six bits.
/// When present, bits 8..15 mark the arguments still requiring a storage
/// scan. Never interpret these bits in a package or a generic API window.
pub const CALL_STORAGE_PROOF: usize = 1 << 22;
pub const CALL_STORAGE_SHIFT: usize = 8;
pub const CALL_STORAGE_MASK: usize = 0xff << CALL_STORAGE_SHIFT;
const _: () = assert!(crate::MAX_CALL_ARGUMENTS < 64);

/// The same arguments without the private hints of a fixed call.
pub(crate) fn plain_window(window: usize) -> usize {
    let hints = if window & CALL_STORAGE_PROOF != 0 { CALL_STORAGE_PROOF | CALL_STORAGE_MASK } else { 0 };
    window & !(BORROW_SUFFIX | CALL_OWNER_MASK | CALL_TAKE_MIXED | hints)
}

/// Prepare bounded managed parameters before a direct native function call.
/// # Safety
/// See the module's native execution contract. CALL_STORAGE_PROOF requires
/// verified initialization and zero storage for every unmarked register.
/// Each lent parameter must be read-only across all ordinary and catch
/// paths. A transferred result requires the caller's successor release.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_prepare_call(
    ctx: *mut Context,
    callee: u32,
    destination: u32,
    window: u32,
) -> i32 {
    machine(ctx).prepare_call(callee as usize, destination as usize, window as usize)
}

/// The third operand of uvm_aot_open_call: the first argument register of the
/// caller, the lent arguments, the destination and the lent arguments whose
/// slot in the caller dies with the call. The lent arguments are a count, or
/// CALL_LENT_MASK and a mask of the first CALL_OWNER_BITS arguments.
pub const fn open_frame(first: u8, lent: u8, destination: u8, owner: u8) -> u32 {
    u32::from_le_bytes([first, lent, destination, owner])
}

/// The status of a native body that ended well with a managed value in one of
/// its registers. Its deferred charges are above the low byte.
pub const RETURN_SLOT: u32 = 0x40;

/// See `open_frame`.
pub const CALL_LENT_MASK: u8 = crate::execution::CALL_LENT_MASK;

/// Enter a callee whose internal body takes its scalar parameters as native
/// arguments (`uvm_aot_fn_N_body`). This is `uvm_aot_prepare_call` followed by
/// the entry check of `uvm_aot_enter`, with the same failures at the same
/// positions. The frame of the callee has `size` registers and starts with
/// the numbers of earlier frames. It gets copies of the lent arguments of
/// `frame`, whose owners stay in the caller, and nothing else. `texts` marks
/// the arguments that can hold text.
/// # Safety
/// As for uvm_aot_prepare_call. The host verified the callee and the operands.
/// The body writes each of its other registers before it reads it, and never
/// releases, replaces or takes a lent argument. After OK the caller calls
/// uvm_aot_own_arguments for the remaining managed arguments. The body then
/// runs once with this context, and exactly one uvm_aot_close_call,
/// uvm_aot_close_value, uvm_aot_finish_call or variant of it ends the call.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_open_call(ctx: *mut Context, callee: u32, size: u32, frame: u32, texts: u32) -> i32 {
    machine(ctx).open_call(callee as usize, size as usize, frame, texts)
}

/// Copy the marked arguments, which the caller does not lend, into the frame
/// that uvm_aot_open_call has just opened. Each copy has an owner of its own.
/// # Safety
/// See uvm_aot_open_call.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_own_arguments(ctx: *mut Context, arguments: u32) {
    machine(ctx).own_arguments(arguments);
}

/// Leave a body that returned OK and passed its scalar result, or none, to
/// its caller in native code. `executed` holds its deferred charges. `owned`
/// is the number of registers of the body that can own something, followed by
/// these registers. A lent argument does not need to be among them.
/// # Safety
/// As for uvm_aot_finish_call. The host verified the list. The body wrote no
/// managed result.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_close_call(ctx: *mut Context, executed: u32, owned: *const u8) {
    machine(ctx).close_call(executed, owned);
}

/// Leave a body that returned OK with the managed value in its register
/// `from`, and store that value in `destination`.
/// # Safety
/// As for uvm_aot_close_call. Both registers are verified.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_close_value(
    ctx: *mut Context, executed: u32, owned: *const u8, from: u32, destination: u32,
) -> i32 {
    machine(ctx).close_value(executed, owned, from as usize, destination as usize)
}

/// In the destination of uvm_aot_open_closure: the window starts with the
/// receiver, as for INVOKE_METHOD.
pub const CLOSURE_METHOD: usize = 1 << 8;

/// Open the frame of the function value in register `callable` and return its
/// body. Null declines the call. Nothing has changed then, and the generated
/// code makes the general call uvm_aot_invoke or uvm_aot_invoke_method.
/// # Safety
/// As for uvm_aot_open_call. The operands are those of a verified INVOKE or
/// INVOKE_METHOD. The generated code then runs the body once with this
/// context and exactly one uvm_aot_close_closure.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_open_closure(
    ctx: *mut Context, callable: u32, window: u32, destination: u32,
) -> Option<ClosureBody> {
    machine(ctx).open_closure(callable as usize, window as usize, destination as usize)
}

/// Leave the body of a function value, whatever its end. `status` is what it
/// returned, `result` is where it wrote, and `pc` is the instruction of the
/// call. A result goes to the destination of the call. An exception names the
/// position of the call again.
/// # Safety
/// See uvm_aot_open_closure.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_close_closure(ctx: *mut Context, status: u32, result: *const u64, pc: u32) -> i32 {
    machine(ctx).close_closure(status, result, pc)
}

/// In the word of uvm_aot_save_turn: the site of the last await.
pub const TURN_SITE: u32 = u32::MAX >> 1;

/// What the scheduler has recorded about the last await of a body that can
/// wait. Its caller restores it after the body of a function value.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_save_turn(ctx: *mut Context) -> u32 {
    machine(ctx).save_turn()
}

/// # Safety
/// See uvm_aot_save_turn.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_restore_turn(ctx: *mut Context, turn: u32) {
    machine(ctx).restore_turn(turn);
}

/// Read selected scalars of the current frame as uvm_aot_enter_scalars does,
/// without the entry check, which the caller of this body has done.
/// # Safety
/// As for uvm_aot_enter_scalars.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_read_scalars(ctx: *mut Context, mut mask: u32, bits: *mut u64, tags: *mut u8) {
    let frame = machine(ctx);
    let mut slot = 0;
    while mask != 0 {
        let (tag, value) = frame.input_scalar(mask.trailing_zeros() as usize);
        tags.add(slot).write(tag);
        bits.add(slot).write(value);
        mask &= mask - 1;
        slot += 1;
    }
}

/// Fixed ABI 9 projection operand. Keep the compact direct-return fields.
/// Longer paths carry the high two bits of the return PC above the scratch
/// bound. Depth counts the instructions before RETURN on the selected path.
pub const FORWARD_PC_SHIFT: usize = 8;
pub const FORWARD_TAKE: usize = 1 << 12;
pub const FORWARD_DEPTH_SHIFT: usize = 13;
pub const FORWARD_SCRATCH_SHIFT: usize = 19;
pub const FORWARD_PAGE_SHIFT: usize = 25;
pub const FORWARD_LIMIT: usize = 64;
/// Outside the valid selector PC range. The wrapper reads a caller root
/// directly. Pass the wrapper ID as selector and charge one entry only.
pub const DIRECT_READ_PC: usize = FORWARD_LIMIT;
/// A sequence of projections uses the same physical caller roots for
/// every selector. No callee frame is allocated. The first call reserves
/// all virtual copies, and each subsequent call keeps its source in place.
pub const FORWARD_CHAIN: usize = 1 << 23;
/// Nonzero high byte of a projected input window. The actual window
/// contains original caller roots. Count virtual moves plus input copies
/// minus one, whose bytes are already reserved by checked_arguments.
pub const FORWARD_PREFIX_SHIFT: usize = 24;
const _: () = assert!(FORWARD_LIMIT as u32 <= MAX_CHECKPOINT_INSTRUCTIONS);

/// Return a verified parameter directly, preserving the logical call.
/// # Safety
/// A verified acyclic graph of parameter copies, Boolean branches, jumps and
/// returns. The caller materialized the argument roots and has unlimited
/// budget. FORWARD_TAKE requires the successor to retire the source. Any
/// scratch bound or projected terminal prefix requires a normal retry from
/// the original first instruction on SCALAR_DECLINED, before effects.
/// CALL_STORAGE_PROOF covers the physical argument roots, as in prepare_call.
/// FORWARD_CHAIN requires a closed sequence of selectors on unchanged
/// argument roots. Only the first can decline, before any selector runs.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_forward_ref(
    ctx: *mut Context, callee: u32, destination: u32, window: u32, parameter: u32,
) -> i32 {
    machine(ctx).forward_ref(callee as usize, destination as usize, window as usize, parameter as usize)
}

/// Try a wrapper returning the length of a selected argument.
/// # Safety
/// The wrapper and optional selector are verified acyclic projections on
/// the same materialized roots. DIRECT_READ_PC denotes no selector. The
/// window prefix bounds all extra copies. Slot is relative to that window.
/// Work counts the chosen paths through the read, excluding the wrapper's
/// RETURN. Retry only on SCALAR_DECLINED.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_length_call(
    ctx: *mut Context, wrapper: u32, destination: u32, window: u32, selector: u32,
    call_pc: u32, slot: u32, read_pc: u32, work: u32,
) -> i32 {
    machine(ctx).try_length_call(
        wrapper as usize, destination as usize, window as usize, selector as usize,
        call_pc as usize, slot as usize, read_pc as usize, work,
    )
}

/// Read one verified scalar data field after a projected selector.
/// # Safety
/// The same entry, root and work proofs as uvm_aot_try_length_call apply.
/// The selected source must be the receiver of the wrapper's FIELD_GET,
/// with its original encoded key, kind and optional field position.
/// A non-null out must be aligned writable u64 storage distinct from ctx.
/// Exact scalar bits are published only after successful assignment.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_field_call(
    ctx: *mut Context, wrapper: u32, destination: u32, window: u32, selector: u32,
    call_pc: u32, slot: u32, read_pc: u32, work: u32, operand: u32, out: *mut u64,
) -> i32 {
    let mut bits = 0;
    let status = machine(ctx).try_field_call(
        wrapper as usize, destination as usize, window as usize, selector as usize,
        call_pc as usize, slot as usize, read_pc as usize, work, operand as usize,
        if out.is_null() { None } else { Some(&mut bits) },
    );
    if status == OK && !out.is_null() { out.write(bits); }
    status
}

/// Try a compiler-proven property helper without allocating a managed frame.
/// Return 4 without effects when receiver/layout/value/budget guards decline;
/// otherwise return an ordinary native status after accounting the helper body.
/// # Safety
/// The callee must have matching trusted PropertyKernel metadata. The caller
/// has charged CALL, flushed scalar locals and uses verified argument registers.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_property_call(
    ctx: *mut Context,
    callee: u32,
    destination: u32,
    window: u32,
) -> i32 {
    machine(ctx).try_property_call(callee as usize, destination as usize, window as usize)
}

/// Try an own-data GET and copy its exact scalar bits to native local storage.
/// The managed destination is cleared, preserving scalar roots/quota behavior.
/// Native code must mark its result dirty and flush it before any effect or exit.
/// A kind/layout mismatch returns 4 before effects and leaves `out` untouched.
/// # Safety
/// Same call contract as uvm_aot_try_property_call. `out` is aligned writable
/// caller-owned u64 storage, never an alias of managed state. Tags are the v5
/// RawScalar tags. Only a proven GET kernel may use this entry point.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_property_scalar(
    ctx: *mut Context,
    callee: u32,
    destination: u32,
    window: u32,
    tag: u32,
    out: *mut u64,
) -> i32 {
    let mut bits = 0;
    let status = machine(ctx).try_property_scalar(
        callee as usize,
        destination as usize,
        window as usize,
        tag,
        &mut bits,
    );
    if status == OK {
        out.write(bits);
    }
    status
}

/// Select the next unexecuted PC for a strict native continuation. This charges
/// nothing, never executes bytecode, and never repeats a completed getter.
/// # Safety
/// Flush all native locals first. Only continue within the current function;
/// immediately call its strict native body after a successful return.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_enter_strict(ctx: *mut Context, next_pc: u32) -> i32 {
    machine(ctx).enter_strict(next_pc as usize)
}

#[cfg(test)]
mod property_metadata_tests {
    use super::*;
    use crate::tests::{function, instruction};

    const GET: PropertyKernel = PropertyKernel {
        version: 1,
        operation: 1,
        instructions: 10,
        operation_pc: 8,
        return_pc: 9,
        key_copies: 3,
    };
    unsafe extern "C" fn unused(_: *mut Context) -> i32 {
        panic!("metadata tests never execute a native function")
    }

    #[test]
    fn sparse_property_registration_validates_ids_shape_and_descriptor_envelope() {
        let mut package = crate::tests::fixture();
        let undefined = package.constants.len();
        package.constants.push(crate::Value::Undefined);
        let mut helper = function(
            vec![
                instruction(3, 2, 0, 0),
                instruction(3, 3, 1, 0),
                instruction(55, 4, 18, 131074),
                instruction(0, 6, undefined, 0),
                instruction(9, 5, 4, 6),
                instruction(15, 5, 0, 10),
                instruction(3, 7, 0, 0),
                instruction(3, 8, 1, 0),
                instruction(55, 9, 1, 131079),
                instruction(16, 9, 0, 0),
                instruction(3, 10, 0, 0),
                instruction(57, 11, 4, 65546),
                instruction(16, 11, 0, 0),
            ],
            12,
        );
        helper.arity = 2;
        package.functions = vec![helper];
        let compiled = unsafe {
            CompiledProgram::new_with_kernels(
                package.aot_ir().fingerprint,
                vec![unused],
                vec![None],
                &[(0, GET)],
            )
        };
        compiled.validate(&package).unwrap();
        assert_eq!(compiled.property_kernel(0), Some(GET));
        assert_eq!(compiled.property_kernel(1), None);
        assert!(std::ptr::eq(
            compiled.property_kernels.as_ptr(),
            compiled.clone().property_kernels.as_ptr()
        ));
        for field in 0..9 {
            let mut kernel = GET;
            match field {
                0 => kernel.version = 2,
                1 => kernel.operation = 0,
                2 => kernel.instructions = 11,
                3 => kernel.operation_pc = 7,
                4 => kernel.return_pc = 10,
                5 => kernel.key_copies = 2,
                _ => {}
            }
            let mut invalid = compiled.clone();
            invalid.property_kernels = Box::leak(
                match field {
                    6 => vec![(1, kernel)],
                    7 => vec![(0, kernel), (0, kernel)],
                    8 => vec![(1, kernel), (0, kernel)],
                    _ => vec![(0, kernel)],
                }
                .into_boxed_slice(),
            );
            assert!(invalid.validate(&package).is_err(), "field {field}");
        }
        let template = package.functions[0].clone();
        for field in 0..7 {
            package.functions[0] = template.clone();
            let function = &mut package.functions[0];
            match field {
                0 => function.arity = 1,
                1 => function.registers = 11,
                2 => function.instruction_count = 12,
                3 => function.is_async = true,
                4 => function.captures = 1,
                5 => function.receives_this = true,
                _ => function.rest_index = Some(0),
            }
            let mut registration = compiled.clone();
            registration.fingerprint = package.aot_ir().fingerprint;
            assert!(
                registration.validate(&package).is_err(),
                "function field {field}"
            );
        }
    }
}

/// Release a callee frame and transfer its return value or exception.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_finish_call(ctx: *mut Context, status: i32) -> i32 {
    machine(ctx).finish_call(status)
}

/// Pop a checked call without publishing a dead immediate return.
/// # Safety
/// As for uvm_aot_finish_call. The caller also proved that this destination
/// is a dedicated sink and that every normal return is an immediate value.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_finish_call_discard(ctx: *mut Context, status: i32) -> i32 {
    machine(ctx).complete_frame::<true>(status)
}

/// Complete a managed call and deliver its exact scalar result on the same
/// boundary. SCALAR_MISMATCH and SCALAR_NULLISH leave the managed result in the caller.
/// # Safety
/// As for uvm_aot_finish_call. Output is aligned caller storage disjoint
/// from ctx. Read it only on OK.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_finish_call_scalar(
    ctx: *mut Context,
    status: i32,
    tag: u32,
    out: *mut u64,
) -> i32 {
    let mut bits = 0;
    let result = machine(ctx).finish_call_scalar(status, tag, &mut bits);
    if result == OK {
        out.write(bits);
    }
    result
}

macro_rules! scalar_operation {
    ($name:ident, $opcode:literal) => {
        /// Execute once. OK publishes exact scalar bits. SCALAR_MISMATCH and
        /// SCALAR_NULLISH publish only the managed value. A trap produces neither.
        /// # Safety
        /// See the module's native execution contract. Output must address
        /// aligned caller storage disjoint from ctx. Read it only on OK.
        #[no_mangle]
        pub unsafe extern "C" fn $name(
            ctx: *mut Context, a: u32, b: u32, c: u32, tag: u32, out: *mut u64,
        ) -> i32 {
            let mut bits = 0;
            let result = machine(ctx).produce_scalar::<$opcode>(
                a as usize, b as usize, c as usize, tag, &mut bits,
            );
            if result == OK {
                out.write(bits);
            }
            result
        }
    };
}

scalar_operation!(uvm_aot_seq_get_scalar, 81);
scalar_operation!(uvm_aot_seq_at_scalar, 83);
scalar_operation!(uvm_aot_machine_length_scalar, 84);
scalar_operation!(uvm_aot_buffer_get_scalar, 54);
scalar_operation!(uvm_aot_value_scalar, 55);
scalar_operation!(uvm_aot_primitive_scalar, 60);
scalar_operation!(uvm_aot_unbox_scalar, 70);
scalar_operation!(uvm_aot_field_get_scalar, 73);

/// Packed flags for one checked, private scalar read. The destination is
/// needed only to replay a failed type check at its original UNBOX. The
/// optional-result bit is part of the existing scalar tag.
pub fn index_flags(destination: usize, tag: u32, kind: u8, little: bool, index_kind: u8) -> u32 {
    debug_assert!(destination < 256 && tag < 512 && kind < 16 && matches!(index_kind, 0 | 7 | 8));
    (destination as u32) << 16 | tag | u32::from(kind) << 10 | u32::from(little) << 14
        | u32::from(index_kind) << 24
}

/// Keep wide indices exact, including high-bit u64. Only signed i64 may name
/// a negative relative position. Narrow arguments arrive extended, with the
/// same diagnostics as an exact Number.
#[inline]
pub(super) fn index_value(index: i64, kind: u8) -> super::Value {
    if matches!(kind, 7 | 8) {
        super::Value::primitive(super::primitives::Primitive { kind, bits: index as u64 })
    } else if let Ok(n) = u32::try_from(index) {
        super::Value::primitive(super::primitives::Primitive { kind: 5, bits: u64::from(n) })
    } else {
        super::Value::Number(index as f64)
    }
}

macro_rules! index_reads {
    ($opcode:literal, $int:ident, $float:ident) => {
        /// # Safety
        /// Verified scalar result with private destination. The index must be
        /// an exact Number or match its declared integer kind. Output must be
        /// aligned, writable and disjoint from the context. Read only on OK.
        #[no_mangle]
        pub unsafe extern "C" fn $int(
            ctx: *mut Context, receiver: u32, index: i64, flags: u32, out: *mut u64,
        ) -> i32 {
            indexed_result::<$opcode>(ctx, receiver, index_value(index, (flags >> 24) as u8), flags, out)
        }

        /// # Safety
        /// Same verified operation as its integer form, allowing every
        /// binary64 index including fractions, infinities and NaNs.
        #[no_mangle]
        pub unsafe extern "C" fn $float(
            ctx: *mut Context, receiver: u32, index: f64, flags: u32, out: *mut u64,
        ) -> i32 {
            indexed_result::<$opcode>(ctx, receiver, super::Value::Number(index), flags, out)
        }
    };
}

#[inline]
unsafe fn indexed_result<const OP: u8>(
    ctx: *mut Context, receiver: u32, index: super::Value, flags: u32, out: *mut u64,
) -> i32 {
    let mut bits = 0;
    let result = machine(ctx).indexed_read::<OP>(receiver as usize, index, flags, &mut bits);
    if result == OK { out.write(bits); }
    result
}

index_reads!(36, uvm_aot_view_read, uvm_aot_view_read_number);
index_reads!(26, uvm_aot_dataview_get, uvm_aot_dataview_get_number);
index_reads!(81, uvm_aot_sequence_read, uvm_aot_sequence_read_number);

// Fixed selectors omit dispatch and reuse the exact checked result arm.
// Only an OK status initializes the scalar output.
macro_rules! fixed_read {
    ($op:literal, $selector:literal, $name:ident, $scalar:ident) => {
        /// # Safety
        /// See the module's verified native operation contract.
        #[no_mangle]
        pub unsafe extern "C" fn $name(ctx: *mut Context, dst: u32, window: u32, _: u32) -> i32 {
            machine(ctx).fixed_read::<$op, $selector>(dst as usize, window as usize, None)
        }
        fixed_read!($op, $selector, $scalar);
    };
    ($op:literal, $selector:literal, $scalar:ident) => {
        /// # Safety
        /// The result pointer must be aligned, writable and disjoint from
        /// the live context. See the module's verified operation contract.
        #[no_mangle]
        pub unsafe extern "C" fn $scalar(
            ctx: *mut Context, dst: u32, window: u32, tag: u32, out: *mut u64,
        ) -> i32 {
            let mut bits = 0;
            let status = machine(ctx).fixed_read::<$op, $selector>(
                dst as usize, window as usize, Some((tag, &mut bits)),
            );
            if status == OK { out.write(bits); }
            status
        }
    };
}
fixed_read!(54, 3, uvm_aot_view_length, uvm_aot_view_length_scalar);
fixed_read!(54, 7, uvm_aot_view_at, uvm_aot_view_at_scalar);
fixed_read!(54, 26, uvm_aot_dataview_get_register, uvm_aot_dataview_get_register_scalar);
fixed_read!(54, 36, uvm_aot_view_get, uvm_aot_view_get_scalar);
fixed_read!(54, 38, uvm_aot_view_get_38, uvm_aot_view_get_38_scalar);
fixed_read!(54, 39, uvm_aot_view_get_39, uvm_aot_view_get_39_scalar);
fixed_read!(54, 40, uvm_aot_view_get_40, uvm_aot_view_get_40_scalar);
fixed_read!(54, 41, uvm_aot_view_get_41, uvm_aot_view_get_41_scalar);
fixed_read!(54, 42, uvm_aot_view_get_42, uvm_aot_view_get_42_scalar);
fixed_read!(54, 43, uvm_aot_view_get_43, uvm_aot_view_get_43_scalar);
fixed_read!(54, 44, uvm_aot_view_get_44, uvm_aot_view_get_44_scalar);
fixed_read!(54, 45, uvm_aot_view_get_45, uvm_aot_view_get_45_scalar);
fixed_read!(54, 46, uvm_aot_view_get_46, uvm_aot_view_get_46_scalar);
#[cfg(any(not(target_os = "espidf"), feature = "string-switch"))]
fixed_read!(55, 211, uvm_aot_switch_string, uvm_aot_switch_string_scalar);

/// Read `object[key]` from a two-slot window. An own data field goes through
/// the cache entry of this instruction.
/// # Safety
/// See the module's verified native operation contract.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-get")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_property_get(ctx: *mut Context, dst: u32, window: u32, _: u32) -> i32 {
    machine(ctx).property_get(dst as usize, window as usize, None)
}
/// # Safety
/// The result pointer must be aligned, writable and disjoint from the live
/// context. See the module's verified operation contract.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-get")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_property_get_scalar(
    ctx: *mut Context, dst: u32, window: u32, tag: u32, out: *mut u64,
) -> i32 {
    let mut bits = 0;
    let status = machine(ctx).property_get(dst as usize, window as usize, Some((tag, &mut bits)));
    if status == OK { out.write(bits); }
    status
}
/// Assign `object[key] = value` from a three-slot window.
/// # Safety
/// See the module's verified native operation contract.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-set")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_property_set(ctx: *mut Context, dst: u32, window: u32, _: u32) -> i32 {
    machine(ctx).property_set(dst as usize, window as usize)
}
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
fixed_read!(55, 213, uvm_aot_number_pop_or, uvm_aot_number_pop_or_scalar);
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
fixed_read!(55, 161, uvm_aot_map_get_scalar);
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
fixed_read!(55, 163, uvm_aot_map_has_scalar);
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
fixed_read!(55, 169, uvm_aot_set_has_scalar);

macro_rules! operation {
    ($name:ident, $opcode:literal) => {
        /// Execute this operation using the shared, bounded runtime services.
        /// # Safety
        /// See the module's native execution contract.
        #[no_mangle]
        pub unsafe extern "C" fn $name(ctx: *mut Context, a: u32, b: u32, c: u32) -> i32 {
            machine(ctx).perform::<$opcode>(a as usize, b as usize, c as usize)
        }
    };
}

operation!(uvm_aot_const, 0);
operation!(uvm_aot_load_state, 1);
operation!(uvm_aot_store_state, 2);
/// Private execution operand only. The package and raw inspection MOVE keep c=0.
/// The checked host loader proves the source slot dead and never reused.
pub const MOVE_LAST_STRING: usize = 1;
/// The destination is also retained. Only leaf values without outgoing
/// application references or external finalizers may use this transfer.
pub const MOVE_LAST_LEAF: usize = 2;
/// The source is dead at the successor. Transfer ownership and its charge.
pub const MOVE_OWNED: usize = 3;
/// What CELL stores for a variable without a value. The operand is private to
/// native code, like that of MOVE: a package keeps zero. Native code passes the
/// slot tag that all writes of a closed variable share. Its first direct write
/// then stores the payload alone, and every later helper finds a whole value.
/// The checked host loader proves that no access precedes that write.
pub(crate) fn empty_variable(tag: usize) -> super::Value {
    match tag {
        0 => super::Value::Uninitialized,
        1 => super::Value::Number(0.0),
        2 => super::Value::Bool(false),
        tag => super::Value::primitive(super::primitives::Primitive { kind: (tag - 5) as u8, bits: 0 }),
    }
}
/// Marks a JSON destination that includes the owned MOVE at the next PC.
/// Bits 15-0 name its destination, bits 30-16 its source.
pub const JSON_MOVES: usize = 1 << 31;
operation!(uvm_aot_move, 3);
operation!(uvm_aot_add, 4);
operation!(uvm_aot_sub, 5);
operation!(uvm_aot_mul, 6);
operation!(uvm_aot_div, 7);
operation!(uvm_aot_mod, 8);
operation!(uvm_aot_eq, 9);
operation!(uvm_aot_lt, 10);
operation!(uvm_aot_le, 11);
operation!(uvm_aot_not, 12);
operation!(uvm_aot_neg, 13);
operation!(uvm_aot_text, 17);
operation!(uvm_aot_log, 18);
operation!(uvm_aot_gpio_write, 19);
operation!(uvm_aot_gpio_read, 20);
operation!(uvm_aot_serial_read, 21);
operation!(uvm_aot_serial_write, 22);
operation!(uvm_aot_new_error, 23);
operation!(uvm_aot_primitive_op, 60);
operation!(uvm_aot_error_message, 24);
operation!(uvm_aot_error_name, 25);
operation!(uvm_aot_is_error, 26);
operation!(uvm_aot_log_error, 28);
operation!(uvm_aot_serial_data, 29);
operation!(uvm_aot_buffer_length, 30);
operation!(uvm_aot_buffer_get, 31);
operation!(uvm_aot_buffer_text, 32);
operation!(uvm_aot_gpio_handle, 34);
operation!(uvm_aot_native_call, 35);

/// # Safety
/// The generated shim must use the entry, argument count and number of buffer
/// parameters selected for this verified call. The context contract applies.
#[inline(always)]
pub unsafe fn invoke_exact<const N: usize, const BUFFERS: usize>(
    ctx: *mut Context, destination: u32, first: u32, entry: crate::native::ExactBinding,
) -> i32 {
    unsafe { machine(ctx) }.exact_call::<N, BUFFERS>(destination as usize, first as usize, entry)
}

/// Resume only at a verified saved continuation boundary.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_resume_pc(ctx: *mut Context) -> u32 {
    machine(ctx).resume_pc() as u32
}
operation!(uvm_aot_closure, 36);
operation!(uvm_aot_cell, 37);
operation!(uvm_aot_cell_get, 38);
operation!(uvm_aot_cell_set, 39);
operation!(uvm_aot_invoke, 40);
/// Fixed AOT only. The next instruction awaits the fresh result
/// and the verifier kills that register at the suspension.
pub const PRIVATE_ASYNC_CALL: usize = 1 << 31;
/// Fixed AOT only. The callee contains no await, so its body runs in an
/// ordinary call frame. The window may lend arguments as for prepare_call.
pub const PLAIN_ASYNC_CALL: usize = 1 << 30;
/// Call an async function. The caller continues with its Promise, or with
/// the plain result when a private call completed without one.
/// # Safety
/// See the module's native execution contract. PLAIN_ASYNC_CALL has the
/// requirements of uvm_aot_prepare_call and a callee without an await.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_async_call(ctx: *mut Context, a: u32, b: u32, c: u32) -> i32 {
    machine(ctx).async_call(a as usize, b as usize, c as usize)
}
/// Private fixed-code operand. A decline must leave the continuation untouched:
/// the caller still has native locals to spill before the ordinary c=0 await.
/// b[7:0] is the operand. b[23:8] is one more than the start and b[31:24] the
/// length of the owner list in `FixedFunction::owners`. Without a start the
/// full mask applies. AWAIT_READY_REPEAT has the same operand.
pub const AWAIT_READY_ONLY: usize = 1;
/// The verified operand is scalar, its result dead, and every path from
/// this continuation back to its await is pure scalar work. Spill the
/// operand as well as the other native locals if the owner declines.
/// With AWAIT_READY_WINDOW in b, a[7:0] is the destination and (a, b)
/// hold the immediate cleanup window otherwise supplied in (b, c). With
/// AWAIT_READY_OWNERS in b, b names the owner list as c does there.
pub const AWAIT_READY_DISCARD: usize = 2;
/// Same clean backedge proof, but the operand is published and its result
/// remains live. A repeat still writes the destination in the managed frame.
pub const AWAIT_READY_REPEAT: usize = 3;
/// As DISCARD, with only scalar values in the entire verified frame.
/// Distinct ready sites can skip releasing slots that cannot own roots.
pub const AWAIT_READY_SCALAR_FRAME: usize = 4;
/// As DISCARD, with no managed destination or dead roots at this site.
/// The rest of the frame may be managed. Keep full scheduler admission.
pub const AWAIT_READY_KEEP_ROOTS: usize = 5;
/// The second call at a site whose probe returned SCALAR_DECLINED. Only
/// scalar frame writebacks separate the two calls, so the lock check, the
/// collector poll and the decline itself still hold. Park directly.
pub const AWAIT_PARK: usize = 6;
/// DISCARD with an additional verified continuation. Only that resume PC
/// may reuse its completed release window. Low 16 bits are the resume PC.
pub const AWAIT_READY_PAIR: usize = 1 << 16;
/// Added to the mode of a probe that other work may precede since the last
/// continuation. The same resume PC then proves nothing about the frame.
pub const AWAIT_READY_FRESH: usize = 1 << 28;
/// An ordinary fully spilled await with an immediate-only cleanup window.
/// c[30:0] and b[31:16] are a most-significant-first mask starting at
/// b[15:8]. b[7:0] remains the operand. A queued job uses the full mask.
pub const AWAIT_READY_WINDOW: usize = 1 << 31;
/// As WINDOW, for owners that no single window covers. c[15:0] is the start
/// and c[23:16] the length of their ordered list in `FixedFunction::owners`.
/// b is the operand. Without that table the full mask applies.
pub const AWAIT_READY_OWNERS: usize = 1 << 29;
/// Reuse a proven scalar continuation at the same await site.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
// The ready path is one linked group (tools/firmware-async-iram.mjs). Both
// placements compile the same code. Only the IDF linker fragment changes.
// Never call this path from an ISR or with cache disabled.
#[cfg_attr(all(target_os = "espidf", feature = "async-hot-path"), link_section = ".uvm_async_hot.await")]
pub unsafe extern "C" fn uvm_aot_await(ctx: *mut Context, a: u32, b: u32, c: u32) -> i32 {
    let mut m = machine(ctx);
    #[cfg(feature = "profiling")]
    let sample = m.profile_await_start();
    if m.await_repeat_fast(a as usize, b as usize, c as usize) {
        OK
    } else {
        let status = await_general(&mut m, a, b, c);
        #[cfg(feature = "profiling")]
        if let Some(sample) = sample {
            let mode = if c >> 28 == 1 { c & !(AWAIT_READY_FRESH as u32) } else { c };
            let mode = if mode >> 16 == 1 { AWAIT_READY_DISCARD } else { mode as usize };
            m.profile_await_end(sample, mode, status);
        }
        status
    }
}

// First and alternating sites are common even when nothing suspends.
#[inline(never)]
#[cfg_attr(all(target_os = "espidf", feature = "async-hot-path"), link_section = ".uvm_async_hot.general")]
fn await_general(m: &mut Machine<'_>, a: u32, b: u32, c: u32) -> i32 {
    // The last continuation at this site does not cover the work after it.
    let c = if c >> 28 == (AWAIT_READY_FRESH >> 28) as u32 {
        m.leave_await_site();
        c & !(AWAIT_READY_FRESH as u32)
    } else {
        if c >> 16 == (AWAIT_READY_PAIR >> 16) as u32 { m.follow_await_site((c & 0xffff) as usize); }
        c
    };
    // A missed pair must release the complete original mask on admission.
    let mode = if c >> 16 == (AWAIT_READY_PAIR >> 16) as u32 {
        AWAIT_READY_DISCARD
    } else { c as usize };
    m.await_preflight(a as usize, b as usize, mode)
}

operation!(uvm_aot_promise_new, 43);
operation!(uvm_aot_promise_resolve, 44);
operation!(uvm_aot_promise_reject, 45);
operation!(uvm_aot_set_timer, 46);
operation!(uvm_aot_clear_timer, 47);
operation!(uvm_aot_date_now, 48);
operation!(uvm_aot_monotonic_us, 49);
operation!(uvm_aot_date_new, 50);
operation!(uvm_aot_date_get, 51);
operation!(uvm_aot_date_parse, 52);
operation!(uvm_aot_date_utc, 53);
operation!(uvm_aot_buffer_op, 54);
operation!(uvm_aot_value_op, 55);

macro_rules! json_operation {
    ($name:ident, $selector:literal, $feature:literal) => {
        /// The verified operands name the input and optional schema registers.
        /// # Safety
        /// See the module's native execution contract.
        #[cfg(any(not(target_os = "espidf"), feature = $feature))]
        #[no_mangle]
        pub unsafe extern "C" fn $name(ctx: *mut Context, dst: u32, input: u32, schema: u32) -> i32 {
            machine(ctx).json_native::<$selector>(dst as usize, input as usize, schema as usize)
        }
    };
}

json_operation!(uvm_aot_json_stringify, 128, "json-stringify");
json_operation!(uvm_aot_json_parse, 129, "json-parse");
json_operation!(uvm_aot_json_parse_typed, 209, "json-decode");
json_operation!(uvm_aot_json_decode, 210, "json-decode");

/// STRUCT_NEW whose only use is the JSON.stringify at the next PC. Its
/// operands are those of `uvm_aot_struct_new`. It may omit the record.
/// # Safety
/// Only for a verified pair of adjacent instructions without another entry
/// to the second one. The record must die there, and the initializer window
/// must stay unchanged until it completes.
#[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_json_literal(ctx: *mut Context, dst: u32, layout: u32, window: u32) -> i32 {
    machine(ctx).json_literal(dst as usize, layout as usize, window as usize)
}

/// Encode the record or the omitted record's initializers. The low half of
/// the first operand is the destination, the high half the record register.
/// # Safety
/// Must follow `uvm_aot_json_literal` with the same layout and window.
#[cfg(any(not(target_os = "espidf"), all(feature = "json-stringify", feature = "packed-records")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_json_record(ctx: *mut Context, registers: u32, layout: u32, window: u32) -> i32 {
    machine(ctx).json_record(registers as usize, layout as usize, window as usize)
}

/// Typed projection with an adjacent scalar check. A mismatch leaves
/// the value available for the original UNBOX at its own source PC.
/// # Safety
/// See the native execution contract. Output must be aligned, disjoint
/// from the execution context, and read only on OK.
#[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_json_parse_typed_scalar(
    ctx: *mut Context, dst: u32, input: u32, schema: u32, tag: u32, out: *mut u64,
) -> i32 {
    let mut bits = 0;
    let status = machine(ctx).json_scalar(dst as usize, input as usize, schema as usize, tag, &mut bits);
    if status == OK { out.write(bits); }
    status
}

/// Obtains the nonzero ID for comparison-only consumers. Zero denotes
/// a recorded typed trap, including a receiver without an ID.
/// # Safety
/// See the module's native execution contract.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_class_id(ctx: *mut Context, source: u32) -> u32 {
    machine(ctx).class_id(source as usize)
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
/// Read and publish a managed Number for a non-native consumer.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_class_tag(ctx: *mut Context, dst: u32, source: u32, _: u32) -> i32 {
    machine(ctx).class_tag(dst as usize, source as usize)
}

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math")))]
mod math_calls {
    use super::{machine, Context};

    macro_rules! entry {
        ($name:ident, $selector:literal) => {
            /// # Safety
            /// The verified argument registers belong to the active frame.
            /// See the module's native execution contract.
            #[no_mangle]
            pub unsafe extern "C" fn $name(ctx: *mut Context, dst: u32, first: u32, second: u32) -> i32 {
                machine(ctx).fixed_math::<$selector>(dst as usize, first as usize, second as usize)
            }
        };
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-rounding")))]
    entry!(uvm_aot_math_round, 99);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-sqrt")))]
    entry!(uvm_aot_math_sqrt, 103);
    entry!(uvm_aot_math_sign, 104);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-trig")))]
    entry!(uvm_aot_math_sin, 105);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-trig")))]
    entry!(uvm_aot_math_cos, 106);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-tan")))]
    entry!(uvm_aot_math_tan, 107);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-log")))]
    entry!(uvm_aot_math_log, 108);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-exp")))]
    entry!(uvm_aot_math_exp, 109);
    entry!(uvm_aot_math_imul, 110);
    entry!(uvm_aot_math_clz32, 111);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-int")))]
    entry!(uvm_aot_math_parse_int, 114);
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-math-parse-float")))]
    entry!(uvm_aot_math_parse_float, 115);
}
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-math")))]
pub use math_calls::*;

macro_rules! collection_build {
    ($name:ident, $selector:literal) => {
        /// # Safety
        /// The verified source window supplies the selector's arguments.
        /// See the module's native execution contract.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
        #[no_mangle]
        pub unsafe extern "C" fn $name(ctx: *mut Context, dst: u32, source: u32, hint: u32) -> i32 {
            machine(ctx).collection_build::<$selector>(dst as usize, source as usize, hint as usize)
        }
    };
}

collection_build!(uvm_aot_map_new, 160);
collection_build!(uvm_aot_map_set, 162);
collection_build!(uvm_aot_set_new, 167);
collection_build!(uvm_aot_set_add, 168);
collection_build!(uvm_aot_iterator_new, 173);

/// # Safety
/// The checked caller supplies the sole uses of both i32 argument slots.
/// The source register contains the original receiver.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_map_set_i32(
    ctx: *mut Context, dst: u32, source: u32, key: u32, item: u32, hint: u32,
) -> i32 {
    machine(ctx).collection_insert_i32::<162>(dst as usize, source as usize, key, item, hint as usize)
}

/// # Safety
/// The checked caller supplies the sole use of the i32 argument slot.
/// The source register contains the original receiver.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_set_add_i32(
    ctx: *mut Context, dst: u32, source: u32, key: u32, hint: u32,
) -> i32 {
    machine(ctx).collection_insert_i32::<168>(dst as usize, source as usize, key, 0, hint as usize)
}

/// # Safety
/// Only call following a successful insertion of key zero in a verified
/// closed counted loop. The private table cannot be observed before exit.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_private_i32_run(
    ctx: *mut Context, slots: u32, count: u32, stride: u32,
) -> i32 {
    i32::from(machine(ctx).private_i32_run(slots, count as usize, stride).is_some())
}

macro_rules! collection_read {
    ($name:ident, $selector:literal) => {
        /// Operands are register offsets in the current verified frame.
        /// # Safety
        /// See the module's native execution contract.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
        #[no_mangle]
        pub unsafe extern "C" fn $name(ctx: *mut Context, dst: u32, source: u32, key: u32) -> i32 {
            machine(ctx).collection_read::<$selector>(dst as usize, source as usize, key as usize)
        }
    };
}

collection_read!(uvm_aot_map_get, 161);
collection_read!(uvm_aot_map_has, 163);
collection_read!(uvm_aot_set_has, 169);
collection_read!(uvm_aot_map_delete, 164);
collection_read!(uvm_aot_map_clear, 165);
collection_read!(uvm_aot_map_size, 166);
collection_read!(uvm_aot_set_delete, 170);
collection_read!(uvm_aot_set_clear, 171);
collection_read!(uvm_aot_set_size, 172);
collection_read!(uvm_aot_iterator_next, 174);
collection_read!(uvm_aot_is_map, 175);
collection_read!(uvm_aot_is_set, 176);
collection_read!(uvm_aot_is_iterator, 177);
collection_read!(uvm_aot_map_entry, 178);
collection_read!(uvm_aot_collection_callback, 179);
collection_read!(uvm_aot_cursor_next, 214);
collection_read!(uvm_aot_cursor_done, 215);
collection_read!(uvm_aot_cursor_key, 216);
collection_read!(uvm_aot_cursor_value, 217);

macro_rules! numeric_lookup {
    ($name:ident, $selector:literal, $key:ty, $lookup:ident) => {
        /// The verified key temporary is passed directly, without a frame slot write.
        /// # Safety
        /// See the module's native execution contract. Output must address
        /// aligned storage disjoint from ctx. Read it only on OK.
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
        #[no_mangle]
        pub unsafe extern "C" fn $name(
            ctx: *mut Context, dst: u32, source: u32, key: $key, tag: u32, out: *mut u64,
        ) -> i32 {
            let mut bits = 0;
            let result = machine(ctx).$lookup::<$selector>(
                dst as usize, source as usize, key, tag, &mut bits,
            );
            if result == OK {
                out.write(bits);
            }
            result
        }
    };
}

numeric_lookup!(uvm_aot_map_get_number, 161, f64, number_lookup);
numeric_lookup!(uvm_aot_map_has_number, 163, f64, number_lookup);
numeric_lookup!(uvm_aot_set_has_number, 169, f64, number_lookup);
// The high half of tag identifies the zero-extended key bits (including f32).
numeric_lookup!(uvm_aot_map_get_word, 161, u32, word_lookup);
numeric_lookup!(uvm_aot_map_has_word, 163, u32, word_lookup);
numeric_lookup!(uvm_aot_set_has_word, 169, u32, word_lookup);

/// Snapshot the native shape after the first successful numeric lookup.
/// u32::MAX in the length field declines. Only MAP_GET returns a payload.
/// # Safety
/// The caller owns two writable u32s disjoint from ctx. Until the loop
/// exits, compiled code keeps the receiver rooted, cannot change the table,
/// and performs no callbacks or suspensions. Reads must be in bounds.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_dense_window(
    ctx: *mut Context, source: u32, selector: u32, info: *mut u32,
) -> *const u8 {
    let (base, length, stride) = machine(ctx).dense_window(source as usize, selector as usize)
        .unwrap_or((std::ptr::null(), u32::MAX, 0));
    info.write(length);
    info.add(1).write(stride);
    base
}

/// Borrow a counted prefix of a live cursor, including its first i32
/// projection. Low 16 bits select the cursor, high 16 its scratch slot.
/// # Safety
/// `ctx` must be active. On success consume exactly `count` signed words
/// at 16-byte intervals before any managed operation, release, suspension
/// or other cursor use. Only terminal control checks may interrupt the loop.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_cursor_window(
    ctx: *mut Context, slots: u32, count: u32, alias: u32,
) -> *const u32 {
    machine(ctx).cursor_window((slots & 0xffff) as usize, (slots >> 16) as usize, count as usize, alias as usize)
        .unwrap_or(std::ptr::null())
}

/// Lend the rows of a table to a traversal that needs no iterator. `shape`
/// receives the row count and the row size, or a negative count on refusal.
/// # Safety
/// `ctx` must be active and `shape` disjoint writable storage. The bits of
/// `flags` are the lane of each projected column (4 bits each, zero if it is
/// not read), the pair projection (bit 8) and the first iterator argument
/// (bits 16-23). `scratch` counts and names dead slots. Until the traversal
/// ends, generated code must not write a table, call, release or suspend.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_table_rows(
    ctx: *mut Context, flags: u32, scratch: u64, shape: *mut [i32; 2],
) -> *const u8 {
    let (base, count, stride) = machine(ctx).table_rows(flags, scratch)
        .unwrap_or((std::ptr::null(), -1, 0));
    shape.write([count, stride]);
    base
}

/// Advance an iterator and read its scalar columns in one step. Zero refuses
/// without any effect except a due collection.
/// # Safety
/// `ctx` must be active and `bits` point to two writable words. The compiler
/// proves the slot numbers and that no other operation reads a scratch slot.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_cursor_row(ctx: *mut Context, flags: u32, slots: u64, bits: *mut [u64; 2]) -> i32 {
    let row = machine(ctx).cursor_row(flags, slots);
    if let Some(row) = row { bits.write(row); }
    i32::from(row.is_some())
}

/// Borrow a live accumulator for one compiler-proven arithmetic expression.
/// # Safety
/// `ctx` must be active. `values` points to three disjoint writable doubles.
/// On success, write one double to the result before any other call using
/// this context. Register IDs and dead scratch slots are verified by AOT.
#[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_cursor_numbers(
    ctx: *mut Context, slots: u32, scratch: u64, values: *mut [f64; 3],
) -> *mut f64 {
    machine(ctx).cursor_numbers(slots, scratch, &mut *values).unwrap_or(std::ptr::null_mut())
}

operation!(uvm_aot_invoke_array, 56);
operation!(uvm_aot_invoke_method, 57);
operation!(uvm_aot_invoke_method_array, 58);
operation!(uvm_aot_promise_op, 59);
operation!(uvm_aot_panic, 66);
operation!(uvm_aot_unwrap, 67);
operation!(uvm_aot_tag_test, 68);
operation!(uvm_aot_function_test, 85);
operation!(uvm_aot_closure_capture, 86);
// BOX uses uvm_aot_move. The representation change is a host-side fact.
operation!(uvm_aot_unbox, 70);
operation!(uvm_aot_struct_new, 72);

/// A successful fixed run publishes exactly this many independent identities.
pub const SCALAR_RUN_LENGTH: usize = 8;
/// Fixed-only allocation hint. Does not change the layout or object lifetime.
pub const ARRAY_CONSTRUCTION: u32 = 1 << 16;
/// The destination of `uvm_aot_alloc_scalar` holds a dead value. The call
/// replaces the `uvm_aot_release` before it.
pub const RETIRED_DESTINATION: u32 = 1 << 17;
/// The owner of `uvm_aot_place_scalar` is a captured variable, not a field.
pub const PLACE_IN_VARIABLE: usize = u32::MAX as usize;
/// The record of `uvm_aot_place_fields` has no prototype.
pub const NO_PROTOTYPE: usize = u32::MAX as usize;
/// A fixed SEQ_SET whose freshly constructed source dies at the next PC.
pub const ARRAY_MOVE_SOURCE: u32 = 1 << 16;
/// Fixed SEQ_SET passes a native i32 index. Consume the fresh source on
/// every successful store, including checked growth. Never clear it on error.
pub const ARRAY_INDEX_I32: u32 = 1 << 17;

/// Allocate the backing words for a compiler-proven sealed scalar record.
/// Null signifies a trap at STRUCT_NEW. The owner frame retains the record.
/// # Safety
/// Only trusted paired AOT code may use this entry. Write every field once
/// at its verified offset and width before any service call or branch out
/// of the initialization block. Never access the address afterwards.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_alloc_scalar(
    ctx: *mut Context, dst: u32, layout: u32,
) -> *mut u8 {
    let mut owner = machine(ctx);
    let register = (dst & !(ARRAY_CONSTRUCTION | RETIRED_DESTINATION)) as usize;
    match owner.alloc_scalar(register, layout as usize, dst & ARRAY_CONSTRUCTION != 0, dst & RETIRED_DESTINATION != 0) {
        Ok(address) => address,
        Err(message) => {
            owner.scalar_trap(message);
            std::ptr::null_mut()
        }
    }
}
/// Construct a scalar record in the captured variable or managed field that the
/// next instruction gives it to. Null changes nothing that the program can see
/// and requires both instructions.
/// # Safety
/// Only for a verified scalar-only layout, an adjacent, unconditional
/// CELL_SET or FIELD_SET of the record and a dead temporary after it. `field`
/// is `PLACE_IN_VARIABLE` or the operand of the FIELD_SET.
/// Fill every field immediately on success before any observable operation.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_place_scalar(
    ctx: *mut Context, dst: u32, layout: u32, owner: u32, field: u32,
) -> *mut u8 {
    machine(ctx).place_scalar(dst as usize, layout as usize, owner as usize, field as usize)
        .unwrap_or(std::ptr::null_mut())
}

/// `uvm_aot_place_scalar` for a record whose scalar fields come from the
/// frame, such as an instance of a class that is not sealed. One stands for
/// both instructions. Zero changes nothing that the program can see and
/// requires both.
/// # Safety
/// As for `uvm_aot_place_scalar`. `inputs` is the operand of the STRUCT_NEW.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_place_record(
    ctx: *mut Context, dst: u32, layout: u32, inputs: u32, owner: u32, field: u32,
) -> i32 {
    machine(ctx).renew_record(dst as usize, layout as usize, inputs as usize, Some((owner as usize, field as usize)))
        .into()
}

/// `uvm_aot_place_record` for a caller that has all scalar fields in native
/// locals. It writes each of them right after this call, at the offsets of the
/// layout. Null changes nothing that the program can see and requires both
/// instructions. The address stays valid like that of an open record view.
/// # Safety
/// As for `uvm_aot_place_scalar`. `prototype` is the first input of the STRUCT_NEW,
/// or `NO_PROTOTYPE` for the literal undefined.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_place_fields(
    ctx: *mut Context, dst: u32, layout: u32, prototype: u32, owner: u32, field: u32,
) -> *mut u8 {
    machine(ctx).place_fields(dst as usize, layout as usize, prototype as usize, owner as usize, field as usize)
        .unwrap_or(std::ptr::null_mut())
}

/// `uvm_aot_record_view` of the record in the captured variable `cell`. The
/// variable stays its only owner here, so nothing has to be released.
/// # Safety
/// The caller ends its use of the address before any instruction that can
/// store in a variable that holds references, or run application code.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_cell_view(ctx: *mut Context, cell: u32, want: u32) -> *mut u8 {
    machine(ctx).cell_view(cell as usize, want).unwrap_or(std::ptr::null_mut())
}

/// Attempt array-local construction. Null leaves the old element intact
/// and requires the original checked allocation and sequence operation.
/// # Safety
/// Only for a verified scalar-only layout and an adjacent, unconditional
/// indexed move from a dead temporary, without an intervening checkpoint.
/// Fill every field immediately on success before any observable operation.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_emplace_scalar(
    ctx: *mut Context, dst: u32, layout: u32, array: u32, index: u32,
) -> *mut u8 {
    machine(ctx).try_emplace_scalar(dst as usize, layout as usize, array as usize, index as usize)
        .unwrap_or(std::ptr::null_mut())
}

/// Try eight adjacent scalar publications. Null requires the original loop,
/// including each checked allocation, indexed store and checkpoint.
/// # Safety
/// Same owner and proof as uvm_aot_try_emplace_scalar for all eight lanes.
/// The compiler must exclude observable boundaries, intervening reads and
/// side exits. On success initialize all fields at the checked byte stride
/// immediately and discard the pointer before any other service call.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_try_emplace_run(
    ctx: *mut Context, dst: u32, layout: u32, array: u32, index: u32, stride: u32,
) -> *mut u8 {
    #[cfg(feature = "scalar-pages")]
    {
        machine(ctx).try_emplace_run(
            dst as usize, layout as usize, array as usize, index as usize, stride as usize,
        ).unwrap_or(std::ptr::null_mut())
    }
    #[cfg(not(feature = "scalar-pages"))]
    {
        let _ = (ctx, dst, layout, array, index, stride);
        std::ptr::null_mut()
    }
}

operation!(uvm_aot_field_get, 73);
operation!(uvm_aot_field_set, 74);
operation!(uvm_aot_seq_get, 81);
operation!(uvm_aot_seq_set, 82);
operation!(uvm_aot_seq_at, 83);
operation!(uvm_aot_seq_op, 84);

// Generators resume directly at a verified native continuation.
macro_rules! generator_operation {
    ($name:ident, $opcode:literal) => {
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        #[no_mangle]
        pub unsafe extern "C" fn $name(ctx: *mut Context, a: u32, b: u32, c: u32) -> i32 {
            machine(ctx).perform::<$opcode>(a as usize, b as usize, c as usize)
        }
    };
}
generator_operation!(uvm_aot_generator_call, 61);
generator_operation!(uvm_aot_generator_start, 62);
generator_operation!(uvm_aot_generator_yield, 63);
generator_operation!(uvm_aot_generator_resume, 64);

#[cfg(not(target_os = "espidf"))]
impl Package {
    /// The host needs the entry point for startup memory analysis even if
    /// it is synchronous and only other functions contain await sites.
    pub fn aot_startup(&self) -> Option<usize> {
        self.startup
    }
}
