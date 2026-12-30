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
    if analysis.suspends || f.pauses()
        || !analysis.optional_reads.is_empty() || f.blocks.len() > 4096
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

/// The first assignment must always happen at its original PC. Reuse
/// only an existing owner, never the contents of an object or a parse.
fn candidate(p: &Program, f: &Function, analysis: &Analysis, pc: usize) -> Option<(usize, Option<usize>)> {
    if analysis.pure[pc] { return None; }
    let (slot, owner) = match f.blocks[pc].operation {
        Operation::Value { opcode: 3, a, b, c: 0 } if a != b && !analysis.kinds[b].native() => (a, Some(b)),
        Operation::Value { opcode: 0, a, b, .. }
            if matches!(p.constants.get(b), Some(Constant::String(_) | Constant::JsonSchema(_))) => (a, None),
        _ => return None,
    };
    (slot >= f.arity && !analysis.kinds[slot].native()).then_some((slot, owner))
}

/// What a repeated load reads apart from its registers.
#[derive(Clone, Copy)]
enum Place {
    /// The captured variable of CELL_GET.
    Variable,
    /// The field with this key of FIELD_GET.
    Field(usize),
    /// The list element of SEQ_GET.
    Element,
}

/// When an instruction ends what a staged copy or load holds.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Clear {
    Always,
    /// Only if this staged writer really writes.
    OnWrite,
    /// Only if this indexed store has no compact list to write to.
    OnMiss,
}

/// A load of a reference that repeats in a loop leaves its register alone
/// while nothing can have changed the place that it reads. It cannot enter a
/// handler, so a failed load ends the frame together with its flag. A text has
/// its own native form.
fn load(f: &Function, analysis: &Analysis, pc: usize) -> Option<(usize, Place, [Option<usize>; 2])> {
    if cfg!(feature = "ownership-elision") || analysis.pure[pc] || f.blocks[pc].catch.is_some() { return None; }
    let Operation::Value { opcode, a, b, c } = f.blocks[pc].operation else { return None };
    let (place, index) = match opcode {
        38 => (Place::Variable, None),
        73 if c >> 16 & 255 == 13 => (Place::Field(c & 0xffff), None),
        81 => (Place::Element, Some(c)),
        _ => return None,
    };
    let managed = |r: usize| !analysis.kinds[r].native() && f.verified_tags[r] != Some(3);
    (a >= f.arity && managed(a) && managed(b)).then_some((a, place, [Some(b), index]))
}

impl Place {
    /// Whether this instruction can store another value in the place. Every
    /// operation that is not known to leave it alone counts.
    fn cleared(self, p: &Program, f: &Function, analysis: &Analysis, pc: usize) -> Option<Clear> {
        use super::{keeps, seq::keeps_lists, views::keeps_bodies};
        use Operation::Value as V;
        let op = f.blocks[pc].operation;
        if analysis.pure[pc] { return None; }
        let key = |id: usize| p.constants.get(id);
        let other = match (self, op) {
            (_, V { opcode: 42 | 62..=64, .. }) => false,
            // A variable whose values are all scalars is another one.
            (Self::Variable, V { opcode: 39, a, .. }) =>
                keeps::scalar_variable(&f.bindings.cell_tags, a),
            (Self::Variable, Operation::Call { .. }) => keeps::call(p, op).variables,
            (Self::Variable, _) => keeps_lists(p, op) || keeps_bodies(p, op),
            (Self::Field(own), V { opcode: 74, c, .. }) => key(c & 0xffff) != key(own),
            (Self::Field(own), Operation::Call { .. }) => keeps::call(p, op).field(p, own),
            (Self::Field(_), _) => keeps_bodies(p, op),
            // A compact list has no reference that a scalar could replace.
            (Self::Element, V { opcode: 82, c, .. }) if analysis.kinds[c].native() => return Some(Clear::OnMiss),
            (Self::Element, _) => keeps_lists(p, op),
        };
        (!other).then_some(Clear::Always)
    }
}

/// Whether this instruction leaves the captured variables with texts alone.
pub(super) fn keeps_variables(p: &Program, f: &Function, analysis: &Analysis, pc: usize) -> bool {
    Place::Variable.cleared(p, f, analysis, pc).is_none()
}

/// Each slot's label names one live representative of an equivalence
/// class, or an immutable pool item above the register range. Labels
/// are local to one edge. They do not encode a type or an address.
fn detach(labels: &mut [usize], slot: usize) {
    if labels[slot] == slot {
        // This register is about to be reused. Other owners keep their
        // identity, but must no longer compare equal to the new value.
        let mut survivor = None;
        for (reg, label) in labels.iter_mut().enumerate() {
            if reg != slot && *label == slot {
                *label = *survivor.get_or_insert(reg);
            }
        }
    }
    labels[slot] = slot;
}

/// Two slots agree at a join exactly when they agree on both edges.
/// The same physical register need not have supplied the value on each
/// edge. Canonicalize the intersection to its first surviving owner.
fn intersect(old: &mut [usize], other: &[usize]) -> bool {
    if old == other { return false; }
    let registers = old.len();
    let mut classes = std::collections::BTreeMap::new();
    let mut changed = false;
    for (reg, (left, &right)) in old.iter_mut().zip(other).enumerate() {
        if *left >= registers && *left == right { continue; }
        let label = *classes.entry((*left, right)).or_insert(reg);
        changed |= label != *left;
        *left = label;
    }
    changed
}

/// A distinct copy can establish the same owners on every incoming edge,
/// even through different temporaries. Include loop entry in the proof:
/// a back edge alone cannot eliminate the first quota-bearing copy.
fn available_copies(
    p: &Program, f: &Function, analysis: &Analysis, dead: &BTreeSet<usize>,
    writes_at: &mut [BTreeSet<usize>], same_receiver: &mut BTreeSet<usize>,
) -> BTreeSet<usize> {
    use crate::values::successors;
    use std::collections::VecDeque;

    // Bound host memory and work. A projected cursor can skip constructing
    // private scratch values, so its bytecode alone is not a physical proof.
    let n = f.blocks.len();
    if n == 0 || n > 8192 || n * f.registers > 262_144
        || f.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 55, b: 214 | 216, .. }))
    { return BTreeSet::new(); }
    let copies: Vec<_> = (0..n).map(|pc| {
        let (slot, owner) = candidate(p, f, analysis, pc).filter(|_| !dead.contains(&pc))?;
        let Operation::Value { b, .. } = f.blocks[pc].operation else { unreachable!() };
        Some((slot, owner.unwrap_or(f.registers + b)))
    }).collect();
    let bindings: BTreeSet<_> = f.blocks.iter().filter_map(|b| b.catch.map(|c| c.register)).collect();
    if !copies.iter().flatten().any(|&(slot, _)| writes_at[slot].len() > 1 || bindings.contains(&slot)) {
        return BTreeSet::new();
    }
    // These operations always execute. Only their successful result can
    // prove a later plain MOVE or literal load unnecessary. Mixed returns
    // require every possible loan to name the same owner at this call.
    let transfers: Vec<_> = f.blocks.iter().map(|block| {
        if analysis.pure[block.pc] { return None; }
        let (slot, first, mask) = match block.operation {
            Operation::Value { opcode: 3, a, b, c } if c != 0 && a != b => (a, b, 1),
            // Both mutators publish the receiver on success. Propagate
            // that equality only on the normal edge, never to a handler.
            Operation::Value { opcode: 55, a, b: 162 | 168, c } if (c & 0xffff) < f.registers =>
                (a, c & 0xffff, 1),
            Operation::Call { target, destination, arguments } => {
                (destination, arguments & 0xffff, p.returned_inputs(f, target, arguments))
            }
            _ => return None,
        };
        if mask == 0 || analysis.kinds[slot].native() { return None; }
        let mut remaining = mask;
        while remaining != 0 {
            if analysis.kinds[first + remaining.trailing_zeros() as usize].native() { return None; }
            remaining &= remaining - 1;
        }
        Some((slot, first, mask))
    }).collect();
    let mut before = vec![Vec::new(); n];
    let mut kill = vec![Vec::new(); n];
    // Releases are unconditional on entry. A catch binding, in contrast,
    // is installed only by a particular exceptional predecessor.
    for row in &f.releases {
        let mut dead = row.dead;
        while dead != 0 {
            before[row.pc as usize].push(row.first as usize + dead.trailing_zeros() as usize);
            dead &= dead - 1;
        }
    }
    for reg in 0..f.registers {
        for &pc in &writes_at[reg] { kill[pc].push(reg); }
    }
    let mut entry = vec![None; n];
    entry[0] = Some((0..f.registers).collect::<Vec<_>>());
    let mut work = VecDeque::from([0usize]);
    let mut budget = 4_194_304usize;
    let mut redundant = BTreeSet::new();
    while let Some(pc) = work.pop_front() {
        let cost = f.registers * (1 + before[pc].len() + kill[pc].len()
            + usize::from(transfers[pc].is_some()) + 2 * usize::from(f.blocks[pc].catch.is_some()));
        if cost > budget { return BTreeSet::new(); }
        budget -= cost;
        let mut labels = entry[pc].as_ref().unwrap().clone();
        for &slot in &before[pc] { detach(&mut labels, slot); }
        let source = |labels: &[usize], id: usize| labels.get(id).copied().unwrap_or(id);
        // A later predecessor can invalidate a provisional result.
        redundant.remove(&pc);
        if let Some((slot, id)) = copies[pc] {
            if labels[slot] == source(&labels, id) { redundant.insert(pc); }
        }
        let result = transfers[pc].and_then(|(slot, first, mut mask)| {
            let owner = labels[first + mask.trailing_zeros() as usize];
            while mask != 0 {
                if labels[first + mask.trailing_zeros() as usize] != owner { return None; }
                mask &= mask - 1;
            }
            // A transfer may retire the representative itself. Keep only
            // an independent survivor or an immutable pool identity, never
            // a stale equivalence with the consumed slot.
            let survivor = if kill[pc].contains(&owner) {
                labels.iter().enumerate().find_map(|(r, &label)|
                    (label == owner && !kill[pc].contains(&r)).then_some(r))?
            } else {
                owner
            };
            Some((slot, survivor))
        });
        let mut merge = |next: usize, facts: &[usize]| {
            if let Some(old) = &mut entry[next] {
                if !intersect(old, facts) { return; }
            } else {
                entry[next] = Some(facts.to_vec());
            }
            work.push_back(next);
        };
        if let Some(catch) = f.blocks[pc].catch {
            let mut caught = labels.clone();
            let op = f.blocks[pc].operation;
            // finish_call publishes only on success. The old destination
            // survives unwinding unless the catch itself replaces it.
            if !matches!(op, Operation::Call { .. }) {
                for &slot in &kill[pc] { detach(&mut caught, slot); }
            }
            let slot = catch.register;
            // A local THROW clones the original value. The binding is an
            // independent owner even when the source is subsequently killed.
            if let Operation::Throw { register } = op {
                if register != slot {
                    detach(&mut caught, slot);
                    if !analysis.kinds[slot].native() && !analysis.kinds[register].native() {
                        caught[slot] = caught[register];
                    }
                }
            } else {
                detach(&mut caught, slot);
            }
            merge(catch.block, &caught);
        }
        for &slot in &kill[pc] { detach(&mut labels, slot); }
        if let Some((slot, id)) = copies[pc].or(result) { labels[slot] = source(&labels, id); }
        successors(f, pc, |next| merge(next, &labels));
    }
    // A successful Map.set/Set.add can write back through a temporary
    // copied from the destination. If those two registers already agree
    // on every incoming edge, the write preserves *all* their aliases.
    // Mark only after convergence so exhausting the proof budget, an
    // alternative predecessor or a catch edge can never leave a stale
    // staging fact. The mutation itself is never a redundant instruction.
    for (pc, block) in f.blocks.iter().enumerate() {
        if block.catch.is_some() || !before[pc].is_empty() { continue; }
        let Operation::Value { opcode: 55, b: 162 | 168, .. } = block.operation else { continue };
        let (Some((slot, first, 1)), Some(labels)) = (transfers[pc], &entry[pc]) else { continue };
        if labels[slot] == labels[first] {
            writes_at[slot].remove(&pc);
            same_receiver.insert(pc);
        }
    }
    redundant
}

/// PCs that more than the previous instruction can reach.
fn joins(f: &Function, analysis: &Analysis) -> Vec<bool> {
    let mut result = vec![false; f.blocks.len() + 1];
    for &pc in &analysis.resumes { result[pc] = true; }
    for block in &f.blocks {
        if let Operation::Jump { target } | Operation::Branch { when_false: target, .. } = block.operation { result[target] = true; }
        if let Some(catch) = block.catch { result[catch.block] = true; }
    }
    result
}

/// Track unchanged owners, never cached addresses. A copy still sees
/// mutations through aliases. A string sum also needs both immutable inputs
/// and its own result to survive, and does not alias either input by proof.
#[derive(Default)]
pub(super) struct Staged {
    same_receiver: BTreeSet<usize>,
    redundant: BTreeSet<usize>,
    slots: BTreeSet<usize>,
    invalidate: std::collections::BTreeMap<usize, Vec<usize>>,
    on_write: std::collections::BTreeMap<usize, Vec<usize>>,
    on_miss: std::collections::BTreeMap<usize, Vec<usize>>,
    /// The staged loads, each with its register and every instruction that
    /// can follow it while its flag is set.
    loads: std::collections::BTreeMap<usize, (usize, BTreeSet<usize>)>,
}

/// Limits on the loads of one function and on the work to find them.
const MAX_LOADS: usize = 12;
const LOAD_BUDGET: usize = 64 * 1024;

/// Where a staged copy or load loses its value.
struct Walk {
    /// The instruction can run again before that.
    repeat: bool,
    clears: Vec<(usize, Clear)>,
}

/// The facts about registers that staging needs.
struct Roots<'a> {
    f: &'a Function,
    writes_at: &'a [BTreeSet<usize>],
    /// Releases and catch bindings, which take effect before the instruction.
    incoming: &'a [BTreeSet<usize>],
    /// More than the instruction in front of it can reach this one.
    joins: Vec<bool>,
}

impl Roots<'_> {
    fn dropped(&self, pc: usize, roots: &[usize]) -> bool {
        roots.iter().any(|&r| self.incoming[r].contains(&pc))
    }

    /// The register whose value `reg` holds at `pc`, through copies in the few
    /// instructions in front of it that always run. None for a constant.
    fn origin(&self, pc: usize, mut reg: usize) -> Option<usize> {
        let changes = |at: usize, r: usize| self.writes_at[r].contains(&at)
            || writes(self.f.blocks[at].operation).contains(&Some(r));
        let (mut at, first) = (pc, pc.saturating_sub(64));
        while at > first && !self.joins[at] && !self.incoming[reg].contains(&at) {
            at -= 1;
            let op = self.f.blocks[at].operation;
            if matches!(op, Operation::Jump { .. } | Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. }) { break; }
            if !changes(at, reg) { continue; }
            match op {
                Operation::Value { opcode: 0, a, .. } if a == reg => return None,
                Operation::Value { opcode: 3, a, b, c: 0 } if a == reg && b != reg
                    && (at + 1..pc).all(|between| !changes(between, b))
                    && (at + 1..=pc).all(|between| !self.incoming[b].contains(&between)) => reg = b,
                _ => break,
            }
        }
        Some(reg)
    }

    /// Follow every path from `pc` to the first instruction that ends the fact.
    /// None if the budget is used up.
    fn walk(
        &self, pc: usize, roots: &[usize], staged: &BTreeSet<usize>, place: impl Fn(usize) -> Option<Clear>,
        budget: &mut usize, seen: &mut [usize],
    ) -> Option<Walk> {
        use crate::values::successors;
        let mut result = Walk { repeat: false, clears: Vec::new() };
        let mut work = Vec::new();
        successors(self.f, pc, |next| work.push(next));
        while let Some(at) = work.pop() {
            if seen[at] == pc { continue; }
            *budget = budget.checked_sub(1)?;
            seen[at] = pc;
            if at == pc {
                result.repeat = true;
                continue;
            }
            // A staged writer may skip its copy entirely. In that case the
            // consumer still owns the correct value. A release or catch
            // binding always runs before the skip.
            let written = roots.iter().any(|&r| self.writes_at[r].contains(&at));
            let clear = if self.dropped(at, roots) || written && !staged.contains(&at) {
                Some(Clear::Always)
            } else {
                place(at).or(written.then_some(Clear::OnWrite))
            };
            if let Some(clear) = clear {
                result.clears.push((at, clear));
                if result.clears.len() > 16 { break; }
                if clear == Clear::Always { continue; }
            }
            successors(self.f, at, |next| work.push(next));
            if let Some(catch) = self.f.blocks[at].catch { work.push(catch.block); }
        }
        Some(result)
    }
}

impl Staged {
    #[cfg(test)]
    pub(super) fn plan(p: &Program, f: &Function, analysis: &Analysis) -> Self {
        Self::plan_native(p, f, analysis, false, &BTreeSet::new())
    }

    /// The slots of `dead` copies hold no text that anything could reuse.
    pub(super) fn plan_native(
        p: &Program, f: &Function, analysis: &Analysis, direct_strings: bool, dead: &BTreeSet<usize>,
    ) -> Self {
        use Operation::{Branch, Jump, Value};

        let mut staged = Self::default();
        if f.verified_tags.is_empty() {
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

        // Suspension drops the dead owners before resuming on *either*
        // edge. Treat those drops as writes at the suspension, in addition
        // to the await result, sent value and generator-kind destinations.
        // Only equality of two live owners can cross this boundary. Never
        // use it to cache a pointee, which another job could have mutated.
        for row in &f.suspensions {
            let mut dead = row.dead;
            while dead != 0 {
                let reg = row.first as usize + dead.trailing_zeros() as usize;
                if reg >= f.registers || row.pc as usize >= n { return staged; }
                writes_at[reg].insert(row.pc as usize);
                dead &= dead - 1;
            }
        }
        staged.redundant = available_copies(p, f, analysis, dead, &mut writes_at, &mut staged.same_receiver);
        // Dynamic loop flags live on the native stack for one invocation. A
        // body that resumes starts with clear flags and repeats each copy. A
        // generator keeps its copies.
        if f.is_generator {
            return staged;
        }
        for &pc in &staged.redundant {
            // A compiler-proven no-op cannot invalidate another pair.
            if let Operation::Value { a, .. } = f.blocks[pc].operation {
                writes_at[a].remove(&pc);
            }
        }

        let roots_of = Roots { f, writes_at: &writes_at, incoming: &incoming, joins: joins(f, analysis) };
        let mut seen = vec![usize::MAX; n];
        staged.plan_loads(p, analysis, &roots_of, &until, &mut seen);

        // Stage only if there is a clean path from the first copy back
        // to itself. Stop at the first invalidation on every other path.
        // Each of those writes clears the bit in that block, so a join
        // selects the right fact even if the new value is a different root.
        // Cap optional proof work and emitted flags, never correctness.
        let mut end = 0;
        let mut budget = 256 * 1024;
        let loads = staged.slots.len();
        for block in &f.blocks {
            let pc = block.pc;
            end = end.max(until[pc]);
            if pc >= end || staged.redundant.contains(&pc) { continue; }
            // Only the linked, typed string ADD can prove that repeating
            // the join would find identical bytes and perform no charge.
            // Keep it out of available_copies, which proves owner identity.
            let tracked = match block.operation {
                Value { opcode: 4, a, b, c } if direct_strings && !analysis.pure[pc]
                    && a >= f.arity && a != b && a != c && block.catch.is_none()
                    && [a, b, c].iter().all(|&r| f.verified_tags.get(r) == Some(&Some(3))) =>
                    [Some(a), Some(b), Some(c)],
                _ => {
                    let Some((slot, owner)) = candidate(p, f, analysis, pc).filter(|_| !dead.contains(&pc)) else { continue };
                    [Some(slot), owner, None]
                }
            };
            let roots: Vec<_> = tracked.into_iter().flatten().collect();
            if roots_of.dropped(pc, &roots) { continue; }
            let Some(walk) = roots_of.walk(pc, &roots, &staged.slots, |_| None, &mut budget, &mut seen) else { return staged };
            if staged.keep(pc, walk) && staged.slots.len() - loads == f.share(24) { break; }
        }
        staged
    }

    fn plan_loads(&mut self, p: &Program, analysis: &Analysis, roots_of: &Roots, until: &[usize], seen: &mut [usize]) {
        let f = roots_of.f;
        let mut end = 0;
        let mut budget = LOAD_BUDGET;
        for pc in 0..f.blocks.len() {
            end = end.max(until[pc]);
            if pc >= end { continue; }
            let Some((destination, place, operands)) = load(f, analysis, pc) else { continue };
            // Copies in front of the load repeat too, but they hold the same value.
            let mut roots: Vec<_> = operands.into_iter().flatten().filter_map(|r| roots_of.origin(pc, r)).collect();
            if roots.contains(&destination) { continue; }
            roots.push(destination);
            if roots_of.dropped(pc, &roots) { continue; }
            let cleared = |at| place.cleared(p, f, analysis, at);
            let Some(walk) = roots_of.walk(pc, &roots, &self.slots, cleared, &mut budget, seen) else { return };
            if self.keep(pc, walk) {
                let after = (0..f.blocks.len()).filter(|&at| seen[at] == pc).collect();
                self.loads.insert(pc, (destination, after));
                if self.loads.len() == MAX_LOADS { return; }
            }
        }
    }

    fn keep(&mut self, pc: usize, walk: Walk) -> bool {
        if !walk.repeat || walk.clears.len() > 16 { return false; }
        self.slots.insert(pc);
        for (at, clear) in walk.clears {
            let map = match clear {
                Clear::Always => &mut self.invalidate,
                Clear::OnWrite => &mut self.on_write,
                Clear::OnMiss => &mut self.on_miss,
            };
            map.entry(at).or_default().push(pc);
        }
        true
    }

    /// The register of the staged load at `pc`.
    pub(super) fn load(&self, pc: usize) -> Option<usize> {
        self.loads.get(&pc).map(|&(destination, _)| destination)
    }

    /// The staged loads that write this register.
    pub(super) fn loads_of(&self, register: usize) -> impl Iterator<Item = usize> + '_ {
        self.loads.iter().filter(move |(_, load)| load.0 == register).map(|(&pc, _)| pc)
    }

    /// The load at `pc` may still be skipped after the instruction `at` ran.
    pub(super) fn survives(&self, pc: usize, at: usize) -> bool {
        let clears = |map: &std::collections::BTreeMap<usize, Vec<usize>>| map.get(&at).is_some_and(|loads| loads.contains(&pc));
        self.loads.get(&pc).is_some_and(|(_, after)| after.contains(&at))
            && !clears(&self.invalidate) && !clears(&self.on_write)
    }

    /// The indexed store at `pc` leaves its compact list.
    pub(super) fn missed(&self, out: &mut String, pc: usize) {
        for consumer in self.on_miss.get(&pc).into_iter().flatten() {
            writeln!(out, "  store i1 false, ptr %staged_{consumer}").unwrap();
        }
    }

    /// Another lowering ran the load at `pc` in its own way.
    pub(super) fn forget(&self, out: &mut String, pc: usize) {
        if !self.loads.contains_key(&pc) { return; }
        for consumer in std::iter::once(&pc).chain(self.on_write.get(&pc).into_iter().flatten()) {
            writeln!(out, "  store i1 false, ptr %staged_{consumer}").unwrap();
        }
    }

    pub(super) fn insertion_slot(&self, pc: usize, slot: usize) -> usize {
        if self.same_receiver.contains(&pc) { slot | uvm_runtime::aot::SAME_RECEIVER } else { slot }
    }

    pub(super) fn staged_copy(&self, pc: usize) -> bool {
        self.slots.contains(&pc)
    }

    /// The copy at `pc` has a flag of its own or clears one.
    pub(super) fn follows(&self, pc: usize) -> bool {
        self.slots.contains(&pc) || self.on_write.contains_key(&pc)
    }

    pub(super) fn redundant(&self, pc: usize) -> bool {
        self.redundant.contains(&pc)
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

    /// Copies whose flag any operation in `start..end` clears.
    pub(super) fn cleared(&self, start: usize, end: usize) -> impl Iterator<Item = usize> + '_ {
        self.invalidate.range(start..end).flat_map(|(_, consumers)| consumers.iter().copied())
    }

    pub(super) fn skip_repeat(&self, out: &mut String, pc: usize, next: &str, pinned: bool) {
        // A pinned operand uses the window's validity bit instead. The cold
        // copy below still invalidates any dependent staged copies.
        if !pinned && self.slots.contains(&pc) {
            // Copies and proven string joins finish or trap. On failure this
            // flag dies with the current frame and cannot be observed.
            writeln!(out, "  %already_{pc} = load i1, ptr %staged_{pc}\n  br i1 %already_{pc}, label %{next}, label %stage_{pc}\nstage_{pc}:\n  store i1 true, ptr %staged_{pc}").unwrap();
        }
        if let Some(consumers) = self.on_write.get(&pc) {
            for consumer in consumers {
                writeln!(out, "  store i1 false, ptr %staged_{consumer}").unwrap();
            }
        }
    }
}

#[cfg(test)]
#[path = "tests/staged_loads.rs"]
mod tests;
