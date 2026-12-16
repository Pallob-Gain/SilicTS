// SilicTS fixed-width induction in bounded native calls. Project license not selected.
use super::{writes, Function, Operation, Program, MAX_SCALAR_KERNEL_INSTRUCTIONS};
use crate::primitive;
use uvm_runtime::aot::Constant;

#[derive(Clone, Copy)]
enum Known {
    Bits(u8, u64),
    Flag(bool),
}

fn evaluate(program: &Program, op: Operation, state: &[Option<Known>]) -> Option<Known> {
    use Known::*;
    match op {
        Operation::Value { opcode: 0, b, .. } => match *program.constants.get(b)? {
            Constant::Primitive {
                kind: kind @ 1..=8,
                bits,
            } if primitive::valid_constant(kind, bits) => Some(Bits(kind, bits)),
            _ => None,
        },
        Operation::Value { opcode: 3, b, .. } => state[b],
        Operation::Value {
            opcode: 60, b, c, ..
        } => {
            let (kind, operation, right) = primitive::decode(c);
            let Bits(left_kind, x) = state[b]? else {
                return None;
            };
            if kind != left_kind {
                return None;
            }
            if operation == 0 {
                return state[b];
            } // Same-kind copy.
            if !matches!(operation, 1 | 2 | 12..=14) {
                return None;
            }
            let Bits(right_kind, y) = state[right]? else {
                return None;
            };
            if kind != right_kind {
                return None;
            }
            let width = primitive::width(kind);
            let mask = u64::MAX >> (64 - width);
            // Flipping the sign bit maps signed order to unsigned order.
            let bias = if primitive::signed(kind) {
                1u64 << (width - 1)
            } else {
                0
            };
            match operation {
                1 => Some(Bits(kind, x.wrapping_add(y) & mask)),
                2 => Some(Bits(kind, x.wrapping_sub(y) & mask)),
                12 => Some(Flag(x == y)),
                13 => Some(Flag((x ^ bias) < (y ^ bias))),
                14 => Some(Flag((x ^ bias) <= (y ^ bias))),
                _ => None,
            }
        }
        _ => None,
    }
}

// Called only after flow::check proves the scalar DAG and a single backedge.
// Trace the control path at build time, without evaluating argument data.
// Every branch must be decided by exact-width constants. Never unroll the
// emitted loop. bounded_work independently charges the body and all callees.
pub(super) fn primitive_turns(
    program: &Program,
    f: &Function,
    head: usize,
    back: usize,
) -> Option<usize> {
    if !f
        .blocks
        .iter()
        .any(|b| matches!(b.operation, Operation::Value { opcode: 60, .. }))
    {
        return None;
    }
    let mut state = vec![None; f.registers];
    let mut pc = 0;
    let mut turns = 0;
    for _ in 0..MAX_SCALAR_KERNEL_INSTRUCTIONS {
        let op = f.blocks.get(pc)?.operation;
        match op {
            Operation::Return { .. } => return Some(turns),
            Operation::Jump { target } => {
                if pc == back && target == head {
                    turns += 1;
                }
                pc = target;
            }
            Operation::Branch {
                register,
                when_false,
            } => {
                let Known::Flag(test) = state[register]? else {
                    return None;
                };
                pc = if test { pc + 1 } else { when_false };
            }
            _ => {
                let [first, second] = writes(op);
                if second.is_some() {
                    return None;
                }
                if let Some(dst) = first {
                    // An opaque operation (including a call) kills an old
                    // constant even when it reuses a physical counter slot.
                    state[dst] = evaluate(program, op, &state);
                }
                pc += 1;
            }
        }
    }
    None
}
