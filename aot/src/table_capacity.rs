// SilicTS host proof for initial Map/Set capacity hints. Project license not selected.
use crate::{ir::{Function, Operation, Program}, primitive, values::writes};
use uvm_runtime::aot::Constant;

// The hint never replaces a lookup or growth check. Only a fresh compact
// table accepts it, on its first actual insertion (no allocation on zero
// trips). Literal hints fit in 16 bits. Bit 16 denotes an immutable argument.
// The runtime independently caps the speculative first batch to 32 KiB.
pub(super) fn hint(p: &Program, f: &Function, pc: usize) -> Option<usize> {
    use Operation::{Branch, Jump, Poll, Value as V};
    if !f.bindings.machine_numbers || f.is_async || f.is_generator ||
        !f.handlers.is_empty() || f.verified_tags.is_empty() { return None; }
    let code = &f.blocks;
    let op = |i: usize| code[i].operation;
    let V { opcode: 55, b: 162 | 168, c, .. } = op(pc) else { return None };
    let key = (c & 0xffff) + 1;
    let end = code.iter().skip(pc + 1).take(48)
        .find(|b| matches!(b.operation, Jump { target } if target <= pc))?.pc;
    let Jump { target: head } = op(end) else { return None };
    if head < 2 || head + 3 >= pc || end < pc + 5 || end - head > 64 || op(head) != Poll {
        return None;
    }
    let V { opcode: 0, a: init, b: zero, .. } = op(head - 2) else { return None };
    let V { opcode: 3, a: counter, b, c: 0 } = op(head - 1) else { return None };
    if b != init { return None; }
    let V { opcode: 3, a: tmp, b: index, c: 0 } = op(end - 4) else { return None };
    let V { opcode: 0, a: step, b: one, .. } = op(end - 3) else { return None };
    let V { opcode: 60, a: next, b: l, c } = op(end - 2) else { return None };
    let (lane, operation, r) = primitive::decode(c);
    if index != counter || operation != 1 || !matches!(lane, 5 | 6) || l != tmp ||
        r != step || tmp == step || op(end - 1) != (V { opcode: 3, a: counter, b: next, c: 0 }) ||
        p.constants.get(zero) != Some(&Constant::Primitive { kind: lane, bits: 0 }) ||
        p.constants.get(one) != Some(&Constant::Primitive { kind: lane, bits: 1 })
    { return None; }
    let branch = (head + 1..pc).find(|&i| matches!(op(i), Branch { .. }))?;
    let Branch { register, when_false } = op(branch) else { return None };
    if when_false != end + 1 || branch <= head + 1 { return None; }
    let V { opcode: 60, a, b: left, c } = op(branch - 1) else { return None };
    let (kind, op_code, right) = primitive::decode(c);
    if a != register || kind != lane || op_code != 13 { return None; }

    // Walk only local aliases on the straight-line path. The bound must
    // originate at a constant or an unwritten function argument.
    let origin = |mut reg: usize, to: usize| {
        for i in (head + 1..to).rev() {
            if !writes(op(i)).contains(&Some(reg)) { continue; }
            match op(i) {
                V { opcode: 3, b, c: 0, .. } => reg = b,
                V { opcode: 0, b, .. } => return Some((reg, Some(b))),
                _ => return None,
            }
        }
        Some((reg, None))
    };
    if origin(left, branch - 1)? != (counter, None) || origin(key, pc)? != (counter, None) {
        return None;
    }
    let (mut reg, constant) = origin(right, branch - 1)?;
    // A checked parameter may follow a captured environment. An in-place
    // UNBOX is a guard, not a conversion: on success the argument slot has
    // exactly its entry value. Fused entry guards have become ProvenUnwrap.
    let argument_guard = |op| op == Operation::ProvenUnwrap || matches!(op,
        V { opcode: 70, a, b, c: 1 | 2 | 6..=14 } if a == b && a < f.arity);
    // Parameter bindings start with a copy to a local register. Trace
    // that copy only if it dominates the loop and neither slot can be
    // reassigned. The helper still reads the original argument slot.
    if constant.is_none() && reg >= f.arity {
        let mut defs = code.iter().filter(|b| writes(b.operation).contains(&Some(reg)));
        let def = defs.next()?;
        // MOVE_LAST_LEAF can transfer managed leaves but always copies
        // machine integers. The reserve helper also checks that the source
        // still contains an i32/u32. Never rely on a consumed MOVE_OWNED.
        let V { opcode: 3, b, c: 0 | uvm_runtime::aot::MOVE_LAST_LEAF, .. } = def.operation else { return None };
        if b >= f.arity || defs.next().is_some() || def.pc >= head - 2 ||
            !code[..def.pc].iter().all(|prefix| argument_guard(prefix.operation)
                || matches!(prefix.operation, V { opcode: 3, c: 0 | uvm_runtime::aot::MOVE_LAST_LEAF, .. }))
        { return None; }
        reg = b;
    }
    let hint = match constant {
        Some(id) => {
            let &Constant::Primitive { kind, bits } = p.constants.get(id)? else { return None };
            if kind != lane || bits == 0 || bits > i32::MAX as u64 { return None; }
            (bits as usize).min(usize::from(u16::MAX))
        }
        None if reg < f.arity && reg <= u16::MAX as usize => 0x10000 | reg,
        None => return None,
    };
    for block in code {
        let at = block.pc;
        if constant.is_none() && writes(block.operation).contains(&Some(reg))
            && !argument_guard(block.operation) { return None; }
        if !(head..=end).contains(&at) {
            if let Jump { target } | Branch { when_false: target, .. } = block.operation {
                if (head - 1..=end).contains(&target) { return None; }
            }
        } else if ![head, branch, end].contains(&at) {
            if !matches!(block.operation, V { opcode: 0 | 3 | 60, .. } |
                V { opcode: 55, b: 162 | 168, .. })
                || at != end - 1 && writes(block.operation).contains(&Some(counter)) { return None; }
        }
    }
    Some(hint)
}
