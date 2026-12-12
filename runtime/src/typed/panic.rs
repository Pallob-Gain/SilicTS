// SilicTS fatal UVM38 diagnostics. Project license not selected.
// Keep diagnostics on the cold edge. These are VM traps, never user throws.
pub(crate) const UNWRAP: u8 = 1;
const UNREACHABLE: u8 = 2;
const MISSING_KEY: u8 = 3;

pub(crate) fn valid(kind: usize) -> bool {
    matches!(u8::try_from(kind), Ok(UNWRAP | UNREACHABLE | MISSING_KEY))
}

#[cold]
pub(crate) fn error(kind: u8) -> String {
    match kind {
        UNWRAP => "panic: unwrap of null or undefined",
        UNREACHABLE => "panic: reached unreachable code",
        MISSING_KEY => "panic: missing required key",
        _ => "invalid panic kind",
    }
    .into()
}

#[cold]
pub(crate) fn typed_violation() -> String {
    "panic: typed violation".into()
}

#[cold]
pub(crate) fn index(index: f64, length: usize) -> String {
    format!("panic: index {index:?} outside sequence of length {length}")
}

#[cold]
pub(crate) fn wide_index(index: crate::primitives::Primitive, length: usize) -> String {
    format!("panic: index {} outside sequence of length {length}", index.display())
}

#[cold]
pub(crate) fn length(requested: f64, current: usize) -> String {
    format!("panic: invalid array length {requested:?} for length {current}")
}
