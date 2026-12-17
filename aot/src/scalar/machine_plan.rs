// SilicTS checked machine-number operations. Project license not selected.
use super::{arithmetic, machine, primitive, Kind};
use std::fmt::Write;

pub(super) fn kind(code: u8) -> Kind {
    match code {
        0 => Kind::Number,
        1..=9 => Kind::Primitive(code),
        12 => Kind::Bool,
        _ => Kind::Dynamic,
    }
}

fn code(kind: Kind) -> Option<u8> {
    match kind {
        Kind::Number => Some(0),
        Kind::Primitive(k @ 1..=9) => Some(k),
        _ => None,
    }
}

fn operands(c: usize, kinds: &[Kind], b: usize) -> Option<(u8, Option<u8>)> {
    let (_, op, r) = primitive::decode(c);
    let rhs = if primitive::unary(op) { None } else { Some(code(kinds[r])?) };
    Some((code(kinds[b])?, rhs))
}

pub(super) fn select(c: usize, kinds: &[Kind], b: usize, nonzero: bool) -> Option<Kind> {
    let (left, right) = operands(c, kinds, b)?;
    machine::pure(c, left, right, nonzero).map(kind)
}

pub(super) fn emit(out: &mut String, c: usize, kinds: &[Kind], b: usize, pc: usize, plan: arithmetic::Plan) -> String {
    let (left, right) = operands(c, kinds, b).expect("checked native operands");
    if right.is_some() {
        let r = c >> 16;
        writeln!(out, "  %right_{pc} = load {}, ptr %r{r}", kinds[r].llvm()).unwrap();
    }
    // Only operations accepted by select() are emitted. Integer division
    // reached this point only with a separate proof of a nonzero divisor.
    machine::emit_with_proof(out, c, left, right, pc, true, plan).expect("checked native selector")
}
