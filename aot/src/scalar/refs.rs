// SilicTS fixed AOT reference staging. Project license not selected.
//! Preserve the first quota-bearing copy at its original PC. Track actual
//! root validity through loop edges and exception handlers. LLVM receives
//! only slot indices and validity bits, never managed addresses.
use super::{Analysis, Constant, Function, Operation, Program};
use crate::values::writes;
use std::collections::BTreeSet;
use std::fmt::Write;

pub(super) fn retire(caller: &Function, pc: usize, destination: usize, source: usize) -> usize {
    if source != destination && caller.releases_at(pc + 1).any(|row| {
        let bit = source.wrapping_sub(row.first as usize);
        bit < 32 && row.dead & (1 << bit) != 0
    }) {
        uvm_runtime::aot::FORWARD_TAKE
    } else {
        0
    }
}

/// A projected selector can use an existing native shadow. In mixed
/// functions the regular liveness pass omits managed call operands. A
/// synchronous, definitely assigned Boolean is still native on every path
/// if every writer produced it directly. Never revive a resumed, caught
/// or conditionally reloaded slot based on its representation alone.
pub(super) fn native_boolean(
    f: &Function, analysis: &Analysis, uses: Option<&crate::values::NativeUses>,
    pc: usize, reg: usize,
) -> bool {
    if analysis.kinds[reg] != super::Kind::Bool || super::verified_kind(f, reg) != Some(super::Kind::Bool) {
        return false;
    }
    if uses.is_none_or(|live| live.needs(pc, reg)) { return true; }
    if analysis.suspends || f.is_async || f.is_generator || !f.suspensions.is_empty()
        || !analysis.optional_reads.is_empty() || f.blocks.len() > 256
    {
        return false;
    }
    let mut defined = reg < f.arity;
    for block in &f.blocks {
        if block.catch.is_some_and(|catch| catch.register == reg) { return false; }
        if !writes(block.operation).contains(&Some(reg)) { continue; }
        if !analysis.pure[block.pc] || !matches!(block.operation, Operation::Value { opcode: 0 | 3 | 9..=12, .. }) {
            return false;
        }
        defined = true;
    }
    defined
}

/// Keep a borrowed result as an SSA slot index, never a pointer into the
/// relocatable register arena. Charge the executed arm and preserve the
/// selected RETURN PC for diagnostics.
pub(super) fn projection(
    out: &mut String, program: &Program, caller: &Function, analysis: &Analysis,
    pc: usize, target: usize, destination: usize, arguments: usize,
    native_uses: Option<&crate::values::NativeUses>,
) -> Option<String> {
    use uvm_runtime::aot::{BORROW_SUFFIX, FORWARD_DEPTH_SHIFT, FORWARD_PC_SHIFT};
    let first = arguments & 0xffff;
    let operand = |parameter: usize, return_pc: usize, depth: usize| {
        parameter | (return_pc << FORWARD_PC_SHIFT) | (depth << FORWARD_DEPTH_SHIFT)
            | retire(caller, pc, destination, first + parameter)
    };
    if let Some(parameter) = program.reference_result(caller, target, arguments) {
        return Some(operand(parameter, 0, 0).to_string());
    }
    let callee = &program.functions[target];
    if !(3..=15).contains(&callee.blocks.len()) || !callee.releases.is_empty()
        || !callee.handlers.is_empty() || callee.blocks.iter().any(|block| block.catch.is_some())
        || program.call_window(caller, target, arguments) & BORROW_SUFFIX == 0
    {
        return None;
    }

    // Only verified Boolean argument slots can be read eagerly. Prove
    // every edge independently and reject orphan blocks. Compute the
    // minimum number of tests to each PC in forward topological order.
    let mut tests = 0;
    let mut depth = vec![usize::MAX; callee.blocks.len()];
    depth[0] = 0;
    for (index, block) in callee.blocks.iter().enumerate() {
        let here = depth[index];
        if here == usize::MAX { return None; }
        match block.operation {
            Operation::Branch { register, when_false }
                if register < callee.arity && index + 1 < when_false
                    && when_false < depth.len() && tests < 7
                    && super::verified_kind(caller, first + register) == Some(super::Kind::Bool) =>
            {
                tests += 1;
                depth[index + 1] = depth[index + 1].min(here + 1);
                depth[when_false] = depth[when_false].min(here + 1);
            }
            Operation::Return { register } if register < callee.arity => (),
            _ => return None,
        }
    }
    // A join reuses the same selected operand. Add the path difference
    // only on longer edges. These deltas telescope to the exact executed
    // count at the root and cannot overflow the three reserved bits.
    let mut arms = vec![String::new(); callee.blocks.len()];
    let mut ir = String::new();
    for (index, block) in callee.blocks.iter().enumerate().rev() {
        arms[index] = match block.operation {
            Operation::Return { register } => operand(register, index, depth[index]).to_string(),
            Operation::Branch { register, when_false } => {
                let cond = first + register;
                let name = if index == 0 { pc.to_string() } else { format!("{pc}_{index}") };
                let mut edge = |child: usize| {
                    let extra = (depth[index] + 1 - depth[child]) << FORWARD_DEPTH_SHIFT;
                    let value = &arms[child];
                    if extra == 0 {
                        value.clone()
                    } else if let Operation::Return { register } = callee.blocks[child].operation {
                        operand(register, child, depth[index] + 1).to_string()
                    } else {
                        let adjusted = format!("%ref_path_{name}_{child}");
                        writeln!(ir, "  {adjusted} = add i32 {value}, {extra}").unwrap();
                        adjusted
                    }
                };
                let on_true = edge(index + 1);
                let on_false = edge(when_false);
                // A verified Boolean need not have an SSA shadow. In particular,
                // a managed equality can feed a call directly after a suspension.
                // Only load a native shadow when it is live on every incoming path.
                if native_boolean(caller, analysis, native_uses, pc, cond) {
                    writeln!(ir, "  %ref_test_{name} = load i1, ptr %r{cond}").unwrap();
                } else {
                    writeln!(ir, "  %ref_bool_{name} = call i32 @uvm_aot_condition(ptr %ctx, i32 {cond})\n  %ref_test_{name} = icmp eq i32 %ref_bool_{name}, 1").unwrap();
                }
                writeln!(ir, "  %ref_slot_{name} = select i1 %ref_test_{name}, i32 {on_true}, i32 {on_false}").unwrap();
                format!("%ref_slot_{name}")
            }
            _ => unreachable!(),
        };
    }
    out.push_str(&ir);
    Some(arms.swap_remove(0))
}

/// A valid bit means the same pair of slots still owns the same value,
/// not that the referenced object is immutable. Mutation through an alias
/// is visible through both owners. No pointer survives a call or a poll.
#[derive(Default)]
pub(super) struct Staged {
    slots: BTreeSet<usize>,
    invalidate: std::collections::BTreeMap<usize, Vec<usize>>,
    on_write: std::collections::BTreeMap<usize, Vec<usize>>,
}

impl Staged {
    pub(super) fn plan(p: &Program, f: &Function, analysis: &Analysis) -> Self {
        use crate::values::successors;
        use Operation::{Branch, Jump, Value};

        let mut staged = Self::default();
        if f.is_async || f.is_generator || analysis.suspends || f.verified_tags.is_empty() {
            return staged;
        }
        let n = f.blocks.len();
        let mut until = vec![0; n];
        let mut writes_at = vec![BTreeSet::new(); f.registers];
        let mut incoming = vec![BTreeSet::new(); f.registers];
        for block in &f.blocks {
            for reg in writes(block.operation).into_iter().flatten() {
                writes_at[reg].insert(block.pc);
            }
            // A late transfer can consume a register without writing it.
            // Forwarded/packed transfers have a corresponding successor kill.
            if let Value { opcode: 3, b, c, .. } = block.operation {
                if c != 0 {
                    writes_at[b].insert(block.pc);
                }
            }
            // Count exceptional back edges too. A catch binding is installed
            // before the handler executes, not when the protected call starts.
            let mut edge = |target: usize| until[target] = until[target].max(block.pc + 1);
            if let Some(catch) = block.catch {
                edge(catch.block);
                incoming[catch.register].insert(catch.block);
            }
            match block.operation {
                Jump { target } | Branch { when_false: target, .. } => edge(target),
                _ => {}
            }
        }
        for row in &f.releases {
            let mut mask = row.dead;
            while mask != 0 {
                incoming[row.first as usize + mask.trailing_zeros() as usize].insert(row.pc as usize);
                mask &= mask - 1;
            }
        }

        // Stage only if there is a clean path from the first copy back
        // to itself. Stop at the first invalidation on every other path.
        // Each of those writes clears the bit in that block, so a join
        // selects the right fact even if the new value is a different root.
        // Cap optional proof work and emitted flags, never correctness.
        let mut end = 0;
        let mut budget = 256 * 1024;
        let mut seen = vec![usize::MAX; n];
        for block in &f.blocks {
            let pc = block.pc;
            end = end.max(until[pc]);
            if pc >= end || analysis.pure[pc] {
                continue;
            }
            let (slot, owner) = match block.operation {
                Value { opcode: 3, a, b, c: 0 } if a != b && !analysis.kinds[b].native() => (a, Some(b)),
                Value { opcode: 0, a, b, .. }
                    if matches!(p.constants.get(b), Some(Constant::String(_) | Constant::JsonSchema(_))) => (a, None),
                _ => continue,
            };
            let roots = || Some(slot).into_iter().chain(owner);
            if slot < f.arity || analysis.kinds[slot].native() || roots().any(|r| incoming[r].contains(&pc)) {
                continue;
            }
            let mut repeat = false;
            let mut invalidations = Vec::new();
            let mut work = Vec::new();
            successors(f, pc, |next| work.push(next));
            while let Some(at) = work.pop() {
                if seen[at] == pc {
                    continue;
                }
                if budget == 0 {
                    return staged;
                }
                budget -= 1;
                seen[at] = pc;
                if at == pc {
                    repeat = true;
                    continue;
                }
                if roots().any(|r| writes_at[r].contains(&at) || incoming[r].contains(&at)) {
                    // A staged writer may skip its copy entirely. In that
                    // case the consumer still owns the correct value. A
                    // release or catch binding always runs before the skip.
                    let on_write = staged.slots.contains(&at) && !roots().any(|r| incoming[r].contains(&at));
                    invalidations.push((at, on_write));
                    if invalidations.len() > 16 {
                        break;
                    }
                    if !on_write {
                        continue;
                    }
                }
                successors(f, at, |next| work.push(next));
                if let Some(catch) = f.blocks[at].catch {
                    work.push(catch.block);
                }
            }
            if repeat && invalidations.len() <= 16 {
                staged.slots.insert(pc);
                for (at, on_write) in invalidations {
                    let map = if on_write { &mut staged.on_write } else { &mut staged.invalidate };
                    map.entry(at).or_default().push(pc);
                }
                if staged.slots.len() == 8 {
                    break;
                }
            }
        }
        staged
    }

    pub(super) fn entry(&self, out: &mut String) {
        for pc in &self.slots {
            writeln!(out, "  %staged_{pc} = alloca i1\n  store i1 false, ptr %staged_{pc}").unwrap();
        }
    }

    pub(super) fn invalidate(&self, out: &mut String, start: usize, end: usize) {
        for (_, consumers) in self.invalidate.range(start..end) {
            for pc in consumers {
                writeln!(out, "  store i1 false, ptr %staged_{pc}").unwrap();
            }
        }
    }

    pub(super) fn skip_repeat(&self, out: &mut String, pc: usize, next: &str) {
        if self.slots.contains(&pc) {
            // MOVE and CONST can only finish or trap. On failure this local
            // flag dies with the current frame and cannot be observed.
            writeln!(out, "  %already_{pc} = load i1, ptr %staged_{pc}\n  br i1 %already_{pc}, label %{next}, label %stage_{pc}\nstage_{pc}:\n  store i1 true, ptr %staged_{pc}").unwrap();
            if let Some(consumers) = self.on_write.get(&pc) {
                for consumer in consumers {
                    writeln!(out, "  store i1 false, ptr %staged_{consumer}").unwrap();
                }
            }
        }
    }
}
