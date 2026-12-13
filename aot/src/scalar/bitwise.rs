// SilicTS native Number bitwise lowering. Project license not selected.
use super::{Constant, Function, Kind, Operation, Program};
use crate::ir::Block;
use std::fmt::Write;

/// A private operand view for scalar and integer proofs only. Keep the original
/// VALUE_OP for liveness, strict execution, and all unproven or BigInt sites.
pub(super) fn decode(op: Operation) -> Operation {
    if let Operation::Value {
        opcode: 55,
        a,
        b: selector @ 37..=43,
        c,
    } = op
    {
        let unary = selector == 40;
        if c >> 16 == if unary { 1 } else { 2 } {
            let first = c & 0xffff;
            return Operation::Value {
                opcode: 90 + (selector - 37) as u8,
                a,
                b: first,
                c: if unary { 0 } else { first + 1 },
            };
        }
    }
    op
}

fn sites(function: &Function) -> impl Iterator<Item = usize> + '_ {
    function.blocks.iter().filter_map(|block| {
        matches!(
            block.operation,
            Operation::Value {
                opcode: 55,
                b: 37..=43,
                ..
            }
        )
        .then_some(block.pc)
    })
}

pub(crate) fn present(function: &Function) -> bool {
    sites(function).next().is_some()
}

pub(crate) fn all_native(function: &Function, analysis: &super::Analysis) -> bool {
    sites(function).all(|pc| analysis.pure[pc])
}

pub(super) fn unsigned_registers(
    program: &Program,
    function: &Function,
    kinds: &[Kind],
) -> Vec<bool> {
    if !present(function) {
        return crate::integer::unsigned_registers(program, function);
    }
    let mut normalized = function.clone();
    for block in &mut normalized.blocks {
        // Never use a BigInt or unresolved operation to infer a numeric loop bound.
        if let Operation::Value {
            opcode: 55,
            a,
            b: 37..=43,
            ..
        } = block.operation
        {
            if kinds[a] == Kind::Number {
                block.operation = decode(block.operation);
            }
        }
    }
    crate::integer::unsigned_registers(program, &normalized)
}

/// Look through copies in this straight-line group only. A shift or mask
/// consuming another bitwise result needs the original low word, even when
/// the same value must also be available as a signed Number for other users.
fn word(
    prefix: &[Block],
    mut reg: usize,
    constants: &[Constant],
    kinds: &[Kind],
) -> Option<String> {
    let mut negative = false;
    for block in prefix.iter().rev().take(64) {
        if !crate::values::writes(block.operation).contains(&Some(reg)) {
            continue;
        }
        match decode(block.operation) {
            // Dense array counters may have narrowed after their copies were typed.
            Operation::Value { opcode: 3, b, .. }
                if !negative && kinds[b] == Kind::UInt32 && kinds[reg] == Kind::Number =>
            {
                return Some(format!("%left_{}", block.pc));
            }
            Operation::Value { opcode: 3, b, .. } => reg = b,
            Operation::Value { opcode: 13, b, .. } => {
                negative = !negative;
                reg = b;
            }
            Operation::Value { opcode: 0, b, .. } => {
                let Constant::Number(value) = constants[b] else {
                    return None;
                };
                return Some(
                    crate::integer::uint32(if negative { -value } else { value }).to_string(),
                );
            }
            Operation::Value {
                opcode: 90..=96, ..
            } if !negative => return Some(format!("%bits_{}", block.pc)),
            _ => return None,
        }
    }
    None
}

pub(super) fn emit(
    out: &mut String,
    op: Operation,
    kinds: &[Kind],
    pc: usize,
    prefix: &[Block],
    constants: &[Constant],
) -> String {
    let Operation::Value { opcode, a, b, c } = op else {
        unreachable!()
    };
    let mut operand = |side: &str, reg: usize| {
        if let Some(bits) = word(prefix, reg, constants, kinds) {
            return bits;
        }
        let name = format!("%bits_{side}_{pc}");
        if kinds[reg] == Kind::UInt32 {
            writeln!(out, "  {name} = load i32, ptr %r{reg}").unwrap();
        } else {
            debug_assert_eq!(kinds[reg], Kind::Number);
            writeln!(out, "  {name}_fp = load double, ptr %r{reg}").unwrap();
            writeln!(
                out,
                "  {name} = call i32 @silicts_to_uint32(double {name}_fp)"
            )
            .unwrap();
        }
        name
    };
    let left = operand("left", b);
    let mut right = if opcode == 93 {
        "-1".to_string()
    } else {
        operand("right", c)
    };
    let code = match opcode {
        90 => "and",
        91 => "or",
        92 | 93 => "xor",
        94 => "shl",
        95 => "ashr",
        96 => "lshr",
        _ => unreachable!(),
    };
    if opcode >= 94 {
        writeln!(out, "  %shift_{pc} = and i32 {right}, 31").unwrap();
        right = format!("%shift_{pc}");
    }
    writeln!(out, "  %bits_{pc} = {code} i32 {left}, {right}").unwrap();
    if kinds[a] == Kind::UInt32 {
        format!("%bits_{pc}")
    } else {
        let cast = if opcode == 96 { "uitofp" } else { "sitofp" };
        writeln!(out, "  %scalar_{pc} = {cast} i32 %bits_{pc} to double").unwrap();
        format!("%scalar_{pc}")
    }
}

// Exact ECMAScript ToUint32, without fmod, library calls or out-of-range
// floating conversions. Split the 53-bit significand into two 32-bit words.
// Magnitudes below 1 truncate to zero. At exponent 84 every binary64 is
// divisible by 2^32. This also excludes infinity and NaN. Each path shifts
// by 0..31, including the boundaries at exponents 20 and 52.
pub(crate) fn finish(out: &mut String) {
    if !out.contains("call i32 @silicts_to_uint32(") {
        return;
    }
    out.push_str(
        r#"
define internal i32 @silicts_to_uint32(double %x) nounwind {
entry:
  %bits = bitcast double %x to i64
  %top = lshr i64 %bits, 32
  %hi = trunc i64 %top to i32
  %lo = trunc i64 %bits to i32
  %biased = lshr i32 %hi, 20
  %field = and i32 %biased, 2047
  %exp = sub i32 %field, 1023
  %valid = icmp ult i32 %exp, 84
  br i1 %valid, label %finite, label %zero
zero:
  ret i32 0
finite:
  %fraction = and i32 %hi, 1048575
  %mantissa = or i32 %fraction, 1048576
  %small = icmp ult i32 %exp, 21
  br i1 %small, label %upper, label %wide
upper:
  %drop = sub i32 20, %exp
  %a = lshr i32 %mantissa, %drop
  br label %sign
wide:
  %large = icmp uge i32 %exp, 52
  br i1 %large, label %lower, label %both
lower:
  %pad = sub i32 %exp, 52
  %b = shl i32 %lo, %pad
  br label %sign
both:
  %l = sub i32 %exp, 20
  %r = sub i32 52, %exp
  %u = shl i32 %mantissa, %l
  %v = lshr i32 %lo, %r
  %c = or i32 %u, %v
  br label %sign
sign:
  %mag = phi i32 [ %a, %upper ], [ %b, %lower ], [ %c, %both ]
  %negative = icmp slt i32 %hi, 0
  %negated = sub i32 0, %mag
  %value = select i1 %negative, i32 %negated, i32 %mag
  ret i32 %value
}
"#,
    );
}
