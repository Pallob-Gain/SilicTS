// SilicTS fixed AOT reference staging. Project license not selected.
//! A loop often re-copies an immutable argument into the same private slot.
//! Keep the first real copy at its original PC (including its quota check).
//! If neither slot can change, the staged root and charge are already exact
//! on later iterations. Only a local SSA bit is needed, never a heap address.
use super::{Analysis, Constant, Function, Operation, Program};
use crate::values::writes;
use std::collections::BTreeSet;
use std::fmt::Write;

/// Keep a borrowed result as an SSA slot index, never a pointer into the
/// relocatable register arena. Charge the executed arm and preserve the
/// selected RETURN PC for diagnostics.
pub(super) fn projection(
    out: &mut String, program: &Program, caller: &Function, analysis: &Analysis,
    pc: usize, target: usize, destination: usize, arguments: usize,
    native_uses: Option<&crate::values::NativeUses>,
) -> Option<String> {
    use uvm_runtime::aot::{BORROW_SUFFIX, FORWARD_DEPTH_SHIFT, FORWARD_PC_SHIFT, FORWARD_TAKE};
    let first = arguments & 0xffff;
    let operand = |parameter: usize, return_pc: usize, depth: usize| {
        let source = first + parameter;
        let retire = source != destination && caller.releases_at(pc + 1).any(|row| {
            let bit = source.wrapping_sub(row.first as usize);
            bit < 32 && row.dead & (1 << bit) != 0
        });
        parameter | (return_pc << FORWARD_PC_SHIFT) | (depth << FORWARD_DEPTH_SHIFT)
            | if retire { FORWARD_TAKE } else { 0 }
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
                if analysis.kinds[cond] == super::Kind::Bool
                    && native_uses.is_none_or(|uses| uses.needs(pc, cond))
                {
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

/// A transfer after the loop may invalidate a whole-function proof.
/// Only paths from CALL back to itself can observe a staged copy twice.
/// Preserve both argument roots through a return or a thrown exception.
fn shared_arguments(staged: &mut BTreeSet<usize>, p: &Program, f: &Function, analysis: &Analysis) {
    use crate::values::{successors, NativeUses};
    use Operation::{Call, Value};

    let n = f.blocks.len();
    if staged.len() >= 8 || n > 4096 || f.registers > 256 {
        return;
    }
    let mut incoming = Vec::new();
    let mut live = None;
    for group in f.blocks.windows(3).filter(|g| matches!(g[2].operation, Call { .. })).take(64) {
        let [left, right, call] = group else { unreachable!() };
        let Call { target, arguments, .. } = call.operation else { continue };
        let Value { opcode: 3, a, b: owner, c: 0 } = left.operation else { continue };
        let Value { opcode: 3, a: b, b: other, c: 0 } = right.operation else { continue };
        if owner != other || owner == a || owner == b || a < f.arity || b != a + 1 || arguments != ((2 << 16) | a)
            || [owner, a, b].iter().any(|&r| analysis.kinds[r].native())
            || analysis.pure[left.pc] || analysis.pure[right.pc]
            || staged.contains(&left.pc) && staged.contains(&right.pc)
            || p.call_window(f, target, arguments) & uvm_runtime::aot::BORROW_SUFFIX == 0
        {
            continue;
        }
        if incoming.is_empty() {
            live = NativeUses::all(f);
            incoming.resize_with(n, Vec::new);
            for block in &f.blocks {
                successors(f, block.pc, |next| incoming[next].push(block.pc));
                if let Some(catch) = block.catch { incoming[catch.block].push(block.pc); }
            }
        }
        let Some(live) = &live else { return };
        // The call is the last consumer of the staged slots on both exits.
        // The original owner can stay live, including in the catch handler.
        if incoming[right.pc].as_slice() != [left.pc] || incoming[call.pc].as_slice() != [right.pc]
            || [a, b].iter().any(|&r| live.needs(call.pc + 1, r)
                || call.catch.is_some_and(|c| live.needs(c.block, r)))
        {
            continue;
        }
        let mut reaches = vec![false; n];
        let mut work = vec![call.pc];
        while let Some(pc) = work.pop() {
            if !std::mem::replace(&mut reaches[pc], true) {
                work.extend_from_slice(&incoming[pc]);
            }
        }
        // Intersect with forward reachability, including retries through
        // handlers. Only the two original copies may change these slots.
        let roots = [owner, a, b];
        work.push(call.pc);
        let mut repeat = false;
        let mut stable = true;
        while let Some(pc) = work.pop() {
            if !std::mem::replace(&mut reaches[pc], false) { continue; }
            let block = &f.blocks[pc];
            successors(f, pc, |next| work.push(next));
            if let Some(catch) = block.catch {
                stable &= !roots.contains(&catch.register);
                work.push(catch.block);
            }
            if pc == left.pc || pc == right.pc {
                repeat = true;
            } else {
                stable &= !writes(block.operation).into_iter().flatten().any(|r| roots.contains(&r));
                if let Value { opcode: 3, b, c, .. } = block.operation {
                    stable &= c == 0 || !roots.contains(&b);
                }
            }
            stable &= !f.releases_at(pc).any(|row| roots.iter().any(|&reg| {
                let bit = reg.wrapping_sub(row.first as usize);
                bit < 32 && row.dead & (1 << bit) != 0
            }));
            if !stable { break; }
        }
        if repeat && stable {
            staged.insert(left.pc);
            if staged.len() == 8 { return; }
            staged.insert(right.pc);
            if staged.len() == 8 { return; }
        }
    }
}

#[derive(Default)]
pub(super) struct Staged(BTreeSet<usize>);

impl Staged {
    pub(super) fn plan(p: &Program, f: &Function, analysis: &Analysis) -> Self {
        let mut staged = Self::default();
        if f.is_async || f.is_generator || analysis.suspends || f.verified_tags.is_empty() {
            return staged;
        }
        let mut until = vec![0; f.blocks.len()];
        let mut writers = vec![0u32; f.registers];
        let mut unstable = vec![false; f.registers];
        for block in &f.blocks {
            for r in writes(block.operation).into_iter().flatten() {
                writers[r] += 1;
            }
            // Every cycle contains a backward edge. Include exceptional
            // edges too. Extra marked PCs only make the proof conservative.
            let mut edge = |target: usize| until[target] = until[target].max(block.pc + 1);
            if let Some(catch) = block.catch {
                edge(catch.block);
                unstable[catch.register] = true;
            }
            match block.operation {
                Operation::Jump { target } | Operation::Branch { when_false: target, .. } => edge(target),
                Operation::Value { opcode: 3, b, c, .. } if c != 0 => unstable[b] = true,
                _ => {}
            }
        }
        for row in &f.releases {
            let mut mask = row.dead;
            while mask != 0 {
                unstable[row.first as usize + mask.trailing_zeros() as usize] = true;
                mask &= mask - 1;
            }
        }
        let mut end = 0;
        let mut stable = vec![false; f.registers];
        for r in 0..f.arity {
            stable[r] = writers[r] == 0 && !unstable[r];
        }
        for block in &f.blocks {
            let pc = block.pc;
            end = end.max(until[pc]);
            if pc >= end {
                // Outside every possible cycle a unique writer executes at
                // most once. An input parameter has an additional definition.
                for r in writes(block.operation).into_iter().flatten() {
                    stable[r] = r >= f.arity && writers[r] == 1 && !unstable[r];
                }
                continue;
            }
            let slot = match block.operation {
                Operation::Value { opcode: 3, a, b, c: 0 } if stable[b] && !analysis.kinds[b].native() => a,
                Operation::Value { opcode: 0, a, b, .. } if matches!(p.constants.get(b), Some(Constant::String(_))) => a,
                _ => continue,
            };
            if slot >= f.arity && writers[slot] == 1 && !unstable[slot]
                && !analysis.pure[pc] && !analysis.kinds[slot].native()
            {
                staged.0.insert(pc);
                // Bound live flags and generated branches even on unusually
                // large application functions.
                if staged.0.len() == 8 { break; }
            }
        }
        // The allocator can reuse the schema and source registers before or
        // after a loop. For one-entry loops we need stability only between
        // visits to the staging PC. Keep the first quota-bearing copy and
        // each actual parse, including its allocation, identity and errors.
        if staged.0.len() < 8 && f.handlers.is_empty() && f.blocks.len() <= 4096
            && !f.blocks.iter().any(|b| b.catch.is_some())
        {
            use Operation::{Branch, Jump, Value as V};
            for end in f.blocks.iter().filter(|b| matches!(b.operation, Jump { target } if target < b.pc)).take(32) {
                let Jump { target: start } = end.operation else { unreachable!() };
                if end.pc - start > 96 { continue; }
                let body = &f.blocks[start..=end.pc];
                if !body.iter().any(|b| matches!(b.operation, V { opcode: 55, b: 129 | 209 | 210, .. })) {
                    continue;
                }
                // No outer back edge or skipped initialization can revisit
                // this region after the source was reassigned elsewhere.
                if f.blocks[end.pc + 1..].iter().any(|b| matches!(b.operation,
                    Jump { target } | Branch { when_false: target, .. } if target <= end.pc))
                    || body.iter().any(|b| matches!(b.operation,
                        Jump { target } | Branch { when_false: target, .. } if target < start))
                { continue; }
                let mut changed = vec![0u32; f.registers];
                for b in body {
                    for r in writes(b.operation).into_iter().flatten() { changed[r] += 1; }
                    if let V { opcode: 3, b: r, c, .. } = b.operation {
                        if c != 0 { changed[r] += 2; }
                    }
                    for row in f.releases_at(b.pc) {
                        let mut mask = row.dead;
                        while mask != 0 {
                            changed[row.first as usize + mask.trailing_zeros() as usize] += 2;
                            mask &= mask - 1;
                        }
                    }
                }
                for b in body {
                    let slot = match b.operation {
                        V { opcode: 0, a, b, .. } if matches!(p.constants.get(b), Some(Constant::JsonSchema(_))) => a,
                        V { opcode: 3, a, b, c: 0 } if changed[b] == 0 && !analysis.kinds[b].native() => a,
                        _ => continue,
                    };
                    if changed[slot] == 1 && !analysis.pure[b.pc] && !analysis.kinds[slot].native() {
                        staged.0.insert(b.pc);
                        if staged.0.len() == 8 { return staged; }
                    }
                }
            }
        }
        shared_arguments(&mut staged.0, p, f, analysis);
        staged
    }

    pub(super) fn entry(&self, out: &mut String) {
        for pc in &self.0 {
            writeln!(out, "  %staged_{pc} = alloca i1\n  store i1 false, ptr %staged_{pc}").unwrap();
        }
    }

    pub(super) fn skip_repeat(&self, out: &mut String, pc: usize, next: &str) {
        if self.0.contains(&pc) {
            // MOVE and CONST can only finish or trap. On failure this local
            // flag dies with the current frame and cannot be observed.
            writeln!(out, "  %already_{pc} = load i1, ptr %staged_{pc}\n  br i1 %already_{pc}, label %{next}, label %stage_{pc}\nstage_{pc}:\n  store i1 true, ptr %staged_{pc}").unwrap();
        }
    }
}
