// SilicTS native call ownership proofs. Project license not selected.
use crate::ir::{Function, Operation, Program};
use crate::values::writes;
use uvm_runtime::aot::{self, BORROW_SUFFIX, CALL_OWNER_BITS, CALL_OWNER_SHIFT};

impl Function {
    pub(crate) fn throw_operand(&self, pc: usize, register: usize) -> usize {
        if self.verified_tags.is_empty() || self.blocks[pc].catch.is_some() {
            register
        } else {
            register | aot::THROW_ESCAPE
        }
    }
}

impl Program {
    /// A synchronous frame can lend its input slots until the callee
    /// exits, even through nested calls and unwinding. The complete
    /// window can overlap in place. For a mixed window, move just the
    /// selected read-only owners and copy the remaining parameters.
    pub(crate) fn call_window(&self, caller: &Function, target: usize, args: usize) -> usize {
        let count = args >> 16;
        let first = args & 0xffff;
        if self.abi_version != aot::TYPED_ABI_VERSION
            || !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count)
            || first + count > caller.registers
            || caller.verified_tags.len() != caller.registers
        {
            return args;
        }
        if first + count != caller.registers
            && (first..first + count).all(|r| caller.storage_free(r))
        {
            // A non-overlapping scalar copy has no ownership traffic.
            return args;
        }
        let callee = &self.functions[target];
        if callee.is_async || callee.is_generator || callee.rest_index.is_some()
            || callee.arity != count || callee.verified_tags.len() != callee.registers
        {
            return args;
        }

        // Parameter slots fit one release word. Include exceptional
        // bindings and implicit writes even on cold paths. Optional
        // last-use hints copy when a parent is still owed the source.
        let all = u32::MAX >> (32 - count);
        let mut lend = all;
        for row in &callee.releases {
            if (row.first as usize) < count { lend &= !(row.dead << row.first); }
        }
        for block in &callee.blocks {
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
            if lend == 0 { return args; }
        }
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

    /// Possible input owners on every successful return. A callee may
    /// mutate the referent, throw, or call other functions. Only a verified
    /// input loan or a chain of single-definition copies can carry identity.
    /// Zero means there is no proof, including when any return is unknown.
    pub(crate) fn returned_inputs(&self, caller: &Function, target: usize, args: usize) -> u32 {
        let Some(f) = self.functions.get(target) else { return 0 };
        let count = args >> 16;
        if !(1..=uvm_runtime::MAX_CALL_ARGUMENTS).contains(&count) || count > f.registers
            || f.blocks.len() > 64 || f.releases.len() > 64
        {
            return 0;
        }
        let window = self.call_window(caller, target, args);
        let loans = if window & BORROW_SUFFIX != 0 {
            u32::MAX >> (32 - count)
        } else {
            ((window & aot::CALL_OWNER_MASK) >> CALL_OWNER_SHIFT) as u32
        };
        if loans == 0 { return 0; }

        // A verified local read has a reaching definition. If there is
        // only one writer in the entire function it must be that writer,
        // even at a join. Never follow a released slot or a catch binding.
        let mut defined = vec![false; f.registers];
        let mut blocked = vec![false; f.registers];
        for row in &f.releases {
            let mut mask = row.dead;
            while mask != 0 {
                blocked[row.first as usize + mask.trailing_zeros() as usize] = true;
                mask &= mask - 1;
            }
        }
        for block in &f.blocks {
            if let Some(catch) = block.catch { blocked[catch.register] = true; }
            for slot in writes(block.operation).into_iter().flatten() {
                blocked[slot] |= defined[slot];
                defined[slot] = true;
            }
        }
        let mut origin = vec![0; f.registers];
        for (slot, root) in origin.iter_mut().take(count).enumerate() {
            *root = loans & (1 << slot);
        }
        let mut returned = 0;
        for block in &f.blocks {
            match block.operation {
                Operation::Value { opcode: 3, a, b, .. } if a >= count && !blocked[a] => {
                    origin[a] = origin[b];
                }
                Operation::Return { register } => {
                    if origin[register] == 0 { return 0; }
                    returned |= origin[register];
                }
                _ => {}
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
        if loans & !safe == 0 || self.functions[target].can_take_returned_loans(loans, safe) {
            window | aot::CALL_TAKE_MIXED
        } else {
            window
        }
    }
}

impl Function {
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
    fn can_take_returned_loans(&self, loans: usize, safe: usize) -> bool {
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
            // All terminal arms are forward-only. Union through MOVEs
            // (including untaken arms) and every possible selector input.
            // No nested callee can introduce a new physical caller root.
            let mut roots = vec![0; self.registers];
            for (i, root) in roots.iter_mut().take(CALL_OWNER_BITS).enumerate() {
                *root = loans & (1 << i);
            }
            for block in &self.blocks {
                match block.operation {
                    Operation::Call { destination, arguments, .. } => {
                        let first = arguments & 0xffff;
                        let Some(args) = roots.get(first..first + (arguments >> 16)) else { return false };
                        let owners = args.iter().fold(0, |mask, &arg| mask | arg);
                        roots[destination] |= owners;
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
            modern_values: true, handlers: vec![],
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
        p.functions[1].is_async = true;
        assert_eq!(plan(&p), args);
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
