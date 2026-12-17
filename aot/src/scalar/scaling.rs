// SilicTS Xtensa binary64 scaling. Project license not selected.
// The S3 does not have hardware binary64 arithmetic. A normal number times
// a positive power of two only changes its exponent if the result is normal.
// Keep the ordinary operation for subnormals, zero, overflow, infinity and
// NaNs, including any NaN payload handling of the target's soft-float ABI.
use super::{Constant, Function, Kind, Operation};
use std::fmt::Write;

fn shift(factor: f64, divide: bool) -> Option<i32> {
    if !factor.is_normal() || factor.is_sign_negative() || factor.to_bits() & ((1 << 52) - 1) != 0 {
        return None;
    }
    let delta = (factor.to_bits() >> 52) as i32 - 1023;
    (delta != 0).then_some(if divide { -delta } else { delta })
}

// Only spend the extra branch and cold instruction inside loops. Group
// boundaries exclude alternative entry points between CONST and arithmetic.
pub(super) fn regions(function: &Function) -> Vec<bool> {
    let mut first = usize::MAX;
    let mut hot = vec![false; function.blocks.len()];
    for block in function.blocks.iter().rev() {
        match block.operation {
            Operation::Jump { target }
            | Operation::Branch {
                when_false: target, ..
            } if target < block.pc => first = first.min(target),
            _ => {}
        }
        hot[block.pc] = first <= block.pc;
    }
    hot
}

pub(super) fn emit(
    out: &mut String,
    pc: usize,
    before: Operation,
    op: Operation,
    kinds: &[Kind],
    constants: &[Constant],
) -> bool {
    let Operation::Value {
        opcode: 0,
        a: literal,
        b: index,
        ..
    } = before
    else {
        return false;
    };
    let (a, b, c, divide) = match op {
        Operation::Value { opcode: code @ (6 | 7), a, b, c } => (a, b, c, code == 7),
        Operation::Value { opcode: 60, a, b, c } => {
            // Machine binary64 uses kind zero and packs the RHS into c.
            // f32 stays on the hardware path.
            let (0, selector @ (3 | 4), rhs) = crate::primitive::decode(c) else { return false };
            (a, b, rhs, selector == 4)
        }
        _ => return false,
    };
    let variable = if literal == c {
        b
    } else if !divide && literal == b {
        c
    } else {
        return false;
    };
    if variable == literal || kinds[a] != Kind::Number || kinds[variable] != Kind::Number {
        return false;
    }
    let Some(&Constant::Number(factor)) = constants.get(index) else {
        return false;
    };
    let Some(delta) = shift(factor, divide) else {
        return false;
    };
    let bias = 1 + (-delta).max(0);
    let span = 2046 - delta.abs();
    let delta_bits = i64::from(delta) << 52;
    let literal_bits = factor.to_bits();
    // A plain FP operation in this block can be speculated onto the hot
    // path, forcing an unconditional soft-float call even for normal inputs.
    let instruction = if divide { "div" } else { "mul" };
    writeln!(out, "  ; silicts-pc {pc}
  %scale_input_{pc} = load double, ptr %r{variable}
  %scale_bits_{pc} = bitcast double %scale_input_{pc} to i64
  %scale_hi_{pc} = lshr i64 %scale_bits_{pc}, 52
  %scale_n_{pc} = trunc i64 %scale_hi_{pc} to i32
  %scale_e_{pc} = and i32 %scale_n_{pc}, 2047
  %scale_lo_{pc} = sub i32 %scale_e_{pc}, {bias}
  %scale_ok_{pc} = icmp ult i32 %scale_lo_{pc}, {span}
  br i1 %scale_ok_{pc}, label %scale_fast_{pc}, label %scale_slow_{pc}, !prof !{{!\"branch_weights\", i32 2000, i32 1}}
scale_fast_{pc}:
  %scale_new_{pc} = add i64 %scale_bits_{pc}, {delta_bits}
  %scale_normal_{pc} = bitcast i64 %scale_new_{pc} to double
  br label %scale_end_{pc}
scale_slow_{pc}:
  %scale_other_{pc} = call double @uvm_aot_scale_slow_{instruction}(double %scale_input_{pc}, double 0x{literal_bits:016X})
  br label %scale_end_{pc}
scale_end_{pc}:
  %scalar_{pc} = phi double [ %scale_normal_{pc}, %scale_fast_{pc} ], [ %scale_other_{pc}, %scale_slow_{pc} ]
  store double %scalar_{pc}, ptr %r{a}
  store i1 true, ptr %dirty_{a}").unwrap();
    true
}

// Emit each local slow path once, and only when a surviving function
// references it. Keeping this call non-speculatable protects the fast edge.
pub(crate) fn finish(out: &mut String) {
    for op in ["mul", "div"] {
        let name = format!("@uvm_aot_scale_slow_{op}");
        if out.contains(&name) {
            writeln!(out, "\ndefine internal double {name}(double %x, double %factor) noinline cold {{\nentry:\n  %result = f{op} double %x, %factor\n  ret double %result\n}}").unwrap();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary64_scales_match_every_exponent_and_preserve_special_values() {
        for bad in [
            0.0,
            -0.0,
            -2.0,
            1.0,
            1.5,
            f64::NAN,
            f64::INFINITY,
            f64::from_bits(1),
        ] {
            assert_eq!(shift(bad, false), None);
        }
        for factor in [
            f64::MIN_POSITIVE,
            0.25,
            0.5,
            2.0,
            8.0,
            f64::from_bits(2046 << 52),
        ] {
            for divide in [true, false] {
                let delta = shift(factor, divide).unwrap();
                for exponent in 0i32..=2047 {
                    let fast =
                        ((exponent - 1 - (-delta).max(0)) as u32) < (2046 - delta.abs()) as u32;
                    assert_eq!(
                        fast,
                        (1..=2046).contains(&exponent) && (1..=2046).contains(&(exponent + delta))
                    );
                    if !fast {
                        continue;
                    }
                    for rest in [0, 1, (1 << 52) - 1, 1 << 63, 0x800a_bcde_9876_5432] {
                        let bits = ((exponent as u64) << 52) | rest;
                        let x = f64::from_bits(bits);
                        let scaled = if divide { x / factor } else { x * factor };
                        assert_eq!(bits.wrapping_add((delta as u64) << 52), scaled.to_bits());
                    }
                }
            }
        }
    }
}
