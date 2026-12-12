// SilicTS fatal UVM38 diagnostics. Project license not selected.
// Keep diagnostics on the cold edge. These are VM traps, never user throws.
pub(crate) const UNWRAP: u8 = 1;
const UNREACHABLE: u8 = 2;
const MISSING_KEY: u8 = 3;

// The host-v1 table in tools/debug-firmware.mjs expands these six IDs.
// Select the literal before formatting so the other text is never linked.
#[cfg(all(target_os = "espidf", feature = "host-panic-sites"))]
macro_rules! diagnostic {
    ($code:literal, $message:literal) => { $code };
}
#[cfg(not(all(target_os = "espidf", feature = "host-panic-sites")))]
macro_rules! diagnostic {
    ($code:literal, $message:literal) => { $message };
}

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
