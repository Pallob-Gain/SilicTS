// SilicTS UVM40 range facts at instruction entry. Project license not selected.
use super::{
    decode, signed, transfer, unary, valid_constant, width, writes, Constant, Function, Interval,
    Operation, Program,
};
use crate::primitive::Proof;

fn kind(f: &Function, reg: usize) -> Option<u8> {
    match f.verified_tags[reg]? {
        tag @ 6..=13 => Some(tag - 5),
        _ => None,
    }
}

fn result(
    program: &Program,
    f: &Function,
    pc: usize,
    dest: u8,
    input: &[Interval],
) -> Option<Interval> {
    let Operation::Value { opcode, b, c, .. } = f.blocks[pc].operation else {
        return None;
    };
    let full = Interval::full(dest);
    match opcode {
        0 => {
            let &Constant::Primitive { kind, bits } = program.constants.get(b)? else {
                return None;
            };
            if kind != dest || !valid_constant(kind, bits) {
                return None;
            }
            let n = i128::from(bits);
            Some(Interval::point(if n > full.1 {
                n - (1i128 << width(kind))
            } else {
                n
            }))
        }
        3 | 70 if kind(f, b) == Some(dest) => Some(input[b]),
        54 if (3..=5).contains(&b) && dest == 6 => Some(Interval(0, full.1)),
        60 => {
            let (k, op, r) = decode(c);
            if k != dest {
                return None;
            }
            let src = kind(f, b)?;
            let a = input[b];
            match op {
                0 | 16..=18 => return a.cast(k, op),
                _ if src != k => return None,
                _ => {}
            }
            let rhs = if unary(op) {
                a
            } else if kind(f, r)? == k || matches!(op, 10 | 11) {
                input[r]
            } else {
                return None;
            };
            match op {
                20 if a.0 >= 0 => Some(a),
                // Signed abs(MIN) is MIN, so retain full bounds on that path.
                20 if a.0 > full.0 => Some(Interval(0, (-a.0).max(a.1))),
                21 => Some(Interval(a.0.min(rhs.0), a.1.min(rhs.1))),
                22 => Some(Interval(a.0.max(rhs.0), a.1.max(rhs.1))),
                _ => transfer(k, op, a, rhs),
            }
        }
        _ => None,
    }
}

// A register can be copied into a temporary to evaluate a comparison.
// Carry its edge constraint back only over a straight line with no write
// to the original register, including writes by the comparison itself.
fn constrain(
    f: &Function,
    targets: &[bool],
    pc: usize,
    reg: usize,
    state: &mut [Interval],
    bound: Interval,
) {
    state[reg] = bound;
    for from in (pc.saturating_sub(8)..pc).rev() {
        if targets[from + 1] {
            break;
        }
        let op = f.blocks[from].operation;
        if writes(op)[0] != Some(reg) {
            continue;
        }
        let source = match op {
            Operation::Value { opcode: 3, b, .. } => b,
            Operation::Value {
                opcode: 60, b, c, ..
            } if matches!(decode(c).1, 0 | 16..=18) => b,
            _ => break,
        };
        if kind(f, source) == kind(f, reg)
            && !f.blocks[from + 1..=pc]
                .iter()
                .any(|b| writes(b.operation)[0] == Some(source))
        {
            state[source] = bound;
        }
        break;
    }
}

// A true x < y edge bounds x from above and y from below. The false
// edge gives y <= x. Inclusive comparisons exchange the strictness.
fn refine(
    f: &Function,
    targets: &[bool],
    pc: usize,
    condition: usize,
    passed: bool,
    state: &mut [Interval],
) {
    if pc == 0 || targets[pc] {
        return;
    }
    let Operation::Value {
        opcode: 60,
        a,
        b,
        c,
    } = f.blocks[pc - 1].operation
    else {
        return;
    };
    let (_, op, r) = decode(c);
    if !matches!(op, 13 | 14 | 24 | 25)
        || a != condition
        || a == b
        || a == r
        || b == r
        || kind(f, b).is_none()
        || kind(f, r).is_none()
    {
        return;
    }
    let step = i128::from(passed == matches!(op, 13 | 24));
    let (x, y) = if passed { (b, r) } else { (r, b) };
    let (left, right) = (state[x], state[y]);
    if left.0 + step > right.1 {
        return;
    } // unreachable; don't assume it
    constrain(
        f,
        targets,
        pc - 1,
        x,
        state,
        Interval(left.0, left.1.min(right.1 - step)),
    );
    constrain(
        f,
        targets,
        pc - 1,
        y,
        state,
        Interval(right.0.max(left.0 + step), right.1),
    );
}

// Merge every predecessor, widening an expanding endpoint on a back edge.
// The loop body can recover it from the header comparison, e.g. i in
// 0..31 on the true arm of i < 32, even when i reaches 32 on loop exit.
fn states(program: &Program, f: &Function) -> Option<Vec<Option<Vec<Interval>>>> {
    let n = f.blocks.len();
    if !f.bindings.machine_numbers
        || program.abi_version != uvm_runtime::aot::TYPED_ABI_VERSION
        || f.verified_tags.len() != f.registers
        || f.is_generator
        || n == 0
        || n > 4096
        || n.checked_mul(f.registers)? > 131072
        || f.blocks.iter().any(|b| writes(b.operation)[1].is_some())
    {
        return None;
    }
    let mut targets = vec![false; n];
    for block in &f.blocks {
        if let Operation::Jump { target }
        | Operation::Branch {
            when_false: target, ..
        } = block.operation
        {
            *targets.get_mut(target)? = true;
        }
        if let Some(catch) = block.catch {
            *targets.get_mut(catch.block)? = true;
        }
    }
    let full: Vec<_> = (0..f.registers)
        .map(|r| kind(f, r).map_or(Interval(0, 0), Interval::full))
        .collect();
    let mut entries = vec![None; n];
    entries[0] = Some(full.clone());
    for _ in 0..16 {
        let mut changed = false;
        for (pc, block) in f.blocks.iter().enumerate() {
            let Some(mut next) = entries[pc].clone() else {
                continue;
            };
            // An operation that fails has not written its result.
            let caught = block.catch.map(|catch| {
                let mut state = next.clone();
                state[catch.register] = full[catch.register];
                (catch.block, state)
            });
            if let Some(dst) = writes(block.operation)[0] {
                if let Some(k) = kind(f, dst) {
                    next[dst] = result(program, f, pc, k, &next).unwrap_or(full[dst]);
                }
            }
            let mut merge = |target: usize, state: Vec<Interval>| {
                if target == n {
                    return;
                }
                let Some(existing) = &mut entries[target] else {
                    entries[target] = Some(state);
                    changed = true;
                    return;
                };
                for ((old, incoming), whole) in existing.iter_mut().zip(state).zip(&full) {
                    let mut joined = old.join(incoming);
                    if target <= pc {
                        if joined.0 < old.0 {
                            joined.0 = whole.0;
                        }
                        if joined.1 > old.1 {
                            joined.1 = whole.1;
                        }
                    }
                    changed |= joined != *old;
                    *old = joined;
                }
            };
            if let Some((handler, state)) = caught {
                merge(handler, state);
            }
            match block.operation {
                Operation::Branch {
                    register,
                    when_false,
                } => {
                    let mut no = next.clone();
                    refine(f, &targets, pc, register, false, &mut no);
                    refine(f, &targets, pc, register, true, &mut next);
                    merge(when_false, no);
                    merge(pc + 1, next);
                }
                Operation::Jump { target } => merge(target, next),
                Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => {}
                _ => merge(pc + 1, next),
            }
        }
        if !changed {
            return Some(entries);
        }
    }
    None // Never use partial fixed points.
}

pub(crate) fn machine_proofs(
    program: &Program,
    f: &Function,
    mut publish: impl FnMut(usize, Proof),
) {
    let Some(entries) = states(program, f) else {
        return;
    };
    for (block, entry) in f.blocks.iter().zip(entries) {
        let (
            Operation::Value {
                opcode: 60, b, c, ..
            },
            Some(state),
        ) = (block.operation, entry)
        else {
            continue;
        };
        let (k, op, r) = decode(c);
        if matches!(op, 23..=25) {
            // Verify both representations independently of the selector. A
            // bound on the integer is enough: IEEE ordered comparisons already
            // implement the required NaN, infinity and signed-zero behavior.
            let real = |reg: usize| match f.verified_tags[reg] {
                Some(14) => Some(9), // f32
                Some(1) => Some(0),  // f64
                _ => None,
            };
            let (integer, float, reg) = match (kind(f, b), kind(f, r), real(b), real(r)) {
                (Some(i), _, _, Some(real)) if i == k => (i, real, b),
                (_, Some(i), Some(real), _) if real == k => (i, real, r),
                _ => continue,
            };
            let exact = 1i128 << if float == 9 { 24 } else { 53 };
            if state[reg].0 >= -exact && state[reg].1 <= exact {
                publish(block.pc, Proof::ExactFloat { integer, float });
            }
            continue;
        }
        if !matches!(k, 1..=8) || kind(f, b) != Some(k) {
            continue;
        }
        let proof = match op {
            10 | 11
                if kind(f, r).is_some() && state[r].0 >= 0 && state[r].1 < i128::from(width(k)) =>
            {
                Proof::ShiftInRange
            }
            4 | 5
                if signed(k)
                    && kind(f, r) == Some(k)
                    && (state[b].0 > Interval::full(k).0 || state[r].0 > -1 || state[r].1 < -1) =>
            {
                Proof::NoSignedOverflow
            }
            _ => continue,
        };
        publish(block.pc, proof);
    }
}

// A checked or saturating conversion that cannot fail or clamp is exactly
// the low-bit cast. Rewrite only the verified AOT copy of that instruction,
// preserving source PC, register ownership and instruction accounting.
pub(crate) fn specialize_machine(program: &mut Program) {
    if !program.machine_numbers() {
        return;
    }
    for id in 0..program.functions.len() {
        let f = &program.functions[id];
        let candidate = |op: Operation| {
            matches!(op, Operation::Value { opcode: 60, c, .. }
                if matches!(decode(c), (1..=8, 0 | 17..=19, _)))
        };
        if !f.blocks.iter().any(|b| candidate(b.operation)) {
            continue;
        }
        let Some(entries) = states(program, f) else {
            continue;
        };
        let mut edits = vec![];
        for (block, entry) in f.blocks.iter().zip(entries) {
            let (
                Operation::Value {
                    opcode: 60,
                    a,
                    b,
                    c,
                },
                Some(state),
            ) = (block.operation, entry)
            else {
                continue;
            };
            if !candidate(block.operation) {
                continue;
            }
            let Some(source) = kind(f, b).map(Interval::full) else {
                continue;
            };
            let (k, op, _) = decode(c);
            let full = Interval::full(k);
            let input = state[b];
            let fits = input.0 >= full.0 && input.1 <= full.1;
            let outside = input.1 < full.0 || input.0 > full.1;
            let replacement = if op == 19 && (fits || outside) {
                Operation::KnownTagTest {
                    destination: a,
                    result: fits,
                }
            } else if op != 19
                && fits
                && kind(f, a) == Some(k)
                && (source.0 < full.0 || source.1 > full.1)
            {
                Operation::Value {
                    opcode: 60,
                    a,
                    b,
                    c: usize::from(k) | (16 << 8),
                }
            } else {
                continue;
            };
            edits.push((block.pc, replacement));
        }
        for (pc, op) in edits {
            program.functions[id].blocks[pc].operation = op;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::{Block, Function};
    use uvm_runtime::aot::TYPED_ABI_VERSION;

    fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }
    fn sample() -> Program {
        let code = [
            value(0, 0, 0, 0),
            value(0, 1, 1, 0),
            value(0, 2, 2, 0),
            Operation::Poll,
            value(3, 3, 0, 0),
            value(60, 4, 3, 6 | (13 << 8) | (1 << 16)),
            Operation::Branch {
                register: 4,
                when_false: 11,
            },
            value(60, 5, 0, 1),             // checked u8(i)
            value(60, 6, 2, 6 | (10 << 8)), // 1 << i
            value(60, 0, 0, 6 | (1 << 8) | (2 << 16)),
            Operation::Jump { target: 3 },
            Operation::Return { register: 0 },
        ];
        let mut f = Function {
            name: "bounded".into(),
            registers: 7,
            arity: 0,
            captures: 0,
            verified_tags: vec![
                Some(11),
                Some(11),
                Some(11),
                Some(11),
                Some(2),
                Some(6),
                Some(11),
            ],
            suspensions: vec![],
            releases: vec![],
            bindings: Default::default(),
            is_async: false,
            is_generator: false,
            receives_this: false,
            rest_index: None,
            handlers: vec![],
            blocks: code
                .into_iter()
                .enumerate()
                .map(|(pc, operation)| Block {
                    pc,
                    operation,
                    catch: None,
                })
                .collect(),
        };
        f.bindings.machine_numbers = true;
        Program {
            fingerprint: 0,
            abi_version: TYPED_ABI_VERSION,
            constants: [0, 32, 1]
                .map(|bits| Constant::Primitive { kind: 6, bits })
                .to_vec(),
            functions: vec![f],
        }
    }

    fn cast_and_shift(p: &mut Program) -> (bool, bool) {
        p.validate().unwrap();
        specialize_machine(p);
        let f = &p.functions[0];
        let cast = matches!(f.blocks[7].operation, Operation::Value { c, .. } if decode(c).1 == 16);
        let mut shift = false;
        machine_proofs(p, f, |pc, proof| {
            shift |= pc == 8 && proof == Proof::ShiftInRange
        });
        (cast, shift)
    }

    #[test]
    fn machine_ranges_use_true_loop_edge_and_emit_unmasked_shift() {
        let mut p = sample();
        assert_eq!(cast_and_shift(&mut p), (true, true));
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(ir.contains(" = shl i32 "));
        assert!(!ir.contains("primitive_shift_8"));
        assert!(ir.contains("trunc i32 %left_7 to i8"));
        let mut p = sample();
        p.constants[1] = Constant::Primitive { kind: 6, bits: 33 };
        assert_eq!(cast_and_shift(&mut p), (true, false));
        assert!(crate::emit_fixed_llvm(&p, "xtensa-esp-elf")
            .unwrap()
            .contains("primitive_shift_8"));
    }

    #[test]
    fn machine_ranges_follow_the_error_edge_of_a_protected_call() {
        use crate::ir::CatchTarget;
        // The call runs before the uses of i. Its handler starts at 8.
        let build = |register: usize| {
            let mut p = sample();
            let f = &mut p.functions[0];
            f.registers = 8;
            f.verified_tags.push(None);
            f.blocks.insert(7, Block {
                pc: 7,
                operation: Operation::Call { target: 0, destination: 7, arguments: 7 },
                catch: Some(CatchTarget { block: 8, register }),
            });
            for (pc, block) in f.blocks.iter_mut().enumerate() { block.pc = pc; }
            f.blocks[6].operation = Operation::Branch { register: 4, when_false: 12 };
            let mut shift = false;
            machine_proofs(&p, &p.functions[0], |pc, proof| shift |= pc == 9 && proof == Proof::ShiftInRange);
            shift
        };
        assert!(build(7));
        // The handler overwrites the counter.
        assert!(!build(0));
    }

    #[test]
    fn machine_ranges_follow_mixed_shift_counts_and_exclude_signed_overflow() {
        let mut p = sample();
        p.functions[0].blocks[8].operation = value(60, 6, 2, 6 | (10 << 8) | (5 << 16));
        assert_eq!(cast_and_shift(&mut p), (true, true));
        let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
        assert!(ir.contains("zext i8 %right_8 to i32"));
        assert!(!ir.contains("primitive_shift_8"));

        // i / -1, with i in [0, 31]. A negative initial value can also
        // reach this operation, in which case MIN must keep its guard.
        for (first, guarded) in [(0, false), (1 << 31, true)] {
            let mut p = sample();
            p.constants[0] = Constant::Primitive {
                kind: 6,
                bits: first,
            };
            p.constants.push(Constant::Primitive {
                kind: 6,
                bits: u32::MAX.into(),
            });
            p.functions[0].verified_tags[5] = Some(11);
            p.functions[0].blocks[7].operation = value(0, 5, 3, 0);
            p.functions[0].blocks[8].operation = value(60, 6, 0, 6 | (4 << 8) | (5 << 16));
            let ir = crate::emit_fixed_llvm(&p, "xtensa-esp-elf").unwrap();
            assert!(ir.contains("sdiv i32"));
            assert_eq!(ir.contains("primitive_overflow_8"), guarded);
        }
    }

    #[test]
    fn mixed_comparisons_keep_the_first_inexact_integer_on_the_exact_path() {
        // Use both argument orders. The inclusive mantissa endpoint is
        // exact, but the very next integer must never be rounded to it.
        for (integer, float, limit) in [(6u8, 9u8, 1u64 << 24), (7, 0, 1u64 << 53)] {
            for reverse in [false, true] {
                for bits in [limit, limit + 1] {
                    let mut p = sample();
                    p.constants.push(Constant::Primitive { kind: integer, bits });
                    let f = &mut p.functions[0];
                    f.verified_tags[5] = Some(integer + 5);
                    f.verified_tags[6] = Some(if float == 9 { 14 } else { 1 });
                    f.blocks[7].operation = value(0, 5, 3, 0);
                    let (k, lhs, rhs) = if reverse { (float, 6, 5) } else { (integer, 5, 6) };
                    f.blocks[8].operation = value(60, 4, lhs, usize::from(k) | (24 << 8) | (rhs << 16));
                    let mut found = false;
                    machine_proofs(&p, &p.functions[0], |pc, proof| {
                        if pc == 8 {
                            found = proof == (Proof::ExactFloat { integer, float });
                        }
                    });
                    assert_eq!(found, bits == limit);
                }
            }
        }
    }

    #[test]
    fn machine_ranges_drop_constraints_on_alternate_entries_and_wrap() {
        let mut p = sample();
        p.functions[0].blocks[10].operation = Operation::Jump { target: 7 };
        assert_eq!(cast_and_shift(&mut p), (false, false));
        let mut p = sample();
        p.constants[0] = Constant::Primitive {
            kind: 6,
            bits: u32::MAX as u64,
        };
        assert_eq!(cast_and_shift(&mut p), (false, false));
        let mut p = sample();
        p.constants[2] = Constant::Primitive {
            kind: 6,
            bits: i32::MAX as u64,
        };
        assert_eq!(cast_and_shift(&mut p), (false, false));
        let mut p = sample();
        p.functions[0].bindings.machine_numbers = false;
        assert_eq!(cast_and_shift(&mut p), (false, false));
    }
}
