// SilicTS native checked sequence loops. Project license not yet selected.
//! A successful checked read pins the view in its existing operand slot.
//! Subsequent reads only need an unsigned bounds check and a native load.
//! The first read and all out-of-range reads keep the original helper and PC.
use super::{refs::Staged, Analysis, Kind};

use crate::ir::{Function, Operation, Program};
use crate::values::writes;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use uvm_runtime::aot::{TRANSFORM_BYTE, TRANSFORM_MACHINE, TRANSFORM_NUMERIC};

#[path = "seq/shared.rs"]
mod shared;
pub(super) use shared::{keeps_lists, load_index, Loan, Owners};

/// The element kind of each view kind that a typed array store names. A
/// DataView has none.
const VIEW_ELEMENTS: [u8; 11] = [2, 1, 1, 4, 3, 6, 5, 9, 10, 0, 1];

fn target(operation: Operation) -> Option<usize> {
    match operation {
        Operation::Jump { target }
        | Operation::Branch {
            when_false: target, ..
        } => Some(target),
        _ => None,
    }
}

/// A `try` alone never excludes a function. An error is one more edge out of
/// the instruction that throws it. Every proof here counts the handler as an
/// entry (`Block::enters`) and its register as a write (`Block::defines`), and
/// refuses a loop that such an instruction can leave.
fn eligible(function: &Function) -> bool {
    !function.is_generator
        && !function.verified_tags.is_empty()
        && function.blocks.len() <= 4096
}

// The allocator can reuse a discarded store result for the output binding.
// Both analyses prove a single loop exit. This overwrite therefore kills
// the discarded value on both the empty and nonempty path.
fn binds_result(f: &Function, end: usize, ignored: usize, result: usize) -> bool {
    f.blocks.get(end + 1).is_some_and(|block| matches!(block.operation,
        Operation::Value { opcode: 3, a, b, .. } if a == ignored && b == result))
}

// Typed-array map lowering uses a length snapshot, a fresh same-kind view
// and private read/write argument windows. Prove the loop from bytecode:
// annotations alone prove neither the view kind nor the absence of aliases.
struct ViewMap {
    length: usize,
    length_copy: usize,
    index: usize,
    more: usize,
    read: usize,
    store: usize,
    input: usize,
    output: usize,
    item: usize,
    read_op: usize,
    write_op: usize,
    channel_index: Option<usize>,
}

impl ViewMap {
    fn recognize(program: &Program, f: &Function, head: usize, end: usize) -> Option<Self> {
        use Operation::Value as V;
        // eligible() has excluded generators. Reject internal entries,
        // including handlers, and non-scalar callbacks below.
        if head < 7 || end < head + 13 || end - head > 48 { return None; }
        let op = |pc: usize| f.blocks[pc].operation;
        let read = head + 5;
        let store = end - 2;
        let V { opcode: 54, a: length, b: 3, c: args } = op(head - 7) else { return None };
        let source = args & 0xffff;
        let V { opcode: 0, a: zero, b: z, .. } = op(head - 6) else { return None };
        let V { opcode: 0, a: one, b: step, .. } = op(head - 5) else { return None };
        let V { opcode: 3, a: index, b: seed, c: 0 } = op(head - 4) else { return None };
        let V { opcode: 3, a: init, b: from, c: 0 } = op(head - 3) else { return None };
        let V { opcode: 3, a: length_copy, b: count, c: 0 } = op(head - 2) else { return None };
        let V { opcode: 54, a: result, b: 34, c: alloc } = op(head - 1) else { return None };
        let V { opcode: 10, a: more, b: lhs, c: rhs } = op(head + 1) else { return None };
        let V { opcode: 54, a: item, b: read_op @ (36 | 38..=46), c: get } = op(read) else { return None };
        let V { opcode: 54, a: ignored, b: write_op @ (37 | 47..=55 | 57), c: put } = op(store) else { return None };
        let input = get & 0xffff;
        let output = put & 0xffff;
        let copy = |pc, dest, src| matches!(op(pc), V { opcode: 3, a, b, c: 0 } if a == dest && b == src);
        if args >> 16 != 1 || crate::integer::unsigned_literal(program, z) != Some(0)
            || crate::integer::unsigned_literal(program, step) != Some(1)
            || seed != zero || from != source || count != length || length_copy != init + 1
            || alloc != ((2 << 16) | init) || lhs != index || rhs != length || get >> 16 != 2 || put >> 16 != 3
            || !matches!(op(head), Operation::Poll)
            || !matches!(op(head + 2), Operation::Branch { register, when_false } if register == more && when_false == end + 1)
            || !copy(read - 2, input, source) || !copy(read - 1, input + 1, index)
            || !matches!(op(read + 1), Operation::ProvenUnwrap)
            || !copy(store - 3, output, result) || !copy(store - 2, output + 1, index)
            || !matches!(op(store - 1), V { opcode: 3, a, c: 0, .. } if a == output + 2)
            || !matches!(op(end - 1), V { opcode: 4, a, b, c } if a == index && b == index && c == one)
            || !matches!(op(end), Operation::Jump { target } if target == head)
        { return None; }

        // A map over any numeric view may also read one captured view at
        // the same index. Only the index copy narrows. The joint acquisition
        // still checks all three view kinds and their independent extents.
        let body = &f.blocks[read + 2..store - 3];
        let mut channel_index = None;
        for b in body {
            if matches!(super::bitwise::decode(b.operation), V { opcode: 0 | 3..=8 | 13 | 60 | 90..=96, .. }) {
                continue;
            }
            if channel_index.is_some_and(|(_, pc)| (pc..=pc + 1).contains(&b.pc)) { continue; }
            let pc = b.pc + 2;
            if channel_index.is_some() || pc + 1 >= store - 3 { return None; }
            let V { opcode: 38, a: cell, c: 0, .. } = b.operation else { return None };
            if !copy(pc - 1, cell + 1, index)
                || !matches!(op(pc), V { opcode: 54, b: 36 | 38..=46, c, .. } if c == ((2 << 16) | cell))
                || !matches!(op(pc + 1), Operation::ProvenUnwrap)
                || cell < f.arity
            { return None; }
            channel_index = Some((cell + 1, pc));
        }

        let rebound = binds_result(f, end, ignored, result);
        // Nothing can enter partway, replace a receiver, observe the ignored
        // store result or read a private slot through a managed operation.
        let slots = [(length, head - 7), (zero, head - 6), (one, head - 5), (index, head - 4),
            (init, head - 3), (length_copy, head - 2), (result, head - 1), (more, head + 1),
            (input, read - 2), (input + 1, read - 1), (item, read), (output, store - 3),
            (output + 1, store - 2), (output + 2, store - 1), (ignored, store)];
        for (i, &(r, _)) in slots.iter().enumerate() {
            if r < f.arity || r == source || slots[..i].iter().any(|&(s, _)| r == s) { return None; }
        }
        for block in &f.blocks {
            let pc = block.pc;
            if pc != end && block.enters(|t| (head - 6..=end).contains(&t) || pc > end && t <= end) {
                return None;
            }
            for r in block.defines() {
                if rebound && pc == end + 1 && r == ignored { continue; }
                if channel_index.is_some_and(|(slot, get)| r == slot && pc != get - 1)
                    || r == source && (head - 7..=end).contains(&pc)
                    || slots.iter().any(|&(s, def)| r == s && pc != def && !(r == index && pc == end - 1))
                { return None; }
            }
            let mut invalid = false;
            f.frame_reads(block.pc, |r| {
                invalid |= r == ignored && (!rebound || pc <= end)
                    || (r == input || r == input + 1) && pc != read
                    || (output..=output + 2).contains(&r) && pc != store
                    || (r == init || r == length_copy) && pc != head - 1
                    || (r == index || r == item || r == more) && !(head..=end).contains(&pc)
                    || r == length && pc != head - 2 && !(head..=end).contains(&pc)
                    || r == result && pc <= end && pc != store - 3;
            });
            if invalid { return None; }
        }
        Some(Self { length, length_copy, index, more, read, store, input, output, item, read_op, write_op,
            channel_index: channel_index.map(|(slot, _)| slot) })
    }

    fn windows(&self, a: &Analysis) -> Option<[Read; 2]> {
        if self.channel_index.is_some() { return None; } // Acquire all three together.
        let Self { length, index, read, store, input, output, item, read_op, write_op, .. } = *self;
        let value = output + 2;
        let &(checked, tag) = a.read_checks.get(&(read + 1))?;
        let kind = a.kinds[value];
        if !a.buffer_reads[read] || checked != item || a.kinds[item] != super::rep_kind(tag)
            || [length, index, input + 1, output + 1].iter().any(|&r| a.kinds[r] != Kind::UInt32)
            || (read - 5..=store + 2).any(|pc| !a.pure[pc] && ![read - 2, read, store - 3, store].contains(&pc))
            || !a.dirty_at[read - 2].is_empty()
            || a.dirty_at[read].iter().any(|&r| r != input + 1)
            || !a.dirty_at[store - 3].is_empty()
            || a.dirty_at[store].iter().any(|&r| r != output + 1 && r != value)
        { return None; }
        let (mode, view) = match (read_op, write_op, a.kinds[item], kind) {
            (36, 37, Kind::Primitive(t), Kind::Primitive(u)) if t == u =>
                (Mode::Packed(t), 10 + usize::from(t)),
            (36, 48 | 49, Kind::Number, Kind::Number | Kind::UInt32) =>
                (Mode::Numeric(write_op - 47), write_op - 47),
            (36, 57, Kind::Number, Kind::Number | Kind::UInt32) => (Mode::Byte, 10),
            (38..=46, 47..=55, Kind::Number, Kind::Number | Kind::UInt32) if read_op + 9 == write_op =>
                (Mode::Numeric(read_op - 38), write_op - 47),
            _ => return None,
        };
        // The first checked operation pins its own independent, fixed-size
        // view. Each side retains its own cold path, including conversions.
        let access = |pc, receiver, destination, mode, copy| Read {
            pc, pair: None, alias: None, length: None, copy: Some(copy), receiver, destination,
            index: receiver + 1, index_type: "i32", bounded: true, mode,
        };
        Some([access(read, input, item, mode, read - 2),
            access(store, output, value, Mode::ViewStore(view, kind), store - 3)])
    }
}

// An explicit seed permits a single straight-line reduction body. Keep the
// seed and accumulator at their inferred widths. Only the snapshot, its
// private counter and the index copy are proven unsigned by this pattern.
fn view_reduction(program: &Program, f: &Function, head: usize, end: usize) -> Option<[usize; 4]> {
    use Operation::Value as V;
    if head < 5 || end < head + 9 || end - head > 48 { return None; }
    let op = |pc: usize| f.blocks[pc].operation;
    let V { opcode: 54, a: length, b: 3, c: args } = op(head - 5) else { return None };
    let source = args & 0xffff;
    let V { opcode: 0, a: zero, b: z, .. } = op(head - 4) else { return None };
    let V { opcode: 0, a: one, b: step, .. } = op(head - 3) else { return None };
    let V { opcode: 3, a: index, b: init, c: 0 } = op(head - 2) else { return None };
    let V { opcode: 3, a: sum, .. } = op(head - 1) else { return None };
    let V { opcode: 10, a: more, b: lhs, c: rhs } = op(head + 1) else { return None };
    let V { opcode: 54, a: item, b: 36 | 38..=46, c: get } = op(head + 5) else { return None };
    let input = get & 0xffff;
    let offset = input + 1;
    if args >> 16 != 1 || get >> 16 != 2 || init != zero || lhs != index || rhs != length
        || crate::integer::unsigned_literal(program, z) != Some(0)
        || crate::integer::unsigned_literal(program, step) != Some(1)
        || !matches!(op(head), Operation::Poll)
        || !matches!(op(head + 2), Operation::Branch { register, when_false } if register == more && when_false == end + 1)
        || !matches!(op(head + 3), V { opcode: 3, a, b, c: 0 } if a == input && b == source)
        || !matches!(op(head + 4), V { opcode: 3, a, b, c: 0 } if a == offset && b == index)
        || !matches!(op(head + 6), Operation::ProvenUnwrap)
        || !f.blocks[head + 7..end - 2].iter().all(|b|
            matches!(super::bitwise::decode(b.operation), V { opcode: 0 | 3..=8 | 13 | 60 | 90..=96, .. }))
        || !matches!(op(end - 2), V { opcode: 3, a, .. } if a == sum)
        || !matches!(op(end - 1), V { opcode: 4, a, b, c } if a == index && b == index && c == one)
        || !matches!(op(end), Operation::Jump { target } if target == head)
    { return None; }

    // No alternative entry can bypass the checked length or the comparison.
    // The read window is selected separately, only after scalar analysis
    // has proved all callback operations pure and the assertion exact.
    let slots = [(length, head - 5), (zero, head - 4), (one, head - 3), (index, head - 2),
        (sum, head - 1), (more, head + 1), (input, head + 3), (offset, head + 4), (item, head + 5)];
    for (i, &(r, _)) in slots.iter().enumerate() {
        if r < f.arity || r == source || slots[..i].iter().any(|&(s, _)| r == s) { return None; }
    }
    for block in &f.blocks {
        let pc = block.pc;
        if pc != end && block.enters(|t| (head - 4..=end).contains(&t) || pc > end && t <= end) {
            return None;
        }
        for r in block.defines() {
            if r == source && (head - 5..=end).contains(&pc)
                || slots.iter().any(|&(s, def)| r == s && pc != def
                    && !(r == index && pc == end - 1 || r == sum && pc == end - 2))
            { return None; }
        }
        let mut invalid = false;
        f.frame_reads(block.pc, |r| {
            invalid |= (r == input || r == offset) && pc != head + 5
                || [length, index, more, item].contains(&r) && !(head..=end).contains(&pc);
        });
        if invalid { return None; }
    }
    Some([length, index, offset, more])
}

// Follow a locally saved length through dedicated, single-definition copies.
// No side entry may bypass the producing instruction. This proves a u32 limit
// only: the indexed view may be shorter, or the list may have since shrunk.
fn saved_length(f: &Function, head: usize, mut source: usize, definitions: &[usize]) -> Option<Vec<usize>> {
    use Operation::Value as V;
    let mut chain = Vec::new();
    for block in f.blocks[head.saturating_sub(32)..head].iter().rev() {
        if !block.changes(source) { continue; }
        if source < f.arity || definitions[source] != 1 { return None; }
        chain.push(source);
        match block.operation {
            V { opcode: 3, b, .. } => {
                source = b;
                continue;
            }
            V { opcode: 54, b: 3, c, .. } if c >> 16 == 1 => {}
            V { opcode: 84, c: 0, .. } => {}
            _ => return None,
        }
        if f.blocks.iter().any(|other| other.enters(|t| block.pc < t && t < head))
        {
            return None;
        }
        return Some(chain);
    }
    None
}

// Prove i < view.length at this use, rather than just narrowing a saved
// length to u32. Only the fixed-length BUFFER_OP path is eligible. This
// proof never authorizes a speculative read or bypasses window acquisition.
fn saved_view_bound(
    f: &Function, a: &Analysis, head: usize, end: usize, pc: usize, owner: usize, index: usize,
) -> Option<()> {
    use Operation::Value as V;
    let op = |at: usize| f.blocks[at].operation;
    if !matches!(op(head), Operation::Poll)
        || !matches!(op(end), Operation::Jump { target } if target == head)
    { return None; }
    let test = (head + 2..pc).find(|&at| matches!(op(at), Operation::Branch { .. }))?;
    let Operation::Branch { register, when_false } = op(test) else { return None };
    let kind = a.kinds[index];
    let (left, right) = match op(test - 1) {
        V { opcode: 10, a: flag, b, c } if flag == register && kind == Kind::UInt32 => (b, c),
        V { opcode: 60, a: flag, b, c } if flag == register => {
            let (tag @ (1 | 3 | 5), 13, rhs) = crate::primitive::decode(c) else { return None };
            if kind != Kind::Primitive(tag) { return None; }
            (b, rhs)
        }
        _ => return None,
    };
    if when_false != end + 1 || !a.pure[test - 1] || !a.pure[test] { return None; }

    // Trace operands to the value at the header, not merely to a register
    // number. A counter update or a narrowing between test and access fails.
    let origin = |mut r: usize, at| {
        if a.kinds[r] != kind { return None; }
        for b in f.blocks[head..at].iter().rev() {
            if !b.changes(r) { continue; }
            r = match b.operation {
                V { opcode: 3, b, c: 0, .. } => b,
                V { opcode: 60, b, c, .. }
                    if matches!(kind, Kind::Primitive(k) if c == usize::from(k)) => b,
                _ => return None,
            };
            if a.kinds[r] != kind { return None; }
        }
        Some(r)
    };
    if origin(left, test - 1)? != origin(index, pc)? { return None; }
    let saved = origin(right, test - 1)?;
    if f.blocks[head..=end].iter().any(|b| b.changes(saved)) {
        return None;
    }

    // Keep the original cast. For an unsigned index, converting a
    // nonnegative length to this same width cannot increase its bound.
    let mut source = saved;
    for b in f.blocks[head.saturating_sub(32)..head].iter().rev() {
        match b.operation {
            V { opcode: 54, a: dst, b: 3, c } if dst == source && b.pc > 0 => {
                let first = b.pc - 1;
                let V { opcode: 3, a: slot, b: from, c: 0 } = op(first) else { return None };
                if c != (1 << 16) | slot || from != owner || slot == owner
                    || f.releases.iter().any(|r| (first..=end).contains(&(r.pc as usize)))
                { return None; }
                // The one backedge reuses the same snapshot. No alternate
                // entry, bypass of the comparison, or re-entry after exit.
                if f.blocks.iter().any(|other| {
                    let at = other.pc;
                    other.enters(|to| {
                        at != end && (to <= end && (first < to || at > end)
                            || (head..end).contains(&at) && at != test)
                    }) || (first..=end).contains(&at)
                        && other.changes(owner)
                }) { return None; }
                return Some(());
            }
            // A last-use annotation on a dynamic length copy preserves
            // the numeric destination. No such move can stage the owner.
            V { opcode: 3, a, b, c: 0 | uvm_runtime::aot::MOVE_LAST_LEAF }
                if a == source && b != owner => source = b,
            V { opcode: 60, a, b, c } if a == source
                && matches!(kind, Kind::Primitive(k) if c == usize::from(k)) => source = b,
            V { opcode: 0 | 60, a, .. } | V { opcode: 3, a, c: 0, .. } if a != source => {}
            _ => return None,
        }
    }
    None
}

// The general unsigned proof intentionally ignores nested loops. A canonical
// inner for-loop resets its private counter before every entry, so we can
// prove that counter locally without knowing anything about the outer bound.
// Only the loop counter, its copies and the checked bound narrow, never
// the read or sum. Successful BUFFER_OP.length is at most the view quota.
pub(super) fn narrow_counters(program: &Program, function: &Function, kinds: &mut [Kind]) {
    use Operation::Value as V;
    if program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION
        || !eligible(function)
        || !function.blocks.iter().any(|b| {
            matches!(
                b.operation,
                V {
                    opcode: 54,
                    b: 36..=55 | 57,
                    ..
                } | V {
                    opcode: 81 | 82,
                    ..
                }
            )
        })
    {
        return;
    }
    let op = |pc: usize| function.blocks[pc].operation;
    let literal = |id| crate::integer::unsigned_literal(program, id);
    let mut definitions = vec![0usize; function.registers];
    for block in &function.blocks {
        for reg in block.defines() {
            definitions[reg] += 1;
        }
    }
    for block in &function.blocks {
        let Operation::Jump { target: head } = block.operation else {
            continue;
        };
        let end = block.pc;
        if head >= end {
            continue;
        }
        if let Some(map) = ViewMap::recognize(program, function, head, end) {
            // The counter starts at zero and increments by one only when
            // below a successful u32 snapshot. Do not narrow the mapped value.
            let indices = [map.index, map.input + 1, map.output + 1].into_iter().chain(map.channel_index);
            if indices.clone().all(|r| kinds[r].numeric()) {
                for r in indices { kinds[r] = Kind::UInt32; }
                kinds[map.length] = Kind::UInt32;
                kinds[map.length_copy] = Kind::UInt32;
                kinds[map.more] = Kind::Bool;
                continue;
            }
        }
        if let Some([length, index, offset, more]) = view_reduction(program, function, head, end) {
            if kinds[index].numeric() && kinds[offset].numeric() {
                for r in [length, index, offset] { kinds[r] = Kind::UInt32; }
                kinds[more] = Kind::Bool;
                continue;
            }
        }
        // Dense loops seed a private counter with zero and advance once.
        // Map and reduce snapshot the length and increment after the callback.
        // Only the counter and bound narrow, never the accumulator.
        let first = head + usize::from(matches!(op(head), Operation::Poll));
        if head >= 2 && end >= first + 6 && end - head <= 96 {
            let snapshot = match op(first) {
                V { opcode: 10, c, .. } if matches!(op(end - 2), V { opcode: 82 | 3, .. }) => {
                    (head.saturating_sub(12)..head - 2)
                        .find(|&pc| matches!(op(pc), V { opcode: 84, a, c: 0, .. } if a == c))
                }
                _ => None,
            };
            let (length, test, increment) = match snapshot {
                Some(pc) => (pc, first, end - 1),
                None => (first, first + 1, first + 5),
            };
            if let (
                V {
                    opcode: 0,
                    a: index,
                    b: zero,
                    ..
                },
                V {
                    opcode: 0,
                    a: one,
                    b: step,
                    ..
                },
                V {
                    opcode: 84,
                    a: bound,
                    b: view,
                    c: 0,
                },
                V {
                    opcode: 10,
                    a: more,
                    b: lhs,
                    c: rhs,
                },
                Operation::Branch {
                    register,
                    when_false,
                },
                V {
                    opcode: 81,
                    b: owner,
                    c: pos,
                    ..
                },
                V {
                    opcode: 4,
                    a: dest,
                    b: prev,
                    c: inc,
                },
            ) = (
                op(head - 2),
                op(head - 1),
                op(length),
                op(test),
                op(test + 1),
                op(test + 2),
                op(increment),
            ) {
                if literal(zero) == Some(0)
                    && literal(step) == Some(1)
                    && more == register
                    && index == lhs
                    && bound == rhs
                    && when_false == end + 1
                    && owner == view
                    && index == pos
                    && index == dest
                    && index == prev
                    && one == inc
                    && index >= function.arity
                    && definitions[index] == 2
                    && [one, bound, more]
                        .iter()
                        .all(|&r| r >= function.arity && definitions[r] == 1)
                    && kinds[index].numeric()
                    && kinds[one].numeric()
                    && !function.blocks.iter().any(|b| {
                        b.pc != end
                            && b.enters(|t| {
                                (snapshot.map_or(head - 1, |pc| pc + 1)..=end).contains(&t)
                            })
                    })
                {
                    kinds[index] = Kind::UInt32;
                    kinds[one] = Kind::UInt32;
                    kinds[bound] = Kind::UInt32;
                    kinds[more] = Kind::Bool;
                }
                continue;
            }
        }
        if head < 2 || end < head + 13 || end - head > 96 || !matches!(op(head), Operation::Poll) {
            continue;
        }
        let V {
            opcode: 0,
            a: init,
            b: init_id,
            ..
        } = op(head - 2)
        else {
            continue;
        };
        let V {
            opcode: 3,
            a: counter,
            b: source,
            ..
        } = op(head - 1)
        else {
            continue;
        };
        let V {
            opcode: 3,
            a: lhs,
            b: i,
            ..
        } = op(head + 1)
        else {
            continue;
        };
        let mut snapshot = None;
        let (rhs, comparison) = match op(head + 2) {
            V {
                opcode: 0, a, b, ..
            } if literal(b).is_some() => (a, head + 3),
            V { opcode: 3, a, b, .. } if matches!(op(head + 3), V { opcode: 10, .. }) => {
                let Some(chain) = saved_length(function, head, b, &definitions) else { continue };
                snapshot = Some(chain);
                (a, head + 3)
            }
            V {
                opcode: 3, a: arg, ..
            } => {
                let a = match op(head + 3) {
                    V {
                        opcode: 54,
                        a,
                        b: 3,
                        c,
                    } if c == ((1 << 16) | arg) => a,
                    V {
                        opcode: 84,
                        a,
                        b,
                        c: 0,
                    } if b == arg => a,
                    _ => continue,
                };
                (a, head + 4)
            }
            _ => continue,
        };
        let V {
            opcode: 10,
            a: test,
            b: l,
            c: r,
        } = op(comparison)
        else {
            continue;
        };
        let Operation::Branch {
            register,
            when_false,
        } = op(comparison + 1)
        else {
            continue;
        };
        let V {
            opcode: 3,
            a: prev,
            b: j,
            ..
        } = op(end - 4)
        else {
            continue;
        };
        let V {
            opcode: 0,
            a: one,
            b: step,
            ..
        } = op(end - 3)
        else {
            continue;
        };
        let V {
            opcode: 4,
            a: next,
            b: left,
            c: right,
        } = op(end - 2)
        else {
            continue;
        };
        let V {
            opcode: 3,
            a: assigned,
            b: updated,
            ..
        } = op(end - 1)
        else {
            continue;
        };
        if init != source
            || literal(init_id) != Some(0)
            || i != counter
            || j != counter
            || assigned != counter
            || next != updated
            || l != lhs
            || r != rhs
            || register != test
            || when_false != end + 1
            || prev != left
            || one != right
            || literal(step) != Some(1)
            || counter < function.arity
            || definitions[counter] != 2
            || rhs < function.arity
            || definitions[rhs] != 1
            || test < function.arity
            || definitions[test] != 1
        {
            continue;
        }
        // No jumps into the loop or its initializer, no alternate back edges.
        // The last increment is at most the u32 bound (strict <, step 1).
        if function.blocks.iter().any(|b| {
            b.pc != end && b.enters(|t| (head - 1..=end).contains(&t))
        }) {
            continue;
        }
        let Some(indices) = (comparison + 3..end - 4).find_map(|pc| {
            let index = match op(pc) {
                V { opcode: 54, b: 36..=55 | 57, c, .. } => (c & 0xffff) + 1,
                V { opcode: 81, c, .. } => c,
                V { opcode: 82, b, .. } => b,
                _ => return None,
            };
            let mut copies = Vec::new();
            let mut current = index;
            for at in (comparison + 2..pc).rev() {
                if !writes(op(at)).contains(&Some(current)) { continue; }
                let V { opcode: 3, b, .. } = op(at) else { return None };
                copies.push(current);
                if b == counter { return Some(copies); }
                current = b;
            }
            None
        }) else { continue };
        let mut copies = vec![init, lhs, prev, one, next];
        copies.extend(indices);
        if kinds[counter].numeric()
            && copies
                .iter()
                .all(|&reg| reg >= function.arity && definitions[reg] == 1 && kinds[reg].numeric())
        {
            if let Some(chain) = snapshot {
                for r in chain { kinds[r] = Kind::UInt32; }
            }
            kinds[counter] = Kind::UInt32;
            kinds[rhs] = Kind::UInt32;
            kinds[test] = Kind::Bool;
            for reg in copies {
                kinds[reg] = Kind::UInt32;
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Loops {
    indexed: Vec<Read>,
    // Entry PC and paired store of a fresh, full-length numeric map.
    map_entries: Vec<(usize, Read)>,
    fixed: Vec<Fixed>,
    scan_exits: Vec<(usize, usize)>,
    shared: shared::Windows,
}

struct Fixed {
    alias: usize,
    pc: usize,
    numeric: Option<Numeric>,
}

// After a successful Buffer/DataView read, the same receiver can serve a
// changing byte offset. Stay byte-addressed: views may start at odd offsets
// and the firmware's byte order need not match the requested order.
struct Numeric {
    base: usize,
    dest: usize,
    kind: u32,
    little: bool,
    integer: bool,
    store: Option<Kind>,
}

impl Numeric {
    fn width(&self) -> usize {
        match self.kind {
            0 | 1 => 1,
            3 | 4 => 2,
            5..=7 => 4,
            8 => 8,
            _ => unreachable!(),
        }
    }

    fn entry(&self, out: &mut String, pc: usize) {
        writeln!(out, "  %raw_base_{pc} = alloca ptr
  %raw_length_{pc} = alloca i32
  store i32 0, ptr %raw_length_{pc}").unwrap();
    }

    fn pin(&self, out: &mut String, pc: usize) {
        // The caller has completed the exact checked operation. A declined
        // window has zero length. Guard subtraction even in that case.
        let window = if self.store.is_some() { "byte_store" } else { "byte" };
        writeln!(out, "  %raw_bytes_{pc} = call ptr @uvm_aot_{window}_window(ptr %ctx, i32 {}, ptr %window_len)
  store ptr %raw_bytes_{pc}, ptr %raw_base_{pc}
  %raw_size_{pc} = load i32, ptr %window_len
  %raw_fits_{pc} = icmp uge i32 %raw_size_{pc}, {}
  %raw_end_{pc} = sub i32 %raw_size_{pc}, {}
  %raw_bound_{pc} = select i1 %raw_fits_{pc}, i32 %raw_end_{pc}, i32 0
  store i32 %raw_bound_{pc}, ptr %raw_length_{pc}", self.base, self.width(), self.width() - 1).unwrap();
    }

    /// Store a value whose conversion the raw bytes share with the checked
    /// writer. Any other value leaves for `fixed_read_{pc}`.
    fn write(&self, out: &mut String, pc: usize, source: Kind) {
        let bits = self.width() * 8;
        let value = self.base + 3;
        if let Kind::Primitive(tag) = source {
            if tag == 9 {
                // Match the checked writer's f32 -> f64 -> f32 NaN handling.
                writeln!(out, "  %raw_f32_{pc} = load float, ptr %r{value}
  %raw_ordered_{pc} = fcmp ord float %raw_f32_{pc}, %raw_f32_{pc}
  br i1 %raw_ordered_{pc}, label %raw_cast_{pc}, label %fixed_read_{pc}
raw_cast_{pc}:
  %raw_data_{pc} = bitcast float %raw_f32_{pc} to i32").unwrap();
            } else {
                writeln!(out, "  %raw_data_{pc} = load i{bits}, ptr %r{value}").unwrap();
            }
            return self.store_bytes(out, pc, bits);
        }
        let unsigned = source == Kind::UInt32;
        if unsigned {
            writeln!(out, "  %raw_int_{pc} = load i32, ptr %r{value}").unwrap();
        }
        if self.kind >= 7 || !unsigned {
            if unsigned {
                writeln!(out, "  %raw_arg_{pc} = uitofp i32 %raw_int_{pc} to double").unwrap();
            } else {
                writeln!(out, "  %raw_arg_{pc} = load double, ptr %r{value}").unwrap();
            }
        }
        if self.kind == 8 {
            writeln!(out, "  %raw_data_{pc} = bitcast double %raw_arg_{pc} to i64").unwrap();
        } else if self.kind == 7 {
            // Let the checked implementation define NaN payload conversion.
            writeln!(out, "  %raw_finite_{pc} = fcmp ord double %raw_arg_{pc}, %raw_arg_{pc}
  br i1 %raw_finite_{pc}, label %raw_cast_{pc}, label %fixed_read_{pc}
raw_cast_{pc}:
  %raw_f32_{pc} = fptrunc double %raw_arg_{pc} to float
  %raw_data_{pc} = bitcast float %raw_f32_{pc} to i32").unwrap();
        } else {
            // Buffer rejects out-of-range input and DataView wraps it.
            // Only share the conversion on the common representable range.
            let signed = matches!(self.kind, 0 | 3 | 5);
            let min = if signed { -(1i64 << (bits - 1)) } else { 0 };
            let max = (1i64 << (bits - usize::from(signed))) - 1;
            if unsigned {
                writeln!(out, "  %raw_range_{pc} = icmp ule i32 %raw_int_{pc}, {max}").unwrap();
            } else {
                writeln!(out, "  %raw_min_{pc} = fcmp oge double %raw_arg_{pc}, {min}.0
  %raw_max_{pc} = fcmp ole double %raw_arg_{pc}, {max}.0
  %raw_range_{pc} = and i1 %raw_min_{pc}, %raw_max_{pc}").unwrap();
            }
            writeln!(out, "  br i1 %raw_range_{pc}, label %raw_cast_{pc}, label %fixed_read_{pc}
raw_cast_{pc}:").unwrap();
            if unsigned && bits == 32 {
                writeln!(out, "  %raw_data_{pc} = add i32 %raw_int_{pc}, 0").unwrap();
            } else if unsigned {
                writeln!(out, "  %raw_data_{pc} = trunc i32 %raw_int_{pc} to i{bits}").unwrap();
            } else {
                let cast = if signed { "fptosi" } else { "fptoui" };
                writeln!(out, "  %raw_data_{pc} = {cast} double %raw_arg_{pc} to i{bits}").unwrap();
            }
        }
        self.store_bytes(out, pc, bits);
    }

    fn store_bytes(&self, out: &mut String, pc: usize, bits: usize) {
        for i in 0..self.width() {
            let byte = if self.little { i } else { self.width() - i - 1 };
            let octet = if bits == 8 { format!("raw_data_{pc}") } else {
                writeln!(out, "  %raw_shift_{pc}_{i} = lshr i{bits} %raw_data_{pc}, {}
  %raw_byte_{pc}_{i} = trunc i{bits} %raw_shift_{pc}_{i} to i8", i * 8).unwrap();
                format!("raw_byte_{pc}_{i}")
            };
            writeln!(out, "  %raw_out_{pc}_{i} = getelementptr i8, ptr %raw_addr_{pc}, i32 {byte}
  store i8 %{octet}, ptr %raw_out_{pc}_{i}, align 1, !noalias !2").unwrap();
        }
    }

    fn emit(&self, out: &mut String, pc: usize) {
        self.guard(out, pc);
        self.hit(out, pc);
        writeln!(out, "  %fixed_pending_{pc} = load i32, ptr %pending
  %fixed_count_{pc} = add i32 %fixed_pending_{pc}, 1
  store i32 %fixed_count_{pc}, ptr %pending
  br label %pc_{}
fixed_read_{pc}:
  store i1 true, ptr %fixed_seen_{pc}", pc + 1).unwrap();
    }

    /// Prove `%raw_index_{pc}` or leave for `fixed_read_{pc}`.
    fn guard(&self, out: &mut String, pc: usize) {
        let index = self.base + 2;
        writeln!(out, "  %raw_limit_{pc} = load i32, ptr %raw_length_{pc}").unwrap();
        if self.integer {
            writeln!(out, "  %raw_index_{pc} = load i32, ptr %r{index}
  %raw_inside_{pc} = icmp ult i32 %raw_index_{pc}, %raw_limit_{pc}").unwrap();
        } else {
            // Never convert an out-of-range float to an LLVM integer. The
            // slow path implements each API's distinct fractional semantics.
            writeln!(out, "  %raw_offset_{pc} = load double, ptr %r{index}
  %raw_capacity_{pc} = uitofp i32 %raw_limit_{pc} to double
  %raw_low_{pc} = fcmp oge double %raw_offset_{pc}, 0.0
  %raw_high_{pc} = fcmp olt double %raw_offset_{pc}, %raw_capacity_{pc}
  %raw_valid_{pc} = and i1 %raw_low_{pc}, %raw_high_{pc}
  br i1 %raw_valid_{pc}, label %raw_convert_{pc}, label %fixed_read_{pc}
raw_convert_{pc}:
  %raw_index_{pc} = fptoui double %raw_offset_{pc} to i32
  %raw_exact_{pc} = uitofp i32 %raw_index_{pc} to double
  %raw_inside_{pc} = fcmp oeq double %raw_exact_{pc}, %raw_offset_{pc}").unwrap();
        }
        writeln!(out, "  br i1 %raw_inside_{pc}, label %fixed_reuse_{pc}, label %fixed_read_{pc}
fixed_reuse_{pc}:").unwrap();
    }

    /// The access itself, at a proven `%raw_index_{pc}`.
    fn hit(&self, out: &mut String, pc: usize) {
        let dest = self.dest;
        writeln!(out, "  %raw_ptr_{pc} = load ptr, ptr %raw_base_{pc}
  %raw_addr_{pc} = getelementptr i8, ptr %raw_ptr_{pc}, i32 %raw_index_{pc}").unwrap();
        if let Some(source) = self.store {
            return self.write(out, pc, source);
        }
        let width = self.width();
        let bits = width * 8;
        let mut combined = String::new();
        for i in 0..width {
            let byte = if self.little { i } else { width - i - 1 };
            let part = format!("raw_{pc}_{i}");
            writeln!(out, "  %{part}_at = getelementptr i8, ptr %raw_addr_{pc}, i32 {byte}
  %{part} = load i8, ptr %{part}_at, align 1, !noalias !2").unwrap();
            if width == 1 {
                combined = part;
            } else {
                writeln!(out, "  %{part}_wide = zext i8 %{part} to i{bits}").unwrap();
                if i == 0 {
                    combined = format!("{part}_wide");
                } else {
                    writeln!(out, "  %{part}_shift = shl i{bits} %{part}_wide, {}
  %{part}_or = or i{bits} %{combined}, %{part}_shift", i * 8).unwrap();
                    combined = format!("{part}_or");
                }
            }
        }
        match self.kind {
            7 => writeln!(out, "  %raw_float_{pc} = bitcast i32 %{combined} to float
  %raw_wide_{pc} = fpext float %raw_float_{pc} to double
  %raw_value_{pc} = call double @llvm.arithmetic.fence.f64(double %raw_wide_{pc})"),
            8 => writeln!(out, "  %raw_value_{pc} = bitcast i64 %{combined} to double"),
            _ => {
                let cast = if matches!(self.kind, 0 | 3 | 5) { "sitofp" } else { "uitofp" };
                writeln!(out, "  %raw_value_{pc} = {cast} i{bits} %{combined} to double")
            }
        }.unwrap();
        writeln!(out, "  store double %raw_value_{pc}, ptr %r{dest}\n  store i1 false, ptr %dirty_{dest}").unwrap();
    }
}

impl Fixed {
    // One checked numeric writer is the only access to this backing in
    // the loop. The receiver copy, four simple operands and five-argument
    // window must be a single-entry straight line. Neither the return value
    // (Buffer offset or DataView null) nor the operand window may escape.
    fn writer(program: &Program, f: &Function, analysis: &Analysis, start: usize, end: usize, alias: usize, pc: usize) -> Option<Self> {
        use Operation::Value as V;
        let op = |index: usize| f.blocks[index].operation;
        let V { opcode: 54, a: dest, b: 27, c } = op(pc) else { return None };
        if alias < start || !(alias + 10..=alias + 12).contains(&pc) || c >> 16 != 5 ||
            f.releases.iter().any(|row| (start..=end).contains(&(row.pc as usize)))
        { return None; }
        let base = c & 0xffff;
        let V { opcode: 3, a: tmp, b: owner, c: 0 } = op(alias) else { return None };
        if dest == owner || tmp == owner || (base..base + 5).contains(&owner)
            || (base..base + 5).contains(&dest) || (base..base + 5).contains(&tmp)
            || tmp < f.arity || dest < f.arity || base < f.arity
            || !analysis.dirty_at[alias].is_empty() || !analysis.dirty_at[pc - 5].is_empty()
            || analysis.dirty_at[pc].iter().any(|&r| !(base + 1..base + 5).contains(&r)) {
            return None;
        }
        // UVM40 can insert one explicit narrowing per value. Execute
        // those conversions normally and use only their final widths.
        let mut at = alias + 1;
        let mut operand = || {
            let V { opcode: 0 | 3, a: reg, c: 0, .. } = op(at) else { return None };
            at += 1;
            if let V { opcode: 60, a, b, c } = op(at) {
                if reg != b || c >> 8 != 16 { return None; }
                at += 1;
                return Some(a);
            }
            Some(reg)
        };
        let first = operand()?;
        let second = operand()?;
        if at != pc - 7 { return None; }
        let V { opcode: 0, a: order, b: order_id, .. } = op(pc - 7) else { return None };
        let V { opcode: 0, a: tag, b: tag_id, .. } = op(pc - 6) else { return None };
        let kind = crate::integer::unsigned_literal(program, tag_id)?;
        if !matches!(kind, 0 | 1 | 3..=8) { return None; }
        let uvm_runtime::aot::Constant::Bool(little) = program.constants.get(order_id)? else { return None };
        let copy = |i: usize| match op(pc - 5 + i) {
            V { opcode: 3, a, b, .. } if a == base + i => Some(b),
            _ => None,
        };
        let mut inputs = [first, second, order, tag];
        inputs.sort_unstable();
        if inputs.windows(2).any(|w| w[0] == w[1]) || copy(0)? != tmp || copy(1)? != tag || copy(4)? != order ||
            !matches!((copy(2)?, copy(3)?), (x, y) if (x == first && y == second) || (x == second && y == first)) {
            return None;
        }
        for block in &f.blocks {
            let at = block.pc;
            if block.enters(|t| alias < t && t <= pc) { return None; }
            // The old temporary is dead at this site (including loop exits).
            // If a later, unrelated lifetime uses its register we decline too.
            let mut stale = false;
            f.frame_reads(block.pc, |r| {
                stale |= r == tmp && at != pc - 5 || (base..base + 5).contains(&r) && at != pc;
            });
            // With a separate result slot, it must start empty and have
            // no other writer or consumer anywhere in this invocation.
            if tmp != dest {
                let mut used = false;
                f.frame_reads(block.pc, |r| used |= r == dest);
                if used || at != pc && block.changes(dest) {
                    return None;
                }
            }
            if at >= start && stale { return None; }
            if !(start..=end).contains(&at) { continue; }
            for r in block.defines() {
                if r == owner || r == tmp && at != alias && at != pc ||
                    (base..base + 5).contains(&r) && at != pc - 5 + (r - base) {
                    return None;
                }
            }
        }
        let index = analysis.kinds[base + 2];
        let source = analysis.kinds[base + 3];
        let integer = matches!(index, Kind::UInt32 | Kind::Primitive(5 | 6));
        if !integer && index != Kind::Number { return None; }
        // Buffer's checked writer rejects integer overflow. Only trust
        // an already converted signedness and width for the direct store.
        if !matches!(source, Kind::UInt32 | Kind::Number) &&
            !matches!((kind, source), (0, Kind::Primitive(2)) | (1, Kind::Primitive(1))
                | (3, Kind::Primitive(4)) | (4, Kind::Primitive(3)) | (5, Kind::Primitive(6))
                | (6, Kind::Primitive(5)) | (7, Kind::Primitive(9))) {
            return None;
        }
        Some(Self { alias, pc, numeric: Some(Numeric { base, dest, kind, little: *little,
            integer, store: Some(source) }) })
    }

    // Buffer.readInt16LE(4) and friends lower to a receiver copy, the
    // offset, byte order and type literals, four operand moves and selector
    // 26. The checked result is immutable over a read-only region. Its native
    // and managed destinations survive together until the next iteration.
    fn analyze(
        program: &Program,
        f: &Function,
        analysis: &Analysis,
        start: usize,
        end: usize,
        pc: usize,
    ) -> Option<Self> {
        use Operation::Value as V;
        let op = |p: usize| f.blocks[p].operation;
        let V {
            opcode: 54,
            a: dest,
            b: 26,
            c,
        } = op(pc)
        else {
            return None;
        };
        let alias = pc.checked_sub(8)?;
        let base = c & 0xffff;
        if alias < start
            || c >> 16 != 4
            || analysis.kinds[dest] != Kind::Number
            || !analysis.dirty_at[alias].is_empty()
            || !analysis.dirty_at[pc - 4].is_empty()
            || analysis.dirty_at[pc]
                .iter()
                .any(|&r| !(base + 1..base + 4).contains(&r))
        {
            return None;
        }
        let V {
            opcode: 3,
            a: temp,
            b: owner,
            ..
        } = op(alias)
        else {
            return None;
        };
        let (offset, variable) = match op(pc - 7) {
            V { opcode: 0, a, .. } => (a, false),
            V { opcode: 3, a, .. } => (a, true),
            _ => return None,
        };
        let V {
            opcode: 0,
            a: order,
            b: order_id,
            ..
        } = op(pc - 6)
        else {
            return None;
        };
        let V {
            opcode: 0, a: kind, b: kind_id, ..
        } = op(pc - 5)
        else {
            return None;
        };
        for (i, source) in [temp, kind, offset, order].into_iter().enumerate() {
            if !matches!(op(pc - 4 + i), V { opcode: 3, a, b, .. } if a == base + i && b == source)
            {
                return None;
            }
        }
        // Every skipped assignment still has its previous value. Require
        // dedicated temporary slots and one entry to the setup sequence.
        let slots = [
            temp,
            offset,
            order,
            kind,
            base,
            base + 1,
            base + 2,
            base + 3,
            dest,
        ];
        if slots.iter().any(|&r| r < f.arity || r == owner) {
            return None;
        }
        for b in &f.blocks {
            if b.enters(|t| alias < t && t <= pc) {
                return None;
            }
            if !(start..=end).contains(&b.pc) {
                continue;
            }
            for reg in b.defines() {
                if reg == owner {
                    return None;
                }
                if let Some(i) = slots.iter().position(|&r| r == reg) {
                    if b.pc != alias + i {
                        return None;
                    }
                }
            }
        }
        let numeric = if variable {
            // The direct path updates the native destination only. No
            // managed code can consume a stale copy, even on an early exit.
            for block in &f.blocks {
                if block.pc != pc && block.changes(dest) {
                    return None;
                }
                if !analysis.pure[block.pc] {
                    let mut consumes = false;
                    f.frame_reads(block.pc, |r| consumes |= r == dest);
                    if consumes { return None; }
                }
            }
            let kind = crate::integer::unsigned_literal(program, kind_id)?;
            if !matches!(kind, 0 | 1 | 3..=8) { return None; }
            let uvm_runtime::aot::Constant::Bool(little) = program.constants.get(order_id)? else {
                return None;
            };
            let integer = match analysis.kinds[base + 2] {
                Kind::UInt32 => true,
                Kind::Number => false,
                _ => return None,
            };
            Some(Numeric { base, dest, kind, little: *little, integer, store: None })
        } else {
            None
        };
        Some(Self { alias, pc, numeric })
    }
}

#[derive(Clone, Copy)]
pub(super) struct Read {
    pc: usize,
    // PC and receiver of the other side of a checked dense map.
    pair: Option<(usize, usize)>,
    // Dedicated receiver staging copy in a view access.
    alias: Option<usize>,
    length: Option<usize>,
    copy: Option<usize>,
    receiver: usize,
    destination: usize,
    index: usize,
    index_type: &'static str,
    // A dominating unsigned comparison uses this exact index and receiver.
    bounded: bool,
    mode: Mode,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Channel {
    pc: usize,
    receiver: usize,
    destination: usize,
    tag: u8,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Transform {
    first: Channel,
    second: Option<Channel>,
    store: usize,
    output_kind: Kind,
    machine: bool,
    shared_index: bool,
}

impl Transform {
    // A machine store already carries the post-conversion scalar except for
    // Uint8ClampedArray. Require an exact match before emitting a raw store.
    // The runtime still validates the actual destination view at acquisition.
    fn machine_output(code: usize, kind: Kind) -> Option<u8> {
        let tag = match kind {
            Kind::Primitive(tag @ 1..=9) => tag,
            Kind::Number => 10,
            _ => return None,
        };
        match code {
            37 => Some(tag),
            49 => Some(TRANSFORM_NUMERIC | 2),
            47..=55 | 57 => {
                let view = code - 47;
                (VIEW_ELEMENTS[view] == tag).then_some(TRANSFORM_NUMERIC | view as u8)
            }
            _ => None,
        }
    }

    fn sites(self) -> impl Iterator<Item = usize> {
        [Some(self.first.pc), self.second.map(|s| s.pc), Some(self.store)].into_iter().flatten()
    }

    fn ty(self) -> &'static str {
        if self.second.is_some() { "{ ptr, ptr, ptr, i32, i32, i32 }" } else { "{ ptr, ptr, i32, i32 }" }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Byte,
    Packed(u8),
    MachineView(u8, Option<usize>),
    MachineOffset(u8, Option<usize>),
    MachineList(u8),
    ListStore(u8, u8), // destination lane, paired source lane (zero for a single store)
    TransformRead(u8, Option<usize>, Transform),
    TransformStore(u8, Option<usize>, Transform),
    Numeric(usize),
    ViewStore(usize, Kind),
    MachineStore(u8, Kind), // verified output tag and post-conversion source kind
    Number,
    Store(Kind),
}

/// The proof a pinned access needs in every iteration.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Bound {
    /// The unsigned value of this register is below the i32 in `slot`.
    Index { slot: String, index: usize },
    /// A counted test covers the index while the i32 in the slot is not zero.
    Nonzero(String),
    /// The test of the access at this PC, which runs first.
    Paired(usize),
    /// The value itself. Each iteration tests it.
    Value,
}

pub(super) enum Reuse {
    Length(String),
    Flag(String),
}

/// One share of the accesses with a private window in a function. It bounds
/// the fallback code and the stack slots.
const MAX_PINS: usize = 4;

// A window miss leaves the loop's fast path at most once per acquisition.
const LIKELY: &str = r#", !prof !{!"branch_weights", i32 64, i32 1}"#;

impl Loops {
    #[cfg(test)]
    pub(super) fn analyze(program: &Program, function: &Function, analysis: &Analysis) -> Self {
        Self::analyze_staged(program, function, analysis, &Staged::default())
    }

    pub(super) fn analyze_staged(program: &Program, function: &Function, analysis: &Analysis, staged: &Staged) -> Self {
        if !eligible(function) {
            return Self::default();
        }
        // Analyze all accesses in the enclosing region together. Merge
        // overlapping back edges before checking either a site or a pair.
        let mut edges: Vec<_> = function
            .blocks
            .iter()
            .flat_map(|block| {
                target(block.operation)
                    .into_iter()
                    .chain(block.catch.map(|catch| catch.block))
                    .filter(|&t| t <= block.pc)
                    .map(|t| (t, block.pc))
            })
            .collect();
        edges.sort_unstable();
        let mut regions: Vec<(usize, usize)> = Vec::new();
        for (start, end) in edges {
            if let Some(last) = regions.last_mut().filter(|r| start <= r.1) {
                last.1 = last.1.max(end);
            } else {
                regions.push((start, end));
            }
        }
        let mut result = Self::default();
        let room = function.share(MAX_PINS);
        for (start, end) in regions {
            let available = room.saturating_sub(result.indexed.len() + result.fixed.len());
            if available == 0 {
                break;
            }
            if end - start >= 128 || function.pauses_in(start, end) {
                continue;
            }
            let region = &function.blocks[start..=end];
            if region
                .iter()
                .any(|b| b.catch.is_some() || matches!(b.operation, Operation::Call { .. }))
            {
                continue;
            }
            if available >= 2 {
                if let Some(map) = ViewMap::recognize(program, function, start, end) {
                    if let Some(pair) = map.windows(analysis) {
                        result.indexed.extend(pair);
                        continue;
                    }
                }
            }
            let effects: Vec<_> = region.iter().filter(|b| !analysis.pure[b.pc]).collect();
            if function.bindings.machine_numbers {
                // Captured functions may keep an unproven bound in the
                // frame. The copy and checked integer comparison at the
                // loop head still run and cannot change a backing store.
                use Operation::{Branch, Value as V};
                let payload = match effects.as_slice() {
                    [bound, cmp, rest @ ..] if bound.pc == start + 2 && cmp.pc == start + 3
                        && cmp.pc < end && matches!(
                            (bound.operation, cmp.operation, function.blocks[cmp.pc + 1].operation),
                            (V { opcode: 3, a, c: 0, .. }, V { opcode: 60, a: flag, c, .. },
                             Branch { register, when_false }) if flag == register && when_false == end + 1
                                && matches!(crate::primitive::decode(c), (5 | 6, 13, rhs) if rhs == a)
                        ) => rest,
                    _ => effects.as_slice(),
                };
                if let Some(read) = Read::machine_read(program, function, analysis, start, end, payload, false) {
                    result.indexed.push(read);
                    continue;
                }
                if let [alias, copy, store] = payload {
                    if copy.pc + 5 == store.pc {
                        if let Some(writer) = Fixed::writer(program, function, analysis, start, end, alias.pc, store.pc) {
                            result.fixed.push(writer);
                            continue;
                        }
                    }
                }
            }
            if function.bindings.machine_numbers {
                if let Some(access) = Read::machine_dense(program, function, analysis, start, end, &effects, available) {
                    // A successful sized constructor owns writable storage. Never
                    // pre-open an arbitrary destination (it could be shorter, an
                    // alias, or immutable). machine_dense proves that both owners
                    // survive the entire loop and that the callback is scalar.
                    if let [load, store] = access.as_slice() {
                        if start >= 3 && load.bounded && load.pc == start + 3
                            && matches!(store.mode, Mode::ListStore(1..=9, 1..=9))
                            && matches!(function.blocks[start - 3].operation,
                                Operation::Value { opcode: 55, a, b: 219, c } if a == store.receiver && c >> 16 == 2)
                            && !function.blocks.iter().any(|b| b.enters(|target| target == start - 2))
                        {
                            result.map_entries.push((start - 2, *store));
                        }
                    }
                    result.indexed.extend(access);
                    continue;
                }
                if let Some(store) = Read::machine_store(function, analysis, start, end, &effects) {
                    result.indexed.push(store);
                    continue;
                }
            }
            if available >= 2 {
                if let Some(group) = Read::packed_transform(function, analysis, start, end, &effects, available) {
                    result.indexed.extend(group);
                    continue;
                }
            }
            if let Some(store) = effects.last().and_then(|b| Read::indexed_store(function, analysis, start, end, b.pc)) {
                result.indexed.push(store);
                continue;
            }
            if let [read] = effects.as_slice() {
                if let Some(list) = Read::reduce(function, analysis, start, end, read.pc) {
                    result.indexed.push(list);
                }
                continue;
            }
            if let [alias, copy, read] = effects.as_slice() {
                if matches!(
                    copy.operation,
                    Operation::Value {
                        opcode: 84,
                        c: 0,
                        ..
                    }
                ) && matches!(read.operation, Operation::Value { opcode: 81, .. })
                {
                    if let Some(list) = Read::list(
                        function,
                        analysis,
                        start,
                        end,
                        copy.pc,
                        read.pc,
                        Some(alias.pc),
                    ) {
                        result.indexed.push(list);
                    }
                    continue;
                }
                if !function.bindings.machine_numbers && copy.pc + 5 == read.pc {
                    if let Some(writer) = Fixed::writer(program, function, analysis, start, end, alias.pc, read.pc) {
                        result.fixed.push(writer);
                    }
                } else if read.pc == alias.pc + 8 && copy.pc == alias.pc + 4 {
                    if let Some(fixed) = Fixed::analyze(program, function, analysis, start, end, read.pc) {
                        result.fixed.push(fixed);
                    }
                }
                if !matches!(read.operation, Operation::Value { opcode: 54, b: 36 | 38..=46, .. }) {
                    continue;
                }
            }
            if let [first, access] = effects.as_slice() {
                if available >= 2 {
                    if let Some(pair) =
                        Read::map_pair(function, analysis, start, end, first.pc, access.pc)
                    {
                        result.indexed.extend(pair);
                        continue;
                    }
                }
                if matches!(
                    access.operation,
                    Operation::Value {
                        opcode: 81 | 82,
                        ..
                    }
                ) {
                    if let Some(list) =
                        Read::list(function, analysis, start, end, first.pc, access.pc, None)
                    {
                        result.indexed.push(list);
                    }
                    continue;
                }
            }
            let (copy, read, length, alias) = match effects.as_slice() {
                [copy, read] => (*copy, *read, None, None),
                [alias, copy, read] => (*copy, *read, None, Some(*alias)),
                [arg, length, copy, read] => (*copy, *read, Some((*arg, *length)), None),
                _ => continue,
            };
            let pc = read.pc;
            let Operation::Value {
                opcode: 3,
                a: receiver,
                b: owner,
                ..
            } = copy.operation
            else {
                continue;
            };
            let Operation::Value {
                opcode: 54,
                a,
                b: op @ (36 | 38..=46),
                c,
            } = read.operation
            else {
                continue;
            };
            // Explicit primitive indices sometimes stage the view before
            // evaluating the index. Only a private, immutable copy qualifies.
            let staged = owner;
            let owner = if let Some(alias) = alias {
                let Operation::Value { opcode: 3, a, b, c: 0 } = alias.operation else { continue };
                if a != staged || a < function.arity || a == b
                    || !analysis.dirty_at[alias.pc].is_empty()
                { continue; }
                b
            } else { owner };
            // A checked read followed by its in-place UNBOX establishes the
            // scalar contract. At acquisition the backing must independently
            // match this exact kind. Never trust a source-level annotation.
            let Some(&(dest, tag)) = analysis.read_checks.get(&(pc + 1)) else {
                continue;
            };
            let mode = match super::rep_kind(tag) {
                Kind::Number if op == 36 => Mode::Byte,
                Kind::Number => Mode::Numeric(op - 38),
                Kind::Primitive(tag) => Mode::Packed(tag),
                _ => continue,
            };
            if pc != copy.pc + 2
                || c >> 16 != 2
                || c & 0xffff != receiver
                || dest != a
                || !analysis.buffer_reads[pc]
                || analysis.kinds[a] != super::rep_kind(tag)
                || !analysis.dirty_at[copy.pc].is_empty()
            {
                continue;
            }
            let index = receiver + 1;
            let Operation::Value {
                opcode: 3,
                a: moved,
                b: index_source,
                ..
            } = function.blocks[pc - 1].operation
            else {
                continue;
            };
            if moved != index
                || analysis.dirty_at[pc].as_slice() != [index]
                || !matches!(
                    analysis.kinds[index],
                    Kind::UInt32 | Kind::Primitive(1 | 3 | 5)
                )
                || receiver < function.arity
                || a < function.arity
                || a == receiver
                || a == index
                || region
                    .iter()
                    .any(|b| b.changes(owner))
            {
                continue;
            }
            // The length operand must be another dedicated copy of the same
            // invariant receiver. Its own successful result is also invariant.
            let mut bounded = false;
            let length = if let Some((arg, length)) = length {
                let Operation::Value {
                    opcode: 3,
                    a: slot,
                    b,
                    ..
                } = arg.operation
                else {
                    continue;
                };
                let Operation::Value {
                    opcode: 54,
                    a: len,
                    b: 3,
                    c,
                } = length.operation
                else {
                    continue;
                };
                let Operation::Branch { register, when_false } = function.blocks[length.pc + 2].operation
                else {
                    continue;
                };
                if b != owner
                    || arg.pc + 1 != length.pc
                    || c != ((1 << 16) | slot)
                    || when_false <= pc
                    || length.pc + 2 >= pc
                    || analysis.kinds[len] != Kind::UInt32
                    || slot < function.arity
                    || region.iter().any(|other| {
                        other.pc != length.pc && other.changes(len)
                    })
                    || function.blocks.iter().any(|other| {
                        other.enters(|t| arg.pc < t && t <= pc)
                    })
                    || !analysis.dirty_at[arg.pc].is_empty()
                    || !analysis.dirty_at[length.pc].is_empty()
                    || function.blocks.iter().any(|other| {
                        other.pc != arg.pc && other.changes(slot)
                    })
                {
                    continue;
                }
                // The test can replace the element bound only when both
                // operands come from this iteration. There must be no entry
                // between the counter read and the access, nor a change to
                // the counter after the comparison. Keep checking whether
                // acquisition succeeded (including on the first iteration).
                if let Operation::Value { opcode: 10, a: flag, b: lhs, c: rhs } =
                    function.blocks[length.pc + 1].operation
                {
                    bounded = flag == register && rhs == len && arg.pc > start
                        && matches!(function.blocks[arg.pc - 1].operation,
                            Operation::Value { opcode: 3, a, b, .. } if a == lhs && b == index_source)
                        && analysis.kinds[index_source] == Kind::UInt32
                        && analysis.kinds[lhs] == Kind::UInt32
                        && analysis.kinds[index] == Kind::UInt32
                        && lhs != slot && lhs != len
                        && !function.blocks.iter().any(|b| b.enters(|t| t == arg.pc))
                        && function.blocks[arg.pc..pc - 1].iter().all(|b| {
                            !b.changes(index_source)
                        });
                }
                Some(length.pc)
            } else {
                // The checked, immovable view is the same one whose length
                // gates every read. The first iteration must still acquire it.
                let snapshot = saved_view_bound(function, analysis, start, end, pc, owner, index).is_some();
                if alias.is_some() && !snapshot { continue; }
                bounded = snapshot || analysis.kinds[index] == Kind::UInt32
                    && view_reduction(program, function, start, end).is_some();
                None
            };
            // Dedicated operand slots and a native-only result. The hot path
            // can leave old scalars in the managed frame only because they
            // never own resources and no subsequent effect consumes them.
            let mut valid = true;
            for b in &function.blocks {
                if b.enters(|t| t == pc || t == pc - 1) {
                    valid = false;
                }
                for reg in b.defines() {
                    if reg == receiver && b.pc != copy.pc
                        || alias.is_some_and(|slot| reg == staged && b.pc != slot.pc)
                        || reg == index && b.pc != pc - 1
                        || reg == a && b.pc != pc
                    {
                        valid = false;
                    }
                }
                function.frame_reads(b.pc, |reg| {
                    if (reg == receiver || reg == index) && b.pc != pc
                        || alias.is_some() && reg == staged && b.pc != copy.pc
                        || reg == a && (!analysis.pure[b.pc] || !(start..=end).contains(&b.pc))
                    {
                        valid = false;
                    }
                });
            }
            if valid {
                result.indexed.push(Read {
                    pc,
                    pair: None,
                    alias: alias.map(|b| b.pc),
                    length,
                    copy: Some(copy.pc),
                    receiver,
                    destination: a,
                    index,
                    index_type: analysis.kinds[index].llvm(),
                    bounded,
                    mode,
                });
            }
        }
        if function.bindings.machine_numbers {
            result.short_circuit_scans(program, function, analysis);
        }
        let shared = shared::Windows::plan(program, function, analysis, staged, |pc| result.pinned(pc));
        result.shared = shared;
        result
    }

    /// An access or length that this module already handles for one loop.
    fn pinned(&self, pc: usize) -> bool {
        self.indexed.iter().any(|r| r.pc == pc || r.length == Some(pc)) || self.fixed.iter().any(|r| r.pc == pc)
    }

    // Surrounding operations may replace the view between scans. Only
    // reuse a checked pin inside the innermost short-circuit condition.
    fn short_circuit_scans(&mut self, p: &Program, f: &Function, a: &Analysis) {
        use Operation::{Jump, Poll, Value as V};
        for latch in &f.blocks {
            if self.indexed.len() + self.fixed.len() >= f.share(MAX_PINS) { break; }
            let Jump { target: head } = latch.operation else { continue };
            let tail = latch.pc;
            if head >= tail || tail - head >= 128 || tail + 1 >= f.blocks.len()
                || f.blocks[head].operation != Poll
            { continue; }
            let inside = head..=tail;
            if self.indexed.iter().any(|r| inside.contains(&r.pc))
                || self.fixed.iter().any(|r| inside.contains(&r.pc))
            { continue; }
            let mut effects = f.blocks[inside].iter().filter(|b| !a.pure[b.pc]);
            let (Some(copy), Some(read), None) = (effects.next(), effects.next(), effects.next()) else { continue };
            if !matches!(read.operation, V { opcode: 54, b: 58..=67, .. })
                || !matches!(copy.operation, V { opcode: 3, .. })
                || f.blocks[head..tail].iter().any(|b| matches!(b.operation, Operation::Call { .. } | Jump { .. }))
            { continue; }
            if let Some(r) = Read::machine_read(p, f, a, head, tail, &[copy, read], true) {
                self.scan_exits.push((tail + 1, r.pc));
                self.indexed.push(r);
            }
        }
    }

    /// Close windows before the group at `start` runs.
    pub(super) fn reset(&self, out: &mut String, start: usize) {
        self.shared.reset(out, start);
        for &(exit, pc) in &self.scan_exits {
            if exit == start {
                writeln!(out, "  store i32 0, ptr %byte_len_{pc}\n  store i1 false, ptr %byte_seen_{pc}").unwrap();
            }
        }
    }

    pub(super) fn entry(&self, out: &mut String) {
        if self.can_bypass_reads() {
            // The one slot whose address reaches a window helper. The bounds
            // read by the loops stay ordinary locals.
            out.push_str("  %window_len = alloca i32\n");
        }
        self.shared.entry(out);
        for Fixed { pc, numeric, .. } in &self.fixed {
            if let Some(load) = numeric {
                load.entry(out, *pc);
            }
            writeln!(
                out,
                "  %fixed_seen_{pc} = alloca i1\n  store i1 false, ptr %fixed_seen_{pc}"
            )
            .unwrap();
        }
        for Read { pc, mode, .. } in &self.indexed {
            if let Mode::TransformStore(_, _, group) = mode {
                writeln!(out, "  %paired_{pc} = alloca {}", group.ty()).unwrap();
            }
            writeln!(out, "  %byte_base_{pc} = alloca ptr\n  %byte_len_{pc} = alloca i32\n  store i32 0, ptr %byte_len_{pc}\n  %byte_seen_{pc} = alloca i1\n  store i1 false, ptr %byte_seen_{pc}").unwrap();
        }
    }
    /// The staged load at `pc` really replaces its register.
    pub(super) fn replace(&self, out: &mut String, pc: usize) {
        self.shared.replace(out, pc);
    }

    /// How a strip can prove the pinned access at `pc`.
    pub(super) fn bound(&self, pc: usize) -> Option<Bound> {
        if let Some(read) = self.read(pc) {
            let slot = format!("byte_len_{pc}");
            return Some(match read.gate() {
                gate if gate != pc => Bound::Paired(gate),
                _ if read.bounded => Bound::Nonzero(slot),
                _ => Bound::Index { slot, index: read.index },
            });
        }
        if let Some(bound) = self.shared.bound(pc) {
            return Some(bound);
        }
        self.fixed.iter().find(|r| r.pc == pc)?.numeric.as_ref()
            .map(|n| Bound::Index { slot: format!("raw_length_{pc}"), index: n.base + 2 })
    }

    /// The operation at `pc` repeats a cached result while the slot holds a
    /// nonzero value. Its hit precedes every flush.
    pub(super) fn reuse(&self, pc: usize) -> Option<Reuse> {
        if let Some(read) = self.counted_length(pc) {
            return Some(Reuse::Length(format!("byte_len_{}", read.pc)));
        }
        self.fixed.iter().find(|r| r.pc == pc && r.numeric.is_none())
            .map(|_| Reuse::Flag(format!("fixed_seen_{pc}")))
    }

    /// The flag that proves the operand copy at `pc` still in place.
    pub(super) fn cached(&self, pc: usize) -> Option<String> {
        self.fixed_operand(pc).map(|r| format!("fixed_seen_{}", r.pc))
            .or_else(|| self.operand(pc).map(|r| format!("byte_seen_{}", r.pc)))
    }

    /// The base slot of a pinned access whose elements may be misaligned,
    /// the alignment they want and whether the index counts elements.
    pub(super) fn unaligned(&self, pc: usize) -> Option<(String, u32, bool)> {
        let Some(read) = self.read(pc) else { return self.shared.unaligned(pc) };
        let (width, scaled) = read.unaligned()?;
        Some((format!("byte_base_{pc}"), width, scaled))
    }

    /// The slot whose value, unless zero, is the length that `pc` reads.
    pub(super) fn length(&self, pc: usize) -> Option<usize> {
        self.shared.length(pc)
    }

    /// A window closes at this group, so no strip may contain it.
    pub(super) fn closes(&self, start: usize) -> bool {
        self.shared.closes(start)
    }

    /// Registers that the checked operation at each PC must write back too.
    pub(super) fn spills(&self) -> impl Iterator<Item = (usize, usize)> + '_ {
        self.shared.spills().iter().copied()
    }

    /// The hit of the pinned access at `pc` without its charge, given proofs
    /// of its bound and of its alignment. Returns the label for a value or
    /// index that needs the checked operation; it is taken before the access
    /// has any effect.
    pub(super) fn strip_access(&self, out: &mut String, pc: usize, proven: bool, align: u32) -> Option<String> {
        let mut text = format!("  ; silicts-pc {pc}\n");
        let miss = if let Some(read) = self.read(pc) {
            read.load_index(&mut text);
            // The strip's gate or an earlier test of this iteration proves
            // every bound except an index of this access alone.
            if !proven && !read.bounded && read.gate() == pc { read.test(&mut text); }
            read.hit(&mut text, pc);
            format!("byte_checked_{pc}")
        } else if self.shared.contains(pc) {
            self.shared.hit(&mut text, pc, !proven && self.length(pc).is_none());
            format!("byte_checked_{pc}")
        } else {
            let numeric = self.fixed.iter().find(|r| r.pc == pc)?.numeric.as_ref()?;
            if proven {
                writeln!(text, "  %raw_index_{pc} = load i32, ptr %r{}", numeric.base + 2).unwrap();
            } else {
                numeric.guard(&mut text, pc);
            }
            numeric.hit(&mut text, pc);
            format!("fixed_read_{pc}")
        };
        if align > 1 {
            text = text.replace(", align 1, !noalias !2", &format!(", align {align}, !noalias !2"));
        }
        out.push_str(&text);
        text.contains(&format!("label %{miss}")).then_some(miss)
    }

    fn counted_length(&self, pc: usize) -> Option<&Read> {
        self.indexed.iter().find(|r| (r.mode == Mode::Number || matches!(r.mode, Mode::MachineList(_)) && r.bounded)
            && r.length == Some(pc))
    }

    fn fixed_operand(&self, pc: usize) -> Option<&Fixed> {
        self.fixed.iter().find(|r| r.alias == pc ||
            r.pc == pc + if r.numeric.as_ref().is_some_and(|n| n.store.is_some()) { 5 } else { 4 })
    }

    fn operand(&self, pc: usize) -> Option<&Read> {
        self.indexed.iter().find(|r| {
            r.copy == Some(pc)
                || matches!(r.mode, Mode::TransformRead(_, Some(p), _) | Mode::TransformStore(_, Some(p), _) if p == pc)
                || r.alias == Some(pc)
                || matches!(r.mode, Mode::MachineView(_, Some(p)) | Mode::MachineOffset(_, Some(p)) if p == pc)
                || matches!(r.mode, Mode::MachineList(_)) && !r.bounded && r.length == Some(pc)
                || matches!(r.mode, Mode::Byte | Mode::Packed(_) | Mode::Numeric(_) | Mode::ViewStore(..) | Mode::MachineStore(..) | Mode::MachineView(..) | Mode::MachineOffset(..))
                    && (r.length == Some(pc) || r.length == Some(pc + 1))
        })
    }

    // Direct payload reads and cached lengths can both bypass BUFFER_OP.
    pub(super) fn can_bypass_reads(&self) -> bool {
        !self.indexed.is_empty() || !self.fixed.is_empty() || !self.shared.is_empty()
    }
    /// The access at `pc` through its window, before the checked operation.
    pub(super) fn emit(&self, out: &mut String, pc: usize, borrows: &super::borrows::Borrows) {
        match self.read(pc) {
            Some(read) => read.emit(out),
            None => { self.shared.emit(out, pc, borrows); }
        }
    }
    /// A success of the checked operation at `pc` continues in `pin`.
    pub(super) fn pins(&self, pc: usize) -> bool {
        self.read(pc).is_some() || self.shared.opens(pc)
    }
    /// The native index of an element read or value of a push at `pc`, which
    /// the helper receives as an argument.
    pub(super) fn argument(&self, pc: usize) -> Option<usize> {
        self.shared.argument(pc)
    }
    pub(super) fn push(&self, out: &mut String, pc: usize, kinds: &[Kind]) -> bool {
        self.shared.push(out, pc, kinds)
    }
    /// Element and field reads that can open the record they store in this register.
    pub(super) fn records(&self) -> BTreeMap<usize, usize> {
        self.shared.records()
    }
    pub(super) fn read_element(&self, out: &mut String, pc: usize, layout: Option<usize>, after: &str) -> bool {
        self.shared.read_element(out, pc, layout, after)
    }
    pub(super) fn opens_field(&self, pc: usize) -> bool {
        self.shared.opens_field(pc)
    }
    pub(super) fn loans(&self) -> BTreeMap<usize, Loan> {
        self.shared.loans()
    }
    pub(super) fn list_stores(&self) -> BTreeSet<usize> {
        self.shared.list_stores()
    }
    /// The next access through this copy of a view makes it only if it misses.
    pub(super) fn copies(&self, pc: usize) -> bool {
        self.shared.copies(pc)
    }
    /// Open the window on the borrowed element at `pc`.
    pub(super) fn lend(&self, out: &mut String, pc: usize, place: &str) {
        self.shared.lend(out, pc, place);
    }
    /// The register that a miss at `pc` copies before its checked operation.
    pub(super) fn source(&self, pc: usize) -> Option<usize> {
        self.shared.source(pc)
    }
    /// The operation at `pc` has its own native form before this one.
    pub(super) fn casts(&self, pc: usize) -> bool {
        self.shared.casts(pc)
    }
    /// Checked operations that may read an operand from its native local.
    pub(super) fn consumers(&self) -> impl Iterator<Item = usize> + '_ {
        self.shared.consumers()
    }
    pub(super) fn open_map(&self, out: &mut String, start: usize) {
        for &(entry, store) in &self.map_entries {
            if entry == start {
                store.open_pair(out);
            }
        }
    }
    pub(super) fn pin(&self, out: &mut String, pc: usize) {
        // A declined preheader window leaves the bound at zero. Keep all
        // checked accesses in that case, including on a resumed cold path.
        if self.map_entries.iter().any(|(_, store)| store.pc == pc) {
            writeln!(out, "byte_pin_{pc}:\n  br label %pc_{}", pc + 1).unwrap();
            return;
        }
        match self.read(pc) {
            Some(read) => read.pin(out),
            None => { self.shared.pin(out, pc); }
        }
    }
    pub(super) fn list_store(&self, pc: usize) -> bool {
        self.read(pc).or_else(|| self.shared.read(pc)).is_some_and(Read::store)
    }
    pub(super) fn view_store(&self, pc: usize) -> bool {
        self.read(pc).is_some_and(Read::writes_view) || self.shared.view_store(pc)
    }
    pub(super) fn read(&self, pc: usize) -> Option<Read> {
        self.indexed.iter().copied().find(|r| r.pc == pc)
    }
    pub(super) fn numeric_writer(&self, pc: usize) -> bool {
        self.fixed.iter().any(|r| r.pc == pc && r.numeric.as_ref().is_some_and(|n| n.store.is_some()))
    }
    pub(super) fn pin_numeric(&self, out: &mut String, pc: usize) {
        if let Some(load) = self.fixed.iter().find(|r| r.pc == pc).and_then(|r| r.numeric.as_ref()) {
            load.pin(out, pc);
        }
    }
    pub(super) fn reuse_number(&self, out: &mut String, pc: usize) {
        if let Some(read) = self.counted_length(pc) {
            // The hidden for-of index is normally flushed before SEQ_OP.
            // A nonempty dense window proves every later read in this loop
            // succeeds before the back edge. A declined window must keep
            // that flush for the checked SEQ_GET on every iteration.
            writeln!(
                out,
                "  %list_bound_{pc} = load i32, ptr %byte_len_{}
  %list_cached_{pc} = icmp ne i32 %list_bound_{pc}, 0
  br i1 %list_cached_{pc}, label %list_reuse_{pc}, label %list_length_{pc}
list_reuse_{pc}:
  %list_pending_{pc} = load i32, ptr %pending
  %list_count_{pc} = add i32 %list_pending_{pc}, 1
  store i32 %list_count_{pc}, ptr %pending
  br label %pc_{}
list_length_{pc}:",
                read.pc,
                pc + 1
            )
            .unwrap();
        }
        if let Some(fixed) = self.fixed.iter().find(|r| r.pc == pc) {
            if let Some(load) = &fixed.numeric {
                return load.emit(out, pc);
            }
            // A trap is terminal. A successful checked read initializes
            // both copies of the result before this PC can execute again.
            writeln!(
                out,
                "  %fixed_ready_{pc} = load i1, ptr %fixed_seen_{pc}
  br i1 %fixed_ready_{pc}, label %fixed_reuse_{pc}, label %fixed_read_{pc}
fixed_reuse_{pc}:
  %fixed_pending_{pc} = load i32, ptr %pending
  %fixed_count_{pc} = add i32 %fixed_pending_{pc}, 1
  store i32 %fixed_count_{pc}, ptr %pending
  br label %pc_{}
fixed_read_{pc}:
  store i1 true, ptr %fixed_seen_{pc}",
                pc + 1
            )
            .unwrap();
        }
    }
    // The machine guard already covers staged copies on the hot path.
    // Tell Staged to invalidate dependents only on an actual write.
    pub(super) fn reuse_operands(&self, out: &mut String, pc: usize) -> bool {
        if let Some(read) = self.fixed_operand(pc) {
            writeln!(
                out,
                "  %fixed_cached_{pc} = load i1, ptr %fixed_seen_{}
  br i1 %fixed_cached_{pc}, label %pc_{}, label %fixed_move_{pc}
fixed_move_{pc}:",
                read.pc,
                pc + 1
            )
            .unwrap();
        }
        if let Some(read) = self.operand(pc) {
            writeln!(
                out,
                "  %byte_cached_{pc} = load i1, ptr %byte_seen_{}
  br i1 %byte_cached_{pc}, label %pc_{}, label %byte_move_{pc}{LIKELY}
byte_move_{pc}:",
                read.pc,
                pc + 1
            )
            .unwrap();
            return matches!(read.mode, Mode::MachineStore(..) | Mode::MachineView(..) | Mode::MachineOffset(..) | Mode::MachineList(_));
        }
        false
    }
}

// Keep the callback inside the pinned window only for native scalar steps.
// The bitwise decoder checks the VALUE_OP selector and exact argument count.
// Purity additionally requires numeric operands and excludes managed helpers.
fn dense_callback(body: &[crate::ir::Block], analysis: &Analysis) -> bool {
    body.iter().all(|block| {
        analysis.pure[block.pc]
            && matches!(
                super::bitwise::decode(block.operation),
                Operation::Value {
                    opcode: 0 | 3..=8 | 13 | 90..=96,
                    ..
                }
            )
    })
}

// A saved element count can remove a per-access bound only when the
// read owner is still the same object. Walk straight-line definitions
// through exact 32-bit copies. Mutations, alternative entries and even
// a byteLength on the correct owner must retain the index check.
fn machine_snapshot(
    f: &Function, head: usize, end: usize, owner: usize, mut limit: usize, list: bool,
) -> Option<()> {
    use Operation::Value as V;
    for block in f.blocks[head.saturating_sub(32)..head].iter().rev() {
        let at = block.pc;
        let receiver = match block.operation {
            V { opcode: 84, a, b, c: 0 } if list && a == limit => b,
            V { opcode: 54, a, b: 3, c } if !list && a == limit && c >> 16 == 1 => c & 0xffff,
            V { opcode: 3, a, b, c: 0 } if a == limit => {
                limit = b;
                continue;
            }
            // A machine cast carries selector 16. The verifier can
            // also fold a same-width conversion to the identity.
            V { opcode: 60, a, b, c } if a == limit
                && matches!(crate::primitive::decode(c), (5 | 6, 0 | 16, 0)) => {
                limit = b;
                continue;
            }
            V { opcode: 0 | 3 | 60, a, c: 0, .. } if a != limit && a != owner => continue,
            // A map allocates its fresh destination from this same count.
            V { opcode: 55, a, b: 219 | 212, .. } if list && a != limit && a != owner => continue,
            _ => return None,
        };
        let first = if receiver == owner { at } else {
            let copy = at.checked_sub(1)?;
            if f.blocks[copy].operation != (V { opcode: 3, a: receiver, b: owner, c: 0 }) {
                return None;
            }
            copy
        };
        if f.releases.iter().any(|mask| (first..=end).contains(&(mask.pc as usize))
            && usize::from(mask.first) / 32 == owner / 32 && mask.dead & (1 << (owner % 32)) != 0)
            || f.blocks.iter().any(|b| {
                (first..head).contains(&b.pc) && b.changes(owner)
                    || b.pc != end && b.enters(|t| (first + 1..=head).contains(&t))
            })
        { return None; }
        return Some(());
    }
    None
}

impl Read {
    // A UVM40 loop may stage its invariant view for .length and for the
    // access, or use an independent loop limit. Pin only after a successful
    // checked read. All subsequent byte offsets still use the actual view
    // bounds, including when the loop limit is larger than the view.
    fn machine_read(
        p: &Program, f: &Function, a: &Analysis, start: usize, end: usize, effects: &[&crate::ir::Block], scan: bool,
    ) -> Option<Self> {
        use Operation::Value as V;
        let read = *effects.last()?;
        let pc = read.pc;
        let (aliases, arg, length, copy) = match (read.operation, effects) {
            (V { opcode: 54, .. }, [alias, arg, length, body, copy, _]) =>
                (Some((*alias, *body)), Some(*arg), Some(*length), Some(*copy)),
            (V { opcode: 54, .. }, [arg, length, copy, _]) =>
                (None, Some(*arg), Some(*length), Some(*copy)),
            (V { opcode: 54, .. }, [body, copy, _]) =>
                (Some((*body, *body)), None, None, Some(*copy)),
            (V { opcode: 54, .. }, [copy, _]) => (None, None, None, Some(*copy)),
            (V { opcode: 81, .. }, [alias, length, body, _]) =>
                (Some((*alias, *body)), None, Some(*length), None),
            (V { opcode: 81, .. }, [body, _]) if matches!(body.operation, V { opcode: 3, .. }) =>
                (Some((*body, *body)), None, None, None),
            (V { opcode: 81, .. }, [_]) => (None, None, None, None),
            (V { opcode: 81, .. }, [length, _]) => (None, None, Some(*length), None),
            _ => return None,
        };
        // Keep the alias, write and release proofs over the entire merged
        // region. A pure enclosing loop can reuse a pin across passes, but
        // only the inner loop stages the access and checks its index.
        let (head, tail) = Self::machine_loop(f, start, end, pc)?;
        let nested = head != start;
        if nested && length.is_some() { return None; }
        let test = f.blocks[head..pc].iter()
            .find(|b| matches!(b.operation, Operation::Branch { .. }))?.pc;
        // One entry, one exit and no way to revisit a pin after leaving the
        // region. Release masks are separate from ordinary register writes.
        let mut exit_test = test;
        if scan {
            let Operation::Branch { when_false: join, .. } = f.blocks[test].operation else { return None };
            if nested || join <= pc || join >= tail || !matches!(f.blocks[join].operation,
                Operation::Branch { when_false, .. } if when_false == tail + 1)
            { return None; }
            exit_test = join;
        }
        if pc >= tail || length.is_some_and(|l| l.pc >= test)
            || !matches!(f.blocks[tail].operation, Operation::Jump { target } if target == head)
            || !matches!(f.blocks[exit_test].operation, Operation::Branch { when_false, .. } if when_false == tail + 1)
            || f.releases.iter().any(|row| (start..=end).contains(&(row.pc as usize)))
            || f.blocks.iter().any(|b| {
                b.enters(|t| {
                    // The first false branch skips the entire staged
                    // load. Both outcomes must join at the sole exit test.
                    if scan && b.pc == test { return false; }
                    // The read is the last effect. A forward branch in the
                    // scalar suffix cannot skip acquisition, repeat staging
                    // or exit the loop. Byte offsets are checked on every pass.
                    if !nested && pc < b.pc && b.pc < t && t <= tail
                        && matches!(read.operation, V { opcode: 54, b: 68..=77, .. })
                    { return false; }
                    (head..=tail).contains(&t) && (t != head || b.pc >= head && b.pc != tail)
                        || (head..tail).contains(&b.pc) && b.pc != exit_test
                })
            })
        { return None; }

        let moved = |op| match op {
            V { opcode: 3, a, b, c: 0 } if a != b && a >= f.arity => Some((a, b)),
            _ => None,
        };
        let mut length_slot = None;
        let mut endian = None;
        let (mode, staged, receiver, len, destination, index) = match (read.operation, copy) {
            (V { opcode: 54, a: dst, b: op @ 58..=77, c: args }, Some(copy)) => {
                let (receiver, staged) = moved(copy.operation)?;
                let bytes = op >= 68;
                let count = if bytes { 3 } else { 2 };
                let tag = (op - if bytes { 67 } else { 57 }) as u8;
                if copy.pc <= test || copy.pc + count != pc || args != (count << 16 | receiver)
                    || super::machine_read_kind(54, op, args) != Some(a.kinds[dst])
                { return None; }
                let len = if let Some(length) = length {
                    let arg = arg?;
                    let (slot, source) = moved(arg.operation)?;
                    let V { opcode: 54, a: len, b: 3 | 4, c: one } = length.operation else { return None };
                    if arg.pc + 1 != length.pc || staged != source || one != (1 << 16 | slot)
                        || (receiver..receiver + count).contains(&slot) || slot == len || slot == dst
                    { return None; }
                    length_slot = Some((slot, arg.pc));
                    Some(len)
                } else { None };
                let body = aliases.map(|(_, b)| b.pc);
                let mode = if bytes {
                    let order = receiver + 2;
                    if a.kinds[receiver + 1] != Kind::Primitive(6) || a.kinds[order] != Kind::Bool
                        || !a.pure[pc - 1] || !matches!(f.blocks[pc - 1].operation,
                            V { opcode: 0 | 3, a, .. } if a == order)
                    { return None; }
                    endian = Some(order);
                    Mode::MachineOffset(tag, body)
                } else { Mode::MachineView(tag, body) };
                (mode, staged, receiver, len, dst, receiver + 1)
            }
            (V { opcode: 81, a: dst, b: receiver, c: index }, None) => {
                let len = match length.map(|l| l.operation) {
                    Some(V { opcode: 84, a, b, c: 0 }) if b == receiver => Some(a),
                    None => None,
                    _ => return None,
                };
                let &(reg, rep) = a.read_checks.get(&(pc + 1))?;
                if reg != dst || super::rep_kind(rep) != a.kinds[dst]
                    || !a.buffer_reads[pc] || !matches!(f.blocks[pc + 1].operation, Operation::ProvenUnwrap)
                { return None; }
                let tag = match a.kinds[dst] {
                    Kind::Primitive(tag @ 1..=9) if f.bindings.primitive_lists => tag,
                    Kind::Number => 10,
                    _ => return None,
                };
                (Mode::MachineList(tag), receiver, receiver, len, dst, index)
            }
            _ => return None,
        };
        let owner = if let Some((alias, body)) = aliases {
            let (slot, source) = moved(alias.operation)?;
            if slot != staged || body.pc <= test || moved(body.operation)? != (slot, source) {
                return None;
            }
            source
        } else { staged };
        // Loads of the scalar spills can be skipped only for private scalar
        // operands. In particular, never drop an unrelated dirty definition.
        let index_pc = pc.checked_sub(if endian.is_some() { 2 } else { 1 })?;
        if !matches!(a.kinds[index], Kind::Primitive(5 | 6))
            || len.is_some_and(|r| a.kinds[r] != Kind::Primitive(6) || r < f.arity)
            || [index, destination].iter().any(|&r| r < f.arity)
            || index == destination || !match f.blocks[index_pc].operation {
                V { opcode: 3, a, .. } => a == index,
                // Constant byte offsets still use the checked acquisition,
                // the view-relative width guard and the original trap PC.
                V { opcode: 0, a, b, c: 0 } => endian.is_some() && a == index
                    && matches!(p.constants.get(b), Some(uvm_runtime::aot::Constant::Primitive { kind: 6, .. })),
                _ => false,
            }
            || !a.pure[index_pc] || a.dirty_at[pc].iter().any(|&r| r != index && Some(r) != endian)
        { return None; }
        let mut used = false;
        for block in &f.blocks {
            let at = block.pc;
            for r in block.defines() {
                if r == index && at != index_pc || Some(r) == endian && at != pc - 1
                    || r == destination && at != pc { return None; }
                if (start..=end).contains(&at) && (r == owner
                    || r == staged && !aliases.is_some_and(|(first, second)| first.pc == at || second.pc == at)
                    || Some(r) == len && length.is_some_and(|l| at != l.pc)
                    || copy.is_some_and(|copy| r == receiver && at != copy.pc)
                    || length_slot.is_some_and(|(slot, arg)| r == slot && at != arg))
                { return None; }
            }
            let mut valid = true;
            f.frame_reads(block.pc, |r| {
                if (r == index || Some(r) == endian) && at != pc { valid = false; }
                if r == destination {
                    used = true;
                    valid &= a.pure[at] && (pc + 1..tail).contains(&at) && (!scan || at < exit_test);
                }
            });
            if !valid { return None; }
        }
        // For a canonical unit-stride element walk the first checked
        // access establishes nonnegativity. A later signed i++ cannot
        // overflow while i < length. Never use a byte length here.
        // A short-circuit join can branch on a different register.
        // Never infer an index bound from the skipped operand.
        let bounded = !scan && !nested && !matches!(mode, Mode::MachineOffset(..)) && (|| {
            let op = |i: usize| f.blocks[i].operation;
            let Kind::Primitive(lane @ (5 | 6)) = a.kinds[index] else { return false };
            if test < start + 4 || pc + 4 >= end { return false; }
            let V { opcode: 3, a: left, b: i, c: 0 } = op(start + 1) else { return false };
            let V { opcode: 60, a: flag, b, c } = op(test - 1) else { return false };
            let (k, 13, rhs) = crate::primitive::decode(c) else { return false };
            if k != lane || a.kinds[left] != a.kinds[index] || a.kinds[rhs] != a.kinds[index]
                || left == rhs || !a.pure[test - 1] { return false; }
            if let Some(l) = length {
                if !matches!(l.operation, V { opcode: 54, b: 3, .. }) || Some(rhs) != len ||
                    l.pc != start + 3 || test != start + 5 { return false; }
            } else {
                let V { opcode: 3, a: copied, b: saved, c: 0 } = op(start + 2) else { return false };
                if test != start + 4 || copied != rhs || saved == i ||
                    f.blocks[start..=end].iter().any(|b| b.changes(saved)) ||
                    machine_snapshot(f, start, end, owner, saved, matches!(mode, Mode::MachineList(_))).is_none()
                { return false; }
            }
            let V { opcode: 3, a: tmp, b: old, c: 0 } = op(end - 4) else { return false };
            let V { opcode: 0, a: step, b: one, .. } = op(end - 3) else { return false };
            let V { opcode: 60, a: next, b: lhs, c: add } = op(end - 2) else { return false };
            left == b && old == i && lhs == tmp && step != tmp
                && a.kinds[i] == Kind::Primitive(lane)
                && matches!(op(test), Operation::Branch { register, .. } if register == flag)
                && op(index_pc) == (V { opcode: 3, a: index, b: i, c: 0 })
                && p.constants.get(one) == Some(&uvm_runtime::aot::Constant::Primitive { kind: lane, bits: 1 })
                && crate::primitive::decode(add) == (lane, 1, step)
                && op(end - 1) == (V { opcode: 3, a: i, b: next, c: 0 })
                && f.blocks[start..end - 1].iter().all(|b| !b.changes(i))
        })();
        used.then_some(Self {
            pc, pair: None, mode, receiver, destination, index, index_type: "i32", bounded,
            alias: aliases.map(|(first, _)| first.pc), length: length.map(|l| l.pc),
            copy: copy.map(|copy| copy.pc).or_else(|| aliases.map(|(_, body)| body.pc)),
        })
    }

    // One or two reads followed by a single write. Each independent index
    // keeps its own bounds check. Entirely reject a region with another
    // effect, an observable operand slot, a changing owner or a side entry.
    fn packed_transform(
        f: &Function, a: &Analysis, start: usize, end: usize,
        effects: &[&crate::ir::Block], available: usize,
    ) -> Option<Vec<Self>> {
        use Operation::Value as V;
        // Release masks are not ordinary register writes. A dropped
        // operand would invalidate both a cached alias and its raw base.
        if !(4..=9).contains(&effects.len())
            || f.releases.iter().any(|row| (start..=end).contains(&(row.pc as usize)))
        { return None; }
        let op = |i: usize| f.blocks[i].operation;
        let store = effects.last()?.pc;
        let V { opcode: 54, a: ignored, b: code, c: put } = op(store) else { return None };
        if put >> 16 != 3 || store >= end || store < start + 8
            || !matches!(op(end), Operation::Jump { target } if target == start)
        { return None; }
        let output = put & 0xffff;
        let value = output + 2;
        let output_kind = a.kinds[value];
        let machine = f.bindings.machine_numbers;
        let written = if machine {
            Transform::machine_output(code, output_kind)?
        } else {
            match (code, output_kind) {
                (37, Kind::Primitive(tag)) => tag,
                (47..=55 | 57, Kind::Number | Kind::UInt32) => TRANSFORM_NUMERIC | (code - 47) as u8,
                _ => return None,
            }
        };
        if a.dirty_at[store].iter().any(|&r| r != output + 1 && r != value) { return None; }

        let mut channels = Vec::with_capacity(3);
        let mut earliest = start + 3;
        for effect in &effects[..effects.len() - 1] {
            let pc = effect.pc;
            match effect.operation {
                V { opcode: 54, a: item, b: code @ 58..=67, c: get } if machine => {
                    // UVM40 encodes the checked result in the load itself.
                    // The following instruction can already stage the next read.
                    let input = get & 0xffff;
                    if channels.len() >= 2 || pc < earliest || pc + 4 > store
                        || super::machine_read_kind(54, code, get) != Some(a.kinds[item])
                        || a.dirty_at[pc].iter().any(|&r| r != input + 1)
                    { return None; }
                    let tag = TRANSFORM_MACHINE | (code - 57) as u8;
                    channels.push(Channel { pc, receiver: input, destination: item, tag });
                    earliest = pc + 3;
                }
                V { opcode: 54, a: item, b: code @ (36 | 38..=46), c: get } if !machine => {
                    if channels.len() >= 2 || pc < earliest || pc + 5 > store || get >> 16 != 2 { return None; }
                    let input = get & 0xffff;
                    let &(checked, tag) = a.read_checks.get(&(pc + 1))?;
                    let element = match (code, a.kinds[item]) {
                        (36, Kind::Primitive(tag)) => tag,
                        (36, Kind::Number) => TRANSFORM_BYTE,
                        (38..=46, Kind::Number) => TRANSFORM_NUMERIC | (code - 38) as u8,
                        _ => return None,
                    };
                    if checked != item || !a.buffer_reads[pc] || a.kinds[item] != super::rep_kind(tag)
                        || !matches!(op(pc + 1), Operation::ProvenUnwrap)
                        || a.dirty_at[pc].iter().any(|&r| r != input + 1)
                    { return None; }
                    channels.push(Channel { pc, receiver: input, destination: item, tag: element });
                    earliest = pc + 4;
                }
                V { opcode: 3 | 38, c: 0, .. } if a.dirty_at[pc].is_empty() => {}
                _ => return None,
            }
        }
        let first = *channels.first()?;
        if channels.len() + 1 > available { return None; }
        let second = channels.get(1).copied();
        channels.push(Channel { pc: store, receiver: output, destination: value, tag: written });

        // A receiver can be copied directly from a local or from a captured
        // cell. A cell read must succeed at its original PC before reuse.
        // No cell writes, calls or resumptions are allowed in this region.
        let copy_pc = |c: &Channel| c.pc - if c.pc == store { 3 } else { 2 };
        let aliases: Vec<_> = effects.iter().copied().filter(|b|
            matches!(b.operation, V { opcode: 3 | 38, .. }) && !channels.iter().any(|c| b.pc == copy_pc(c))
        ).collect();
        if effects.len() != channels.len() * 2 + aliases.len() { return None; }
        let mut owners = Vec::with_capacity(channels.len());
        let mut slots = Vec::with_capacity(3 * channels.len());
        for channel in &channels {
            let Channel { pc, receiver, destination, .. } = *channel;
            let copy = copy_pc(channel);
            let V { opcode: 3 | 38, a: dst, b: source, c: 0 } = op(copy) else { return None };
            if dst != receiver || (ignored == source && !(machine && pc == store)) || !a.dirty_at[copy].is_empty()
                // The unsigned extent comparison also rejects negative i32 indices.
                || !(matches!(a.kinds[receiver + 1], Kind::Primitive(5) | Kind::UInt32)
                    || machine && a.kinds[receiver + 1] == Kind::Primitive(6))
            { return None; }
            let mut owner = (source, None, source, copy);
            for block in &aliases {
                if let V { a: bound, b: root, .. } = block.operation {
                    if bound == source && bound >= f.arity && block.pc < copy {
                        if owner.1.is_some() || owners.iter().any(|&(_, alias, _, _)| alias == Some(block.pc)) {
                            return None;
                        }
                        owner = (source, Some(block.pc), root, copy);
                    }
                }
            }
            owners.push(owner);
            slots.extend([(receiver, copy), (receiver + 1, copy + 1),
                (destination, if pc == store { pc - 1 } else { pc })]);
        }
        if owners.iter().filter(|owner| owner.1.is_some()).count() != aliases.len() { return None; }
        let source = owners[0].0;
        let &(result, staged, output_root, output_copy) = owners.last()?;
        // Register allocation can reuse the dead result of the checked store
        // for a staging move from the stable output on each iteration. Prove
        // both moves and isolation below before allowing this slot to change.
        let recycled = ignored == result;
        if recycled && (owners.iter().any(|owner| owner.2 == ignored)
            || !matches!(op(staged?), V { opcode: 3, .. })
            || !matches!(op(output_copy), V { opcode: 3, .. }))
        { return None; }
        for (index, &(r, pc)) in slots.iter().enumerate() {
            if r < f.arity || r == ignored || owners.iter().any(|&(s, _, _, _)| r == s)
                || slots[..index].iter().any(|&(s, _)| r == s) || !writes(op(pc)).contains(&Some(r))
            { return None; }
        }
        let rebound = binds_result(f, end, ignored, if recycled { output_root } else { result });
        let mut used = [false; 2];
        for block in &f.blocks {
            let pc = block.pc;
            if block.catch.is_some_and(|catch| pc <= end || catch.block <= end) { return None; }
            if let Some(to) = target(block.operation) {
                let exit = (start..first.pc - 2).contains(&pc) && to == end + 1
                    && matches!(block.operation, Operation::Branch { .. });
                if pc != end && !exit && (pc <= end || to <= end) { return None; }
            }
            for r in block.defines() {
                if owners.iter().any(|&(s, alias, root, _)| r == root && (start..=end).contains(&pc)
                    || r == s && alias.is_some() && alias != Some(pc)
                        && !(recycled && r == ignored && (pc < start || pc == store || pc == end + 1 && rebound)))
                    || slots.iter().any(|&(s, def)| r == s && pc != def) { return None; }
            }
            let mut invalid = false;
            f.frame_reads(block.pc, |r| {
                for (i, ch) in channels[..channels.len() - 1].iter().enumerate() {
                    used[i] |= r == ch.destination;
                }
                // The only in-loop observer of the staged output must be
                // the copy into the store's private argument window. A
                // post-loop read requires a dominating rebind at the exit.
                invalid |= r == ignored && pc >= start && (!rebound || pc <= end)
                        && !(recycled && pc == output_copy)
                    || owners.iter().any(|&(s, alias, _, copy)| r == s && alias.is_some() && pc != copy
                        && !(recycled && r == ignored && (pc < start || pc > end && rebound)))
                    || channels.iter().any(|c| (r == c.receiver || r == c.receiver + 1) && pc != c.pc
                        || r == c.destination && if c.pc == store { pc != store }
                            else { !(c.pc + 1..store).contains(&pc) || !a.pure[pc] });
            });
            if invalid { return None; }
        }
        if machine && (!used[0] || second.is_some() && !used[1]) { return None; }

        // A branch-free transform can share a single bounds predicate when
        // every index is a bit-preserving copy of the same loop-head value.
        // Follow definitions backwards to reject changes between snapshots,
        // offset expressions, narrowing conversions and merged indices.
        let origin = |channel: &Channel| {
            let mut slot = channel.receiver + 1;
            for block in f.blocks[start..channel.pc].iter().rev() {
                if !block.changes(slot) { continue; }
                match block.operation {
                    V { opcode: 3, a: dest, b, c: 0 } | V { opcode: 60, a: dest, b, c: 5 }
                        if dest == slot && a.kinds[b] == a.kinds[dest] => slot = b,
                    _ => return None,
                }
            }
            Some(slot)
        };
        let shared_index = origin(&first).is_some_and(|index|
            channels[1..].iter().all(|channel| origin(channel) == Some(index)));
        let group = Transform { first, second, store, output_kind, machine, shared_index };

        // Preserve the smaller independent leases for a proven fresh output.
        // A borrowed window, including a differently sized subview of the
        // input, must be acquired jointly after the first checked write.
        let fresh = || {
            let last = |reg, before| (0..before).rev().find(|&i| writes(op(i)).contains(&Some(reg)));
            let mut alloc = last(result, start)?;
            if let V { opcode: 3, b, .. } = op(alloc) { alloc = last(b, alloc)?; }
            let V { opcode: 54, b: 31, c, .. } = op(alloc) else { return None };
            if c >> 16 != 4 { return None; }
            let mut length = last((c & 0xffff) + 1, alloc)?;
            if let V { opcode: 3, b, .. } = op(length) { length = last(b, length)?; }
            matches!(op(length), V { opcode: 55, b: 35, .. } | V { opcode: 0, .. }).then_some(())
        };

        let independent = !machine && first.tag < TRANSFORM_NUMERIC && written < TRANSFORM_NUMERIC
            && group.second.is_none() && aliases.is_empty() && source < f.arity
            && result >= f.arity && fresh().is_some() && matches!(op(first.pc - 2), V { opcode: 3, .. })
            && matches!(op(store - 3), V { opcode: 3, .. })
            && f.blocks[..start].iter().all(|b| !b.changes(source));
        Some(channels.into_iter().zip(owners).map(|(channel, (_, alias, _, copy))| {
            let Channel { pc, receiver, destination, tag } = channel;
            let mode = match (independent, pc == store) {
                (true, false) => Mode::Packed(tag),
                (true, true) => Mode::ViewStore(10 + usize::from(tag), a.kinds[value]),
                (false, false) => Mode::TransformRead(tag, alias, group),
                (false, true) => Mode::TransformStore(tag, alias, group),
            };
            Read { pc, pair: None, alias: None, length: None, copy: Some(copy), receiver, destination,
                index: receiver + 1, index_type: "i32", bounded: false, mode, }
        }).collect())
    }

    // The loop finder coalesces overlapping backedges. Recognize a single
    // canonical inner loop under a counted outer loop, with no side entry,
    // early exit or re-entry after either pin could have gone stale. Callers
    // still prove owner, spills and effects across the entire outer region.
    // Leave single-loop control proofs to the existing callers.
    fn machine_loop(f: &Function, start: usize, end: usize, access: usize) -> Option<(usize, usize)> {
        use Operation::{Branch, Jump, Poll};
        if !(start..end).contains(&access) { return None; }
        let Some((head, tail)) = f.blocks[access + 1..end].iter().find_map(|b| match b.operation {
            Jump { target } if start < target && target < access => Some((target, b.pc)),
            _ => None,
        }) else { return Some((start, end)); };
        if f.blocks[start].operation != Poll || f.blocks[head].operation != Poll
            || f.blocks[end].operation != (Jump { target: start })
        { return None; }
        let mut outer_exit = false;
        let mut inner_exit = false;
        for block in &f.blocks {
            let pc = block.pc;
            if block.catch.is_some_and(|catch| (start..=end).contains(&pc) || (start..=end).contains(&catch.block)
                || pc > end && catch.block <= end) { return None; }
            let Some(to) = target(block.operation) else { continue; };
            if pc == tail || pc == end { continue; }
            if pc < start || pc > end {
                if (start..=end).contains(&to) || pc > end && to <= end { return None; }
            } else if matches!(block.operation, Branch { .. }) {
                if pc < head && to == end + 1 && !outer_exit {
                    outer_exit = true;
                } else if (head..access).contains(&pc) && to == tail + 1 && !inner_exit {
                    inner_exit = true;
                } else { return None; }
            } else { return None; }
        }
        (outer_exit && inner_exit).then_some((head, tail))
    }

    // One indexed replacement per iteration. No skipped helper may change
    // backing storage. An append misses the length check, follows the normal
    // quota/trap path, then refreshes the pointer after a possible relocation.
    fn machine_store(
        f: &Function, a: &Analysis, start: usize, end: usize, effects: &[&crate::ir::Block],
    ) -> Option<Self> {
        use Operation::{Branch, Jump, Value as V};
        let (store, preceding) = effects.split_last()?;
        let V { opcode: 82, a: receiver, b: index, c: value } = store.operation else { return None };
        let pc = store.pc;
        let (head, tail) = Self::machine_loop(f, start, end, pc)?;
        let tag = match a.kinds[value] {
            Kind::Primitive(k @ 1..=9) if f.bindings.primitive_lists => k,
            Kind::Number => 10,
            _ => return None,
        };
        if !matches!(a.kinds[index], Kind::Primitive(5 | 6))
            || index < f.arity || value < f.arity || index == value
            || a.dirty_at[pc].iter().any(|&r| r != index && r != value)
            || f.releases.iter().any(|row| (start..=end).contains(&(row.pc as usize)))
            || !matches!(f.blocks[end].operation, Jump { target } if target == start)
        { return None; }
        // A captured owner may be staged twice, for .length and the store.
        // Leave the length operation itself checked, even after an append.
        let mut copies = Vec::new();
        let mut owner = None;
        for effect in preceding {
            match effect.operation {
                V { opcode: 3, a, b, c: 0 } if a == receiver && a != b && a >= f.arity => {
                    if *owner.get_or_insert(b) != b || copies.len() == 2 { return None; }
                    copies.push(effect.pc);
                }
                V { opcode: 84, b, c: 0, .. } if b == receiver => {}
                _ => return None,
            }
        }
        let owner = owner.unwrap_or(receiver);
        // The receiver can be a reused staging slot. Other uses outside
        // the window are unrelated if no definition from it escapes.
        let private = !copies.is_empty()
            && !crate::values::NativeUses::all(f)?.needs(end + 1, receiver);
        let mut definitions = [None; 2];
        let mut branch = None;
        for block in &f.blocks {
            let n = block.pc;
            // For nested loops machine_loop proved all outer edges.
            if block.catch.is_some_and(|catch| (start..=end).contains(&n) || (start..=end).contains(&catch.block)
                || n > end && catch.block <= end) { return None; }
            if n != tail && (head == start || (head..tail).contains(&n)) {
                if let Some(loc) = target(block.operation) {
                    if (head..tail).contains(&n) {
                        if !matches!(block.operation, Branch { .. }) || loc != tail + 1 || n >= pc
                            || branch.replace(n).is_some() { return None; }
                    } else if (start..=end).contains(&loc) || n > end && loc <= end {
                        return None;
                    }
                }
            }
            for r in block.defines() {
                if (start..=end).contains(&n) && (r == owner || r == receiver && !copies.contains(&n)) {
                    return None;
                }
                if r == index || r == value {
                    if !(head..pc).contains(&n) || !a.pure[n] ||
                        definitions[usize::from(r == value)].replace(n).is_some() { return None; }
                }
            }
            let mut valid = true;
            if n != pc {
                f.frame_reads(block.pc, |r| {
                    if r == index || r == value || r == receiver && !copies.is_empty()
                        && (!private || (start..=end).contains(&n))
                        && !matches!(block.operation, V { opcode: 84, c: 0, .. }) { valid = false; }
                });
            }
            if !valid { return None; }
        }
        let branch = branch?;
        if definitions.iter().any(|d| d.is_none_or(|n| n <= branch))
            || head != start && copies.iter().any(|&n| n < head)
        { return None; }
        Some(Self {
            pc, pair: None, mode: Mode::ListStore(tag, 0), receiver, destination: value,
            index, index_type: "i32", bounded: false, length: None,
            alias: copies.get(1).copied(), copy: copies.first().copied(),
        })
    }

    // The compiler emits the same private, ascending counter for dense
    // machine for-of, map and reduce. The first successful checked access
    // must confirm the real storage and lane. No effect can change length,
    // backing or ownership while the generated pointers are live.
    fn machine_dense(
        p: &Program, f: &Function, a: &Analysis, start: usize, end: usize,
        effects: &[&crate::ir::Block], available: usize,
    ) -> Option<Vec<Self>> {
        use Operation::{Branch, Jump, Poll, ProvenUnwrap, Value as V};
        if end - start > 48 { return None; }
        // for-of can stage its owner once per pass before the hidden
        // counter and step. Execute that copy normally on every pass.
        let (stage, effects) = match effects {
            [copy, rest @ ..] if matches!(copy.operation, V { opcode: 3, c: 0, .. }) =>
                (Some(copy.pc), rest),
            _ => (None, effects),
        };
        let (length_pc, read, store) = match effects {
            [read] => (None, read.pc, None),
            [len, read] if matches!(len.operation, V { opcode: 84, c: 0, .. }) =>
                (Some(len.pc), read.pc, None),
            [read, store] if available >= 2 => (None, read.pc, Some(store.pc)),
            _ => return None,
        };
        let op = |i: usize| f.blocks.get(i).map(|b| b.operation);
        let V { opcode: 81, a: item, b: source, c: index } = op(read)? else { return None };
        let (outer, exit) = (start, end);
        let (start, end) = Self::machine_loop(f, outer, exit, read)?;
        if start < 2 || outer != start && (length_pc.is_none() || store.is_some()) { return None; }
        let owner = match stage {
            Some(pc) => match op(pc)? {
                V { opcode: 3, a: slot, b, c: 0 }
                    if slot == source && slot != b && slot >= f.arity && pc + 3 == start => Some(b),
                _ => return None,
            },
            None => None,
        };
        let V { opcode: 0, a: counter, b: zero, .. } = op(start - 2)? else { return None };
        let V { opcode: 0, a: step, b: one, .. } = op(start - 1)? else { return None };
        let check = start + 1 + usize::from(length_pc.is_some());
        let V { opcode: 60, a: flag, b: lhs, c } = op(check)? else { return None };
        let (6, 13, limit) = crate::primitive::decode(c) else { return None };
        let at = if let Some(len) = length_pc {
            if len != start + 1 || op(len)? != (V { opcode: 84, a: limit, b: source, c: 0 })
                || a.dirty_at[len].iter().any(|&r| r != index) { return None; }
            read + 2
        } else { end - 1 };
        let V { opcode: 60, a: dest, b: prev, c } = op(at)? else { return None };
        let &(checked, rep) = a.read_checks.get(&(read + 1))?;
        if counter != index || lhs != index || checked != item || read != check + 2 || read + 2 >= end
            || [step, source, limit, item, flag].contains(&index)
            || p.constants.get(zero) != Some(&uvm_runtime::aot::Constant::Primitive { kind: 6, bits: 0 })
            || p.constants.get(one) != Some(&uvm_runtime::aot::Constant::Primitive { kind: 6, bits: 1 })
            || op(start)? != Poll || op(check + 1)? != (Branch { register: flag, when_false: end + 1 })
            || op(read + 1)? != ProvenUnwrap || op(end)? != (Jump { target: start })
            || dest != index || prev != index || crate::primitive::decode(c) != (6, 1, step)
            || !a.buffer_reads[read] || super::rep_kind(rep) != a.kinds[item]
            || a.kinds[index] != Kind::Primitive(6) || a.kinds[limit] != Kind::Primitive(6)
            || a.dirty_at[read].iter().any(|&r| r != index)
            || index < f.arity || item < f.arity
            || f.releases.iter().any(|row| (outer.min(start - 2)..=exit).contains(&(row.pc as usize)))
        { return None; }
        let tag = |r: usize| match a.kinds[r] {
            Kind::Primitive(k @ 1..=9) if f.bindings.primitive_lists => Some(k),
            Kind::Number => Some(10),
            _ => None,
        };
        let input = tag(item)?;
        let bounded = length_pc.is_some() || machine_snapshot(f, start, end, source, limit, true).is_some();
        let access = |pc, receiver, destination, mode, pair| Self {
            pc, receiver, destination, mode, pair, index, index_type: "i32",
            alias: None, length: length_pc, copy: None, bounded,
        };
        let mut value = None;
        let mut result = None;
        let mut pair = None;
        let mut output = None;
        if let Some(pc) = store {
            let V { opcode: 82, a: dst, b: pos, c: word } = op(pc)? else { return None };
            if pc != end - 2 || pos != index || dst == source || word < f.arity || word == index
                || !writes(op(pc - 1)?).contains(&Some(word))
                || a.dirty_at[pc].iter().any(|&r| r != word) { return None; }
            // Pair only equally sized, disjoint backing arrays, checked
            // together after the first write. A miss keeps both checked.
            value = Some(word);
            result = Some(dst);
            pair = Some((pc, dst));
            output = Some(access(pc, dst, word, Mode::ListStore(tag(word)?, input), Some((read, source))));
        }
        for block in &f.blocks {
            let pc = block.pc;
            if outer == start && pc != end && block.enters(|t|
                (start - 1..=end).contains(&t) || pc > end && t <= end) { return None; }
            for r in block.defines() {
                // The cached length and pinned backing survive outer
                // iterations. Only the same stable owner may be reloaded.
                if (outer..=exit).contains(&pc) && (Some(r) == owner
                    || r == source && Some(pc) != stage || r == limit && Some(pc) != length_pc)
                    || (start - 2..=end).contains(&pc) && (r == source || result == Some(r)
                    || r == step && pc != start - 1 || r == limit && length_pc != Some(pc))
                    || r == item && pc != read || value == Some(r) && store != Some(pc + 1)
                    || r == index && pc != start - 2 && pc != at { return None; }
            }
            let mut valid = true;
            f.frame_reads(block.pc, |r| {
                if (r == item || r == index || value == Some(r)) && pc != read && Some(pc) != store
                    && (!(start..=end).contains(&pc) || !a.pure[pc]) { valid = false; }
            });
            if !valid { return None; }
        }
        let mut accesses = vec![access(read, source, item, Mode::MachineList(input), pair)];
        accesses.extend(output);
        Some(accesses)
    }

    // A reduce over a closed number list has one checked access. The seed
    // precedes the snapshot. No jump may re-enter with a different owner,
    // and neither the update nor the callback can resize or release it.
    fn reduce(f: &Function, analysis: &Analysis, start: usize, end: usize, pc: usize) -> Option<Self> {
        use Operation::Value as V;
        if start < 3 || pc != start + 3 || end < pc + 5 || end - start > 32 {
            return None;
        }
        let op = |pos: usize| f.blocks[pos].operation;
        let V { opcode: 84, a: length, b: receiver, c: 0 } = op(start - 3) else { return None };
        let V { opcode: 81, a: item, b: owner, c: index } = op(pc) else { return None };
        let V { opcode: 10, a: flag, b: lhs, c: rhs } = op(start + 1) else { return None };
        if owner != receiver || lhs != index || rhs != length
            || !matches!(op(start - 2), V { opcode: 0, a, .. } if a == index)
            || !matches!(op(start - 1), V { opcode: 0, .. })
            || !matches!(op(start), Operation::Poll)
            || !matches!(op(start + 2), Operation::Branch { register, when_false } if register == flag && when_false == end + 1)
            || !matches!(op(pc + 1), Operation::ProvenUnwrap)
            || !dense_callback(&f.blocks[pc + 2..end - 1], analysis)
            || !matches!(op(end - 1), V { opcode: 4, a, b, .. } if a == index && b == index)
            || !matches!(op(end), Operation::Jump { target } if target == start)
            || index < f.arity || item < f.arity
            || analysis.kinds[index] != Kind::UInt32
            || analysis.kinds[length] != Kind::UInt32
            || analysis.kinds[item] != Kind::Number
            || !analysis.buffer_reads[pc]
            || analysis.read_checks.get(&(pc + 1)) != Some(&(item, 1))
            || analysis.dirty_at[pc].iter().any(|&r| r != index)
        {
            return None;
        }
        for block in &f.blocks {
            let i = block.pc;
            if i != end && block.enters(|t| (start - 2..=end).contains(&t) || i > end && t <= end) {
                return None;
            }
            for r in block.defines() {
                if (start - 2..=end).contains(&i) && (r == receiver || r == length)
                    || r == item && i != pc
                    || r == index && i != start - 2 && i != end - 1
                {
                    return None;
                }
            }
            let mut valid = true;
            f.frame_reads(block.pc, |r| {
                if (r == item || r == index) && i != pc && (!(start..=end).contains(&i) || !analysis.pure[i]) {
                    valid = false;
                }
            });
            if !valid { return None; }
        }
        Some(Self {
            pc, pair: None, alias: None, length: None, copy: None, receiver,
            destination: item, index, index_type: "i32", bounded: true, mode: Mode::Number,
        })
    }

    // An exact length snapshot followed by NUMBER_LIST(length) guarantees
    // distinct owners and a pre-sized destination. The checked read and
    // write are the only effects. There must be no other route into either
    // the preheader or the region, including from a surrounding loop.
    fn map_pair(
        f: &Function,
        analysis: &Analysis,
        start: usize,
        end: usize,
        read: usize,
        store: usize,
    ) -> Option<[Self; 2]> {
        use Operation::Value as V;
        if start < 4
            || read != start + 3
            || store != end - 2
            || store < read + 3
            || end - start > 32
            || f.releases.iter().any(|row| (start - 4..=end).contains(&(row.pc as usize)))
        {
            return None;
        }
        let op = |pc: usize| f.blocks[pc].operation;
        let V {
            opcode: 84,
            a: length,
            b: source,
            c: 0,
        } = op(start - 4)
        else {
            return None;
        };
        let V {
            opcode: 55,
            a: result,
            b: 212,
            c: args,
        } = op(start - 3)
        else {
            return None;
        };
        let V {
            opcode: 81,
            a: item,
            b: owner,
            c: index,
        } = op(read)
        else {
            return None;
        };
        let V {
            opcode: 82,
            a: dest,
            b: pos,
            c: value,
        } = op(store)
        else {
            return None;
        };
        let V {
            opcode: 10,
            a: more,
            b: lhs,
            c: rhs,
        } = op(start + 1)
        else {
            return None;
        };
        if source == result
            || source == length
            || result == length
            || args != ((1 << 16) | length)
            || owner != source
            || dest != result
            || pos != index
            || lhs != index
            || rhs != length
            || !matches!(op(start - 2), V { opcode: 0, a, .. } if a == index)
            || !matches!(op(start - 1), V { opcode: 0, .. })
            || !matches!(op(start), Operation::Poll)
            || !matches!(op(start + 2), Operation::Branch { register, when_false } if register == more && when_false == end + 1)
            || !matches!(op(read + 1), Operation::ProvenUnwrap)
            || !dense_callback(&f.blocks[read + 2..store], analysis)
            || !writes(op(store - 1)).contains(&Some(value))
            || !matches!(op(end - 1), V { opcode: 4, a, b, .. } if a == index && b == index)
            || !matches!(op(end), Operation::Jump { target } if target == start)
            || [index, item, value].iter().any(|&r| r < f.arity)
            || analysis.kinds[index] != Kind::UInt32
            || analysis.kinds[length] != Kind::UInt32
            || analysis.kinds[item] != Kind::Number
            || !analysis.kinds[value].numeric()
            || !analysis.buffer_reads[read]
            || analysis.read_checks.get(&(read + 1)) != Some(&(item, 1))
            || analysis.dirty_at[read].as_slice() != [index]
            || analysis.dirty_at[store].as_slice() != [value]
        {
            return None;
        }
        for block in &f.blocks {
            let pc = block.pc;
            if pc != end
                && block.enters(|t| (start - 3..=end).contains(&t) || pc > end && t <= end)
            {
                return None;
            }
            for reg in block.defines() {
                if (start - 2..=end).contains(&pc) && [source, result, length].contains(&reg)
                    || reg == item && pc != read
                    || reg == value && pc != store - 1
                    || reg == index && pc != start - 2 && pc != end - 1
                {
                    return None;
                }
            }
            // A fast iteration leaves the managed copies stale. No later
            // operation may consume them, including a later checked call.
            let mut valid = true;
            f.frame_reads(block.pc, |r| {
                if [index, item, value].contains(&r)
                    && pc != read
                    && pc != store
                    && (!(start..=end).contains(&pc) || !analysis.pure[pc])
                {
                    valid = false;
                }
            });
            if !valid {
                return None;
            }
        }
        let access = |pc, receiver, destination, mode, pair| Self {
            pc,
            pair: Some(pair), alias: None,
            // The same unsigned index passed the snapshot comparison. No
            // owner, length or index can change before the matching store.
            bounded: true,
            length: None,
            copy: None,
            receiver,
            destination,
            index,
            index_type: "i32",
            mode,
        };
        Some([
            access(read, source, item, Mode::Number, (store, result)),
            access(
                store,
                result,
                value,
                Mode::Store(analysis.kinds[value]),
                (read, source),
            ),
        ])
    }

    fn list(
        f: &Function,
        analysis: &Analysis,
        start: usize,
        end: usize,
        first: usize,
        pc: usize,
        alias: Option<usize>,
    ) -> Option<Self> {
        use Operation::Value as V;
        let (mode, receiver, index, destination) = match f.blocks[pc].operation {
            V {
                opcode: 81,
                a,
                b,
                c,
            } if analysis.read_checks.get(&(pc + 1)) == Some(&(a, 1))
                && analysis.buffer_reads[pc] =>
            {
                (Mode::Number, b, c, a)
            }
            V {
                opcode: 82,
                a,
                b,
                c,
            } => (Mode::Store(Kind::Number), a, b, c),
            _ => return None,
        };
        let store = matches!(mode, Mode::Store(_));
        if analysis.kinds[index] != Kind::UInt32
            || analysis.kinds[destination] != Kind::Number
            || index < f.arity
            || destination < f.arity
        {
            return None;
        }
        let (copy, length, owner) = match f.blocks[first].operation {
            V {
                opcode: 3, a, b, ..
            } if a == receiver
                && a >= f.arity
                && pc == first + 2 + usize::from(store) =>
            {
                if !analysis.dirty_at[first].is_empty() {
                    return None;
                }
                if !matches!(f.blocks[first + 1].operation, V { opcode: 3, a, .. } if a == index) {
                    return None;
                }
                if store
                    && !matches!(f.blocks[pc - 1].operation,
                    V { opcode: 3 | 0, a, .. } if a == destination)
                {
                    return None;
                }
                (Some(first), None, b)
            }
            V {
                opcode: 84,
                a,
                b,
                c: 0,
            } if b == receiver
                && pc == first + 3
                && mode == Mode::Number
                && analysis.kinds[a] == Kind::UInt32 =>
            {
                let V {
                    opcode: 10,
                    a: flag,
                    b: lhs,
                    c: rhs,
                } = f.blocks[first + 1].operation
                else {
                    return None;
                };
                if lhs != index
                    || rhs != a
                    || !matches!(f.blocks[first + 2].operation,
                    Operation::Branch { register, when_false } if register == flag && when_false > pc)
                    || analysis.dirty_at[first].iter().any(|&r| r != index)
                    // Subsequent headers reuse the original length. An
                    // overwritten bound no longer proves a safe load.
                    || f.blocks[start..=end].iter().any(|b| {
                        b.pc != first && b.changes(a)
                    })
                {
                    return None;
                }
                let owner = if let Some(copy) = alias {
                    let V {
                        opcode: 3,
                        a: assigned,
                        b: source,
                        ..
                    } = f.blocks[copy].operation
                    else {
                        return None;
                    };
                    let head = first
                        - usize::from(matches!(f.blocks[first - 1].operation, Operation::Poll));
                    if assigned != b
                        || !analysis.dirty_at[copy].is_empty()
                        || head != copy + 3
                        || f.blocks.iter().any(|block| {
                            block.enters(|t| {
                                copy < t
                                    && t <= first
                                    && !(t == head && block.pc > pc && block.pc <= end)
                            })
                        })
                    {
                        return None;
                    }
                    source
                } else {
                    b
                };
                (alias, Some(first), owner)
            }
            _ => return None,
        };
        let dirty = &analysis.dirty_at[pc];
        if !(dirty.contains(&index)
            || length.is_some() && analysis.dirty_at[first].contains(&index))
            || (store && !dirty.contains(&destination))
            || dirty
                .iter()
                .any(|&r| r != index && (!store || r != destination))
        {
            return None;
        }
        for b in &f.blocks {
            if b.enters(|t| first < t && t <= pc) {
                return None;
            }
            for reg in b.defines() {
                if (start..=end).contains(&b.pc) {
                    if reg == owner || reg == receiver && copy != Some(b.pc) {
                        return None;
                    }
                    if length.is_some()
                        && reg == index
                        && b.pc != pc + 2
                        && !matches!(b.operation, V { opcode: 0, .. })
                    {
                        return None;
                    }
                }
                if reg == index && length.is_none() && b.pc != first + 1 {
                    return None;
                }
                if reg == destination && b.pc != pc - usize::from(store) {
                    return None;
                }
            }
            // Keep consumers inside this call-free region. A nominally pure
            // kernel call outside it may still need its managed arguments
            // on the call-depth failure path.
            let mut valid = true;
            f.frame_reads(b.pc, |r| {
                if (r == index || r == destination)
                    && b.pc != pc
                    && (!analysis.pure[b.pc] || !(start..=end).contains(&b.pc))
                {
                    valid = false;
                }
            });
            if !valid {
                return None;
            }
        }
        Some(Self {
            pc,
            pair: None, alias: None,
            bounded: length.is_some(),
            length,
            copy,
            receiver,
            destination,
            index,
            index_type: "i32",
            mode,
        })
    }

    /// A counted assignment whose result slot is never observed. A packed
    /// conversion can introduce a second temporary for the receiver and
    /// index. Both copies must remain private, with one invariant owner.
    fn indexed_store(
        f: &Function, a: &Analysis, start: usize, end: usize, pc: usize,
    ) -> Option<Self> {
        use Operation::Value as V;
        let op = |i: usize| f.blocks.get(i).map(|b| b.operation);
        let V { opcode: 54, a: ignored, b: code @ (37 | 47..=55 | 57), c } = op(pc)? else { return None };
        let first = start + usize::from(matches!(op(start)?, Operation::Poll));
        if c >> 16 != 3 || pc < first + 8 || pc >= end
            || f.releases.iter().any(|row| (start..=end).contains(&(row.pc as usize)))
        { return None; }
        let base = c & 0xffff;
        let index = base + 1;
        let value = base + 2;
        let kind = a.kinds[value];
        let machine = f.bindings.machine_numbers;
        let (index_kind, mode) = if machine {
            // As in packed transforms, the compiler already converted the
            // value. A checked setter must still validate and pin the view.
            let tag = Transform::machine_output(code, kind)?;
            (Kind::Primitive(6), Mode::MachineStore(tag, kind))
        } else {
            let view = match (code, kind) {
                (37, Kind::Primitive(tag)) => 10 + usize::from(tag),
                (47..=55 | 57, Kind::Number | Kind::UInt32) => code - 47,
                _ => return None,
            };
            (Kind::UInt32, Mode::ViewStore(view, kind))
        };
        let V { opcode: 3, a: temp, b: src, c: 0 } = op(pc - 3)? else { return None };
        let V { opcode: 3, a: pos, b: from, c: 0 } = op(pc - 2)? else { return None };
        if temp != base || pos != index || !matches!(op(pc - 1)?, V { a: dest, .. } if dest == value)
            || !a.pure[pc - 1] || !a.pure[pc - 2]
            || a.kinds[index] != index_kind
            || a.dirty_at[pc].iter().any(|&r| r != index && r != value)
        { return None; }
        let V { opcode: 3, a: lhs, b: counter, c: 0 } = op(first)? else { return None };
        let V { opcode: 3, a: length_copy, b: owner, c: 0 } = op(first+1)? else { return None };
        let V { opcode: 54, a: length, b: 3, c: args } = op(first+2)? else { return None };
        let (flag, left, right) = match op(first+3)? {
            V { opcode: 60, a, b, c } if machine => {
                let (6, 13, rhs) = crate::primitive::decode(c) else { return None };
                (a, b, rhs)
            }
            V { opcode: 10, a, b, c } if !machine => (a, b, c),
            _ => return None,
        };
        let Operation::Branch { register, when_false } = op(first+4)? else { return None };
        if args != (1 << 16) | length_copy || a.kinds[length] != index_kind
            || lhs != left || right != length || flag != register || when_false <= end
            || a.kinds[counter] != index_kind || a.kinds[lhs] != index_kind
            || !matches!(op(end)?, Operation::Jump { target } if target == start)
            || !a.dirty_at[first+1].is_empty() || !a.dirty_at[first+2].is_empty()
            || !a.dirty_at[pc-3].is_empty()
        { return None; }
        let alias = if src == owner && from == counter {
            None
        } else {
            let V { opcode: 3, a: dst, b: source, c: 0 } = op(first+5)? else { return None };
            let V { opcode: 3, a: initial, b: idx, c: 0 } = op(first+6)? else { return None };
            if pc < first+10 || dst != src || source != owner || initial != from || idx != counter
                || !a.dirty_at[first+5].is_empty()
            { return None; }
            Some(first+5)
        };
        let mut temps = vec![(length_copy, first+1), (length, first+2),
            (base, pc-3), (index, pc-2), (value, pc-1), (ignored, pc)];
        if let Some(copy) = alias { temps.extend([(src, copy), (from, copy+1)]); }
        for (i, &(r, _)) in temps.iter().enumerate() {
            if r < f.arity || r == owner || r == counter || temps[..i].iter().any(|&(s, _)| r == s) { return None; }
        }
        for block in &f.blocks {
            let at = block.pc;
            let inside = (start..=end).contains(&at);
            // A second entry or a jump back after the owner was replaced
            // would make the saved pointer and length stale.
            if block.enters(|to| {
                start < to && to <= end || at > end && to <= end
                    || inside && at != first+4 && at != end
            })
                || inside && !a.pure[at] && at != first+1 && at != first+2 && at != pc-3
                    && at != pc && Some(at) != alias
            { return None; }
            for r in block.defines() {
                if inside && (r == owner || r == counter && at <= pc)
                    || temps.iter().any(|&(s, def)| r == s && at != def)
                { return None; }
            }
            let mut invalid = false;
            f.frame_reads(block.pc, |r| {
                invalid |= r == ignored
                    || r == length_copy && at != first+2 || r == length && at != first+3
                    || (base..=value).contains(&r) && at != pc
                    || alias.is_some() && (r == src && at != pc-3 || r == from && at != pc-2);
            });
            if invalid { return None; }
        }
        Some(Self {
            pc, pair: None, alias, length: Some(first+2),
            copy: Some(pc-3), receiver: base, destination: value, index, index_type: "i32",
            // A signed counter may start below zero or wrap. Keep the
            // unsigned bound on machine stores even after a successful pin.
            bounded: !machine, mode,
        })
    }

    fn emit_machine_store(out: &mut String, pc: usize, src: usize, tag: u8, kind: Kind) {
        let ty = kind.llvm();
        writeln!(out, "  %write_in_{pc} = load {ty}, ptr %r{src}").unwrap();
        let (width, value) = if tag != (TRANSFORM_NUMERIC | 2) || kind == Kind::Primitive(1) {
            (ty, format!("%write_in_{pc}"))
        } else if matches!(kind, Kind::Number | Kind::Primitive(9)) {
            // Bound the conversion first, including NaN -> 0. Integers in
            // [0, 255] and their half-way points are exact even in f32.
            // Match round_ties_even without f64 promotion or an out-of-range
            // fptoui, which would produce poison even for a finite input.
            writeln!(out, "  %positive_{pc} = fcmp ogt {ty} %write_in_{pc}, 0.000000e+00
  %low_{pc} = select i1 %positive_{pc}, {ty} %write_in_{pc}, {ty} 0.000000e+00
  %below_{pc} = fcmp olt {ty} %low_{pc}, 2.550000e+02
  %bounded_{pc} = select i1 %below_{pc}, {ty} %low_{pc}, {ty} 2.550000e+02
  %whole_{pc} = fptoui {ty} %bounded_{pc} to i32
  %base_{pc} = uitofp i32 %whole_{pc} to {ty}
  %middle_{pc} = fadd {ty} %base_{pc}, 5.000000e-01
  %above_{pc} = fcmp ogt {ty} %bounded_{pc}, %middle_{pc}
  %halfway_{pc} = fcmp oeq {ty} %bounded_{pc}, %middle_{pc}
  %odd_{pc} = trunc i32 %whole_{pc} to i1
  %tie_up_{pc} = and i1 %halfway_{pc}, %odd_{pc}
  %increment_{pc} = or i1 %above_{pc}, %tie_up_{pc}
  %step_{pc} = zext i1 %increment_{pc} to i32
  %rounded_{pc} = add i32 %whole_{pc}, %step_{pc}
  %byte_out_{pc} = trunc i32 %rounded_{pc} to i8").unwrap();
            ("i8", format!("%byte_out_{pc}"))
        } else {
            let Kind::Primitive(k) = kind else { unreachable!() };
            let positive = if crate::primitive::signed(k) {
                writeln!(out, "  %negative_{pc} = icmp slt {ty} %write_in_{pc}, 0
  %low_{pc} = select i1 %negative_{pc}, {ty} 0, {ty} %write_in_{pc}").unwrap();
                format!("%low_{pc}")
            } else { format!("%write_in_{pc}") };
            if ty == "i8" {
                ("i8", positive)
            } else {
                writeln!(out, "  %above_{pc} = icmp ugt {ty} {positive}, 255
  %bounded_{pc} = select i1 %above_{pc}, {ty} 255, {ty} {positive}
  %byte_out_{pc} = trunc {ty} %bounded_{pc} to i8").unwrap();
                ("i8", format!("%byte_out_{pc}"))
            }
        };
        writeln!(out, "  %write_ptr_{pc} = getelementptr {width}, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  store {width} {value}, ptr %write_ptr_{pc}, align 1, !noalias !2").unwrap();
    }

    fn emit_view_store(out: &mut String, pc: usize, src: usize, view: usize, kind: Kind) {
        let ty = kind.llvm();
        writeln!(out, "  %write_in_{pc} = load {ty}, ptr %r{src}").unwrap();
        let input = format!("%write_in_{pc}");
        let (width, value) = match view {
            11..=20 => (ty, input),
            7 | 8 => {
                let width = if view == 7 { "float" } else { "double" };
                if kind == Kind::UInt32 {
                    writeln!(out, "  %as_fp_{pc} = uitofp i32 {input} to {width}").unwrap();
                    (width, format!("%as_fp_{pc}"))
                } else if view == 7 {
                    writeln!(out, "  %as_fp_{pc} = fptrunc double {input} to float").unwrap();
                    (width, format!("%as_fp_{pc}"))
                } else { (width, input) }
            }
            _ => {
                // A float-to-integer LLVM conversion outside its representable
                // interval is poison. Keep wrapping and clamped edge cases in
                // the original checked operation, including NaN and ties.
                let mut integer = if kind == Kind::Number {
                    writeln!(out, "  %nonneg_{pc} = fcmp oge double {input}, 0.000000e+00
  %fits_{pc} = fcmp olt double {input}, 0x41F0000000000000
  %ordinary_{pc} = and i1 %nonneg_{pc}, %fits_{pc}
  br i1 %ordinary_{pc}, label %convert_{pc}, label %byte_checked_{pc}
convert_{pc}:
  %trunc_{pc} = fptoui double {input} to i32").unwrap();
                    if view == 2 {
                        writeln!(out, "  %back_{pc} = uitofp i32 %trunc_{pc} to double
  %whole_{pc} = fcmp oeq double %back_{pc}, {input}
  br i1 %whole_{pc}, label %clamp_{pc}, label %byte_checked_{pc}
clamp_{pc}:").unwrap();
                    }
                    format!("%trunc_{pc}")
                } else { input };
                if view == 2 {
                    writeln!(out, "  %clamped_{pc} = icmp ugt i32 {integer}, 255
  %limited_{pc} = select i1 %clamped_{pc}, i32 255, i32 {integer}").unwrap();
                    integer = format!("%limited_{pc}");
                }
                let width = match view { 0..=2 | 10 => "i8", 3 | 4 => "i16", _ => "i32" };
                if width != "i32" {
                    writeln!(out, "  %short_{pc} = trunc i32 {integer} to {width}").unwrap();
                    integer = format!("%short_{pc}");
                }
                (width, integer)
            }
        };
        writeln!(out, "  %write_ptr_{pc} = getelementptr {width}, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  store {width} {value}, ptr %write_ptr_{pc}, align 1, !noalias !2").unwrap();
    }

    pub(super) fn writes_view(self) -> bool {
        matches!(self.mode, Mode::ViewStore(..) | Mode::MachineStore(..) | Mode::TransformStore(..))
    }

    pub(super) fn store(self) -> bool {
        matches!(self.mode, Mode::Store(_) | Mode::ListStore(..))
    }

    /// The access whose test also covers this one.
    fn gate(self) -> usize {
        match (self.mode, self.pair) {
            // map_pair acquired equally sized, distinct windows together.
            // Its read dominates this store even on the checked path.
            (Mode::Store(_) | Mode::ListStore(..), Some((read, _))) => read,
            (Mode::TransformRead(_, _, group) | Mode::TransformStore(_, _, group), _)
                if group.shared_index => group.first.pc,
            _ => self.pc,
        }
    }

    fn load_index(self, out: &mut String) {
        let Self { pc, index, index_type, .. } = self;
        if index_type == "i32" {
            writeln!(out, "  %byte_index_{pc} = load i32, ptr %r{index}").unwrap();
        } else {
            writeln!(out, "  %byte_small_{pc} = load {index_type}, ptr %r{index}\n  %byte_index_{pc} = zext {index_type} %byte_small_{pc} to i32").unwrap();
        }
    }

    /// Test this access, or the one that covers it, against its window.
    fn test(self, out: &mut String) {
        let pc = self.pc;
        let gate = self.gate();
        if gate == pc {
            writeln!(out, "  %byte_limit_{pc} = load i32, ptr %byte_len_{pc}").unwrap();
            if self.bounded {
                writeln!(out, "  %byte_inside_{pc} = icmp ne i32 %byte_limit_{pc}, 0").unwrap();
            } else {
                writeln!(out, "  %byte_inside_{pc} = icmp ult i32 %byte_index_{pc}, %byte_limit_{pc}").unwrap();
            }
        }
        writeln!(out, "  br i1 %byte_inside_{gate}, label %byte_load_{pc}, label %byte_checked_{pc}{LIKELY}
byte_load_{pc}:").unwrap();
    }

    pub(super) fn emit(self, out: &mut String) {
        let pc = self.pc;
        self.load_index(out);
        self.test(out);
        writeln!(out, "  ; silicts-pc {pc}").unwrap();
        self.hit(out, pc);
        writeln!(out, "  %byte_charge_{pc} = load i32, ptr %pending
  %byte_count_{pc} = add i32 %byte_charge_{pc}, 1
  store i32 %byte_count_{pc}, ptr %pending
  br label %pc_{}
byte_checked_{pc}:", pc + 1).unwrap();
        // A checked operation on any channel invalidates the entire group.
        // Never attach noalias metadata to these ordered loads or stores.
        if let Mode::TransformRead(_, _, group) | Mode::TransformStore(_, _, group) = self.mode {
            for site in group.sites() {
                writeln!(out, "  store i32 0, ptr %byte_len_{site}").unwrap();
            }
        }
    }

    /// Acquisition checked the actual view tags as one group. Reuse
    /// the existing unaligned loads and checked numeric conversions,
    /// keeping the original transform mode for joint invalidation.
    fn access(self) -> Mode {
        match self.mode {
            Mode::MachineList(10) => Mode::Number,
            Mode::TransformRead(TRANSFORM_BYTE, ..) => Mode::Byte,
            Mode::TransformRead(tag, ..) if tag & TRANSFORM_NUMERIC != 0 =>
                Mode::Numeric(usize::from(tag & !TRANSFORM_NUMERIC)),
            Mode::TransformStore(tag, _, group) if !group.machine && tag & TRANSFORM_NUMERIC != 0 =>
                Mode::ViewStore(usize::from(tag & !TRANSFORM_NUMERIC), group.output_kind),
            other => other,
        }
    }

    /// Bytes of one element that `hit` addresses without an alignment
    /// promise, and whether the index counts elements.
    fn unaligned(self) -> Option<(u32, bool)> {
        let of = |kind: Kind| match kind {
            Kind::Primitive(tag) => crate::primitive::width(tag) / 8,
            Kind::Number => 8,
            _ => 1,
        };
        let numeric = |view: usize| [1, 1, 1, 2, 2, 4, 4, 4, 8][view];
        let (width, scaled) = match self.access() {
            Mode::MachineOffset(tag, _) => (of(Kind::Primitive(tag)), false),
            Mode::Numeric(view) => (numeric(view), true),
            Mode::ViewStore(view @ 0..=8, _) => (numeric(view), true),
            Mode::ViewStore(view, kind) if view > 10 => (of(kind), true),
            Mode::TransformRead(tag, _, group) if group.machine =>
                (of(Kind::Primitive(tag & !TRANSFORM_MACHINE)), true),
            Mode::MachineStore(tag, kind) | Mode::TransformStore(tag, _, Transform { machine: true, output_kind: kind, .. })
                if tag != (TRANSFORM_NUMERIC | 2) => (of(kind), true),
            Mode::MachineView(tag, _) | Mode::Packed(tag) | Mode::TransformRead(tag, ..) => (of(Kind::Primitive(tag)), true),
            _ => return None,
        };
        // No target needs more than four bytes for its widest access.
        (width > 1).then_some((width.min(4), scaled))
    }

    /// The access itself, at `%byte_index_{pc}` inside the window whose
    /// base has this name.
    fn hit(self, out: &mut String, base: usize) {
        let Self { pc, index, destination, .. } = self;
        writeln!(out, "  %byte_ptr_{pc} = load ptr, ptr %byte_base_{base}").unwrap();
        // Cell<f64> is naturally aligned. Some 32-bit ABIs require only
        // four-byte alignment, even though the slot width is eight bytes.
        match self.access() {
            Mode::Byte => writeln!(
                out,
                "  %byte_addr_{pc} = getelementptr i8, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %byte_{pc} = load i8, ptr %byte_addr_{pc}, align 1, !noalias !2
  %byte_number_{pc} = uitofp i8 %byte_{pc} to double
  store double %byte_number_{pc}, ptr %r{destination}"
            )
            .unwrap(),
            Mode::ViewStore(view, kind) => Self::emit_view_store(out, pc, destination, view, kind),
            Mode::MachineStore(tag, kind) => Self::emit_machine_store(out, pc, destination, tag, kind),
            Mode::Numeric(view) => {
                let (ty, convert) = match view {
                    0 => ("i8", "sitofp"),
                    1 | 2 => ("i8", "uitofp"),
                    3 => ("i16", "sitofp"),
                    4 => ("i16", "uitofp"),
                    5 => ("i32", "sitofp"),
                    6 => ("i32", "uitofp"),
                    7 => ("float", "fpext"),
                    8 => ("double", ""),
                    _ => unreachable!(),
                };
                writeln!(out, "  %view_ptr_{pc} = getelementptr {ty}, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %view_raw_{pc} = load {ty}, ptr %view_ptr_{pc}, align 1, !noalias !2").unwrap();
                if ty == "double" {
                    writeln!(out, "  store double %view_raw_{pc}, ptr %r{destination}").unwrap();
                } else {
                    writeln!(out, "  %view_num_{pc} = {convert} {ty} %view_raw_{pc} to double
  store double %view_num_{pc}, ptr %r{destination}").unwrap();
                }
            }
            Mode::TransformRead(tag, _, group) if group.machine => {
                let ty = crate::primitive::llvm(tag & !TRANSFORM_MACHINE);
                writeln!(out, "  %view_ptr_{pc} = getelementptr {ty}, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %view_raw_{pc} = load {ty}, ptr %view_ptr_{pc}, align 1, !noalias !2
  store {ty} %view_raw_{pc}, ptr %r{destination}").unwrap();
            }
            Mode::TransformStore(tag, _, group) if group.machine =>
                Self::emit_machine_store(out, pc, destination, tag, group.output_kind),
            Mode::TransformStore(tag, _, _) => Self::emit_view_store(out, pc, destination, 10 + usize::from(tag), Kind::Primitive(tag)),
            Mode::MachineList(tag) => {
                // Pinning verified both the tag and the native element
                // width. No per-element widening through a u64 slot.
                let ty = Kind::Primitive(tag).llvm();
                let align = match ty { "i8" => 1, "i16" => 2, _ => 4 };
                writeln!(out, "  %list_addr_{pc} = getelementptr {ty}, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %list_value_{pc} = load {ty}, ptr %list_addr_{pc}, align {align}, !noalias !2
  store {ty} %list_value_{pc}, ptr %r{destination}").unwrap();
            }
            Mode::MachineOffset(tag, _) => {
                // Byte offsets are relative to the current view, with no
                // alignment promise. Preserve the bit pattern of IEEE loads,
                // including -0 and NaN payloads, regardless of byte order.
                let order = index + 1;
                let word = match tag {
                    1 | 2 => "i8",
                    3 | 4 => "i16",
                    5 | 6 | 9 => "i32",
                    7 | 8 | 10 => "i64",
                    _ => unreachable!(),
                };
                writeln!(out, "  %offset_addr_{pc} = getelementptr i8, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %offset_bits_{pc} = load {word}, ptr %offset_addr_{pc}, align 1, !noalias !2").unwrap();
                if word == "i8" {
                    writeln!(out, "  store i8 %offset_bits_{pc}, ptr %r{destination}").unwrap();
                } else {
                    writeln!(out, "  %offset_little_{pc} = load i1, ptr %r{order}
  %offset_swap_{pc} = call {word} @llvm.bswap.{word}({word} %offset_bits_{pc})
  %offset_word_{pc} = select i1 %offset_little_{pc}, {word} %offset_bits_{pc}, {word} %offset_swap_{pc}").unwrap();
                    if matches!(tag, 9 | 10) {
                        let ty = Kind::Primitive(tag).llvm();
                        writeln!(out, "  %offset_float_{pc} = bitcast {word} %offset_word_{pc} to {ty}
  store {ty} %offset_float_{pc}, ptr %r{destination}").unwrap();
                    } else {
                        writeln!(out, "  store {word} %offset_word_{pc}, ptr %r{destination}").unwrap();
                    }
                }
                writeln!(out, "  store i1 false, ptr %dirty_{order}").unwrap();
            }
            Mode::MachineView(tag, _) | Mode::Packed(tag) | Mode::TransformRead(tag, _, _) => {
                // PackedArray can share a byte allocation with another view.
                // Only the scalar width and native endianness are guaranteed.
                let ty = Kind::Primitive(tag).llvm();
                writeln!(out, "  %packed_addr_{pc} = getelementptr {ty}, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %packed_value_{pc} = load {ty}, ptr %packed_addr_{pc}, align 1, !noalias !2
  store {ty} %packed_value_{pc}, ptr %r{destination}").unwrap();
            }
            Mode::Number => writeln!(
                out,
                "  %list_addr_{pc} = getelementptr double, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %list_value_{pc} = load double, ptr %list_addr_{pc}, align 4, !noalias !2
  store double %list_value_{pc}, ptr %r{destination}"
            )
            .unwrap(),
            Mode::ListStore(tag, _) => {
                let ty = crate::primitive::llvm(tag);
                let align = match ty { "i8" => 1, "i16" => 2, _ => 4 };
                writeln!(out, "  %list_addr_{pc} = getelementptr {ty}, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}
  %list_input_{pc} = load {ty}, ptr %r{destination}
  store {ty} %list_input_{pc}, ptr %list_addr_{pc}, align {align}, !noalias !2").unwrap();
            }
            Mode::Store(kind) => {
                writeln!(out, "  %list_addr_{pc} = getelementptr double, ptr %byte_ptr_{pc}, i32 %byte_index_{pc}").unwrap();
                if kind == Kind::UInt32 {
                    // The mapped scalar is narrow, but number lists always store f64.
                    writeln!(
                        out,
                        "  %list_word_{pc} = load i32, ptr %r{destination}
  %list_value_{pc} = uitofp i32 %list_word_{pc} to double"
                    )
                    .unwrap();
                } else {
                    debug_assert_eq!(kind, Kind::Number);
                    writeln!(out, "  %list_value_{pc} = load double, ptr %r{destination}").unwrap();
                }
                writeln!(
                    out,
                    "  store double %list_value_{pc}, ptr %list_addr_{pc}, align 4, !noalias !2"
                )
                .unwrap();
            }
        }
        writeln!(
            out,
            "  store i1 false, ptr %dirty_{destination}
  store i1 false, ptr %dirty_{index}"
        )
        .unwrap();
    }

    /// Resolve both owners together. A missing lane has length zero, so
    /// no load or store can observe a rejected window.
    fn open_pair(self, out: &mut String) {
        let Self { pc, receiver, pair: Some((read, source)), .. } = self else { unreachable!() };
        let window_for = |tag| match tag {
            1..=9 => ("lane_list", format!("i32 {tag}, ")),
            _ => ("number", String::new()),
        };
        let (output, input) = match self.mode {
            Mode::ListStore(output, input) => (output, input),
            Mode::Store(_) => (10, 10),
            _ => unreachable!(),
        };
        let (read_window, read_kind) = window_for(input);
        let (window, kind) = window_for(output);
        writeln!(out, "  %map_source_{pc} = call ptr @uvm_aot_{read_window}_window(ptr %ctx, i32 {source}, {read_kind}ptr %window_len)
  %map_input_size_{pc} = load i32, ptr %window_len
  %map_result_{pc} = call ptr @uvm_aot_{window}_window(ptr %ctx, i32 {receiver}, {kind}ptr %window_len)
  %map_output_size_{pc} = load i32, ptr %window_len
  %map_equal_{pc} = icmp eq i32 %map_input_size_{pc}, %map_output_size_{pc}
  %map_distinct_{pc} = icmp ne ptr %map_source_{pc}, %map_result_{pc}
  %map_valid_{pc} = and i1 %map_equal_{pc}, %map_distinct_{pc}
  %map_bound_{pc} = select i1 %map_valid_{pc}, i32 %map_input_size_{pc}, i32 0
  store i32 %map_bound_{pc}, ptr %byte_len_{read}
  store ptr %map_source_{pc}, ptr %byte_base_{read}
  store ptr %map_result_{pc}, ptr %byte_base_{pc}").unwrap();
    }

    pub(super) fn pin(self, out: &mut String) {
        let Self { pc, receiver, .. } = self;
        let (window, kind) = match self.mode {
            Mode::TransformRead(..) => {
                // Wait for the matching checked write. Independent borrows
                // would invalidate an overlapping pointer into the same Vec.
                writeln!(out, "byte_pin_{pc}:\n  br label %pc_{}", pc + 1).unwrap();
                return;
            }
            Mode::TransformStore(output, _, group) => {
                let ty = group.ty();
                let Channel { receiver: src, tag, .. } = group.first;
                let count = if group.second.is_some() { 3 } else { 2 };
                let kinds = u32::from(tag) | (u32::from(output) << (8 * (count - 1)));
                writeln!(out, "byte_pin_{pc}:").unwrap();
                if let Some(extra) = group.second {
                    let kinds = kinds | u32::from(extra.tag) << 8;
                    writeln!(out, "  call void @uvm_aot_packed_mix(ptr %ctx, i32 {src}, i32 {}, i32 {receiver}, i32 {kinds}, ptr %paired_{pc})", extra.receiver).unwrap();
                } else {
                    writeln!(out, "  call void @uvm_aot_packed_windows(ptr %ctx, i32 {src}, i32 {receiver}, i32 {kinds}, ptr %paired_{pc})").unwrap();
                }
                writeln!(out, "  %windows_{pc} = load {ty}, ptr %paired_{pc}").unwrap();
                for (idx, at) in group.sites().enumerate() {
                    writeln!(out, "  %ptr_{at} = extractvalue {ty} %windows_{pc}, {idx}
  %len_{at} = extractvalue {ty} %windows_{pc}, {}
  store ptr %ptr_{at}, ptr %byte_base_{at}
  store i32 %len_{at}, ptr %byte_len_{at}
  store i1 true, ptr %byte_seen_{at}", idx + count).unwrap();
                }
                if group.shared_index {
                    // Compute the common extent once per acquisition. A miss
                    // executes all checked operations in their original order.
                    let left = group.first.pc;
                    let limit = if let Some(right) = group.second.map(|c| c.pc) {
                        writeln!(out, "  %left_shorter_{pc} = icmp ult i32 %len_{left}, %len_{right}
  %input_limit_{pc} = select i1 %left_shorter_{pc}, i32 %len_{left}, i32 %len_{right}").unwrap();
                        format!("%input_limit_{pc}")
                    } else {
                        format!("%len_{left}")
                    };
                    writeln!(out, "  %output_shorter_{pc} = icmp ult i32 %len_{pc}, {limit}
  %mix_limit_{pc} = select i1 %output_shorter_{pc}, i32 %len_{pc}, i32 {limit}
  store i32 %mix_limit_{pc}, ptr %byte_len_{left}").unwrap();
                }
                writeln!(out, "  br label %pc_{}", pc + 1).unwrap();
                return;
            }
            Mode::MachineView(tag, _) => ("machine_view", format!("i32 {tag}, ")),
            Mode::MachineList(10) | Mode::ListStore(10, _) => ("number", String::new()),
            Mode::MachineList(tag) | Mode::ListStore(tag, _) => ("lane_list", format!("i32 {tag}, ")),
            Mode::Byte | Mode::MachineOffset(..) => ("byte", String::new()),
            Mode::Packed(tag) => ("packed", format!("i32 {tag}, ")),
            Mode::Numeric(view) | Mode::ViewStore(view, _) => ("numeric", format!("i32 {view}, ")),
            Mode::MachineStore(tag, _) => {
                let view = if tag & TRANSFORM_NUMERIC != 0 {
                    usize::from(tag & !TRANSFORM_NUMERIC)
                } else {
                    10 + usize::from(tag)
                };
                ("numeric", format!("i32 {view}, "))
            }
            Mode::Store(_) | Mode::Number => ("number", String::new()),
        };
        // Even a signed or wider view can reuse its receiver and length.
        // A declined window has length zero and all reads stay checked.
        writeln!(out, "byte_pin_{pc}:").unwrap();
        if self.pair.is_none() && matches!(self.mode, Mode::MachineView(..) | Mode::MachineOffset(..) | Mode::MachineList(_) | Mode::ListStore(..) | Mode::MachineStore(..)) {
            // A declined acquisition leaves *all* operations checked. Re-pin
            // after each slow read, never carry its previous bound forward.
            writeln!(out, "  %byte_window_{pc} = call ptr @uvm_aot_{window}_window(ptr %ctx, i32 {receiver}, {kind}ptr %window_len)
  %window_len_{pc} = load i32, ptr %window_len
  store i32 %window_len_{pc}, ptr %byte_len_{pc}
  store ptr %byte_window_{pc}, ptr %byte_base_{pc}").unwrap();
            if let Mode::MachineOffset(tag, _) = self.mode {
                let tail = match tag {
                    1 | 2 => 0,
                    3 | 4 => 1,
                    5 | 6 | 9 => 3,
                    7 | 8 | 10 => 7,
                    _ => unreachable!(),
                };
                // Count permitted starting offsets. Saturating subtraction
                // also keeps the declined window (length 0) on the slow path.
                if tail != 0 {
                    writeln!(out, "  %offset_bytes_{pc} = load i32, ptr %byte_len_{pc}
  %offset_short_{pc} = icmp ult i32 %offset_bytes_{pc}, {tail}
  %offset_bound_{pc} = sub i32 %offset_bytes_{pc}, {tail}
  %offset_limit_{pc} = select i1 %offset_short_{pc}, i32 0, i32 %offset_bound_{pc}
  store i32 %offset_limit_{pc}, ptr %byte_len_{pc}").unwrap();
                }
            }
            writeln!(out, "  %byte_acquired_{pc} = icmp ne ptr %byte_window_{pc}, null
  store i1 %byte_acquired_{pc}, ptr %byte_seen_{pc}
  br label %pc_{}", pc + 1).unwrap();
            return;
        }
        if self.pair.is_some() && !self.writes_view() {
            if !self.store() {
                // Leave both bounds unchanged between the read and store.
                // In particular a cold read must flush the current index
                // before its matching store can use the managed frame.
                writeln!(out, "  br label %pc_{}", pc + 1).unwrap();
                return;
            }
            self.open_pair(out);
            writeln!(out, "  br label %pc_{}", pc + 1).unwrap();
            return;
        }
        // A checked store can extend a list and invalidate its old address.
        // Always reacquire the pointer after a successful slow-path write.
        if !self.store() && !self.writes_view() {
            writeln!(
                out,
                "  %byte_known_{pc} = load i1, ptr %byte_seen_{pc}
  br i1 %byte_known_{pc}, label %pc_{}, label %byte_resolve_{pc}",
                pc + 1
            )
            .unwrap();
        } else {
            writeln!(out, "  br label %byte_resolve_{pc}").unwrap();
        }
        writeln!(out, "byte_resolve_{pc}:
  store i1 true, ptr %byte_seen_{pc}
  %byte_window_{pc} = call ptr @uvm_aot_{window}_window(ptr %ctx, i32 {receiver}, {kind}ptr %window_len)
  %window_len_{pc} = load i32, ptr %window_len
  store i32 %window_len_{pc}, ptr %byte_len_{pc}
  store ptr %byte_window_{pc}, ptr %byte_base_{pc}
  br label %pc_{next}", next = pc + 1).unwrap();
    }
}

#[cfg(test)]
#[path = "scalar/tests/seq_snapshot.rs"]
mod snapshot_tests;
