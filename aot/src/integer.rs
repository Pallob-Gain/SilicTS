// SilicTS bounded unsigned range proofs. Project license not selected.
// These are optimizations of ordinary JS numbers, not changes to their type.
// All accepted operations remain exact binary64 integers without negative zero.
use crate::ir::{Function, Operation, Program};
use uvm_runtime::aot::Constant;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Symbol {
    Constant(i64),
    Affine(usize, i64),
    Less {
        variable: usize,
        offset: i64,
        bound: i64,
        inclusive: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Range {
    Bottom,
    Known(u32, u32),
    Unknown,
}

impl Range {
    fn join(self, other: Self) -> Self {
        match (self, other) {
            (Self::Bottom, value) | (value, Self::Bottom) => value,
            (Self::Known(a, b), Self::Known(c, d)) => Self::Known(a.min(c), b.max(d)),
            _ => Self::Unknown,
        }
    }
}

fn integer(value: f64) -> Option<i64> {
    (value.is_finite()
        && value.fract() == 0.0
        && value.abs() <= 9_007_199_254_740_991.0
        && (value != 0.0 || !value.is_sign_negative()))
    .then_some(value as i64)
}

fn literal(program: &Program, index: usize) -> Option<Symbol> {
    match program.constants.get(index) {
        Some(Constant::Number(value)) => integer(*value).map(Symbol::Constant),
        _ => None,
    }
}

pub(crate) fn unsigned_literal(program: &Program, index: usize) -> Option<u32> {
    let Symbol::Constant(value) = literal(program, index)? else { return None };
    u32::try_from(value).ok()
}

fn destination(operation: Operation) -> Option<usize> {
    crate::values::writes(operation)[0]
}

fn symbol(program: &Program, operation: Operation, state: &[Option<Symbol>]) -> Option<Symbol> {
    let Operation::Value { opcode, b, c, .. } = operation else {
        return None;
    };
    match opcode {
        0 => literal(program, b),
        3 => state[b],
        4 | 5 => match (state[b], state[c]) {
            (Some(Symbol::Constant(left)), Some(Symbol::Constant(right))) => if opcode == 4 {
                left.checked_add(right)
            } else {
                left.checked_sub(right)
            }
            .filter(|value| value.abs() <= 9_007_199_254_740_991)
            .map(Symbol::Constant),
            (Some(Symbol::Affine(register, delta)), Some(Symbol::Constant(right))) => {
                if opcode == 4 {
                    delta.checked_add(right)
                } else {
                    delta.checked_sub(right)
                }
                .map(|offset| Symbol::Affine(register, offset))
            }
            (Some(Symbol::Constant(left)), Some(Symbol::Affine(register, delta)))
                if opcode == 4 =>
            {
                delta
                    .checked_add(left)
                    .map(|offset| Symbol::Affine(register, offset))
            }
            _ => None,
        },
        10 | 11 => match (state[b], state[c]) {
            (Some(Symbol::Affine(variable, offset)), Some(Symbol::Constant(bound))) => {
                Some(Symbol::Less {
                    variable,
                    offset,
                    bound,
                    inclusive: opcode == 11,
                })
            }
            _ => None,
        },
        _ => None,
    }
}

fn merge(slot: &mut Option<Vec<Option<Symbol>>>, state: &[Option<Symbol>]) {
    if let Some(previous) = slot {
        for (old, new) in previous.iter_mut().zip(state) {
            if old != new {
                *old = None;
            }
        }
    } else {
        *slot = Some(state.to_vec());
    }
}

/// Propagate constants through an acyclic prefix. Earlier loops or exceptional
/// entries deliberately prevent this optional induction optimization.
fn prefix(program: &Program, function: &Function, end: usize) -> Option<Vec<Option<Symbol>>> {
    let mut inputs = vec![None; end + 1];
    inputs[0] = Some(vec![None; function.registers]);
    for pc in 0..end {
        let Some(mut state) = inputs[pc].take() else {
            continue;
        };
        let block = &function.blocks[pc];
        if block.catch.is_some() {
            return None;
        }
        if let Some(register) = destination(block.operation) {
            state[register] = symbol(program, block.operation, &state);
        }
        let successors: Vec<usize> = match block.operation {
            Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => Vec::new(),
            Operation::Jump { target } => vec![target],
            Operation::Branch { when_false, .. } => vec![pc + 1, when_false],
            _ => vec![pc + 1],
        };
        for target in successors {
            if target <= pc {
                return None;
            }
            if target <= end {
                merge(&mut inputs[target], &state);
            }
        }
    }
    inputs[end].take()
}

fn loop_ranges(
    program: &Program,
    function: &Function,
    start: usize,
    end: usize,
) -> Option<Vec<Range>> {
    if start == 0 || end <= start {
        return None;
    }
    let initial = prefix(program, function, start)?;
    // Every external entry must pass through the checked loop header.
    for block in &function.blocks {
        if (start..=end).contains(&block.pc) {
            continue;
        }
        let target = match block.operation {
            Operation::Jump { target } => Some(target),
            Operation::Branch { when_false, .. } => Some(when_false),
            _ => None,
        };
        if target.is_some_and(|target| target > start && target <= end)
            || (block.pc > end && target.is_some_and(|target| target <= start))
            || block.catch.is_some_and(|catch| {
                catch.block > start && catch.block <= end || block.pc > end && catch.block <= start
            })
        {
            return None;
        }
    }
    let mut written = vec![false; function.registers];
    for block in &function.blocks[start..=end] {
        if let Some(register) = destination(block.operation) {
            written[register] = true;
        }
    }
    let mut inputs = vec![None; end - start + 1];
    inputs[0] = Some(
        (0..function.registers)
            .map(|register| {
                if written[register] {
                    Some(Symbol::Affine(register, 0))
                } else {
                    initial[register]
                }
            })
            .collect::<Vec<_>>(),
    );
    let mut condition = None;
    let mut checked_inputs: Vec<Option<bool>> = vec![None; end - start + 1];
    checked_inputs[0] = Some(false);
    let mut observed = Vec::new();
    let mut final_state = None;
    for pc in start..=end {
        let Some(mut state) = inputs[pc - start].take() else {
            continue;
        };
        let mut checked = checked_inputs[pc - start].unwrap_or(false);
        let block = &function.blocks[pc];
        if block.catch.is_some() {
            return None;
        }
        if let Some(register) = destination(block.operation) {
            state[register] = symbol(program, block.operation, &state);
            observed.push((register, state[register]));
        }
        let successors = match block.operation {
            Operation::Jump { target } if pc == end && target == start => {
                if !checked {
                    return None;
                }
                final_state = Some(state);
                continue;
            }
            Operation::Jump { target } => vec![target],
            Operation::Branch {
                register,
                when_false,
            } if when_false > end => {
                if condition.is_some() || when_false != end + 1 {
                    return None;
                }
                let Some(test @ Symbol::Less { .. }) = state[register] else {
                    return None;
                };
                condition = Some(test);
                checked = true;
                vec![pc + 1]
            }
            Operation::Branch { when_false, .. } => vec![pc + 1, when_false],
            Operation::Return { .. } | Operation::Throw { .. } | Operation::Panic { .. } => return None,
            _ => vec![pc + 1],
        };
        for target in successors {
            if target <= pc || target > end {
                return None;
            }
            merge(&mut inputs[target - start], &state);
            checked_inputs[target - start] =
                Some(checked_inputs[target - start].unwrap_or(true) && checked);
        }
    }
    let Some(Symbol::Less {
        variable,
        offset,
        bound,
        inclusive,
    }) = condition
    else {
        return None;
    };
    let final_state = final_state?;
    let Some(Symbol::Affine(updated, step)) = final_state[variable] else {
        return None;
    };
    let Some(Symbol::Constant(begin)) = initial[variable] else {
        return None;
    };
    if updated != variable || step <= 0 {
        return None;
    }
    let distance =
        i128::from(bound) + i128::from(inclusive) - i128::from(offset) - i128::from(begin);
    let iterations = if distance <= 0 {
        0
    } else {
        (distance + i128::from(step) - 1) / i128::from(step)
    };
    if iterations > i128::from(u32::MAX) {
        return None;
    }
    let mut header_ranges = vec![None; function.registers];
    for register in 0..function.registers {
        if let (Some(Symbol::Constant(initial)), Some(Symbol::Affine(base, delta))) =
            (initial[register], final_state[register])
        {
            if base != register || !written[register] {
                continue;
            }
            let last = i128::from(initial) + iterations * i128::from(delta);
            header_ranges[register] =
                Some((i128::from(initial).min(last), i128::from(initial).max(last)));
        }
    }
    // Affine algebra is only valid when EVERY intermediate stays in binary64's
    // exact integer range. A large add followed by subtract is not an identity
    // if the intervening binary64 operation would have rounded.
    for (_, value) in &observed {
        if let Some(Symbol::Affine(base, delta)) = value {
            if let Some((low, high)) = header_ranges[*base] {
                if low + i128::from(*delta) < -9_007_199_254_740_991
                    || high + i128::from(*delta) > 9_007_199_254_740_991
                {
                    return None;
                }
            }
        }
    }
    let mut result = vec![Range::Bottom; function.registers];
    for register in 0..function.registers {
        let Some((mut low, mut high)) = header_ranges[register] else {
            continue;
        };
        let mut valid = true;
        for (destination, value) in &observed {
            if *destination != register {
                continue;
            }
            if let Some(Symbol::Affine(base, delta)) = value {
                if *base == register {
                    let (first, last) = header_ranges[register].unwrap();
                    low = low.min(first + i128::from(*delta));
                    high = high.max(last + i128::from(*delta));
                } else {
                    valid = false;
                }
            } else {
                valid = false;
            }
        }
        // An induction variable must not be reassigned after this loop. Earlier
        // constant assignments are included so its whole-function storage fits.
        for block in &function.blocks {
            if (start..=end).contains(&block.pc) || destination(block.operation) != Some(register) {
                continue;
            }
            if block.pc >= start {
                valid = false;
                break;
            }
            let Some(before) = prefix(program, function, block.pc) else {
                valid = false;
                break;
            };
            if let Some(Symbol::Constant(value)) = symbol(program, block.operation, &before) {
                low = low.min(i128::from(value));
                high = high.max(i128::from(value));
            } else {
                valid = false;
                break;
            }
        }
        if valid && low >= 0 && high <= i128::from(u32::MAX) {
            result[register] = Range::Known(low as u32, high as u32);
        }
    }
    // If the control proof itself could not establish exact nonnegative
    // storage, don't derive other variables' bounds from it.
    if !matches!(result[variable], Range::Known(_, _)) {
        return None;
    }
    Some(result)
}

fn numeric_range(opcode: u8, left: Range, right: Range) -> Range {
    match (left, right) {
        (Range::Unknown, _) | (_, Range::Unknown) => Range::Unknown,
        (Range::Bottom, _) | (_, Range::Bottom) => Range::Bottom,
        (Range::Known(a, b), Range::Known(c, d)) => {
            let (low, high) = match opcode {
                4 => (u64::from(a) + u64::from(c), u64::from(b) + u64::from(d)),
                5 if a >= d => (u64::from(a - d), u64::from(b - c)),
                6 => (u64::from(a) * u64::from(c), u64::from(b) * u64::from(d)),
                8 if c != 0 => (0, u64::from(b.min(d - 1))),
                _ => return Range::Unknown,
            };
            if high <= u64::from(u32::MAX) {
                Range::Known(low as u32, high as u32)
            } else {
                Range::Unknown
            }
        }
    }
}

pub(crate) fn unsigned_registers(program: &Program, function: &Function) -> Vec<bool> {
    // Bound optional optimization work independently of package validity. Large
    // or complex functions keep the fully correct binary64 native lowering.
    if function.blocks.len() > 4096 {
        return vec![false; function.registers];
    }
    let mut fixed = vec![Range::Bottom; function.registers];
    for block in &function.blocks {
        if let Operation::Jump { target } = block.operation {
            if target < block.pc {
                if let Some(ranges) = loop_ranges(program, function, target, block.pc) {
                    for (fixed, range) in fixed.iter_mut().zip(ranges) {
                        *fixed = fixed.join(range);
                    }
                }
            }
        }
    }
    let mut ranges = fixed.clone();
    for range in ranges.iter_mut().take(function.arity) {
        *range = Range::Unknown;
    }
    for block in &function.blocks {
        if let Some(catch) = block.catch {
            ranges[catch.register] = Range::Unknown;
        }
    }
    // A loop-carried sum can grow long after an independent induction
    // variable has converged. Widen only still-changing slots and propagate
    // Unknown through all their users before accepting *any* result. Each
    // widening pass either stabilizes or permanently retires at least one slot.
    let widen_after = function.registers * 2 + 1;
    for pass in 0..=widen_after + function.registers {
        let mut changed = false;
        for block in &function.blocks {
            let Some(register) = destination(block.operation) else {
                continue;
            };
            if matches!(fixed[register], Range::Known(_, _)) {
                continue;
            }
            let value = match block.operation {
                Operation::Value { opcode: 0, b, .. } => unsigned_literal(program, b)
                    .map_or(Range::Unknown, |value| Range::Known(value, value)),
                Operation::Value { opcode: 3, b, .. } => ranges[b],
                Operation::Value {
                    opcode: opcode @ (4..=8),
                    b,
                    c,
                    ..
                } => numeric_range(opcode, ranges[b], ranges[c]),
                _ => Range::Unknown,
            };
            let joined = ranges[register].join(value);
            if joined != ranges[register] {
                ranges[register] = if pass >= widen_after { Range::Unknown } else { joined };
                changed = true;
            }
        }
        if !changed {
            return ranges
                .iter()
                .map(|range| matches!(range, Range::Known(_, _)))
                .collect();
        }
    }
    // An unproven growing cycle must never be mistaken for a finite range.
    vec![false; function.registers]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::Block;

    fn value(opcode: u8, a: usize, b: usize, c: usize) -> Operation {
        Operation::Value { opcode, a, b, c }
    }

    fn bounded_loop() -> Program {
        let operations = vec![
            value(0, 0, 0, 0), // count = 0
            value(0, 1, 0, 0), // i = 0
            value(0, 2, 1, 0), // bound = 10
            value(0, 3, 2, 0), // step = 1
            value(10, 4, 1, 2),
            Operation::Branch {
                register: 4,
                when_false: 9,
            },
            value(4, 0, 0, 3),
            value(4, 1, 1, 3),
            Operation::Jump { target: 4 },
            Operation::Return { register: 0 },
        ];
        Program {
            fingerprint: 0,
            abi_version: uvm_runtime::aot::ABI_VERSION,
            constants: vec![
                Constant::Number(0.0),
                Constant::Number(10.0),
                Constant::Number(1.0),
            ],
            functions: vec![Function {
                name: "bounded".into(),
                registers: 6,
                arity: 0,
                verified_tags: Vec::new(),
                suspensions: Vec::new(),
                releases: Vec::new(),
                clock_import: None,
                captures: 0,
                is_async: false,

                is_generator: false,
                receives_this: false,
                rest_index: None,
                modern_values: true,
                handlers: Vec::new(),
                blocks: operations
                    .into_iter()
                    .enumerate()
                    .map(|(pc, operation)| Block {
                        pc,
                        operation,
                        catch: None,
                    })
                    .collect(),
            }],
        }
    }

    #[test]
    fn bounded_induction_proves_counter_and_fixed_step_accumulator() {
        let program = bounded_loop();
        assert_eq!(
            &unsigned_registers(&program, &program.functions[0])[..5],
            &[true, true, true, true, false]
        );
    }

    #[test]
    fn poll_at_loop_head_preserves_unsigned_induction_and_native_arithmetic() {
        let mut program = bounded_loop();
        let blocks = &mut program.functions[0].blocks;
        blocks.insert(4, Block { pc: 4, operation: Operation::Poll, catch: None });
        for (pc, block) in blocks.iter_mut().enumerate() {
            block.pc = pc;
        }
        blocks[6].operation = Operation::Branch { register: 4, when_false: 10 };
        assert_eq!(&unsigned_registers(&program, &program.functions[0])[..5],
            &[true, true, true, true, false]);
        let fixed = crate::emit_fixed_llvm(&program, "xtensa-esp-elf").unwrap();
        assert!(fixed.contains("icmp ult i32"));
        assert!(fixed.contains("add i32 %left_7, %right_7"));
        assert!(fixed.contains("call i32 @uvm_aot_checkpoint(ptr %ctx, i32 0, i32 4,"));
        assert!(!fixed.contains("call i32 @uvm_aot_add("));
    }

    #[test]
    fn post_increment_must_fit_even_when_last_body_entry_fits() {
        let mut program = bounded_loop();
        program.constants[0] = Constant::Number(f64::from(u32::MAX - 1));
        program.constants[1] = Constant::Number(f64::from(u32::MAX));
        program.constants[2] = Constant::Number(2.0);
        let result = unsigned_registers(&program, &program.functions[0]);
        assert!(!result[0] && !result[1]);
    }

    #[test]
    fn outer_reentry_cannot_reuse_a_single_trip_count_for_accumulator() {
        let mut program = bounded_loop();
        program.functions[0].blocks[9].operation = Operation::Jump { target: 1 };
        let result = unsigned_registers(&program, &program.functions[0]);
        assert!(!result[0] && !result[1]);
    }

    #[test]
    fn exit_test_must_dominate_every_backedge_path() {
        let mut program = bounded_loop();
        // A forward branch can skip the sole exit test, so its bound does not
        // constrain the loop even though the induction update is unconditional.
        program.functions[0].blocks.insert(
            4,
            Block {
                pc: 4,
                operation: Operation::Branch {
                    register: 5,
                    when_false: 7,
                },
                catch: None,
            },
        );
        for (pc, block) in program.functions[0].blocks.iter_mut().enumerate() {
            block.pc = pc;
        }
        program.functions[0].blocks[6].operation = Operation::Branch {
            register: 4,
            when_false: 10,
        };
        program.functions[0].blocks[9].operation = Operation::Jump { target: 4 };
        assert!(loop_ranges(&program, &program.functions[0], 4, 9).is_none());
    }

    #[test]
    fn negative_zero_and_rounded_constant_intermediates_never_seed_integer_proofs() {
        let mut program = bounded_loop();
        program.constants[0] = Constant::Number(-0.0);
        assert!(!unsigned_registers(&program, &program.functions[0])[0]);
        let state = [
            Some(Symbol::Constant(9_007_199_254_740_991)),
            Some(Symbol::Constant(2)),
        ];
        assert_eq!(symbol(&program, value(4, 0, 0, 1), &state), None);
    }

    #[test]
    fn guarded_parameters_never_acquire_integer_storage_from_later_assignments() {
        let mut program = bounded_loop();
        program.functions[0].arity = 1;
        let result = unsigned_registers(&program, &program.functions[0]);
        assert!(!result[0]);
        assert!(result[1]);
    }

    #[test]
    fn nonconvergence_cannot_revive_fixed_ranges_for_parameters() {
        let mut program = bounded_loop();
        program.functions[0].arity = 1;
        program.constants[2] = Constant::Number(2.0);
        program.functions[0].blocks.insert(
            4,
            Block {
                pc: 4,
                operation: value(0, 5, 2, 0),
                catch: None,
            },
        );
        program.functions[0].blocks.insert(
            9,
            Block {
                pc: 9,
                operation: value(6, 5, 5, 3),
                catch: None,
            },
        );
        for (pc, block) in program.functions[0].blocks.iter_mut().enumerate() {
            block.pc = pc;
        }
        program.functions[0].blocks[6].operation = Operation::Branch {
            register: 4,
            when_false: 11,
        };
        program.functions[0].blocks[10].operation = Operation::Jump { target: 5 };
        // The unrelated multiplicative cycle exceeds this optional analysis's
        // iteration allowance. Keep parameters unknown even when the loop
        // itself establishes a fixed range for a later assignment.
        assert_eq!(
            unsigned_registers(&program, &program.functions[0]),
            vec![false, true, true, true, false, false]
        );
    }

    #[test]
    fn widening_a_growing_sum_reaches_consumers_before_the_back_edge() {
        let mut program = bounded_loop();
        let f = &mut program.functions[0];
        // Sum += i. Read the old sum earlier in the block so the unknown
        // result needs an additional propagation pass to reach its user.
        f.blocks[6].operation = value(4, 0, 0, 1);
        f.blocks.insert(6, Block { pc: 6, operation: value(3, 5, 0, 0), catch: None });
        for (pc, block) in f.blocks.iter_mut().enumerate() { block.pc = pc; }
        f.blocks[5].operation = Operation::Branch { register: 4, when_false: 10 };
        assert_eq!(
            unsigned_registers(&program, &program.functions[0]),
            vec![false, true, true, true, false, false]
        );
    }
}
