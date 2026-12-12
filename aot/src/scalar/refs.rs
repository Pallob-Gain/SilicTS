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
) -> Option<String> {
    use uvm_runtime::aot::{BORROW_SUFFIX, FORWARD_PC_SHIFT, FORWARD_TAKE};
    let first = arguments & 0xffff;
    let operand = |parameter: usize, return_pc: usize| {
        let source = first + parameter;
        let retire = source != destination && caller.releases_at(pc + 1).any(|row| {
            let bit = source.wrapping_sub(row.first as usize);
            bit < 32 && row.dead & (1 << bit) != 0
        });
        parameter | (return_pc << FORWARD_PC_SHIFT) | if retire { FORWARD_TAKE } else { 0 }
    };
    if let Some(parameter) = program.reference_result(caller, target, arguments) {
        return Some(operand(parameter, 0).to_string());
    }
    let callee = &program.functions[target];
    let [test, yes, no] = callee.blocks.as_slice() else { return None };
    let Operation::Branch { register, when_false: 2 } = test.operation else { return None };
    let Operation::Return { register: left } = yes.operation else { return None };
    let Operation::Return { register: right } = no.operation else { return None };
    if register >= callee.arity || left >= callee.arity || right >= callee.arity
        || !callee.releases.is_empty() || !callee.handlers.is_empty()
        || callee.blocks.iter().any(|block| block.catch.is_some())
        || analysis.kinds.get(first + register) != Some(&super::Kind::Bool)
        || super::verified_kind(caller, first + register) != Some(super::Kind::Bool)
        || program.call_window(caller, target, arguments) & BORROW_SUFFIX == 0
    {
        return None;
    }
    let cond = first + register;
    let (on_true, on_false) = (operand(left, 1), operand(right, 2));
    writeln!(out, "  %ref_test_{pc} = load i1, ptr %r{cond}\n  %ref_slot_{pc} = select i1 %ref_test_{pc}, i32 {on_true}, i32 {on_false}").unwrap();
    Some(format!("%ref_slot_{pc}"))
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
