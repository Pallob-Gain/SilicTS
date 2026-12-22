// SilicTS direct scalar calls with bounded control flow. Project license not selected.
//! Prove definition dominance and exact result types on every path before
//! removing the callee frame. A variable cost propagates through the call DAG.
use super::{emit_kernel_call, emit_scalar, pure, Function, Kernel, Kind, Operation, Program};
use crate::values::{reads, writes};
use std::fmt::Write;
use uvm_runtime::aot::{MAX_SCALAR_KERNEL_DEPTH, MAX_SCALAR_KERNEL_INSTRUCTIONS};

mod counted;

/// The source compiler can leave jumps following terminal return arms,
/// plus a synthetic default return. Work only on reachable PCs. Keeping
/// original indices preserves checkpoint bounds and source locations.
#[derive(Clone, Copy)]
pub(super) struct Reachable {
    pcs: u128,
    elided: u128,
}

impl Reachable {
    pub(super) fn of(f: &Function) -> Option<Self> {
        const { assert!(MAX_SCALAR_KERNEL_INSTRUCTIONS <= u128::BITS as usize); }
        let mut live = Self { pcs: 0, elided: 0 };
        let mut pending = vec![0];
        while let Some(pc) = pending.pop() {
            if pc >= MAX_SCALAR_KERNEL_INSTRUCTIONS { return None; }
            if !live.contains(pc) {
                live.pcs |= 1 << pc;
                crate::values::successors(f, pc, |next| pending.push(next));
            }
        }
        Some(live)
    }

    pub(super) fn contains(self, pc: usize) -> bool {
        self.pcs & (1 << pc) != 0
    }

    pub(super) fn len(self) -> usize {
        (u128::BITS - self.pcs.leading_zeros()) as usize
    }

    pub(super) fn elided(self, pc: usize) -> bool {
        self.elided & (1 << pc) != 0
    }

    /// A declaration like `let n: int` writes undefined via CONST and BOX
    /// (lowered to MOVE) before either arm assigns the true value. Ignore the
    /// placeholder only if both writes are dead along *every* continuation.
    /// No reference is read or released. Both PCs still count as work.
    pub(super) fn fold_placeholders(&mut self, program: &Program, f: &mut Function) {
        let mut entries = 0u128;
        for block in &f.blocks {
            let target = match block.operation {
                Operation::Branch { when_false, .. } => when_false,
                Operation::Jump { target } => target,
                _ => continue,
            };
            if target >= self.len() { return; }
            entries |= 1 << target;
        }
        let mut uses = None;
        for pc in 0..f.blocks.len().saturating_sub(2) {
            let Operation::Value { opcode: 0, a: temp, b, .. } = f.blocks[pc].operation else { continue };
            if !matches!(program.constants.get(b), Some(super::Constant::Undefined)) { continue; }
            let Operation::Value { opcode: 3, a: local, b: source, .. } = f.blocks[pc + 1].operation else { continue };
            if temp < f.arity || local < f.arity || source != temp
                || entries & (1 << (pc + 1)) != 0
            {
                continue;
            }
            let Some(live) = uses.get_or_insert_with(|| crate::values::NativeUses::all(f)) else { return; };
            if live.needs(pc + 2, temp) || live.needs(pc + 2, local) { continue; }
            f.blocks[pc].operation = Operation::ProvenUnwrap;
            f.blocks[pc + 1].operation = Operation::ProvenUnwrap;
            self.elided |= 3 << pc;
        }
    }
}

pub(super) struct Bounds {
    pub instructions: usize,
    pub depth: usize,
    pub branching: bool,
}

// Reuse the integer pass's exact induction proof, including rounding,
// alternate entries and every write to the counter. One backwards edge
// is enough for a counted leaf. Never expand the loop in the output.
fn bounded_work(
    program: &Program,
    f: &Function,
    kernels: &[Option<Kernel>],
    head: usize,
    back: usize,
) -> Option<usize> {
    if !matches!(f.blocks[head].operation, Operation::Poll) { return None; }
    let turns = crate::integer::loop_iterations(program, f, head, back)
        .or_else(|| counted::primitive_turns(program, f, head, back))?;
    if turns > MAX_SCALAR_KERNEL_INSTRUCTIONS { return None; }
    // The final, false test is a separate traversal. Start at the returns
    // and propagate the most expensive path in reverse order. Each pass
    // permits one more trip through the backedge, including nested calls.
    let mut cost = vec![None::<usize>; f.blocks.len() + 1];
    for _ in 0..=turns {
        for b in f.blocks.iter().rev() {
            let next = cost[b.pc + 1];
            let rest = match b.operation {
                Operation::Return { .. } => Some(0),
                Operation::Jump { target } => cost[target],
                Operation::Branch { when_false, .. } => cost[when_false].max(next),
                Operation::Call { target, .. } => {
                    let work = kernels[target].as_ref()?.instructions;
                    next.map(|n| n + work)
                }
                _ => next,
            };
            cost[b.pc] = rest.map(|n| n + 1);
        }
        if cost[0]? > MAX_SCALAR_KERNEL_INSTRUCTIONS { return None; }
    }
    cost[0]
}

pub(super) fn check(
    program: &Program,
    f: &Function,
    kinds: &[Kind],
    nonzero: &[bool],
    kernels: &[Option<Kernel>],
    live: Reachable,
) -> Option<Bounds> {
    // Bound all expanded bodies, even if some paths are mutually exclusive.
    // Both the checkpoint planner and the inline size policy use this bound.
    let mut bounds = Bounds {
        instructions: f.blocks.len(),
        depth: 1,
        branching: false,
    };
    let mut incoming = vec![None; f.blocks.len()];
    let mut args = vec![false; f.registers];
    args[..f.arity].fill(true);
    incoming[0] = Some(args);
    let mut result = None;
    let mut backedge = None;
    for b in &f.blocks {
        let pc = b.pc;
        if !live.contains(pc) { continue; }
        let mut defined = incoming[pc].take()?;
        let mut ok = true;
        reads(b.operation, |r| ok &= defined[r]);
        if !ok {
            return None;
        }
        for r in writes(b.operation).into_iter().flatten() {
            if !kinds[r].native() {
                return None;
            }
            defined[r] = true;
        }
        let mut forward = |target: usize| {
            if target <= pc {
                return None;
            }
            let edge = incoming.get_mut(target)?;
            if let Some(previous) = edge {
                for (old, new) in previous.iter_mut().zip(&defined) {
                    *old &= *new;
                }
            } else {
                *edge = Some(defined.clone());
            }
            Some(())
        };
        match b.operation {
            Operation::Return { register } => {
                let kind = kinds[register];
                if !kind.native() || result.is_some_and(|prev| prev != kind) {
                    return None;
                }
                result = Some(kind);
            }
            Operation::Jump { target } => {
                bounds.branching = true;
                if target < pc {
                    // The first iteration already proved every read defined.
                    // No scalar instruction can uninitialize a register.
                    if backedge.replace((target, pc)).is_some() { return None; }
                } else {
                    forward(target)?;
                }
            }
            Operation::Branch {
                register,
                when_false,
            } if kinds[register] == Kind::Bool => {
                bounds.branching = true;
                forward(when_false)?;
                forward(pc + 1)?;
            }
            Operation::Call { target, destination, arguments } => {
                let callee = kernels.get(target)?.as_ref()?;
                if callee.call_kind(arguments, kinds) != kinds[destination] {
                    return None;
                }
                bounds.branching |= callee.branching;
                bounds.depth = bounds.depth.max(callee.depth + 1);
                bounds.instructions = bounds.instructions.checked_add(callee.instructions)?;
                if bounds.depth > MAX_SCALAR_KERNEL_DEPTH
                    || bounds.instructions > MAX_SCALAR_KERNEL_INSTRUCTIONS
                {
                    return None;
                }
                forward(pc + 1)?;
            }
            Operation::Poll | Operation::ProvenUnwrap | Operation::KnownTagTest { .. } => {
                forward(pc + 1)?
            }
            Operation::Value {
                opcode: 0 | 3..=13 | 55 | 60,
                ..
            } if pure(b.operation, kinds, program, nonzero) => forward(pc + 1)?,
            _ => return None,
        }
    }
    if let Some((head, back)) = backedge {
        let maximum = bounded_work(program, f, kernels, head, back)?;
        bounds.instructions = bounds.instructions.max(maximum);
    }
    result.map(|_| bounds)
}

// Count whole basic blocks. LLVM promotes the private counter to phis and
// folds equal path costs. The checkpoint planner uses the conservative sum
// of all instructions, but only work on the executed path reaches %pending.
pub(super) fn emit(
    out: &mut String,
    program: &Program,
    blocks: &[crate::ir::Block],
    kinds: &[Kind],
    result: Kind,
    kernels: &[Option<Kernel>],
    arithmetic: &[super::arithmetic::Plan],
    live: Reachable,
) {
    let mut starts = vec![false; blocks.len()];
    starts[0] = true;
    for b in blocks {
        if !live.contains(b.pc) { continue; }
        match b.operation {
            Operation::Branch { when_false, .. } => {
                starts[when_false] = true;
                starts[b.pc + 1] = true;
            }
            Operation::Jump { target } => starts[target] = true,
            _ => {}
        }
    }
    let ty = result.llvm();
    writeln!(
        out,
        "  %work = alloca i32\n  store i32 0, ptr %work\n  br label %flow0"
    )
    .unwrap();
    let mut count = 0;
    let mut first = 0;
    for b in blocks {
        if !live.contains(b.pc) { continue; }
        let pc = b.pc;
        let next = pc + 1;
        if starts[pc] {
            writeln!(out, "flow{pc}:").unwrap();
            count = 0;
            first = pc;
        }
        count += 1;
        if let Operation::Call { target, destination, arguments } = b.operation {
            let callee = kernels[target].as_ref().unwrap();
            emit_kernel_call(out, pc, target, destination, arguments, kinds, callee);
            // Variable-cost children update the same pending counter. A
            // fixed-cost child contributes only if its containing block ran.
            if !callee.branching {
                count += callee.instructions;
            }
        } else if !live.elided(pc) && !matches!(b.operation, Operation::Value { opcode: 70, a, b, .. } if a == b) {
            emit_scalar(out, super::discharged(b.operation), kinds, program, pc, None, &blocks[first..pc], arithmetic[pc]);
        }
        if !matches!(
            b.operation,
            Operation::Jump { .. } | Operation::Branch { .. } | Operation::Return { .. }
        ) && !starts[next]
        {
            continue;
        }
        writeln!(out, "  ; silicts-pc {pc}\n  %prev{pc} = load i32, ptr %work\n  %cost{pc} = add i32 %prev{pc}, {count}\n  store i32 %cost{pc}, ptr %work").unwrap();
        match b.operation {
            Operation::Jump { target } => writeln!(out, "  br label %flow{target}"),
            Operation::Branch { register, when_false } => writeln!(out, "  %take{pc} = load i1, ptr %r{register}\n  br i1 %take{pc}, label %flow{next}, label %flow{when_false}"),
            Operation::Return { register } => writeln!(out, "  %pending{pc} = load i32, ptr %pending\n  %total{pc} = add i32 %pending{pc}, %cost{pc}\n  store i32 %total{pc}, ptr %pending\n  %value{pc} = load {ty}, ptr %r{register}\n  ret {ty} %value{pc}"),
            _ => writeln!(out, "  br label %flow{next}"),
        }.unwrap();
    }
    out.push_str("}\n");
}
