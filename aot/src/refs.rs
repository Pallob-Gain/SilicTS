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
            window | (take << CALL_OWNER_SHIFT)
        } else if loans & !take == 0
            || (loans & take != 0 && self.functions[target].can_take_returned_loans(loans, take))
        {
            // The mixed mask selects owners on entry. On exit it only
            // affects the returned slot. All other loans are restored.
            window | aot::CALL_TAKE_MIXED
        } else {
            window
        }
    }
}

impl Function {
    /// The only way a leaf returns a borrowed owner is a RETURN naming
    /// that physical parameter. A MOVE into a local returns its own copy.
    /// Inspect all returns, including catches. A terminal call region can
    /// instead return an SSA-selected argument, so decline those bodies.
    fn can_take_returned_loans(&self, loans: usize, take: usize) -> bool {
        let mut returned = 0;
        for block in &self.blocks {
            match block.operation {
                Operation::Call { .. } => return false,
                Operation::Return { register } if register < CALL_OWNER_BITS => {
                    returned |= loans & (1 << register);
                }
                _ => {}
            }
        }
        returned != 0 && returned & !take == 0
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
    fn mixed_take_without_a_return_proof_requires_all_loans_to_die_on_success() {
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
        p.functions[0].releases[1].pc = 1;
        assert_eq!(plan(&p, 33), mixed);
        assert_eq!(plan(&p, 31), mixed);
        let take = mixed | aot::CALL_TAKE_MIXED;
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
        assert_eq!(plan(&p), mixed); // a projected call could remap the result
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
