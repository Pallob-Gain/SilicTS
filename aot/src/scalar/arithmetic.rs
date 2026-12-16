// SilicTS scalar arithmetic emission proofs. Project license not selected.
use super::{fp, verified_kind, Function, Kind, NativeUses, Operation, Program};
use crate::primitive::{decode, signed, width, Proof};

#[derive(Clone, Copy)]
pub(super) struct Plan {
    pub(super) fences: fp::Fences,
    pub(super) integer: Proof,
}

fn operand(op: Operation) -> Option<(u8, u8, usize)> {
    let Operation::Value { opcode: 60, c, .. } = op else { return None };
    match decode(c) {
        x @ (1..=8, 10 | 11, _) => Some(x),
        x @ (2 | 4 | 6 | 8, 4 | 5, _) => Some(x),
        _ => None,
    }
}

// Use whole-function facts in kernels, ordinary bodies and budgeted blocks.
// A missing representation or an unproved predecessor keeps the original IR.
// Division by zero is independently ruled out by scalar eligibility.
pub(super) fn plan(program: &Program, f: &Function) -> Vec<Plan> {
    let mut plans: Vec<_> = fp::plan(program, f)
        .into_iter()
        .map(|fences| Plan { fences, integer: Proof::None })
        .collect();
    if program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION
        || f.is_async || f.is_generator || !f.suspensions.is_empty()
        || !f.blocks.iter().any(|b| operand(b.operation).is_some())
    {
        return plans;
    }
    let Some(live) = NativeUses::all(f) else { return plans };
    let kind = |r| match verified_kind(f, r) {
        Some(Kind::Primitive(k @ 1..=8)) => Some(k),
        _ => None,
    };
    let mut ranges = vec![None; f.registers];
    crate::integer::for_each_proven_interval(program, f, &live, kind, |r, lo, hi| {
        ranges[r] = Some((lo, hi));
    });
    for (block, plan) in f.blocks.iter().zip(&mut plans) {
        let Some((k, op, rhs)) = operand(block.operation) else { continue };
        if kind(rhs) != Some(k) {
            continue;
        }
        let Some((lo, hi)) = ranges[rhs] else { continue };
        plan.integer = match op {
            10 | 11 if lo >= 0 && hi < i128::from(width(k)) => Proof::ShiftInRange,
            4 | 5 if signed(k) && (lo > -1 || hi < -1) => Proof::ExcludesMinusOne,
            _ => Proof::None,
        };
    }
    plans
}
