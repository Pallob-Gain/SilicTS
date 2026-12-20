// SilicTS fatal execution diagnostics. Project license not selected.
// Keep diagnostics on the cold edge. These are VM traps, never user throws.
pub(crate) const UNWRAP: u8 = 1;
const UNREACHABLE: u8 = 2;
const MISSING_KEY: u8 = 3;

// The host-v1 table in tools/debug-firmware.mjs expands the P and C codes.
// Select the literal before formatting so the other text is never linked.
#[cfg(all(target_os = "espidf", feature = "host-panic-sites"))]
macro_rules! diagnostic {
    ($code:literal, $message:literal) => { $code };
}
#[cfg(not(all(target_os = "espidf", feature = "host-panic-sites")))]
macro_rules! diagnostic {
    ($code:literal, $message:literal) => { $message };
}

// Fatal execution traps have no user-visible catch path. The paired
// host tool checks this table against its own expansions in source-debug.
pub(crate) const CHECKPOINT_BUDGET: &str = diagnostic!("C1", "optimized native checkpoints require an unlimited instruction budget");
pub(crate) const CHECKPOINT_SIZE: &str = diagnostic!("C2", "native checkpoint exceeds 256 instructions");
pub(crate) const BAD_PC: &str = diagnostic!("C3", "instruction pointer out of bounds");
pub(crate) const BAD_PROJECTION: &str = diagnostic!("C4", "invalid native reference projection");
pub(crate) const UNEXPECTED_CATCH: &str = diagnostic!("C5", "native catch without an application exception");
pub(crate) const UNEXPECTED_RETURN: &str = diagnostic!("C6", "native return without a caller");
pub(crate) const NO_RESULT: &str = diagnostic!("C7", "native function returned without a value");
pub(crate) const CALL_STATUS: &str = diagnostic!("C8", "invalid native function status");
pub(crate) const BAD_IMPORT: &str = diagnostic!("C9", "invalid native import");
pub(crate) const BAD_ARGUMENTS: &str = diagnostic!("C10", "invalid native call arguments");
pub(crate) const BAD_COMPLETION: &str = diagnostic!("C11", "invalid native execution completion");
pub(crate) const BAD_REGISTER: &str = diagnostic!("C12", "invalid register");
pub(crate) const BAD_CALL_WINDOW: &str = diagnostic!("C13", "invalid call arguments");
pub(crate) const BAD_CALL_TARGET: &str = diagnostic!("C14", "invalid call target");
pub(crate) const BAD_JSON_ARGUMENTS: &str = diagnostic!("C15", "invalid JSON decode arguments");
pub(crate) const BAD_BUFFER_WINDOW: &str = diagnostic!("C16", "invalid buffer arguments");
pub(crate) const BAD_BUFFER_ARITY: &str = diagnostic!("C17", "invalid buffer operation arguments");
pub(crate) const BAD_SCALAR_OPERATION: &str = diagnostic!("C18", "invalid scalar operation");
pub(crate) const BAD_JSON_OPERATION: &str = diagnostic!("C19", "invalid native JSON operation");
pub(crate) const BAD_VALUE_WINDOW: &str = diagnostic!("C20", "invalid ordinary value arguments");
pub(crate) const BAD_SWITCH_WINDOW: &str = diagnostic!("C21", "invalid string switch arguments");
pub(crate) const BAD_LIST_WINDOW: &str = diagnostic!("C22", "invalid number list arguments");
pub(crate) const BAD_NUMERIC_SOURCE: &str = diagnostic!("C23", "invalid numeric source");
pub(crate) const BAD_OPCODE: &str = diagnostic!("C24", "invalid opcode");
#[cfg(all(target_os = "espidf", feature = "fixed-aot"))]
pub(crate) const REQUIRE_NATIVE: &str = diagnostic!("C25", "fixed AOT firmware requires native execution");
pub(crate) const INSTRUCTION_LIMIT: &str = diagnostic!("C26", "instruction budget exhausted");
pub(crate) const SCALAR_ENTRY_LIMIT: &str = diagnostic!("C27", "native scalar entry exceeds 256 slots");
pub(crate) const BAD_NATIVE_BOOL: &str = diagnostic!("C28", "invalid native Boolean");
pub(crate) const WORKER_RESOURCES: &str = diagnostic!("C29", "mounted application resources cannot be accessed from a worker thread");
pub(crate) const LOCKED_AWAIT: &str = diagnostic!("C30", "cannot await while holding a thread mutex or Shared update lock");
pub(crate) const WORKER_IMPORT: &str = diagnostic!("C31", "native binding is not transferable to an application worker thread");
pub(crate) const IMPORT_ARITY: &str = diagnostic!("C32", "native call argument count mismatch");
pub(crate) const CALL_DEPTH: &str = diagnostic!("C33", "call stack depth exceeds 32 frames");
pub(crate) const UNASSIGNED_REGISTER: &str = diagnostic!("C34", "uninitialized register");
pub(crate) const UNVERIFIED_CLOCK: &str = diagnostic!("C35", "unverified clock collection hint");
pub(crate) const BAD_CONTINUATION: &str = diagnostic!("C36", "invalid strict native continuation");
pub(crate) const BAD_KERNEL_RESULT: &str = diagnostic!("C37", "invalid native scalar kernel result");
pub(crate) const BAD_ASYNC_EXECUTION: &str = diagnostic!("C38", "invalid async execution completion");
pub(crate) const BAD_ASYNC_STATUS: &str = diagnostic!("C39", "invalid async status");
pub(crate) const MISSING_ASYNC_THROW: &str = diagnostic!("C40", "missing async exception");
pub(crate) const BAD_ASYNC_WINDOW: &str = diagnostic!("C41", "invalid async argument window");
pub(crate) const BAD_ASYNC_OPERATION: &str = diagnostic!("C42", "invalid async operation");
pub(crate) const BAD_ASYNC_COMPLETION: &str = diagnostic!("C43", "invalid async completion");
pub(crate) const BAD_COLLECTION_FLAG: &str = diagnostic!("C44", "invalid collection receiver flag");
pub(crate) const BAD_CAPTURES: &str = diagnostic!("C45", "closure capture count mismatch");
pub(crate) const BAD_CELL: &str = diagnostic!("C46", "expected a captured variable");
pub(crate) const MISSING_RECEIVER: &str = diagnostic!("C47", "missing method receiver");
pub(crate) const MISSING_ARGUMENT_ARRAY: &str = diagnostic!("C48", "missing argument array");
pub(crate) const BAD_THREAD_WINDOW: &str = diagnostic!("C49", "invalid thread arguments");
pub(crate) const BAD_ITERATOR_METHOD: &str = diagnostic!("C50", "invalid iterator builtin method");
pub(crate) const GENERATOR_LIMIT: &str = diagnostic!("C51", "generator storage exceeds 4 MiB");

pub(crate) fn valid(kind: usize) -> bool {
    matches!(u8::try_from(kind), Ok(UNWRAP | UNREACHABLE | MISSING_KEY))
}

#[cold]
#[inline(never)]
pub(crate) fn error(kind: u8) -> String {
    match kind {
        UNWRAP => diagnostic!("P1", "panic: unwrap of null or undefined"),
        UNREACHABLE => diagnostic!("P2", "panic: reached unreachable code"),
        MISSING_KEY => diagnostic!("P3", "panic: missing required key"),
        _ => "invalid panic kind",
    }
    .into()
}

#[cold]
#[inline(never)]
pub(crate) fn typed_violation() -> String {
    diagnostic!("P4", "panic: typed violation").into()
}

#[cold]
#[inline(never)]
pub(crate) fn index(index: f64, length: usize) -> String {
    format!(diagnostic!("P5 {:?} {}", "panic: index {:?} outside sequence of length {}"), index, length)
}

#[cold]
#[inline(never)]
pub(crate) fn wide_index(index: crate::primitives::Primitive, length: usize) -> String {
    format!(diagnostic!("P5 {} {}", "panic: index {} outside sequence of length {}"), index.display(), length)
}

#[cold]
#[inline(never)]
pub(crate) fn length(requested: f64, current: usize) -> String {
    format!(diagnostic!("P6 {:?} {}", "panic: invalid array length {:?} for length {}"), requested, current)
}
