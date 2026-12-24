// SilicTS bounded unsigned range proofs. Project license not selected.
// These are optimizations of ordinary JS numbers, not changes to their type.
// All accepted operations remain exact binary64 integers without negative zero.
use crate::ir::{Function, Operation, Program};
use uvm_runtime::aot::Constant;

mod native;
pub(crate) use native::{for_each_proven_interval, machine_proofs, specialize_machine};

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
    // Exact ToUint32 bits only. The original number (including -0) must
    // still use binary64 storage and cannot enter unsigned arithmetic.
    Coerced(u32),
    Unknown,
}

impl Range {
    fn join(self, other: Self) -> Self {
        match (self, other) {
            (Self::Bottom, value) | (value, Self::Bottom) => value,
            (Self::Known(a, b), Self::Known(c, d)) => Self::Known(a.min(c), b.max(d)),
            (Self::Coerced(a), Self::Coerced(b)) if a == b => Self::Coerced(a),
            _ => Self::Unknown,
        }
    }
}

/// Largest magnitude whose every integer neighbour is an exact binary64
/// value (2^53 - 1). Integer facts of ordinary numbers stay within it.
pub(crate) const MAX_EXACT: i64 = 9_007_199_254_740_991;

fn integer(value: f64) -> Option<i64> {
    (value.is_finite()
        && value.fract() == 0.0
        && value.abs() <= MAX_EXACT as f64
        && (value != 0.0 || !value.is_sign_negative()))
    .then_some(value as i64)
}

/// An exact, non-negative-zero integer Number literal within +-(2^53 - 1).
pub(crate) fn exact_literal(program: &Program, index: usize) -> Option<i64> {
    match program.constants.get(index) {
        Some(Constant::Number(value)) => integer(*value),
        _ => None,
    }
}

fn literal(program: &Program, index: usize) -> Option<Symbol> {
    exact_literal(program, index).map(Symbol::Constant)
}

/// Passing tests of `v + offset < bound` (`<=` when inclusive) for the
/// header values `begin + k * step`, step > 0: ceil(max(distance, 0) / step)
/// with distance = bound + inclusive - offset - begin. An inclusive test
/// from its own bound (`i <= 0` from 0) passes once. A descending loop uses
/// the same formula on negated values. The single derivation shared by the
/// unsigned-slot proof below and by the integer loop versions (intloop.rs).
pub(crate) fn trip_count(
    begin: i128,
    offset: i128,
    bound: i128,
    inclusive: bool,
    step: i128,
) -> i128 {
    debug_assert!(step > 0);
    let distance = bound + i128::from(inclusive) - offset - begin;
    if distance <= 0 {
        0
    } else {
        (distance + step - 1) / step
    }
}

/// Exact integer constants reaching `header` from every forward entry, in
/// the prefix that the unsigned-slot proof uses. None if the prefix has a
/// handler, a second write slot or exceeds its bounded work. Unlike that
/// proof, a negated nonzero constant (`i = -1`) folds here, so a negative
/// literal start is known at compile time.
pub(crate) fn entry_constants(
    program: &Program,
    function: &Function,
    header: usize,
) -> Option<Vec<Option<i64>>> {
    let inputs = prefix_states(program, function, header, true)?;
    let state = inputs.get(header)?.as_ref()?;
    Some(
        state
            .iter()
            .map(|symbol| match symbol {
                Some(Symbol::Constant(value)) => Some(*value),
                _ => None,
            })
            .collect(),
    )
}

pub(crate) fn unsigned_literal(program: &Program, index: usize) -> Option<u32> {
    let Symbol::Constant(value) = literal(program, index)? else { return None };
    u32::try_from(value).ok()
}

fn literal_range(program: &Program, index: usize) -> Range {
    let Some(Constant::Number(value)) = program.constants.get(index) else {
        return Range::Unknown;
    };
    if let Some(word) = unsigned_literal(program, index) {
        return Range::Known(word, word);
    }
    Range::Coerced(uint32(*value))
}

// Same conversion as runtime::values::uint32, including infinities/NaN.
pub(crate) fn uint32(value: f64) -> u32 {
    if value.is_finite() {
        value.trunc().rem_euclid(4294967296.0) as u32
    } else {
        0
    }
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
            .filter(|value| value.abs() <= MAX_EXACT)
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
        90..=96 => {
            let Symbol::Constant(left) = state[b]? else {
                return None;
            };
            let right = if opcode == 93 {
                0
            } else {
                let Symbol::Constant(right) = state[c]? else {
                    return None;
                };
                right as u32
            };
            let word = bitwise_bits(opcode, left as u32, right);
            Some(Symbol::Constant(if opcode == 96 {
                i64::from(word)
            } else {
                i64::from(word as i32)
            }))
        }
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

/// NEG of an exact nonzero integer constant, which is exact too. NEG 0 is
/// -0, which no integer represents, so it never folds.
fn negated(operation: Operation, state: &[Option<Symbol>]) -> Option<Symbol> {
    match operation {
        Operation::Value { opcode: 13, b, .. } => match state[b] {
            Some(Symbol::Constant(value)) if value != 0 => Some(Symbol::Constant(-value)),
            _ => None,
        },
        _ => None,
    }
}

fn merge(slot: &mut Option<Vec<Option<Symbol>>>, state: &[Option<Symbol>]) -> bool {
    if let Some(previous) = slot {
        let mut changed = false;
        for (old, new) in previous.iter_mut().zip(state) {
            if old.is_some() && old != new {
                *old = None;
                changed = true;
            }
        }
        changed
    } else {
        *slot = Some(state.to_vec());
        true
    }
}

// A previous loop can widen its own counter without tainting a later
// independent counter. Keep every predecessor, including earlier back edges,
// and use the converged incoming state for each preheader assignment.
type PrefixStates = Vec<Option<Vec<Option<Symbol>>>>;
fn prefix(program: &Program, function: &Function, end: usize) -> Option<PrefixStates> {
    prefix_states(program, function, end, false)
}

/// `prefix`, optionally folding negated constants (`negated`). The
/// unsigned-slot proof keeps `negate` off, so its results are unchanged.
fn prefix_states(
    program: &Program,
    function: &Function,
    end: usize,
    negate: bool,
) -> Option<PrefixStates> {
    let mut inputs = vec![None; end + 1];
    inputs[0] = Some(vec![None; function.registers]);
    let mut work = std::collections::VecDeque::from([0]);
    let mut queued = vec![false; end + 1];
    let mut fuel = (end + 1) * 8;
    while let Some(pc) = work.pop_front() {
        fuel = fuel.checked_sub(1)?;
        queued[pc] = false;
        if pc == end { continue; }
        let mut state = inputs[pc].clone()?;
        let block = &function.blocks[pc];
        let mut enter = |target: usize, state: &[Option<Symbol>]| {
            if target <= end && merge(&mut inputs[target], state) && !queued[target] {
                queued[target] = true;
                work.push_back(target);
            }
        };
        // An operation that fails has not written its result.
        if let Some(catch) = block.catch {
            let mut caught = state.clone();
            caught[catch.register] = None;
            enter(catch.block, &caught);
        }
        let [first, second] = crate::values::writes(block.operation);
        if let Some(reg) = first {
            state[reg] = symbol(program, block.operation, &state)
                .or_else(|| negate.then(|| negated(block.operation, &state)).flatten());
        }
        if let Some(reg) = second { state[reg] = None; }
        crate::values::successors(function, pc, |target| enter(target, &state));
    }
    Some(inputs)
}

pub(crate) fn loop_iterations(program: &Program, function: &Function, start: usize, end: usize) -> Option<usize> {
    analyze_loop(program, function, start, end).map(|(_, count)| count)
}

fn loop_ranges(program: &Program, function: &Function, start: usize, end: usize) -> Option<Vec<Range>> {
    analyze_loop(program, function, start, end).map(|(ranges, _)| ranges)
}

fn analyze_loop(
    program: &Program,
    function: &Function,
    start: usize,
    end: usize,
) -> Option<(Vec<Range>, usize)> {
    if start == 0 || end <= start {
        return None;
    }
    let inputs_before = prefix(program, function, start)?;
    let initial = inputs_before[start].as_ref()?;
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
        let [first, second] = crate::values::writes(block.operation);
        if second.is_some() { return None; }
        if let Some(register) = first {
            written[register] = true;
        }
        if let Some(catch) = block.catch {
            written[catch.register] = true;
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
        // An error leaves the loop early or enters a handler further down.
        if let Some(catch) = block.catch {
            observed.push((catch.register, None));
            if (start..=end).contains(&catch.block) {
                if catch.block <= pc {
                    return None;
                }
                let mut caught = state.clone();
                caught[catch.register] = None;
                merge(&mut inputs[catch.block - start], &caught);
                checked_inputs[catch.block - start] =
                    Some(checked_inputs[catch.block - start].unwrap_or(true) && checked);
            }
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
    let iterations = trip_count(
        i128::from(begin),
        i128::from(offset),
        i128::from(bound),
        inclusive,
        i128::from(step),
    );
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
                if low + i128::from(*delta) < -i128::from(MAX_EXACT)
                    || high + i128::from(*delta) > i128::from(MAX_EXACT)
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
            if (start..=end).contains(&block.pc)
                || !crate::values::writes(block.operation).contains(&Some(register)) {
                continue;
            }
            if block.pc >= start {
                valid = false;
                break;
            }
            let Some(before) = inputs_before[block.pc].as_ref() else {
                valid = false;
                break;
            };
            if let Some(Symbol::Constant(value)) = symbol(program, block.operation, before) {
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
    Some((result, iterations as usize))
}

// Normalized Number bitwise operations take register inputs. All except
// >>> produce signed i32 numbers. A sign bit must never become a large
// positive number just because its bit pattern fits in an LLVM i32.
fn bitwise_bits(opcode: u8, x: u32, y: u32) -> u32 {
    match opcode {
        90 => x & y,
        91 => x | y,
        92 => x ^ y,
        93 => !x,
        94 => x << (y & 31),
        95 => ((x as i32) >> (y & 31)) as u32,
        96 => x >> (y & 31),
        _ => unreachable!(),
    }
}

fn bitwise_range(opcode: u8, left: Range, right: Range) -> Range {
    let bits = |range| match range {
        Range::Bottom => None,
        Range::Known(lo, hi) => Some((lo, hi)),
        Range::Coerced(word) => Some((word, word)),
        Range::Unknown => Some((0, u32::MAX)),
    };
    let (Some((a, b)), Some((c, d))) = (bits(left), bits(right)) else {
        return Range::Bottom;
    };
    let signed_max = i32::MAX as u32;
    if a == b && c == d {
        let word = bitwise_bits(opcode, a, c);
        return if opcode == 96 || word <= signed_max {
            Range::Known(word, word)
        } else {
            Range::Coerced(word)
        };
    }

    // Shift counts wrap every 32 values. Across a boundary use all counts.
    let (min_shift, max_shift) = if c >> 5 == d >> 5 {
        (c & 31, d & 31)
    } else {
        (0, 31)
    };
    match opcode {
        90 if b.min(d) <= signed_max => Range::Known(0, b.min(d)),
        91 | 92 if b.max(d) <= signed_max => {
            // Both sign bits are clear. Every bit through the highest
            // possible set bit of either input may be present.
            let bound = b.max(d);
            let high = u32::MAX.checked_shr(bound.leading_zeros()).unwrap_or(0);
            Range::Known(if opcode == 91 { a.max(c) } else { 0 }, high)
        }
        92 if a.min(c) > signed_max => Range::Known(0, signed_max),
        93 if a > signed_max => Range::Known(!b, !a),
        94 if b <= signed_max >> max_shift => Range::Known(a << min_shift, b << max_shift),
        95 if b <= signed_max => Range::Known(a >> max_shift, b >> min_shift),
        96 => Range::Known(a >> max_shift, b >> min_shift),
        _ => Range::Unknown,
    }
}

fn numeric_range(opcode: u8, left: Range, right: Range) -> Range {
    match (left, right) {
        (Range::Unknown | Range::Coerced(_), _) | (_, Range::Unknown | Range::Coerced(_)) => {
            Range::Unknown
        }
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

fn value_range(program: &Program, op: Operation, read: impl Fn(usize) -> Range) -> Range {
    let Operation::Value { opcode, b, c, .. } = op else {
        return Range::Unknown;
    };
    match opcode {
        0 => literal_range(program, b),
        3 => read(b),
        4..=8 => numeric_range(opcode, read(b), read(c)),
        // CLASS_TAG only succeeds for an immutable, positive u32 class ID.
        55 if b == 218 && c >> 16 == 1 => Range::Known(1, u32::MAX),
        93 => bitwise_range(opcode, read(b), Range::Known(0, 0)),
        90..=96 => bitwise_range(opcode, read(b), read(c)),
        _ => Range::Unknown,
    }
}

// Trace a bounded scalar loop, including fused generators. A done flag
// commonly joins two paths at AWAIT, so a single affine exit test cannot
// describe it. Trace only integer/boolean facts. Never execute application
// code or specialize on the value delivered by an await. Code size and
// runtime trip counts are unchanged.
#[derive(Clone, Copy)]
enum Fact {
    Number(Range),
    Flag(bool),
    Opaque,
}

impl Fact {
    fn range(self) -> Range {
        match self {
            Self::Number(range) => range,
            _ => Range::Unknown,
        }
    }
}

fn fact(program: &Program, op: Operation, state: &[Fact]) -> Fact {
    use Fact::*;
    let Operation::Value { opcode, b, c, .. } = op else { return Opaque };
    match opcode {
        0 => match program.constants.get(b) {
            Some(Constant::Bool(x)) => Flag(*x),
            _ => Number(literal_range(program, b)),
        },
        3 => state[b],
        4..=6 | 90..=96 => Number(value_range(program, op, |reg| state[reg].range())),
        9..=11 => {
            // A mask can bound an opaque input without revealing its value.
            // Follow a branch only when both operands are exact.
            let (Range::Known(x, hi_x), Range::Known(y, hi_y)) =
                (state[b].range(), state[c].range())
            else {
                return Opaque;
            };
            if x != hi_x || y != hi_y {
                return Opaque;
            }
            match opcode {
                9 => Flag(x == y),
                10 => Flag(x < y),
                _ => Flag(x <= y),
            }
        }
        12 => match state[b] { Flag(x) => Flag(!x), _ => Opaque },
        _ => Opaque,
    }
}

fn trace_writes(
    program: &Program, function: &Function, start: usize, end: usize, fuel: &mut usize,
) -> Option<Vec<Range>> {
    use Fact::*;
    if function.is_generator || function.verified_tags.is_empty()
        || *fuel == 0 || start == 0 || end <= start
    {
        return None;
    }
    // Start with no facts at the last join before the loop. An outer
    // backedge must pass through that same straight-line initializer.
    // Never carry facts from one outer iteration to the next.
    let mut entry = 0;
    for block in &function.blocks {
        if crate::values::writes(block.operation)[1].is_some() { return None; }
        if let Some(catch) = block.catch {
            // An error outside of the loop must not enter it. An outer loop
            // can start again at its handler.
            if (start..=end).contains(&block.pc) || (start..=end).contains(&catch.block) { return None; }
            if catch.block < start { entry = entry.max(catch.block); }
        }
        if block.pc == end { continue; }
        let target = match block.operation {
            Operation::Jump { target } | Operation::Branch { when_false: target, .. } => target,
            _ => continue,
        };
        if block.pc < start {
            if (start..=end).contains(&target) { return None; }
            if target < start { entry = entry.max(target); }
            entry = entry.max(block.pc + 1);
        } else if block.pc > end {
            if (start..=end).contains(&target) { return None; }
            if target < start { entry = entry.max(target); }
        } else if target <= block.pc {
            return None;
        }
    }
    let mut state = vec![Opaque; function.registers];
    let mut ranges = vec![Range::Bottom; end + 1];
    let mut pc = entry;
    while pc <= end {
        *fuel = fuel.checked_sub(1)?;
        let op = function.blocks[pc].operation;
        if pc >= start
            // Sequence and JSON reads produce opaque values on success.
            // Their failure exits the loop, since handlers are excluded.
            && !matches!(op, Operation::Value { opcode: 0 | 3..=6 | 9..=12 | 42 | 81 | 90..=96, .. }
            | Operation::Value { opcode: 55, b: 209, .. } | Operation::ProvenUnwrap
            | Operation::Poll | Operation::Jump { .. } | Operation::Branch { .. })
        {
            return None;
        }
        if let Some(reg) = destination(op) {
            state[reg] = fact(program, op, &state);
            ranges[pc] = ranges[pc].join(state[reg].range());
        }
        pc = match op {
            Operation::Jump { target } => target,
            Operation::Branch { register, when_false } => match state[register] {
                Flag(true) => pc + 1,
                Flag(false) => when_false,
                _ => return None,
            },
            Operation::Return { .. } | Operation::Panic { .. } | Operation::Throw { .. } => return None,
            _ => pc + 1,
        };
    }
    Some(ranges)
}

// A slot can be reset and reused by several independent loops. Aggregate
// facts by instruction first. A partial trace, skipped write, opaque value
// or incoming parameter must never justify narrowing the entire slot.
fn covered_registers(function: &Function, writes: &[Range]) -> Vec<Range> {
    let mut ranges = vec![Range::Bottom; function.registers];
    for block in &function.blocks {
        if let Some(reg) = destination(block.operation) {
            let range = match writes.get(block.pc) {
                Some(r @ Range::Known(..)) => *r,
                _ => Range::Unknown,
            };
            ranges[reg] = ranges[reg].join(range);
        }
    }
    for (reg, range) in ranges.iter_mut().enumerate() {
        if reg < function.arity || !matches!(range, Range::Known(..)) {
            *range = Range::Bottom;
        }
    }
    ranges
}

pub(crate) fn unsigned_registers(program: &Program, function: &Function) -> Vec<bool> {
    // Bound optional optimization work independently of package validity. Large
    // or complex functions keep the fully correct binary64 native lowering.
    if function.blocks.len() > 4096 {
        return vec![false; function.registers];
    }
    let mut fixed = vec![Range::Bottom; function.registers];
    let mut writes = vec![Range::Bottom; function.blocks.len()];
    let mut fuel = 131_072usize;
    for block in &function.blocks {
        if let Operation::Jump { target } = block.operation {
            if target >= block.pc { continue; }
            if let Some(trace) = trace_writes(program, function, target, block.pc, &mut fuel) {
                for (slot, range) in writes.iter_mut().zip(trace) {
                    *slot = slot.join(range);
                }
            }
            if let Some(ranges) = loop_ranges(program, function, target, block.pc) {
                for (slot, range) in fixed.iter_mut().zip(ranges) {
                    *slot = slot.join(range);
                }
            }
        }
    }
    for (slot, range) in fixed.iter_mut().zip(covered_registers(function, &writes)) {
        *slot = slot.join(range);
    }
    let mut ranges = fixed.clone();
    for range in ranges.iter_mut().take(function.arity) {
        *range = Range::Unknown;
    }
    for block in &function.blocks {
        if let Some(catch) = block.catch {
            ranges[catch.register] = Range::Unknown;
        }
        // YIELD also assigns the next/return/throw discriminator. Its
        // implicit resume write is absent from destination(), so neither
        // a previous constant nor an unseeded slot may narrow its users.
        if let Operation::Value { opcode: 63, c, .. } = block.operation {
            ranges[c & 0xffff] = Range::Unknown;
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
            let value = value_range(program, block.operation, |reg| ranges[reg]);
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
                bindings: Default::default(),
                captures: 0,
                is_async: false,

                is_generator: false,
                receives_this: false,
                rest_index: None,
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
    fn bitwise_conversions_do_not_narrow_the_original_number() {
        use Range::{Coerced, Known, Unknown};
        let mut p = bounded_loop();
        for (value, word) in [
            (-0.0, 0),
            (f64::NEG_INFINITY, 0),
            (f64::NAN, 0),
            (-1.75, u32::MAX),
            (4294967297.5, 1),
        ] {
            p.constants[0] = Constant::Number(value);
            let raw = literal_range(&p, 0);
            assert_eq!(raw, Coerced(word));
            assert_eq!(numeric_range(4, raw, Known(0, 0)), Unknown);
            assert_eq!(bitwise_range(96, raw, Known(0, 0)), Known(word, word));
        }
        let minus_one = Coerced(u32::MAX);
        let one = Known(1, 1);
        assert_eq!(bitwise_range(90, minus_one, one), one);
        assert_eq!(bitwise_range(91, minus_one, one), minus_one);
        assert_eq!(bitwise_range(92, minus_one, one), Coerced(u32::MAX - 1));
        let unary = value(93, 0, 0, usize::MAX);
        assert_eq!(value_range(&p, unary, |i| [minus_one][i]), Known(0, 0));
        assert_eq!(bitwise_range(94, one, minus_one), Coerced(1 << 31));
        assert_eq!(bitwise_range(95, minus_one, Known(33, 33)), minus_one);
        assert_eq!(bitwise_range(96, minus_one, minus_one), one);
        let constants = [Some(Symbol::Constant(-1))];
        assert_eq!(symbol(&p, unary, &constants), Some(Symbol::Constant(0)));
        assert_eq!(symbol(&p, value(95, 0, 0, 0), &constants), constants[0]);
    }

    #[test]
    fn bitwise_ranges_respect_the_sign_bit_and_wrapping_shift_counts() {
        use Range::{Known, Unknown};
        let one = Known(1, 1);
        let small = Known(4, 7);
        let large = Known(1 << 31, u32::MAX);
        let wrapped = Known(31, 32);
        assert_eq!(bitwise_range(90, Unknown, one), Known(0, 1));
        assert_eq!(bitwise_range(90, one, Unknown), Known(0, 1));
        assert_eq!(bitwise_range(90, large, large), Unknown);
        assert_eq!(bitwise_range(91, small, one), small);
        assert_eq!(bitwise_range(92, small, one), Known(0, 7));
        assert_eq!(bitwise_range(91, small, large), Unknown);
        assert_eq!(bitwise_range(92, large, one), Unknown);
        assert_eq!(
            bitwise_range(93, large, Known(0, 0)),
            Known(0, i32::MAX as u32)
        );
        assert_eq!(bitwise_range(94, small, Known(33, 34)), Known(8, 28));
        assert_eq!(bitwise_range(94, one, wrapped), Unknown);
        assert_eq!(bitwise_range(95, small, one), Known(2, 3));
        assert_eq!(bitwise_range(95, large, wrapped), Unknown);
        assert_eq!(bitwise_range(96, large, wrapped), Known(1, u32::MAX));
        assert_eq!(bitwise_range(96, Unknown, Unknown), Known(0, u32::MAX));
    }

    #[test]
    fn bounded_masked_sum_tracks_values_and_rejects_overflow() {
        let mut program = bounded_loop();
        let f = &mut program.functions[0];
        f.verified_tags = vec![None; f.registers];
        f.blocks[5].operation = Operation::Branch {
            register: 4,
            when_false: 10,
        };
        f.blocks[6].operation = value(4, 0, 0, 5); // sum += i & 1
        f.blocks.insert(
            6,
            Block {
                pc: 6,
                operation: value(90, 5, 1, 3),
                catch: None,
            },
        );
        for (pc, block) in f.blocks.iter_mut().enumerate() {
            block.pc = pc;
        }
        let trace = |p: &Program| {
            let f = &p.functions[0];
            covered_registers(f, &trace_writes(p, f, 4, 9, &mut 256).unwrap())
        };
        let ranges = trace(&program);
        assert_eq!(ranges[5], Range::Known(0, 1));
        assert_eq!(ranges[0], Range::Known(0, 5));
        assert!(unsigned_registers(&program, &program.functions[0])[0]);

        program
            .constants
            .push(Constant::Number(f64::from(u32::MAX)));
        program.functions[0].blocks[0].operation = value(0, 0, 3, 0);
        assert_eq!(trace(&program)[0], Range::Bottom);
        assert!(!unsigned_registers(&program, &program.functions[0])[0]);
    }

    #[test]
    fn masked_opaque_value_is_bounded_but_cannot_decide_a_branch() {
        let p = bounded_loop();
        let mut state = [Fact::Opaque, Fact::Number(Range::Known(1, 1))];
        state[0] = fact(&p, value(90, 0, 0, 1), &state);
        assert_eq!(state[0].range(), Range::Known(0, 1));
        assert!(matches!(fact(&p, value(10, 0, 0, 1), &state), Fact::Opaque));
    }

    #[test]
    fn trace_tracks_private_accumulators_and_keeps_await_results_opaque() {
        let mut program = bounded_loop();
        let function = &mut program.functions[0];
        function.is_async = true;
        function.verified_tags = vec![None; 6];
        function.blocks[6].operation = value(4, 0, 0, 1); // triangular sum
        function.blocks.insert(8, Block { pc: 8, operation: value(42, 5, 4, 0), catch: None });
        function.blocks[5].operation = Operation::Branch { register: 4, when_false: 10 };
        for (pc, b) in function.blocks.iter_mut().enumerate() { b.pc = pc; }
        let trace = |p: &Program, fuel: &mut usize| {
            trace_writes(p, &p.functions[0], 4, 9, fuel).map(|t| covered_registers(&p.functions[0], &t))
        };
        let ranges = trace(&program, &mut 256).unwrap();
        assert_eq!(ranges[0], Range::Known(0, 45));
        assert_eq!(ranges[1], Range::Known(0, 10));
        assert_eq!(ranges[5], Range::Bottom);
        assert!(trace(&program, &mut 8).is_none());
        program.constants[1] = Constant::Number(100_000.0);
        assert_eq!(trace(&program, &mut 700_000).unwrap()[0], Range::Bottom);
        program.constants[1] = Constant::Number(10.0);
        program.functions[0].blocks[8].operation = value(42, 1, 4, 0);
        assert!(trace(&program, &mut 256).is_none());
        program.functions[0].blocks[8].operation = value(42, 5, 4, 0);
        program.functions[0].blocks[10].operation = Operation::Jump { target: 4 };
        assert!(trace(&program, &mut 256).is_none());
    }

    #[test]
    fn independent_reads_cannot_prove_a_numeric_result_or_bound() {
        for op in [value(81, 0, 5, 1), value(55, 0, 209, 2 << 16)] {
            let mut p = bounded_loop();
            let f = &mut p.functions[0];
            f.verified_tags = vec![None; 6];
            f.blocks[6].operation = op;
            let ranges = unsigned_registers(&p, &p.functions[0]);
            assert!(!ranges[0] && ranges[1]);
            p.functions[0].blocks[4].operation = value(10, 4, 0, 2);
            assert!(trace_writes(&p, &p.functions[0], 4, 8, &mut 256).is_none());
        }
    }

    #[test]
    fn nested_trace_requires_reset_on_every_outer_entry() {
        let mut p = bounded_loop();
        p.functions[0].verified_tags = vec![None; 6];
        let trace = |p: &Program| {
            trace_writes(p, &p.functions[0], 4, 8, &mut 256)
                .map(|writes| covered_registers(&p.functions[0], &writes))
        };
        p.functions[0].blocks[9].operation = Operation::Jump { target: 0 };
        assert_eq!(trace(&p).unwrap()[1], Range::Known(0, 10));
        p.functions[0].blocks[9].operation = Operation::Branch { register: 5, when_false: 1 };
        let ranges = trace(&p).unwrap();
        assert_eq!(ranges[0], Range::Bottom, "sum carries across outer iterations");
        assert_eq!(ranges[1], Range::Known(0, 10));
        for target in [2, 4, 6, 8] {
            p.functions[0].blocks[9].operation = Operation::Jump { target };
            assert!(trace(&p).is_none(), "outer edge bypasses the reset at {target}");
        }
    }

    #[test]
    fn bounded_sums_require_exact_coverage_of_every_write() {
        let mut p = bounded_loop();
        let f = &mut p.functions[0];
        f.verified_tags = vec![None; f.registers];
        f.blocks[6].operation = value(4, 0, 0, 1);
        // Reset and accumulate into the same slot after a separate loop.
        f.blocks.pop();
        for operation in [
            value(0, 0, 0, 0), value(0, 1, 0, 0), value(0, 2, 1, 0), value(0, 3, 2, 0),
            value(10, 4, 1, 2), Operation::Branch { register: 4, when_false: 18 },
            value(4, 0, 0, 1), value(4, 1, 1, 3), Operation::Jump { target: 13 },
            Operation::Return { register: 0 },
        ] {
            f.blocks.push(Block { pc: f.blocks.len(), operation, catch: None });
        }
        let narrowed = |p: &Program| unsigned_registers(p, &p.functions[0])[0];
        assert!(narrowed(&p));
        p.functions[0].blocks[9].operation = value(3, 0, 5, 0);
        assert!(!narrowed(&p), "unproved reset");
        p.functions[0].blocks[9].operation = value(0, 0, 0, 0);
        p.functions[0].blocks[18].operation = value(3, 0, 5, 0);
        assert!(!narrowed(&p), "write outside either trace");
        p.functions[0].blocks[18].operation = Operation::Return { register: 0 };
        p.constants[0] = Constant::Number(-0.0);
        assert!(!narrowed(&p), "negative zero");
        p.constants[0] = Constant::Number(0.0);
        p.functions[0].blocks[6].operation = value(5, 0, 0, 1);
        assert!(!narrowed(&p), "subtraction underflows");
    }

    #[test]
    fn previous_loop_widens_its_own_counter_only() {
        let mut p = bounded_loop();
        let f = &mut p.functions[0];
        f.blocks.splice(0..0, [
            Block { pc: 0, operation: value(0, 5, 0, 0), catch: None },
            Block { pc: 1, operation: value(0, 3, 2, 0), catch: None },
            Block { pc: 2, operation: value(4, 5, 5, 3), catch: None },
            Block { pc: 3, operation: value(10, 4, 5, 3), catch: None },
            Block { pc: 4, operation: Operation::Branch { register: 4, when_false: 2 }, catch: None },
        ]);
        for (pc, b) in f.blocks.iter_mut().enumerate() { b.pc = pc; }
        f.blocks[10].operation = Operation::Branch { register: 4, when_false: 14 };
        f.blocks[13].operation = Operation::Jump { target: 9 };
        let f = &p.functions[0];
        let facts = prefix(&p, f, 9).unwrap();
        assert_eq!(facts[9].as_ref().unwrap()[5], None);
        // The affine proof includes a conservative post-increment at exit.
        assert_eq!(loop_ranges(&p, f, 9, 13).unwrap()[1], Range::Known(0, 11));
        p.functions[0].blocks[6].operation = value(3, 1, 5, 0);
        assert!(loop_ranges(&p, &p.functions[0], 9, 13).is_none());
    }

    #[test]
    fn an_error_edge_carries_the_values_before_the_instruction() {
        // A call in front of the loop fails into the loop header.
        let mut p = bounded_loop();
        let f = &mut p.functions[0];
        f.blocks.insert(4, Block {
            pc: 4,
            operation: Operation::Call { target: 0, destination: 3, arguments: 5 },
            catch: Some(crate::ir::CatchTarget { block: 5, register: 5 }),
        });
        for (pc, b) in f.blocks.iter_mut().enumerate() { b.pc = pc; }
        f.blocks[6].operation = Operation::Branch { register: 4, when_false: 10 };
        f.blocks[9].operation = Operation::Jump { target: 5 };
        let constant = |p: &Program, register: usize| entry_constants(p, &p.functions[0], 5).unwrap()[register];
        assert_eq!([constant(&p, 1), constant(&p, 2)], [Some(0), Some(10)]);
        // The step is the literal after a failure and the result otherwise.
        assert_eq!(constant(&p, 3), None);
        // The handler receives an object in its register.
        p.functions[0].blocks[4].catch = Some(crate::ir::CatchTarget { block: 5, register: 2 });
        p.functions[0].blocks[4].operation = Operation::Call { target: 0, destination: 5, arguments: 5 };
        assert_eq!([constant(&p, 2), constant(&p, 3)], [None, Some(1)]);
    }

    #[test]
    fn a_loop_keeps_its_ranges_when_an_error_leaves_it() {
        let build = |handler: usize, register: usize| {
            let mut p = bounded_loop();
            let f = &mut p.functions[0];
            f.blocks.insert(6, Block {
                pc: 6,
                operation: Operation::Call { target: 0, destination: 5, arguments: 5 },
                catch: Some(crate::ir::CatchTarget { block: handler, register }),
            });
            for (pc, b) in f.blocks.iter_mut().enumerate() { b.pc = pc; }
            f.blocks[5].operation = Operation::Branch { register: 4, when_false: 10 };
            p
        };
        let counter = |p: &Program| loop_ranges(p, &p.functions[0], 4, 9).map(|ranges| ranges[1]);
        // Out of the loop, or to the counter step further down in it.
        assert_eq!(counter(&build(10, 5)), Some(Range::Known(0, 11)));
        assert_eq!(counter(&build(8, 5)), Some(Range::Known(0, 11)));
        // The handler overwrites the counter.
        assert!(!matches!(counter(&build(8, 1)), Some(Range::Known(..))));
        // A handler further up runs parts of the round again.
        assert_eq!(counter(&build(6, 5)), None);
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
