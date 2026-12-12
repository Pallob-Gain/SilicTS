// SilicTS fatal UVM38 diagnostics. Project license not selected.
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

pub(crate) fn valid(kind: usize) -> bool {
    matches!(u8::try_from(kind), Ok(UNWRAP | UNREACHABLE | MISSING_KEY))
}

#[cold]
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
pub(crate) fn typed_violation() -> String {
    diagnostic!("P4", "panic: typed violation").into()
}

#[cold]
pub(crate) fn index(index: f64, length: usize) -> String {
    format!(diagnostic!("P5 {:?} {}", "panic: index {:?} outside sequence of length {}"), index, length)
}

#[cold]
pub(crate) fn wide_index(index: crate::primitives::Primitive, length: usize) -> String {
    format!(diagnostic!("P5 {} {}", "panic: index {} outside sequence of length {}"), index.display(), length)
}

#[cold]
pub(crate) fn length(requested: f64, current: usize) -> String {
    format!(diagnostic!("P6 {:?} {}", "panic: invalid array length {:?} for length {}"), requested, current)
}
