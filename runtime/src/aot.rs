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
/// Additive registration contract for independently verified UVM38 code.
/// This feature word is separate from the package's type-section flags.
pub const TYPED_ABI_VERSION: u32 = 9;
pub const FEATURE_TYPED: u32 = 1;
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

/// Stable scalar-call wire representation. Tags 1..10 are primitive kinds,
/// 11 is an ordinary Number, and 12 is a Boolean; reserved must be zero.
#[repr(C, align(8))]
#[derive(Clone, Copy, Debug, Default)]
pub struct RawScalar {
    pub bits: u64,
    pub tag: u32,
    pub reserved: u32,
}

pub type ScalarFunction = unsafe extern "C" fn(*const RawScalar, *mut RawScalar) -> i32;
pub const SCALAR_KERNEL_VERSION: u32 = 2;
pub const MAX_SCALAR_KERNEL_DEPTH: usize = 8;
/// A size-limited native module may decline an optional adapter without effects.
pub const SCALAR_DECLINED: i32 = 4;
/// A producer completed successfully and wrote the managed result. Unlike
/// SCALAR_DECLINED, the operation must never be repeated on this status.
pub const SCALAR_MISMATCH: i32 = 4;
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
        super::Value::Primitive(p) => (p.kind, p.bits),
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

/// Trusted adapter for a checked, pure, straight-line scalar function prefix.
#[derive(Clone, Copy, Debug)]
pub struct ScalarKernel {
    pub version: u32,
    pub parameters: &'static [u32],
    pub result: u32,
    /// Expanded original instruction count, including every nested call body.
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
    pub modern_values: bool,
    pub name: String,
    pub registers: usize,
    pub code: Vec<Instruction>,
    pub handlers: Vec<Handler>,
    pub handler_at: Vec<Option<usize>>,
}

/// Format of trusted build-time execution metadata and of the stripped image it
/// describes, independent of the AOT ABI. Version 2 removed instruction bytes,
/// exception records and identity checksums from the embedded image.
pub const FIXED_EXECUTION_VERSION: u32 = 2;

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

#[derive(Debug)]
pub struct FixedFunction {
    pub instructions: u32,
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
    pub functions: &'static [FixedFunction],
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

    fn typed(self, package: &Package) -> Option<u64> {
        match self {
            Self::Checked(calculate, true) => Some(calculate(package, FEATURE_TYPED)),
            Self::Fixed(value, true) => Some(value),
            _ => None,
        }
    }
}

impl FixedFunction {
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
    RecordLayout(Vec<(String, u8)>),
    Symbol(u8),
    Bool(bool),
    String(String),
}

/// An owned inspection snapshot. Editing it cannot change a verified package.
#[derive(Clone, Debug)]
pub struct Program {
    pub abi_version: u32,
    pub fingerprint: u64,
    pub constants: Vec<Constant>,
    pub functions: Vec<Function>,
}

/// Trusted, statically linked native functions for one verified program.
#[derive(Clone, Debug)]
pub struct CompiledProgram {
    pub(crate) fingerprint: u64,
    pub(crate) functions: Vec<NativeFunction>,
    pub(crate) scalar_kernels: Vec<Option<ScalarKernel>>,
    // Sparse immutable metadata remains in flash and is shared by thread clones.
    property_kernels: &'static [(u32, PropertyKernel)],
    // Zero selects ABI v8. The ABI v9 feature word is checked at attach.
    features: u32,
    // Native code without the explicit-budget strict path (fixed firmware).
    fast_only: bool,
}

impl CompiledProgram {
    /// Attach trusted native code generated for the indicated executable IR.
    ///
    /// # Safety
    /// Every function must implement the registration's ABI (v8 by default or
    /// v9 with matching typed features), use only its matching verified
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
    pub unsafe fn new(fingerprint: u64, functions: Vec<NativeFunction>) -> Self {
        Self {
            fingerprint,
            scalar_kernels: vec![None; functions.len()],
            property_kernels: &[],
            functions,
            features: 0,
            fast_only: false,
        }
    }

    /// Attach optional scalar adapters derived from the same verified package.
    /// # Safety
    /// The `new` contract applies. Each adapter must have the declared exact
    /// scalar signature and execute the complete indicated nontrapping prefix,
    /// ending at RETURN, without allocation, callbacks, captures or side effects.
    pub unsafe fn new_with_scalar_kernels(
        fingerprint: u64,
        functions: Vec<NativeFunction>,
        scalar_kernels: Vec<Option<ScalarKernel>>,
    ) -> Self {
        Self {
            fingerprint,
            property_kernels: &[],
            functions,
            scalar_kernels,
            features: 0,
            fast_only: false,
        }
    }

    /// Attach optional scalar and own-data property proofs for the same package.
    /// # Safety
    /// The `new_with_scalar_kernels` contract applies. Every property descriptor
    /// must come from a host proof of the complete canonical accessor-aware
    /// helper, including its fallback branch. Runtime guards preserve aliases,
    /// descriptors, quotas, cancellation and original instruction accounting.
    /// Matching a source name or TypeScript annotation is not a valid proof.
    pub unsafe fn new_with_kernels(
        fingerprint: u64,
        functions: Vec<NativeFunction>,
        scalar_kernels: Vec<Option<ScalarKernel>>,
        property_kernels: &'static [(u32, PropertyKernel)],
    ) -> Self {
        Self {
            fingerprint,
            functions,
            scalar_kernels,
            property_kernels,
            features: 0,
            fast_only: false,
        }
    }

    /// Select ABI v9 for native functions generated with the matching typed
    /// fingerprint. Missing and unknown bits must never fall back to ABI v8.
    pub fn with_typed_features(mut self, features: u32) -> Result<Self, String> {
        if features != FEATURE_TYPED {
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

    pub(crate) fn property_kernel(&self, function: usize) -> Option<PropertyKernel> {
        let function = u32::try_from(function).ok()?;
        self.property_kernels
            .binary_search_by_key(&function, |(id, _)| *id)
            .ok()
            .map(|index| self.property_kernels[index].1)
    }

    pub(crate) fn validate(&self, package: &Package) -> Result<(), String> {
        if self.functions.len() != package.functions.len()
            || self.scalar_kernels.len() != self.functions.len()
            || self.property_kernels.len() > self.functions.len()
            || match self.features {
                0 => self.fingerprint != package.identity.get(package),
                FEATURE_TYPED => Some(self.fingerprint) != package.identity.typed(package),
                _ => true,
            }
        {
            return Err("native code does not match the verified package".into());
        }
        for (function, kernel) in package.functions.iter().zip(&self.scalar_kernels) {
            let Some(kernel) = kernel else {
                continue;
            };
            let count = kernel.instructions as usize;
            if kernel.version != SCALAR_KERNEL_VERSION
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
                || function.is_async
                || function.is_generator
                || function.captures != 0
                || function.receives_this
                || function.rest_index.is_some()
                || function.handler_count() != 0
            {
                return Err("invalid native scalar kernel metadata".into());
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
                || !function.modern_values
            {
                return Err("invalid native property kernel metadata".into());
            }
        }
        Ok(())
    }
}

impl Package {
    /// Only the checked loader can supply the ABI v9 identity to the emitter.
    /// The fixed loader accepts a host-derived identity and cannot issue one.
    #[cfg(not(target_os = "espidf"))]
    pub fn aot_typed_fingerprint(&self) -> Option<u64> {
        match self.identity {
            Identity::Checked(_, true) => self.identity.typed(self),
            _ => None,
        }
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
        (rep != super::typed::Rep::Dyn).then(|| rep.id())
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
            Rep::Number | Rep::Bool | Rep::String | Rep::Primitive(_) => Some(true),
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
                .constants
                .iter()
                .map(|constant| match constant {
                    super::Value::Undefined => Constant::Undefined,
                    super::Value::Null => Constant::Null,
                    super::Value::Number(value) => Constant::Number(*value),
                    super::Value::Primitive(value) => Constant::Primitive {
                        kind: value.kind,
                        bits: value.bits,
                    },
                    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                    super::Value::BigInt(value) => Constant::BigInt(value.display()),
                    #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
                    super::Value::RegExpProgram(value) => Constant::RegExp(value.encode()),
                    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                    super::Value::RecordLayout(value) => Constant::RecordLayout(
                        value
                            .fields()
                            .iter()
                            .map(|field| (field.key.to_string(), field.kind))
                            .collect(),
                    ),
                    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                    super::Value::Symbol(id) => Constant::Symbol(*id),
                    super::Value::Bool(value) => Constant::Bool(*value),
                    super::Value::String(value) => Constant::String(value.clone()),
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
                    modern_values: function.modern_values,
                    name: function.name.clone(),
                    registers: function.registers,
                    code: function
                        .code
                        .iter()
                        .map(|instruction| Instruction {
                            opcode: instruction.opcode,
                            a: instruction.a,
                            b: instruction.b,
                            c: instruction.c,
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
    struct Identity(u64);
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
                super::Value::Primitive(value) => {
                    self.number(5);
                    self.number(value.kind as usize);
                    self.bytes(&value.bits.to_le_bytes());
                }
                #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                super::Value::BigInt(value) => {
                    self.number(6);
                    self.text(&value.display());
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
                    self.number(value.len());
                    for field in value.fields() {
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
    let mut hash = Identity(0xcbf29ce484222325);
    if features == FEATURE_TYPED {
        hash.number(TYPED_ABI_VERSION as usize);
        hash.number(features as usize);
    } else {
        // Preserve the v8 identity byte for byte, including rollback builds.
        hash.number(ABI_VERSION as usize);
    }
    hash.number(package.constants.len());
    for value in &package.constants {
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
        if function.modern_values {
            hash.number(13);
            hash.number(usize::from(function.receives_this));
            hash.number(function.rest_index.unwrap_or(255));
        }
        hash.number(function.registers);
        #[cfg(not(target_os = "espidf"))]
        if features == FEATURE_TYPED {
            let reps = function.register_reps.as_deref().expect("verified UVM38 register table");
            hash.number(reps.len());
            for rep in reps {
                hash.number(rep.id() as usize);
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
    for import in &package.native_imports {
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
unsafe fn machine<'a>(ctx: *mut Context) -> &'a mut Machine<'a> {
    &mut *ctx.cast::<Machine<'a>>()
}

/// Charge one original instruction and record its diagnostic position.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_tick(ctx: *mut Context, function: u32, pc: u32) -> i32 {
    machine(ctx).tick(function as usize, pc as usize)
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
    Machine::position(ctx.cast::<Machine<'_>>())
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
    let frame = machine(ctx);
    if frame.checkpoint(function as usize, frame.resume_pc(), 0) != OK {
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
    let frame = machine(ctx);
    if frame.checkpoint(function as usize, frame.resume_pc(), 0) != OK {
        return std::ptr::null_mut();
    }
    if count > u32::from(u8::MAX) + 1 {
        frame.scalar_trap("native scalar entry exceeds 256 slots".into());
        return std::ptr::null_mut();
    }
    for slot in 0..count as usize {
        let (tag, value) = frame.input_scalar(usize::from(registers.add(slot).read()));
        tags.add(slot).write(tag);
        bits.add(slot).write(value);
    }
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

/// Account for completed pure instructions and poll control before `next_pc`.
/// This never charges a pending effect or feeds an application watchdog.
/// # Safety
/// The caller must account for each completed instruction exactly once, flush
/// live scalar locals before a managed operation observes them, and execute no
/// more than MAX_CHECKPOINT_INSTRUCTIONS between checks. See the module contract.
#[no_mangle]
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
    let machine = machine(ctx);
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
    let machine = machine(ctx);
    if kind > 255 {
        return machine.scalar_trap("invalid primitive numeric kind".into());
    }
    match super::primitives::Primitive::new(kind as u8, bits) {
        Ok(value) => machine.set_scalar(register as usize, super::Value::Primitive(value)),
        Err(error) => machine.scalar_trap(error),
    }
}

/// Read a managed Boolean: 0=false, 1=true, 2=trap.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_get_bool(ctx: *mut Context, register: u32) -> i32 {
    machine(ctx).condition(register as usize)
}

/// Materialize a native Boolean local; only 0 and 1 are valid Boolean encodings.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_set_bool(ctx: *mut Context, register: u32, value: u32) -> i32 {
    let machine = machine(ctx);
    match value {
        0 | 1 => machine.set_scalar(register as usize, super::Value::Bool(value == 1)),
        _ => machine.scalar_trap("invalid native Boolean".into()),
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

/// Prepare bounded managed parameters before a direct native function call.
/// # Safety
/// See the module's native execution contract.
#[no_mangle]
pub unsafe extern "C" fn uvm_aot_prepare_call(
    ctx: *mut Context,
    callee: u32,
    destination: u32,
    window: u32,
) -> i32 {
    machine(ctx).prepare_call(callee as usize, destination as usize, window as usize)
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
        helper.modern_values = true;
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
        for field in 0..8 {
            package.functions[0] = template.clone();
            let function = &mut package.functions[0];
            match field {
                0 => function.arity = 1,
                1 => function.registers = 11,
                2 => function.instruction_count = 12,
                3 => function.is_async = true,
                4 => function.captures = 1,
                5 => function.receives_this = true,
                6 => function.rest_index = Some(0),
                _ => function.modern_values = false,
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
scalar_operation!(uvm_aot_buffer_get_scalar, 54);
scalar_operation!(uvm_aot_primitive_scalar, 60);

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
operation!(uvm_aot_async_call, 41);
operation!(uvm_aot_await, 42);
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
operation!(uvm_aot_invoke_array, 56);
operation!(uvm_aot_invoke_method, 57);
operation!(uvm_aot_invoke_method_array, 58);
operation!(uvm_aot_promise_op, 59);
operation!(uvm_aot_panic, 66);
operation!(uvm_aot_unwrap, 67);
operation!(uvm_aot_tag_test, 68);
// BOX uses uvm_aot_move. The representation change is a host-side fact.
operation!(uvm_aot_unbox, 70);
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
