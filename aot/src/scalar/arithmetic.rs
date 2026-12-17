// SilicTS scalar arithmetic emission proofs. Project license not selected.
use super::{fp, verified_kind, Function, Kind, NativeUses, Operation, Program};
use crate::primitive::{decode, signed, width, Proof};

#[derive(Clone, Copy)]
pub(super) struct Plan {
    pub(super) fences: fp::Fences,
    pub(super) integer: Proof,
}

fn operands(op: Operation) -> Option<(u8, u8, usize, usize)> {
    let Operation::Value { opcode: 60, b, c, .. } = op else { return None };
    let (kind, selector, rhs) = decode(c);
    match (kind, selector) {
        (1..=8, 10 | 11) | (2 | 4 | 6 | 8, 4 | 5) => Some((kind, selector, b, rhs)),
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
        || !f.blocks.iter().any(|b| {
            operands(b.operation).is_some()
                || f.bindings.machine_numbers && matches!(b.operation,
                    Operation::Value { opcode: 60, c, .. } if matches!(decode(c).1, 23..=25))
        })
    {
        return plans;
    }
    if f.bindings.machine_numbers {
        crate::integer::machine_proofs(program, f, |pc, proof| plans[pc].integer = proof);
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
        let Some((k, op, lhs, rhs)) = operands(block.operation) else { continue };
        if kind(rhs) != Some(k) {
            continue;
        }
        plan.integer = match (op, ranges[rhs]) {
            (10 | 11, Some((lo, hi))) if lo >= 0 && hi < i128::from(width(k)) => Proof::ShiftInRange,
            (4 | 5, divisor) if signed(k) => {
                // Only MIN / -1 and MIN % -1 overflow. Either exclusion
                // suffices, independently of the divisor's nonzero proof.
                let min = -(1i128 << (width(k) - 1));
                let excludes_min = kind(lhs) == Some(k) && ranges[lhs].is_some_and(|(lo, _)| lo > min);
                if excludes_min || divisor.is_some_and(|(lo, hi)| lo > -1 || hi < -1) {
                    Proof::NoSignedOverflow
                } else {
                    Proof::None
                }
            }
            _ => Proof::None,
        };
    }
    plans
}
