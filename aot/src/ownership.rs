// SilicTS checked receiver borrows. Project license not selected.
//
// The package liveness proof proposes a move and its final read. This
// independent verifier reasons about physical slots in the emitted AOT IR.
// Neither proof accepts a source declaration or any wire annotation as a loan.
use super::{Function, Operation};
use crate::values::{reads, writes};

fn writes_slot(op: Operation, slot: usize) -> bool {
    writes(op).contains(&Some(slot))
}

fn released(f: &Function, pc: usize, r: usize) -> bool {
    f.releases.iter().any(|row| row.pc as usize == pc &&
        row.first as usize / 32 == r / 32 && row.dead & (1 << (r % 32)) != 0)
}

// A register write is not by itself evidence that the old value has
// already expired. In particular a call executes before its result is
// written. Keep both discovery and the physical expiry walk conservative.
fn passive(op: Operation, owner: usize) -> bool {
    match op {
        Operation::Value { opcode: 3, b, c, .. } => b != owner || c == 0,
        Operation::Value { opcode: 0 | 4..=13 | 48 | 49 | 60 | 68 | 70, .. }
        | Operation::ProvenUnwrap | Operation::KnownTagTest { .. } => true,
        Operation::Value { opcode: 73, c, .. } => (1..=12).contains(&((c >> 16) & 255)),
        _ => false,
    }
}

// Fresh STRUCT_NEW results are records even if a packed layout has to use
// its ordinary-object fallback. A bare Dyn input could be a string with a
// per-register byte charge, so follow actual definitions, never the tag.
fn fresh(f: &Function, first: usize, mut end: usize, mut r: usize) -> bool {
    for _ in 0..8 {
        let Some(def) = f.blocks[first..end].iter().rev().find(|b| writes_slot(b.operation, r)) else {
            return false;
        };
        // A consuming MOVE clears its source without writing that register.
        // Check every segment of the alias chain, including release masks
        // at entry to the consuming instruction itself.
        for step in &f.blocks[def.pc + 1..=end] {
            // End may be the exact handoff that acquired the alias in
            // the previous iteration. Its source must exist on entry,
            // and its release at the following PC must match the move.
            let handoff = step.pc == end && matches!(step.operation,
                Operation::Value { opcode: 3, a, b, c: uvm_runtime::aot::MOVE_OWNED }
                    if b == r && a != r && released(f, end + 1, r));
            if released(f, step.pc, r) || (!handoff && !passive(step.operation, r)) {
                return false;
            }
        }
        match def.operation {
            Operation::Value { opcode: 72, .. } => return true,
            Operation::Value { opcode: 3, a, b, c } if a != b &&
                (c == 0 || c == uvm_runtime::aot::MOVE_OWNED && released(f, def.pc + 1, b)) => {
                r = b;
                end = def.pc;
            }
            _ => return false,
        }
    }
    false
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Loan {
    owner: usize,
    temp: usize,
}

// Reconstruct the local single-entry block from lowered control flow.
// Include targets reached by later backedges, even those pointing to PC 0.
// A prefix whose first instruction is a branch target cannot assume its
// non-parameter slots are still empty from frame initialization.
fn interval(f: &Function, pc: usize) -> Option<(usize, usize, bool)> {
    let mut start: Option<usize> = None;
    let mut end = f.blocks.len();
    let mut split = |at| {
        if at <= pc {
            start = Some(start.map_or(at, |first| first.max(at)));
        } else {
            end = end.min(at);
        }
    };
    for (i, block) in f.blocks.iter().enumerate() {
        if block.pc != i || block.catch.is_some() { return None; }
        match block.operation {
            Operation::Jump { target } | Operation::Branch { when_false: target, .. } => {
                if target >= f.blocks.len() { return None; }
                split(target);
            }
            Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => {}
            _ => continue,
        }
        split(i + 1);
    }
    Some((start.unwrap_or(0), end, start.is_none()))
}

// Require the physical lifetime to fit one block. No release is moved,
// even when the logical value would die much earlier.
fn verify(f: &Function, pc: usize, read: usize) -> Option<Loan> {
    if f.is_async || f.is_generator || f.rest_index.is_some() || !f.handlers.is_empty()
        || !f.suspensions.is_empty() || !(1..=9).contains(&read.checked_sub(pc)?)
    {
        return None;
    }
    let Operation::Value { opcode: 3, a: temp, b: owner, c: 0 } = f.blocks.get(pc)?.operation else {
        return None;
    };
    let (first, end, entry) = interval(f, pc)?;
    if pc == first || read >= end || temp == owner || temp < f.arity
        || temp >= f.registers || owner >= f.registers || released(f, pc, owner)
        || !fresh(f, first, pc, owner)
    {
        return None;
    }
    // Reconstruct the full read set before changing anything. Allow only
    // checked scalar loads and verified scalar argument setup. A ref-valued
    // MOVE, even from another register, could transfer an alias of the root.
    for block in &f.blocks[pc + 1..=read] {
        if released(f, block.pc, owner) || released(f, block.pc, temp) { return None; }
        let last = block.pc == read;
        let scalar = |r| r != owner && r != temp && r < f.registers && f.storage_free(r);
        match block.operation {
            Operation::Value { opcode: 73, a, b, c }
                if b == temp && (1..=12).contains(&((c >> 16) & 255))
                    && a != owner && a < f.registers && (last || scalar(a)) => {}
            Operation::Value { opcode: 0, a, .. } if !last && scalar(a) => {}
            Operation::Value { opcode: 60, a, b, c } if !last => {
                // Only total operations on exact physical tags. Unary NEG and
                // NOT encode zero in the high word, never a read of r0.
                let kind = c as u8;
                let operation = (c >> 8) & 255;
                let tag = match kind {
                    0 if f.bindings.machine_numbers => 1,
                    1..=9 => kind + 5,
                    _ => return None,
                };
                let unary = match operation {
                    1..=3 | 12..=14 => false,
                    7..=9 if (1..=8).contains(&kind) => false,
                    6 => true,
                    15 if (1..=8).contains(&kind) => true,
                    _ => return None,
                };
                let output = if matches!(operation, 12..=14) { 2 } else { tag };
                let exact = |r| scalar(r) && f.verified_tags[r] == Some(tag);
                if !scalar(a) || f.verified_tags[a] != Some(output)
                    || !exact(b) || (if unary { c >> 16 != 0 } else { !exact(c >> 16) })
                {
                    return None;
                }
            }
            Operation::Value { opcode: 3, a, b, c: 0 } if !last && scalar(a) && scalar(b) => {}
            _ => return None,
        }
    }
    // A previous definition may have a destructor. Only a proven release
    // at this exact entry may clear such a slot before its omitted write.
    if !released(f, pc, temp) && (!entry || f.blocks[..pc].iter().any(|b| writes_slot(b.operation, temp))) {
        return None;
    }
    let loan = Loan { owner, temp };
    if writes_slot(f.blocks[read].operation, temp) { return Some(loan); }
    for block in &f.blocks[read + 1..end] {
        if released(f, block.pc, temp) && !released(f, block.pc, owner) { return Some(loan); }
        if released(f, block.pc, owner) { return None; }
        let op = block.operation;
        let mut used = false;
        reads(op, |r| used |= r == temp);
        if used { return None; }
        if matches!(op, Operation::Return { .. }) { return Some(loan); }
        if !passive(op, owner) || writes_slot(op, owner) { return None; }
        if writes_slot(op, temp) { return Some(loan); }
    }
    None
}

pub(super) fn apply(id: usize, f: &mut Function, candidates: &[(usize, usize)]) -> usize {
    let _ = id;
    let mut count = 0;
    // Check later aliases first so an omitted later MOVE cannot hide an
    // earlier loan's physical expiry. Bound work on hostile large bodies.
    if f.blocks.len() > 4096 { return 0; }
    for &(pc, last) in candidates.iter().take(128).rev() {
        let Some(Loan { owner, .. }) = verify(f, pc, last) else { continue };
        for block in &mut f.blocks[pc + 1..=last] {
            if let Operation::Value { opcode: 73, b, c: _operand, .. } = &mut block.operation {
                *b = owner;
                #[cfg(feature = "ownership-audit")]
                eprintln!("D7 borrow function={id} pc={pc} read={} owner={owner} operand={}",
                    block.pc, *_operand & 0xffffff);
            }
        }
        // ProvenUnwrap is an existing charged no-op. Preserve the original
        // block, instruction budget, source position and all release rows.
        f.blocks[pc].operation = Operation::ProvenUnwrap;
        count += 1;
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{Block, CatchTarget};

    fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    fn fixture() -> Function {
        let code = [
            value(72, 0, 0, 2 << 16), value(3, 1, 0, 0),
            value(73, 2, 1, 6 << 16), Operation::Return { register: 0 },
        ];
        Function {
            name: "record".into(), registers: 4, arity: 0, captures: 0,
            verified_tags: vec![None; 4], releases: vec![], suspensions: vec![],
            bindings: Default::default(), is_async: false, is_generator: false,
            receives_this: false, rest_index: None, modern_values: true,
            handlers: vec![], blocks: code.into_iter().enumerate()
                .map(|(pc, operation)| Block { pc, operation, catch: None }).collect(),
        }
    }

    #[test]
    fn receiver_copy_removed_without_changing_charge_or_result_slot() {
        let mut f = fixture();
        assert_eq!(apply(0, &mut f, &[(1, 2)]), 1);
        assert_eq!(f.blocks[1].operation, Operation::ProvenUnwrap);
        assert_eq!(f.blocks[2].operation, value(73, 2, 0, 6 << 16));
        assert_eq!(f.blocks.iter().map(|b| b.pc).collect::<Vec<_>>(), [0, 1, 2, 3]);
    }

    fn span() -> Function {
        let mut f = fixture();
        f.verified_tags = vec![None, None, Some(11), Some(11)];
        for (pc, operation) in [
            (2, value(0, 3, 0, 0)),
            (4, value(3, 3, 2, 0)),
            (5, value(73, 2, 1, (6 << 16) | 1)),
        ] {
            f.blocks.insert(pc, Block { pc, operation, catch: None });
        }
        for (pc, block) in f.blocks.iter_mut().enumerate() { block.pc = pc; }
        f
    }

    #[test]
    fn one_copy_can_feed_several_reads_with_scalar_setup() {
        let mut f = span();
        assert_eq!(apply(0, &mut f, &[(1, 5)]), 1);
        assert_eq!(f.blocks[1].operation, Operation::ProvenUnwrap);
        assert_eq!(f.blocks[2].operation, value(0, 3, 0, 0));
        assert_eq!(f.blocks[3].operation, value(73, 2, 0, 6 << 16));
        assert_eq!(f.blocks[4].operation, value(3, 3, 2, 0));
        assert_eq!(f.blocks[5].operation, value(73, 2, 0, (6 << 16) | 1));
        let mut f = span();
        f.blocks[5].operation = value(73, 1, 1, 6 << 16);
        f.blocks[6].operation = Operation::Return { register: 1 };
        assert_eq!(apply(0, &mut f, &[(1, 5)]), 1);
        assert_eq!(f.blocks[5].operation, value(73, 1, 0, 6 << 16));
    }

    #[test]
    fn arithmetic_between_reads_must_be_total_and_exactly_typed() {
        for selector in [1, 2, 3, 7, 8, 9] {
            let mut f = span();
            let word = (3 << 16) | (selector << 8) | 6;
            f.blocks[4].operation = value(60, 3, 2, word);
            assert_eq!(apply(0, &mut f, &[(1, 5)]), 1);
            assert_eq!(f.blocks[4].operation, value(60, 3, 2, word));
        }
        for word in [0x606, 0xf06] {
            let mut f = span();
            f.blocks[4].operation = value(60, 3, 2, word);
            assert_eq!(apply(0, &mut f, &[(1, 5)]), 1);
        }
        for changed in [value(60, 3, 2, 0x30606), value(60, 3, 2, 0x30f06),
                        value(60, 3, 0, 0x606), value(60, 3, 2, 0xf09),
                        value(60, 3, 2, 0x30406), value(60, 3, 2, 0x30105),
                        value(60, 3, 0, 0x30106), value(60, 3, 2, 0x10106),
                        value(60, 1, 2, 0x30106), value(60, 3, 2, 0x40106)] {
            let mut f = span();
            f.blocks[4].operation = changed;
            assert_eq!(apply(0, &mut f, &[(1, 5)]), 0);
        }
    }

    #[test]
    fn floating_setup_and_comparisons_keep_exact_physical_operands() {
        for (kind, tag) in [(0, 1), (6, 11), (9, 14)] {
            for selector in [1, 2, 3, 6, 12, 13, 14] {
                let mut f = span();
                f.bindings.machine_numbers = true;
                f.verified_tags[2] = Some(tag);
                f.verified_tags[3] = Some(if selector >= 12 { 2 } else { tag });
                let field = if kind == 0 { 11 } else { kind };
                f.blocks[3].operation = value(73, 2, 1, field << 16);
                let rhs = if selector == 6 { 0 } else { 2 << 16 };
                f.blocks[4].operation = value(60, 3, 2, rhs | selector << 8 | kind);
                f.blocks[5].operation = value(73, 2, 1, field << 16);
                assert!(verify(&f, 1, 5).is_some());
                if kind == 0 {
                    f.bindings.machine_numbers = false;
                    assert!(verify(&f, 1, 5).is_none());
                    f.bindings.machine_numbers = true;
                }
                f.verified_tags[3] = Some(if selector >= 12 { tag } else { 2 });
                assert!(verify(&f, 1, 5).is_none());
                f.verified_tags[3] = Some(if selector >= 12 { 2 } else { tag });
                f.verified_tags[2] = None;
                assert!(verify(&f, 1, 5).is_none());
            }
        }
    }

    #[test]
    fn reject_the_whole_span_on_a_mutated_read_setup_or_release() {
        for (pc, changed) in [
            (2, value(0, 0, 0, 0)), (2, value(0, 1, 0, 0)),
            (3, value(73, 1, 1, 6 << 16)), (3, value(73, 2, 0, 6 << 16)),
            (3, value(73, 2, 1, 13 << 16)), (3, value(74, 2, 1, 6 << 16)),
            (4, value(3, 3, 1, 0)), (4, value(3, 3, 0, uvm_runtime::aot::MOVE_OWNED)),
            (4, Operation::Poll), (4, Operation::Call { target: 0, destination: 2, arguments: 0 }),
            (5, value(0, 3, 0, 0)), (5, value(73, 0, 1, 6 << 16)),
            (6, Operation::Jump { target: 4 }),
        ] {
            let mut f = span();
            f.blocks[pc].operation = changed;
            assert_eq!(apply(0, &mut f, &[(1, 5)]), 0, "{changed:?}");
            assert_eq!(f.blocks[1].operation, value(3, 1, 0, 0));
            assert_eq!(f.blocks[pc].operation, changed);
        }
        for pc in 2..=5 {
            for dead in [1, 2] {
                let mut f = span();
                f.releases.push(uvm_runtime::aot::SuspendMask { pc, dead, first: 0 });
                assert!(verify(&f, 1, 5).is_none());
            }
        }
        let mut f = span();
        assert!(verify(&f, 1, 3).is_none()); // omitted second receiver use
        f.verified_tags[3] = Some(3); // string setup is never passive
        assert!(verify(&f, 1, 5).is_none());
        f.verified_tags[3] = None;
        assert!(verify(&f, 1, 5).is_none());
    }

    #[test]
    fn reject_mutated_loans_even_when_the_proposer_claims_safety() {
        for (position, changed) in [
            (0, value(0, 0, 0, 0)), // Could be a string.
            (1, value(3, 1, 0, uvm_runtime::aot::MOVE_OWNED)),
            (2, value(73, 0, 1, 6 << 16)), // overwrites owner
            (2, value(73, 2, 1, 13 << 16)),
            (2, value(74, 2, 1, 6 << 16)),
            (3, Operation::Return { register: 1 }),
            (3, Operation::Jump { target: 2 }),
            (3, Operation::Call { target: 0, destination: 1, arguments: 0 }),
            (3, value(3, 1, 0, uvm_runtime::aot::MOVE_OWNED)),
        ] {
            let mut f = fixture();
            f.blocks[position].operation = changed;
            assert_eq!(apply(0, &mut f, &[(1, 2)]), 0, "{changed:?}");
        }
        let mut f = fixture();
        assert_eq!(apply(0, &mut f, &[(usize::MAX, 0), (1, 3), (1, 0)]), 0);
        f.arity = 2;
        assert!(verify(&f, 1, 2).is_none());
        f.arity = 0;
        f.blocks[2].catch = Some(CatchTarget { block: 3, register: 1 });
        assert!(verify(&f, 1, 2).is_none());
        f.blocks[2].catch = None;
        for (pc, dead) in [(1, 1), (2, 1), (2, 2)] {
            f.releases = vec![uvm_runtime::aot::SuspendMask { pc, dead, first: 0 }];
            assert!(verify(&f, 1, 2).is_none());
            f.blocks[2].operation = value(73, 1, 1, 6 << 16); // read overwrites the temp itself
            assert!(verify(&f, 1, 2).is_none());
        }
    }

    #[test]
    fn control_flow_must_never_split_a_definition_loan_or_expiry() {
        let mut f = fixture();
        f.blocks.insert(0, Block {
            pc: 0, operation: Operation::Branch { register: 3, when_false: 5 }, catch: None,
        });
        f.blocks.push(Block { pc: 5, operation: Operation::Return { register: 3 }, catch: None });
        for (pc, block) in f.blocks.iter_mut().enumerate() { block.pc = pc; }
        // The fallthrough is a new block. No proof that temp is empty.
        assert!(verify(&f, 2, 3).is_none());
        f.releases.push(uvm_runtime::aot::SuspendMask { pc: 2, dead: 2, first: 0 });
        assert!(verify(&f, 2, 3).is_some());
        for target in [2, 3, 4] {
            f.blocks[0].operation = Operation::Branch { register: 3, when_false: target };
            assert!(verify(&f, 2, 3).is_none(), "forward entry {target}");
            f.blocks[0].operation = Operation::Branch { register: 3, when_false: 5 };
            f.blocks[5].operation = Operation::Jump { target };
            assert!(verify(&f, 2, 3).is_none(), "backedge {target}");
        }
        // A backedge into the allocation is safe with a release after it.
        f.blocks[5].operation = Operation::Jump { target: 1 };
        assert!(verify(&f, 2, 3).is_some());
        // A lower target cannot hide an earlier split into the reader.
        f.blocks[0].operation = Operation::Branch { register: 3, when_false: 3 };
        assert!(verify(&f, 2, 3).is_none());
        let mut loop_body = fixture();
        loop_body.blocks.push(Block { pc: 4, operation: Operation::Jump { target: 0 }, catch: None });
        assert!(verify(&loop_body, 1, 2).is_none());
    }

    #[test]
    fn fresh_owned_destination_can_lend_on_a_matching_release_but_old_source_cannot() {
        let mut f = fixture();
        f.blocks.insert(1, Block {
            pc: 1, operation: value(3, 3, 0, uvm_runtime::aot::MOVE_OWNED), catch: None,
        });
        f.blocks[2].operation = value(3, 0, 3, 0);
        f.blocks[3].operation = value(73, 2, 0, 6 << 16);
        f.blocks[4].operation = Operation::Return { register: 3 };
        for (pc, block) in f.blocks.iter_mut().enumerate() { block.pc = pc; }
        assert!(verify(&f, 2, 3).is_none());
        f.releases.push(uvm_runtime::aot::SuspendMask { pc: 2, dead: 1, first: 0 });
        assert!(verify(&f, 2, 3).is_some());
        f.blocks[2].operation = value(3, 1, 0, 0);
        f.blocks[3].operation = value(73, 2, 1, 6 << 16);
        assert!(verify(&f, 2, 3).is_none());
    }

    #[test]
    fn transfer_and_release_before_an_alias_invalidate_the_receiver() {
        let mut f = fixture();
        f.blocks.insert(1, Block { pc: 1, operation: value(3, 3, 0, 0), catch: None });
        f.blocks[2].operation = value(3, 1, 3, 0);
        f.blocks[4].operation = Operation::Return { register: 3 };
        for (pc, block) in f.blocks.iter_mut().enumerate() { block.pc = pc; }
        assert!(verify(&f, 2, 3).is_some());
        f.releases.push(uvm_runtime::aot::SuspendMask { pc: 1, dead: 1, first: 0 });
        assert!(verify(&f, 2, 3).is_none());
        f.releases.clear();
        f.blocks[1].operation = Operation::Poll;
        f.blocks[2].operation = value(3, 1, 0, 0);
        assert!(verify(&f, 2, 3).is_none());
        f.blocks[2].operation = value(3, 1, 3, 0);
        f.blocks[1].operation = value(3, 3, 0, uvm_runtime::aot::MOVE_OWNED);
        assert!(verify(&f, 2, 3).is_none());
        // The source is transferred away while the proposed loan still
        // names the empty old source.
        f.blocks[2].operation = value(3, 1, 0, 0);
        assert!(verify(&f, 2, 3).is_none());
    }
}
