// SilicTS native scalar writeback analysis. Project license not selected.
// Only proven native locals with no managed definitions enter this pass.
// The default plan already handles all other registers, including the old
// value of a managed destination when a helper throws before assigning it.
use super::{Analysis, Function, Operation, MAX_BRIDGE_SLOTS};
use crate::values::{reads, successors};
use std::collections::VecDeque;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
struct Slots([u64; 4]);

impl Slots {
    fn add(&mut self, r: usize) {
        self.0[r / 64] |= 1 << (r % 64);
    }
    fn remove(&mut self, r: usize) {
        self.0[r / 64] &= !(1 << (r % 64));
    }
    fn has(self, r: usize) -> bool {
        self.0[r / 64] & (1 << (r % 64)) != 0
    }
    fn merge(&mut self, other: Self) -> bool {
        let before = *self;
        for (out, bits) in self.0.iter_mut().zip(other.0) {
            *out |= bits;
        }
        *self != before
    }
}

// Use the verifier's selector domains and the shared operand roles. A new
// opcode, suspension or unclassified selector keeps the original plan.
// SEQ_GET/SET/AT use individual operands, SEQ_OP a one-based source, unlike
// the packed windows used by VALUE_OP, BUFFER_OP, captures and calls.
fn classified(op: Operation, machine: bool) -> bool {
    match op {
        Operation::Value { opcode, b, c, .. } => match opcode {
            54 if machine => uvm_runtime::aot::valid_machine_buffer(b, c >> 16),
            54 => uvm_runtime::valid_buffer_operation(b, c >> 16),
            55 => uvm_runtime::valid_value_operation(b, c >> 16),
            59 => uvm_runtime::valid_promise_operation(b, c >> 16),
            84 => c == 0 || c >> 16 <= 1 && c & 0xffff != 0,
            0..=13
            | 17..=26
            | 28..=32
            | 34..=41
            | 43..=53
            | 56..=58
            | 60
            | 61
            | 64
            | 67
            | 68
            | 70
            | 72..=74
            | 81..=83 => true,
            _ => false,
        },
        _ => true,
    }
}

// The interpreter and checked/strict continuations retain full frame
// semantics. A synchronous native body, once entered, owns its allocas
// throughout a caught exception. Dirty flags at run time distinguish paths
// at joins. The bitset here is the union of possibly dirty inputs.
pub(super) fn refine(f: &Function, a: &mut Analysis, eligible: &[bool]) {
    if f.registers > 256
        || f.blocks.is_empty()
        || !eligible.contains(&true)
        || f.blocks.iter().any(|block| !classified(block.operation, f.bindings.machine_numbers))
    {
        return;
    }
    let n = f.blocks.len();
    let mut incoming = vec![None; n];
    incoming[0] = Some(Slots::default());
    let mut queued = vec![false; n];
    let mut queue = VecDeque::from([0]);
    let mut spill = vec![Slots::default(); n];
    while let Some(pc) = queue.pop_front() {
        queued[pc] = false;
        let block = &f.blocks[pc];
        let op = block.operation;
        let mut live = incoming[pc].unwrap();
        if !a.pure[pc] {
            // No new value has been published if a helper fails. Materialize
            // its inputs first, then propagate the remaining bits to catch.
            if matches!(op, Operation::Throw { .. } | Operation::Panic { .. }) {
                spill[pc] = live;
                live = Slots::default();
            } else {
                reads(op, |r| {
                    if live.has(r) {
                        spill[pc].add(r);
                        live.remove(r);
                    }
                });
            }
        }
        let mut propagate = |next: usize, slots| {
            if next >= n {
                return;
            }
            let changed = match &mut incoming[next] {
                None => {
                    incoming[next] = Some(slots);
                    true
                }
                Some(prior) => prior.merge(slots),
            };
            if changed && !queued[next] {
                queued[next] = true;
                queue.push_back(next);
            }
        };
        if !a.pure[pc] {
            if let Some(catch) = block.catch {
                let mut before_write = live;
                before_write.remove(catch.register);
                propagate(catch.block, before_write);
            }
        }
        for dst in crate::values::writes(op).into_iter().flatten() {
            if eligible[dst] {
                debug_assert!(a.pure[pc]);
                live.add(dst);
            }
        }
        successors(f, pc, |next| propagate(next, live));
    }

    // Reuse the existing bridge budget. No change at all if the additional
    // branch-local sites would exceed it, even in a highly branching CFG.
    // A throw materializes the full live frame, including values the
    // handler reads before any overwrite. Never republish dead temporaries
    // from a prior expression just because this is an exit.
    let Some(used) = super::NativeUses::all(f) else {
        return;
    };
    let mut total = 0;
    let mut result = Vec::with_capacity(n);
    for (pc, old) in a.dirty_at.iter().enumerate() {
        let mut row: Vec<_> = old.iter().copied().filter(|&r| !eligible[r]).collect();
        if spill[pc] != Slots::default() {
            row.extend((0..f.registers).filter(|&r| spill[pc].has(r) && used.needs(pc, r)));
            row.sort_unstable();
        }
        total += row.len();
        if total > MAX_BRIDGE_SLOTS {
            return;
        }
        result.push(row);
    }
    a.dirty_at = result;
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spill_selectors_follow_verified_operand_domains() {
        let value = |opcode, b, c| Operation::Value { opcode, a: 0, b, c };
        for selector in 0..=256 {
            for count in 0..=8 {
                let op = |code| classified(value(code, selector, count << 16), false);
                assert_eq!(op(54), uvm_runtime::valid_buffer_operation(selector, count));
                assert_eq!(classified(value(54, selector, count << 16), true),
                    uvm_runtime::aot::valid_machine_buffer(selector, count));
                assert_eq!(op(55), uvm_runtime::valid_value_operation(selector, count));
                assert_eq!(
                    op(59),
                    uvm_runtime::valid_promise_operation(selector, count)
                );
            }
        }
        for opcode in 0..=255 {
            if matches!(opcode, 54 | 55 | 59) {
                continue;
            }
            assert_eq!(
                classified(value(opcode, 0, 0), false),
                crate::operation_name(opcode).is_some() && !matches!(opcode, 42 | 62 | 63 | 66),
                "operand role decision for opcode {opcode}"
            );
        }
        assert!(!classified(value(84, 0, 2 << 16 | 1), false));
    }
}
