// SilicTS native call ownership proofs. Project license not selected.
use crate::ir::{Function, Operation, Program};
use crate::values::writes;
use uvm_runtime::aot::{self, BORROW_SUFFIX, CALL_OWNER_BITS, CALL_OWNER_SHIFT};

impl Function {
    /// The straight-line pass already fused unconditional transfers.
    /// At a join the source can still hold a different owner on a path
    /// that skipped the move. Only drop its clear if every path is empty.
    pub(crate) fn fuse_join_transfers(&mut self) {
        let n = self.blocks.len();
        if self.releases.is_empty() || self.verified_tags.is_empty()
            || self.is_generator
            || self.registers > 256 || n == 0 || n > 65_536
        {
            return;
        }
        type Slots = [u32; 8];
        let blocks = &self.blocks;
        let transferred = |row: &aot::SuspendMask| {
            let pc = row.pc as usize;
            if pc == 0 || pc >= n { return 0; }
            if let Operation::Value { opcode: 3, a, b, c: aot::MOVE_OWNED } = blocks[pc - 1].operation {
                if a != b && b / 32 == row.first as usize / 32 { return row.dead & (1 << (b % 32)); }
            }
            0
        };
        // Only track lanes with surviving MOVE_OWNED source clears.
        let mut tracked = [0; 8];
        for row in &self.releases {
            if row.first % 32 != 0 || row.pc as usize >= n { return; }
            tracked[row.first as usize / 32] |= transferred(row);
        }
        if tracked == [0; 8] { return; }
        let mark = |slots: &mut Slots, reg: usize| {
            slots[reg / 32] |= tracked[reg / 32] & (1 << (reg % 32));
        };
        let mut entry = vec![[0; 8]; n];
        for reg in 0..self.arity { mark(&mut entry[0], reg); }
        // Visit every block once, then only edges adding possible owners.
        // Keep all remaining clears if convergence exceeds the host bound.
        let mut queued = vec![true; n];
        let mut work = std::collections::VecDeque::from_iter(0..n);
        let mut budget = 1_000_000usize;
        while let Some(pc) = work.pop_front() {
            if budget == 0 { return; }
            budget -= 1;
            queued[pc] = false;
            let block = &blocks[pc];
            let mut slots = entry[pc];
            for row in self.releases_at(pc) {
                slots[row.first as usize / 32] &= !row.dead;
            }
            let mut merge = |next: usize, incoming: Slots| {
                let prior = entry[next];
                let joined = std::array::from_fn(|i| prior[i] | incoming[i]);
                if joined != prior {
                    entry[next] = joined;
                    if !queued[next] { queued[next] = true; work.push_back(next); }
                }
            };
            // A failed operation preserves its inputs and can retain the
            // old destination. The handler installs the exception first.
            if let Some(catch) = block.catch {
                if catch.block >= n { return; }
                let mut caught = slots;
                mark(&mut caught, catch.register);
                merge(catch.block, caught);
            }
            // A last-use hint may copy instead. A call may also restore a
            // loan. Only an unconditional move empties its source for sure.
            if let Operation::Value { opcode: 3, a, b, c: aot::MOVE_OWNED } = block.operation {
                if a != b { slots[b / 32] &= !(1 << (b % 32)); }
            }
            for reg in writes(block.operation).into_iter().flatten() { mark(&mut slots, reg); }
            crate::values::successors(self, pc, |next| merge(next, slots));
        }
        self.releases.retain_mut(|row| {
            let occupied = entry[row.pc as usize][row.first as usize / 32];
            row.dead &= !transferred(row) | occupied;
            row.dead != 0
        });
    }

    pub(crate) fn throw_operand(&self, pc: usize, register: usize) -> usize {
        if self.verified_tags.is_empty() || self.blocks[pc].catch.is_some() {
            register
        } else {
            register | aot::THROW_ESCAPE
        }
    }
}

/// Host-only bound for an entire return proof, including diamond-shaped
/// call graphs. A sibling may reuse its depth slot but never its work.
#[derive(Default)]
struct ReturnTrace {
    active: [usize; aot::MAX_SCALAR_KERNEL_DEPTH],
    blocks: usize,
}

impl Function {
    /// The first `count` parameters that this function only reads, one bit
    /// each. A caller can keep their owners. Include exceptional bindings
    /// and implicit writes even on cold paths. Parameter slots fit one
    /// release word.
    pub(crate) fn lendable(&self, count: usize) -> u32 {
        if count == 0 { return 0; }
        let mut lend = u32::MAX >> (32 - count);
        for row in &self.releases {
            if (row.first as usize) < count { lend &= !(row.dead << row.first); }
        }
        for block in &self.blocks {
            let mut exclude = |slot: usize| {
                if slot < count { lend &= !(1 << slot); }
            };
            if let Some(catch) = block.catch { exclude(catch.register); }
            for slot in writes(block.operation).into_iter().flatten() { exclude(slot); }
            if let Operation::Value { opcode: 3, b, c, .. } = block.operation {
                if !matches!(c, 0 | aot::MOVE_LAST_STRING | aot::MOVE_LAST_LEAF) {
                    exclude(b);
                }
            }
            if lend == 0 { break; }
        }
        lend
    }
}

impl Program {
    /// Only verified calls that complete in their own frame establish a
    /// one-to-one mapping from the input window to frame slots, before any
    /// callee writes. An async callee without an await is one of them.
    fn input_frame(&self, caller: &Function, target: usize, args: usize) -> Option<&Function> {
        let count = args >> 16;
        let first = args & 0xffff;
        if self.abi_version != aot::TYPED_ABI_VERSION
            || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count)
            || first + count > caller.registers
            || caller.verified_tags.len() != caller.registers
        {
            return None;
        }
        if first + count != caller.registers
            && (first..first + count).all(|r| caller.storage_free(r))
        {
            // A non-overlapping scalar copy has no ownership traffic.
            return None;
        }
        let callee = self.functions.get(target)?;
        if callee.is_async && !callee.never_waits() || callee.is_generator || callee.rest_index.is_some()
            || callee.arity != count || callee.verified_tags.len() != callee.registers
        {
            return None;
        }
        Some(callee)
    }

    /// A synchronous frame can lend its input slots until the callee
    /// exits, even through nested calls and unwinding. The complete
    /// window can overlap in place. For a mixed window, move just the
    /// selected read-only owners and copy the remaining parameters.
    pub(crate) fn call_window(&self, caller: &Function, target: usize, args: usize) -> usize {
        let Some(callee) = self.input_frame(caller, target, args) else { return args };
        let count = args >> 16;
        let first = args & 0xffff;

        // Optional last-use hints copy when a parent is still owed the source.
        let all = u32::MAX >> (32 - count);
        let lend = callee.lendable(count);
        if lend == 0 { return args; }
        if lend == all { return args | BORROW_SUFFIX; }
        // Copy scalars on mixed calls. They have no ownership traffic.
        let mut selected = 0;
        for i in 0..count.min(CALL_OWNER_BITS) {
            if lend & (1 << i) != 0 && !caller.storage_free(first + i) {
                selected |= 1 << i;
            }
        }
        args | (selected << CALL_OWNER_SHIFT)
    }

    /// Trace every successful return to its original input identities.
    /// A copied input starts with the same value as a loan. Reassigning
    /// that slot forbids lending it but cannot change a saved copy.
    /// Zero means at least one owner is unknown, or there is no return.
    pub(crate) fn returned_inputs(&self, caller: &Function, target: usize, args: usize) -> u32 {
        self.trace_inputs(caller, target, args, 0, &mut ReturnTrace::default())
    }

    fn trace_inputs(
        &self, caller: &Function, target: usize, args: usize, depth: usize, trace: &mut ReturnTrace,
    ) -> u32 {
        let Some(f) = self.input_frame(caller, target, args) else { return 0 };
        let count = args >> 16;
        // An async result can be a Promise of the returned value.
        if f.is_async || count > f.registers
            || f.registers > 256 || f.blocks.len() > 64 || f.releases.len() > 64
            || !f.suspensions.is_empty()
            || depth >= trace.active.len() || trace.active[..depth].contains(&target)
            || trace.blocks + f.blocks.len() > 64 * aot::MAX_SCALAR_KERNEL_DEPTH
        {
            return 0;
        }
        trace.active[depth] = target;
        trace.blocks += f.blocks.len();

        // Only inspect definitions that reach a RETURN. A local can change
        // on every iteration or in a handler. Trace each reaching definition
        // back to the entry window. The caller still must prove every possible
        // source agrees before dropping a subsequent copy.
        let mut incoming = [0u64; 64];
        let mut pending = Vec::new();
        for (pc, block) in f.blocks.iter().enumerate() {
            match block.operation {
                Operation::Return { register } => pending.push((pc, register)),
                // A projected cursor can omit physical scratch writes.
                Operation::Value { opcode: 55, b: 214 | 216, .. } => return 0,
                _ => {}
            }
            crate::values::successors(f, pc, |next| incoming[next] |= 1 << pc);
            if let Some(catch) = block.catch {
                if catch.block >= f.blocks.len() { return 0; }
                incoming[catch.block] |= 1 << pc;
            }
        }
        // Each (PC, slot) pair is visited once. A loop header must also
        // trace its entry edge, even when a back edge reaches PC zero.
        let mut seen = vec![0u64; f.registers];
        let mut returned = 0;
        while let Some((pc, slot)) = pending.pop() {
            if slot >= f.registers { return 0; }
            if seen[slot] & (1 << pc) != 0 { continue; }
            seen[slot] |= 1 << pc;
            for row in f.releases_at(pc) {
                let bit = slot.wrapping_sub(row.first as usize);
                if bit < 32 && row.dead & (1 << bit) != 0 { return 0; }
            }
            if pc == 0 {
                if slot >= count { return 0; }
                returned |= 1 << slot;
            } else if incoming[pc] == 0 {
                return 0;
            }
            let mut edges = incoming[pc];
            while edges != 0 {
                let prev = edges.trailing_zeros() as usize;
                edges &= edges - 1;
                let block = &f.blocks[prev];
                let binding = block.catch.filter(|catch| catch.block == pc);
                let op = block.operation;
                if binding.is_some_and(|catch| catch.register == slot) {
                    // A local THROW sends exactly its operand to the handler.
                    // Errors from calls and other effects have unknown owners.
                    let Operation::Throw { register } = op else { return 0 };
                    pending.push((prev, register));
                    continue;
                }
                let source = match op {
                    Operation::Value { opcode: 3, a, b, .. } if binding.is_none() && a == slot => b,
                    Operation::Value { opcode: 3, b, c, .. } if b == slot && c != 0 => return 0,
                    Operation::Call { destination, target, arguments } if destination == slot => {
                        if binding.is_some() {
                            // finish_call restores the old destination on
                            // throw. A shared successor also sees the normal
                            // result, so trace both definitions in that case.
                            pending.push((prev, slot));
                            if prev + 1 != pc { continue; }
                        }
                        // Remap every possible input to the slots *before*
                        // this call, including an overlapping destination.
                        // The call, its effects and its cleanup still run.
                        let mut inputs = self.trace_inputs(f, target, arguments, depth + 1, trace);
                        if inputs == 0 { return 0; }
                        while inputs != 0 {
                            let source = (arguments & 0xffff) + inputs.trailing_zeros() as usize;
                            pending.push((prev, source));
                            inputs &= inputs - 1;
                        }
                        continue;
                    }
                    _ if writes(op).contains(&Some(slot)) => return 0,
                    _ => slot,
                };
                pending.push((prev, source));
            }
        }
        returned
    }

    /// The caller can supply a returned argument's owner after the callee
    /// has finished. The normal successor must already retire the source.
    /// The exceptional edge never consumes an input, even if it is dead.
    pub(crate) fn prepared_window(
        &self, caller: &Function, target: usize, args: usize, pc: usize, destination: usize,
    ) -> usize {
        let window = self.call_window(caller, target, args);
        let loans = (window & aot::CALL_OWNER_MASK) >> CALL_OWNER_SHIFT;
        if window & BORROW_SUFFIX == 0 && loans == 0 { return window; }
        let first = args & 0xffff;
        let mut take = 0;
        for row in caller.releases_at(pc + 1) {
            for i in 0..(args >> 16).min(CALL_OWNER_BITS) {
                let source = first + i;
                let bit = source.wrapping_sub(row.first as usize);
                if source != destination && bit < 32 && row.dead & (1 << bit) != 0 {
                    take |= 1 << i;
                }
            }
        }
        if window & BORROW_SUFFIX != 0 {
            return window | (take << CALL_OWNER_SHIFT);
        }
        if loans & take == 0 { return window; }
        // Publishing back into the very same slot is a no-op, even with
        // TAKE set. All other returned loans must die on this edge.
        let same = destination.wrapping_sub(first);
        let safe = take | if same < CALL_OWNER_BITS { 1 << same } else { 0 };
        if loans & !safe == 0 || self.functions[target].can_take_returned_loans(self, loans, safe) {
            window | aot::CALL_TAKE_MIXED
        } else {
            window
        }
    }
}

impl Function {
    /// An async body without an await completes inside the call, like an
    /// ordinary function. Only its result still belongs to a Promise.
    pub(crate) fn never_waits(&self) -> bool {
        self.is_async && !self.is_generator && self.rest_index.is_none()
            && self.verified_tags.len() == self.registers && self.suspensions.is_empty()
            && !self.blocks.iter().any(|b| matches!(b.operation, Operation::Value { opcode: 42 | 62..=64, .. }))
    }

    /// Shared with the alias emitter. Only a straight prefix of MOVEs
    /// and calls into locals can replace a physical RETURN operand.
    pub(crate) fn forward_calls(&self) -> Option<Vec<usize>> {
        if self.verified_tags.is_empty()
            || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&self.arity)
            || !(2..=aot::FORWARD_LIMIT).contains(&self.blocks.len())
            || self.is_async || self.is_generator || self.rest_index.is_some()
            || !self.handlers.is_empty() || !self.suspensions.is_empty() || !self.releases.is_empty()
        {
            return None;
        }
        let mut calls = Vec::new();
        let mut prefix = true;
        for block in &self.blocks {
            if block.catch.is_some() { return None; }
            match block.operation {
                Operation::Call { destination, .. } => {
                    if !prefix || destination < self.arity { return None; }
                    calls.push(block.pc);
                }
                Operation::Value { opcode: 3, .. } => {}
                _ => prefix = false,
            }
        }
        Some(calls)
    }

    /// Ordinary nested calls publish into physical slots. Only a RETURN
    /// naming a parameter can consume its loan, including through a catch.
    /// A terminal region can also return a selected argument directly.
    /// Include the cold and fast paths regardless of projection budget.
    fn can_take_returned_loans(&self, program: &Program, loans: usize, safe: usize) -> bool {
        let mut returned = 0;
        let mut nested = false;
        for block in &self.blocks {
            match block.operation {
                Operation::Call { .. } => nested = true,
                Operation::Return { register } if register < CALL_OWNER_BITS => {
                    returned |= loans & (1 << register);
                }
                _ => {}
            }
        }
        if returned & !safe != 0 { return false; }
        if nested && self.forward_calls().is_some() {
            // Only a terminal projection can consume a remapped physical
            // loan. Its calls form a straight prefix, then all possible
            // branches must be considered, even when rarely taken.
            let mut trace = ReturnTrace::default();
            let mut roots = vec![0; self.registers];
            for (i, root) in roots.iter_mut().take(CALL_OWNER_BITS).enumerate() {
                *root = loans & (1 << i);
            }
            for block in &self.blocks {
                match block.operation {
                    Operation::Call { target, destination, arguments } => {
                        let first = arguments & 0xffff;
                        let Some(args) = roots.get(first..first + (arguments >> 16)) else { return false };
                        // Unknown results retain every possible input. A
                        // proven selector cannot return an unused live loan.
                        let inputs = program.trace_inputs(self, target, arguments, 0, &mut trace);
                        let mut owners = 0;
                        for (i, &root) in args.iter().enumerate() {
                            if inputs == 0 || inputs & (1 << i) != 0 { owners |= root; }
                        }
                        roots[destination] = owners;
                    }
                    Operation::Value { opcode: 3, a, b, .. } => {
                        let owners = roots[b];
                        roots[a] |= owners;
                    }
                    Operation::Return { register } => returned |= roots[register],
                    _ => {}
                }
            }
        }
        returned != 0 && returned & !safe == 0
    }
}

const _: () = assert!(uvm_runtime::MAX_CALL_ARGUMENTS <= 32);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{Block, CatchTarget, Operation::*};
    use aot::SuspendMask;

    fn fixture(count: usize) -> Program {
        let function = |registers, arity, operation| Function {
            name: "ownership".into(), registers, arity,
            verified_tags: vec![None; registers], suspensions: vec![], releases: vec![],
            bindings: Default::default(), captures: 0, is_async: false,
            is_generator: false, receives_this: false, rest_index: None,
            handlers: vec![],
            blocks: vec![Block { pc: 0, operation, catch: None }],
        };
        Program {
            constants: Vec::new(), fingerprint: 1, abi_version: aot::TYPED_ABI_VERSION,
            functions: vec![
                function(64, 0, Call { target: 1, destination: 0, arguments: count << 16 }),
                function(32, count, Return { register: 0 }),
            ],
        }
    }

    #[test]
    fn both_emitters_select_mixed_ownership_and_only_transfer_escaping_throws() {
        let mut p = fixture(3);
        p.functions[0].arity = 3;
        p.functions[0].blocks[0].operation = Call { target: 1, destination: 3, arguments: 3 << 16 };
        p.functions[0].blocks.push(Block { pc: 1, operation: Return { register: 3 }, catch: None });
        p.functions[1].blocks[0].operation = Value { opcode: 3, a: 1, b: 2, c: 0 };
        p.functions[1].blocks.push(Block { pc: 1, operation: Throw { register: 0 }, catch: None });
        let triple = "x86_64-pc-windows-msvc";
        let prepare = format!(
            "call i32 @uvm_aot_prepare_call(ptr %ctx, i32 1, i32 3, i32 {})",
            (3 << 16) | (0b101 << CALL_OWNER_SHIFT)
        );
        let throw = format!("call i32 @uvm_aot_throw(ptr %ctx, i32 {})", aot::THROW_ESCAPE);
        for (ir, copies) in [
            (crate::emit_fixed_llvm(&p, triple).unwrap(), 1),
            (crate::emit_llvm(&p, triple).unwrap(), 2),
        ] {
            assert_eq!(ir.matches(&prepare).count(), copies, "{ir}");
            assert_eq!(ir.matches(&throw).count(), copies, "{ir}");
        }
        let f = &mut p.functions[1];
        f.blocks[1].catch = Some(CatchTarget { block: 0, register: 1 });
        assert_eq!(f.throw_operand(1, 0), 0);
        f.blocks[1].catch = None;
        f.verified_tags.clear();
        assert_eq!(f.throw_operand(1, 0), 0);
    }

    #[test]
    fn mixed_loans_exclude_writes_transfers_catch_bindings_and_releases() {
        let mut p = fixture(8);
        let args = 8 << 16;
        let plan = |p: &Program| p.prepared_window(&p.functions[0], 1, args, 0, 0);
        assert_eq!(plan(&p), args | BORROW_SUFFIX);
        p.functions[1].blocks.push(Block {
            pc: 1, operation: Value { opcode: 3, a: 1, b: 5, c: aot::MOVE_OWNED },
            catch: Some(CatchTarget { block: 0, register: 3 }),
        });
        p.functions[1].releases.push(SuspendMask { pc: 1, first: 2, dead: 1 });
        p.functions[0].verified_tags[0] = Some(1);
        assert_eq!(plan(&p), args | (0b1010000 << CALL_OWNER_SHIFT));
        p.functions[1].blocks[1].operation = Value { opcode: 3, a: 1, b: 5, c: aot::MOVE_LAST_LEAF };
        assert_eq!(plan(&p), args | (0b1110000 << CALL_OWNER_SHIFT));
        // An async body without an await completes in its own frame.
        p.functions[1].is_async = true;
        assert_eq!(plan(&p), args | (0b1110000 << CALL_OWNER_SHIFT));
        let read = p.functions[1].blocks[0].operation;
        p.functions[1].blocks[0].operation = Value { opcode: 42, a: 9, b: 8, c: 0 };
        assert_eq!(plan(&p), args);
        p.functions[1].blocks[0].operation = read;
        p.functions[1].is_async = false;
        p.abi_version = aot::ABI_VERSION;
        assert_eq!(plan(&p), args);
    }

    #[test]
    fn mixed_take_without_a_return_proof_needs_dead_or_same_destination_loans() {
        let mut p = fixture(3);
        let args = (3 << 16) | 31;
        // Mutable scalar between two read-only references, crossing mask words.
        p.functions[1].blocks[0].operation = KnownTagTest { destination: 1, result: true };
        p.functions[0].verified_tags[32] = Some(1);
        let mixed = args | (0b101 << CALL_OWNER_SHIFT);
        let plan = |p: &Program, destination| p.prepared_window(&p.functions[0], 1, args, 0, destination);
        p.functions[0].releases = vec![
            SuspendMask { pc: 1, first: 0, dead: 1 << 31 },
            SuspendMask { pc: 2, first: 32, dead: 2 },
        ];
        assert_eq!(plan(&p, 0), mixed);
        let take = mixed | aot::CALL_TAKE_MIXED;
        assert_eq!(plan(&p, 33), take); // returning r33 to itself never moves it
        assert_eq!(plan(&p, 31), mixed); // no other loan is dead
        p.functions[0].releases[1].pc = 1;
        assert_eq!(plan(&p, 33), take);
        assert_eq!(plan(&p, 31), take);
        assert_eq!(plan(&p, 0), take);
        assert_eq!(p.functions[0].storage_window(take),
            take | aot::CALL_STORAGE_PROOF | (0b101 << aot::CALL_STORAGE_SHIFT));
    }

    #[test]
    fn mixed_take_can_keep_a_live_unreturned_owner() {
        let mut p = fixture(3);
        let args = (3 << 16) | 31;
        let mixed = args | (0b101 << CALL_OWNER_SHIFT);
        let plan = |p: &Program| p.prepared_window(&p.functions[0], 1, args, 0, 0);
        // r31 stays live. r32 is copied and overwritten. Only r33 dies.
        p.functions[0].releases.push(SuspendMask { pc: 1, first: 32, dead: 2 });
        p.functions[1].blocks[0].operation = KnownTagTest { destination: 1, result: true };
        p.functions[1].blocks.push(Block { pc: 1, operation: Return { register: 2 }, catch: None });
        assert_eq!(plan(&p), mixed | aot::CALL_TAKE_MIXED);
        p.functions[1].blocks[0].operation = Branch { register: 1, when_false: 2 };
        p.functions[1].blocks.push(Block {
            pc: 2, operation: Throw { register: 0 },
            catch: Some(CatchTarget { block: 3, register: 1 }),
        });
        p.functions[1].blocks.push(Block { pc: 3, operation: Return { register: 0 }, catch: None });
        assert_eq!(plan(&p), mixed); // handler can return the live loan
        p.functions[1].blocks[3].operation = Return { register: 2 };
        assert_eq!(plan(&p), mixed | aot::CALL_TAKE_MIXED);
        p.functions[1].blocks[0].operation = Call { target: 1, destination: 1, arguments: 3 << 16 };
        assert_eq!(plan(&p), mixed | aot::CALL_TAKE_MIXED); // nested call, no remapping
        p.functions[1].blocks[3].operation = Return { register: 0 };
        assert_eq!(plan(&p), mixed); // caught path still returns a live loan
    }

    #[test]
    fn mixed_take_checks_all_forwarded_roots_and_the_physical_return() {
        let mut p = fixture(3);
        let args = (3 << 16) | 31;
        let mixed = args | (0b101 << CALL_OWNER_SHIFT);
        let take = mixed | aot::CALL_TAKE_MIXED;
        let plan = |p: &Program| p.prepared_window(&p.functions[0], 1, args, 0, 0);
        p.functions[0].releases.push(SuspendMask { pc: 1, first: 32, dead: 2 });
        p.functions.push(fixture(1).functions.pop().unwrap()); // identity selector
        // Only r2 dies. Eliding the copies in a terminal projection
        // can return the original loan even though RETURN names r5.
        let copy = |a, b| Value { opcode: 3, a, b, c: 0 };
        p.functions[1].blocks = vec![
            copy(1, 0),
            copy(3, 1),
            Call { target: 2, destination: 4, arguments: (1 << 16) | 3 },
            copy(5, 4),
            Return { register: 5 },
        ].into_iter().enumerate().map(|(pc, operation)| Block { pc, operation, catch: None }).collect();
        assert_eq!(plan(&p), mixed);
        p.functions[1].blocks[1].operation = copy(3, 2);
        assert_eq!(plan(&p), take); // the live owner never reaches r5
        p.functions[1].blocks[4].operation = Return { register: 0 };
        assert_eq!(plan(&p), mixed);
        p.functions[1].blocks[4].operation = Return { register: 2 };
        p.functions[1].blocks[1].operation = copy(3, 0);
        p.functions[1].releases.push(SuspendMask { pc: 4, first: 0, dead: 1 << 5 });
        assert_eq!(plan(&p), take); // cleanup disallows physical return remapping
    }

    fn blocks(ops: &[Operation]) -> Vec<Block> {
        ops.iter().copied().enumerate().map(|(pc, operation)| Block { pc, operation, catch: None }).collect()
    }

    fn copy(a: usize, b: usize) -> Operation {
        Value { opcode: 3, a, b, c: 0 }
    }

    #[test]
    fn returned_owners_skip_only_the_copy_after_a_successful_join() {
        let mut p = fixture(3);
        let args = (3 << 16) | 4;
        let caller = &mut p.functions[0];
        caller.arity = 3;
        caller.registers = 8;
        caller.verified_tags = vec![None, None, Some(2), None, None, None, Some(2), None];
        caller.blocks = blocks(&[
            copy(3, 0), copy(4, 0), copy(5, 0), copy(6, 2),
            Call { target: 1, destination: 7, arguments: args },
            copy(3, 7), Return { register: 3 },
        ]);
        let f = &mut p.functions[1];
        f.registers = 4;
        f.verified_tags = vec![None, None, Some(2), None];
        f.blocks = blocks(&[
            Branch { register: 2, when_false: 3 }, copy(3, 0), Jump { target: 4 }, copy(3, 1),
            Poll, Return { register: 3 },
        ]);
        assert_eq!(p.returned_inputs(&p.functions[0], 1, args), 0b11);
        let emits_copy = |p: &Program| {
            let ir = crate::emit_llvm(p, "x86_64-pc-windows-msvc").unwrap();
            let body = ir.split("define internal i32 @uvm_aot_fn_0_fast").nth(1).unwrap()
                .split('}').next().unwrap();
            assert!(body.contains("%prepare_4 = call i32 @uvm_aot_prepare_call("));
            assert!(body.contains("%counted_5 = add i32 %count_5, 1"));
            body.contains("%value_5 = call i32 @uvm_aot_move(")
        };
        assert!(!emits_copy(&p));
        let mut nested = p.clone();
        nested.functions.push(nested.functions[1].clone());
        nested.functions[1].blocks = blocks(&[
            Call { target: 2, destination: 3, arguments: 3 << 16 }, Return { register: 3 },
        ]);
        assert!(!emits_copy(&nested)); // follow both successful returns through another call
        for app in [&mut p, &mut nested] {
            app.functions[0].blocks[2].operation = copy(5, 1);
            assert!(emits_copy(app)); // only one returned owner now agrees with r3
        }
    }

    #[test]
    fn saved_parameter_identity_skips_only_the_repeated_caller_move() {
        let mut p = fixture(2);
        let args = (2 << 16) | 3;
        let caller = &mut p.functions[0];
        caller.arity = 2;
        caller.registers = 6;
        caller.verified_tags = vec![None; 6];
        caller.blocks = blocks(&[
            copy(2, 0), copy(3, 0), copy(4, 1),
            Call { target: 1, destination: 5, arguments: args },
            copy(2, 5), Return { register: 2 },
        ]);
        // Both parameters are overwritten. A caller must supply real
        // copies, but r2 preserves the identity of the first input.
        p.functions[1].blocks = blocks(&[
            copy(2, 0), copy(0, 1), copy(1, 2), Poll, Return { register: 1 },
        ]);
        let check = |p: &Program, mask, repeated| {
            assert_eq!(p.call_window(&p.functions[0], 1, args), args);
            assert_eq!(p.returned_inputs(&p.functions[0], 1, args), mask);
            let triple = "x86_64-pc-windows-msvc";
            let fixed = crate::emit_fixed_llvm(p, triple).unwrap();
            let dual = crate::emit_llvm(p, triple).unwrap();
            for (ir, name) in [(&fixed, "define i32 @uvm_aot_fn_0("),
                               (&dual, "define internal i32 @uvm_aot_fn_0_fast(")] {
                let body = ir.split(name).nth(1).unwrap().split('}').next().unwrap();
                assert!(body.contains("%value_0 = call i32 @uvm_aot_move("));
                assert!(body.contains("%prepare_3 = call i32 @uvm_aot_prepare_call("));
                assert!(body.contains("%counted_4 = add i32 %count_4, 1"));
                assert_eq!(body.contains("%value_4 = call i32 @uvm_aot_move("), repeated);
            }
        };
        check(&p, 1, false);
        p.functions[1].blocks[2].operation = copy(1, 0);
        check(&p, 2, true); // r0 now holds the other argument
        p.functions[1].blocks[2].operation = KnownTagTest { destination: 1, result: true };
        check(&p, 0, true); // a computed result is unrelated to either input
    }

    #[test]
    fn catch_edges_prove_copies_only_for_the_owners_they_publish() {
        let mut p = fixture(2);
        let f = &mut p.functions[0];
        f.arity = 2;
        f.registers = 5;
        f.verified_tags = vec![None; 5];
        f.blocks = blocks(&[
            copy(2, 0), Throw { register: 0 }, Return { register: 1 },
            copy(2, 3), Return { register: 2 },
        ]);
        f.blocks[1].catch = Some(CatchTarget { block: 3, register: 3 });
        let check = |p: &Program, needed| {
            let triple = "x86_64-pc-windows-msvc";
            let fixed = crate::emit_fixed_llvm(p, triple).unwrap();
            let dual = crate::emit_llvm(p, triple).unwrap();
            for (ir, name) in [(&fixed, "define i32 @uvm_aot_fn_0("),
                               (&dual, "define internal i32 @uvm_aot_fn_0_fast(")] {
                let body = ir.split(name).nth(1).unwrap().split('}').next().unwrap();
                assert!(body.contains("%counted_3 = add i32 %count_3, 1"));
                assert_eq!(body.contains("%value_3 = call i32 @uvm_aot_move("), needed);
            }
        };
        check(&p, false);
        p.functions[0].blocks[1].operation = Throw { register: 1 };
        check(&p, true);
        p.functions[0].blocks[1].operation = Throw { register: 0 };
        p.functions[0].releases.push(SuspendMask { pc: 3, first: 0, dead: 1 << 2 });
        check(&p, true); // catch entry release retires the previous copy
        p.functions[0].releases.clear();
        p.functions[0].blocks[1].operation = Call { target: 1, destination: 2, arguments: 2 << 16 };
        check(&p, true); // a callee may throw a different value
        p.functions[0].blocks[3].operation = copy(2, 0);
        check(&p, false); // a failed call retains the original destination
        p.functions[0].blocks[1].catch = Some(CatchTarget { block: 3, register: 2 });
        check(&p, true); // binding overwrites it
        p.functions[0].blocks[1].catch = Some(CatchTarget { block: 3, register: 3 });
        p.functions[0].blocks[2].operation = Jump { target: 3 };
        p.functions[1].blocks[0].operation = Return { register: 1 };
        check(&p, true); // normal edge returns the other argument
    }

    #[test]
    fn caught_highest_input_uses_the_full_identity_mask() {
        let mut p = fixture(32);
        let f = &mut p.functions[1];
        f.blocks = blocks(&[Throw { register: 31 }, Return { register: 1 }]);
        f.blocks[0].catch = Some(CatchTarget { block: 1, register: 1 });
        let args = 32 << 16;
        assert_eq!(p.returned_inputs(&p.functions[0], 1, args), 0x8000_0000);
        assert_eq!(p.prepared_window(&p.functions[0], 1, args, 0, 33) & aot::CALL_TAKE_MIXED, 0);
    }

    #[test]
    fn caught_call_returns_only_the_preexisting_destination_on_unwind() {
        let mut p = fixture(2);
        p.functions.push(fixture(2).functions.pop().unwrap());
        let result = |p: &Program| p.returned_inputs(&p.functions[0], 1, 2 << 16);
        p.functions[1].blocks = blocks(&[
            copy(2, 1), Call { target: 2, destination: 2, arguments: 2 << 16 },
            Return { register: 1 }, Return { register: 2 },
        ]);
        p.functions[1].blocks[1].catch = Some(CatchTarget { block: 3, register: 3 });
        assert_eq!(result(&p), 2); // the nested normal result is r0, never read
        p.functions[1].blocks[0].operation = copy(2, 0);
        assert_eq!(result(&p), 3);
        p.functions[1].blocks[0].operation = Poll;
        assert_eq!(result(&p), 0); // no previous destination established
        p.functions[1].blocks[0].operation = copy(2, 1);
        p.functions[1].releases.push(SuspendMask { pc: 3, first: 0, dead: 1 << 2 });
        assert_eq!(result(&p), 0);
    }

    #[test]
    fn returned_owners_trace_handler_writes_and_kills_on_their_own_edges() {
        let mut p = fixture(3);
        let result = |p: &Program| p.returned_inputs(&p.functions[0], 1, 3 << 16);
        let f = &mut p.functions[1];
        f.blocks = blocks(&[
            copy(3, 0), Branch { register: 2, when_false: 4 }, Throw { register: 0 },
            copy(3, 1), Return { register: 3 },
        ]);
        f.blocks[2].catch = Some(CatchTarget { block: 3, register: 3 });
        assert_eq!(result(&p), 0b11); // handler overwrites the exception before reading r3
        p.functions[1].blocks[3].operation = Poll;
        assert_eq!(result(&p), 1); // the local handler returned the thrown r0
        p.functions[1].blocks[2].operation = Throw { register: 1 };
        assert_eq!(result(&p), 0b11); // other branch still uses r0
        p.functions[1].blocks[2].operation = Throw { register: 0 };
        p.functions[1].blocks[2].catch = Some(CatchTarget { block: 3, register: 4 });
        assert_eq!(result(&p), 1); // handler leaves the owner alone
        p.functions[1].releases.push(SuspendMask { pc: 3, first: 0, dead: 1 << 3 });
        assert_eq!(result(&p), 0);
        p.functions[1].blocks[3].operation = copy(3, 1);
        assert_eq!(result(&p), 0b11); // only the prior definition was released
        p.functions[1].blocks[3].operation = Value { opcode: 3, a: 4, b: 3, c: aot::MOVE_OWNED };
        p.functions[1].releases.clear();
        assert_eq!(result(&p), 0); // a transfer can empty the source even without a release row
    }

    #[test]
    fn returned_owners_follow_nested_identity_and_every_loop_predecessor() {
        let mut p = fixture(3);
        let result = |p: &Program| p.returned_inputs(&p.functions[0], 1, 3 << 16);
        p.functions.push(p.functions[1].clone());
        let f = &mut p.functions[1];
        f.blocks = blocks(&[
            Call { destination: 3, target: 2, arguments: 3 << 16 },
            Branch { register: 2, when_false: 4 }, copy(3, 1), Jump { target: 1 },
            Return { register: 3 },
        ]);
        assert_eq!(result(&p), 0b11);
        p.functions[1].blocks[2].operation = KnownTagTest { destination: 3, result: false };
        assert_eq!(result(&p), 0); // a back edge can contribute an unrelated value
        p.functions[1].blocks[2].operation = copy(3, 1);
        p.functions[1].blocks[0].catch = Some(CatchTarget { block: 4, register: 5 });
        assert_eq!(result(&p), 0); // the failed call cannot publish its destination
        p.functions[1].blocks[0].catch = None;
        p.functions[2].is_async = true;
        assert_eq!(result(&p), 0);
    }

    #[test]
    fn nested_owners_follow_reordered_arguments_and_caught_returns() {
        let mut p = fixture(3);
        let result = |p: &Program| p.returned_inputs(&p.functions[0], 1, 3 << 16);
        p.functions.push(p.functions[1].clone());
        p.functions[1].blocks = blocks(&[
            copy(3, 1), copy(4, 0), copy(5, 2),
            Call { target: 2, destination: 3, arguments: (3 << 16) | 3 },
            Return { register: 3 },
        ]);
        p.functions[2].blocks = blocks(&[
            Branch { register: 2, when_false: 2 }, Return { register: 0 },
            Throw { register: 0 }, Return { register: 1 },
        ]);
        p.functions[2].blocks[2].catch = Some(CatchTarget { block: 3, register: 3 });
        assert_eq!(result(&p), 0b11); // includes the handler's result
        p.functions[1].blocks[1].operation = copy(4, 1);
        assert_eq!(result(&p), 0b10); // both paths reach the same original owner
        p.functions[2].blocks[3].operation = Return { register: 3 };
        assert_eq!(result(&p), 0b10); // the explicit throw carries input 0, mapped to r1
        p.functions[2].blocks[3].operation = Return { register: 1 };
        p.functions[1].blocks[3].catch = Some(CatchTarget { block: 4, register: 4 });
        assert_eq!(result(&p), 0b10); // old destination and normal result both came from r1
        p.functions[1].blocks[0].operation = copy(3, 0);
        assert_eq!(result(&p), 0b11); // the old destination also reaches the shared target
        p.functions[1].blocks[0].operation = copy(3, 1);
        p.functions[1].blocks[3].catch = Some(CatchTarget { block: 4, register: 3 });
        assert_eq!(result(&p), 0); // a call's thrown value may have any origin
        p.functions[1].blocks[3].catch = None;
        p.functions[1].releases.push(SuspendMask { pc: 3, first: 0, dead: 1 << 4 });
        assert_eq!(result(&p), 0); // released argument on one return path
    }

    #[test]
    fn nested_owners_exclude_unused_live_inputs_from_mixed_take() {
        let mut p = fixture(3);
        let args = (3 << 16) | 31;
        let mixed = args | (0b101 << CALL_OWNER_SHIFT);
        let plan = |p: &Program| p.prepared_window(&p.functions[0], 1, args, 0, 0);
        p.functions[0].releases.push(SuspendMask { pc: 1, first: 32, dead: 2 });
        p.functions.push(fixture(2).functions.pop().unwrap());
        p.functions[1].blocks = blocks(&[
            copy(1, 0), copy(3, 0), copy(4, 2),
            Call { target: 2, destination: 3, arguments: (2 << 16) | 3 },
            Return { register: 3 },
        ]);
        // r3 used to hold the live loan. On every normal path the
        // selector replaces it with the dying second input, r4.
        p.functions[2].blocks = blocks(&[copy(2, 1), Return { register: 2 }]);
        assert_eq!(plan(&p), mixed | aot::CALL_TAKE_MIXED);
        p.functions[2].blocks[0].operation = copy(2, 0);
        assert_eq!(plan(&p), mixed);
        p.functions[2].blocks = blocks(&[
            Branch { register: 0, when_false: 2 }, Return { register: 1 }, Return { register: 0 },
        ]);
        assert_eq!(plan(&p), mixed);
        p.functions[2].blocks = blocks(&[copy(2, 1), Return { register: 2 }]);
        p.functions[2].is_async = true;
        assert_eq!(plan(&p), mixed); // unknown result includes every input
    }

    #[test]
    fn nested_owner_proofs_limit_both_depth_and_total_work() {
        let mut p = fixture(2);
        let result = |p: &Program| p.returned_inputs(&p.functions[0], 1, 2 << 16);
        let limit = aot::MAX_SCALAR_KERNEL_DEPTH;
        let relay = |target| Call { target, destination: 2, arguments: 2 << 16 };
        for id in 1..=limit {
            p.functions.push(p.functions[id].clone());
            p.functions[id].blocks = blocks(&[relay(id + 1), Return { register: 2 }]);
        }
        assert_eq!(result(&p), 0);
        p.functions[limit].blocks = blocks(&[Return { register: 0 }]);
        assert_eq!(result(&p), 1);
        p.functions[2].blocks[0].operation = relay(1);
        assert_eq!(result(&p), 0); // recursion
        for id in 1..limit {
            p.functions[id].blocks = blocks(&[
                Branch { register: 1, when_false: 3 }, relay(id + 1), Return { register: 2 },
                relay(id + 1), Return { register: 2 },
            ]);
        }
        let mut trace = ReturnTrace::default();
        assert_eq!(p.trace_inputs(&p.functions[0], 1, 2 << 16, 0, &mut trace), 0);
        assert!(trace.blocks <= 64 * limit); // sibling paths spend the same budget
        p.functions[3].blocks = blocks(&[Return { register: 0 }]);
        assert_eq!(result(&p), 1); // repeated calls in a smaller diamond are not recursion
    }

    fn owned(a: usize, b: usize) -> Operation {
        Value { opcode: 3, a, b, c: aot::MOVE_OWNED }
    }

    #[test]
    fn transfer_join_prunes_only_an_empty_source_in_both_emitters() {
        let mut p = fixture(2);
        let f = &mut p.functions[0];
        f.arity = 2;
        f.verified_tags[0] = Some(2);
        f.blocks = blocks(&[
            Branch { register: 0, when_false: 3 }, copy(32, 1), owned(33, 32),
            Return { register: 1 },
        ]);
        f.releases.push(SuspendMask { pc: 3, first: 32, dead: 3 });
        f.fuse_join_transfers();
        assert_eq!(f.releases[0].dead, 2); // r33 can still own the result
        let triple = "x86_64-pc-windows-msvc";
        for (ir, count) in [
            (crate::emit_fixed_llvm(&p, triple).unwrap(), 1),
            (crate::emit_llvm(&p, triple).unwrap(), 2),
        ] {
            assert_eq!(ir.matches("call void @uvm_aot_release(ptr %ctx, i32 32, i32 2)").count(), count);
            assert_eq!(ir.matches("call i32 @uvm_aot_move(ptr %ctx, i32 33, i32 32, i32 3)").count(), count);
        }
        let f = &mut p.functions[0];
        f.releases[0].dead = 1;
        f.fuse_join_transfers();
        assert!(f.releases.is_empty());
        let ir = crate::emit_fixed_llvm(&p, triple).unwrap();
        assert!(!ir.contains("call void @uvm_aot_release("));
    }

    #[test]
    fn transfer_join_checks_both_arms_and_late_loop_predecessors() {
        let mut p = fixture(2);
        let f = &mut p.functions[1];
        f.blocks = blocks(&[
            copy(2, 1), Branch { register: 0, when_false: 4 },
            owned(3, 2), Jump { target: 5 }, owned(4, 2), Return { register: 1 },
        ]);
        let required = |f: &Function| {
            let mut f = f.clone();
            f.releases.push(SuspendMask { pc: 5, first: 0, dead: 1 << 2 });
            f.fuse_join_transfers();
            !f.releases.is_empty()
        };
        assert!(!required(f)); // either arm transfers the same source
        for op in [Poll, copy(3, 2), Value { opcode: 3, a: 3, b: 2, c: aot::MOVE_LAST_LEAF }] {
            f.blocks[2].operation = op;
            assert!(required(f)); // hints can copy, leaving an owner behind
        }
        f.blocks = blocks(&[
            Branch { register: 0, when_false: 5 }, Poll, Poll, copy(2, 1), owned(4, 2),
            Branch { register: 0, when_false: 8 }, copy(2, 1), Jump { target: 0 },
            Return { register: 1 },
        ]);
        assert!(required(f)); // first pass sees no owner, a later pass can
        f.blocks[6].operation = Poll;
        assert!(!required(f));
        f.is_async = true;
        assert!(!required(f));
        // An AWAIT hands every slot back as it was, or empty.
        f.blocks[1].operation = Value { opcode: 42, a: 3, b: 1, c: 0 };
        f.suspensions.push(SuspendMask { pc: 1, first: 0, dead: 1 << 4 });
        assert!(!required(f));
        // Its result can be an owner.
        f.blocks[6].operation = Value { opcode: 42, a: 2, b: 1, c: 0 };
        assert!(required(f));
        f.blocks[6].operation = Poll;
        assert!(!required(f));
        f.is_generator = true;
        assert!(required(f));
    }

    #[test]
    fn transfer_join_preserves_unwind_sources_and_catch_bindings() {
        let mut p = fixture(2);
        let f = &mut p.functions[1];
        f.blocks = blocks(&[
            Poll, Call { target: 0, destination: 2, arguments: 0 },
            owned(3, 2), Return { register: 1 },
        ]);
        let required = |f: &Function| {
            let mut f = f.clone();
            f.releases.push(SuspendMask { pc: 3, first: 0, dead: 1 << 2 });
            f.fuse_join_transfers();
            !f.releases.is_empty()
        };
        f.blocks[1].catch = Some(CatchTarget { block: 3, register: 4 });
        assert!(!required(f)); // no old destination on the exceptional path
        f.blocks[0].operation = copy(2, 1);
        assert!(required(f)); // the failed call preserves the old destination
        f.blocks[0].operation = Poll;
        f.blocks[1].catch = Some(CatchTarget { block: 3, register: 2 });
        assert!(required(f)); // the exception itself is live in r2
        f.blocks[1].catch = None;
        f.blocks[2].catch = Some(CatchTarget { block: 3, register: 4 });
        assert!(required(f)); // a transfer clears only on its normal edge
    }

    #[test]
    fn transfer_requires_the_successor_kill_and_respects_both_word_boundaries() {
        let mut p = fixture(32);
        let args = (32 << 16) | 31;
        let plan = |pc| p.prepared_window(&p.functions[0], 1, args, pc, 34);
        assert_eq!(plan(0), args | BORROW_SUFFIX);
        p.functions[0].releases = vec![
            SuspendMask { pc: 1, first: 0, dead: 1 << 31 },
            SuspendMask { pc: 1, first: 32, dead: 1 | (1 << 2) | (1 << 5) | (1 << 6) },
        ];
        let plan = |pc| p.prepared_window(&p.functions[0], 1, args, pc, 34);
        assert_eq!(plan(0), args | BORROW_SUFFIX | (0b1000011 << CALL_OWNER_SHIFT));
        assert_eq!(plan(1), args | BORROW_SUFFIX);
        p.functions[1].blocks[0].operation = KnownTagTest { destination: 31, result: true };
        assert_eq!(p.call_window(&p.functions[0], 1, args), args | aot::CALL_OWNER_MASK);
    }
}
