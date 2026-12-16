// SilicTS nontrapping scalar casts. Project license not selected.
use super::{primitive, Kind};
use std::fmt::Write;

/// Only accept casts that cannot fail for *any* input with this representation.
/// Checked narrowing, negative-to-unsigned conversions and float-to-integer
/// conversions keep their original trap and instruction position.
pub(super) fn total(source: Kind, dest: Kind) -> bool {
    match dest {
        // Explicit Number(value) admits a lossy integer conversion. Implicit
        // number boundaries still require the original losslessness checks.
        Kind::Number => source.native(),
        Kind::Primitive(9 | 10) => source.numeric() || matches!(source, Kind::Primitive(_)),
        Kind::Primitive(to) => {
            let from = match source {
                Kind::Primitive(k) if primitive::integer(k) => k,
                Kind::UInt32 => 5,
                _ => return false,
            };
            from == to
                || (primitive::width(from) < primitive::width(to)
                    && (!primitive::signed(from) || primitive::signed(to)))
        }
        _ => false,
    }
}

pub(super) fn emit(out: &mut String, source: Kind, dest: Kind, pc: usize) -> String {
    debug_assert!(total(source, dest));
    let src = source.llvm();
    let dst = dest.llvm();
    if src == dst {
        return format!("%left_{pc}");
    }
    let integer_target = matches!(dest, Kind::Primitive(k) if primitive::integer(k));
    let signed = matches!(source, Kind::Primitive(k) if primitive::signed(k));
    let operation = match source {
        Kind::Number | Kind::Primitive(10) => "fptrunc",
        Kind::Primitive(9) => "fpext",
        _ if integer_target && signed => "sext",
        _ if integer_target => "zext",
        _ if signed => "sitofp",
        _ => "uitofp",
    };
    // Primitive::float() first rounds a 64-bit integer to binary64. For
    // inputs just beyond a binary32 midpoint the two roundings can differ
    // from a single i64-to-float conversion. Narrower integers are exact
    // binary64 values, so emit a single conversion for them.
    if src == "i64" && dst == "float" {
        writeln!(out, "  %wide_{pc} = {operation} i64 %left_{pc} to double").unwrap();
        writeln!(
            out,
            "  %converted_{pc} = fptrunc double %wide_{pc} to float"
        )
        .unwrap();
    } else if src == "float" && dst == "double" {
        // Widening quiets a signaling NaN. Keep LLVM from folding
        // fptrunc(fpext(x)) to x and preserving the signaling bit.
        writeln!(out, "  %wide_{pc} = fpext float %left_{pc} to double").unwrap();
        writeln!(
            out,
            "  %converted_{pc} = call double @llvm.arithmetic.fence.f64(double %wide_{pc})"
        )
        .unwrap();
    } else {
        writeln!(
            out,
            "  %converted_{pc} = {operation} {src} %left_{pc} to {dst}"
        )
        .unwrap();
    }
    format!("%converted_{pc}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integer_conversions_only_skip_checks_when_the_source_range_fits() {
        let ranges = [
            (0, u8::MAX as i128),
            (i8::MIN as i128, i8::MAX as i128),
            (0, u16::MAX as i128),
            (i16::MIN as i128, i16::MAX as i128),
            (0, u32::MAX as i128),
            (i32::MIN as i128, i32::MAX as i128),
            (0, u64::MAX as i128),
            (i64::MIN as i128, i64::MAX as i128),
        ];
        for (i, &(lower, upper)) in ranges.iter().enumerate() {
            let source = Kind::Primitive(i as u8 + 1);
            for (j, &(min, max)) in ranges.iter().enumerate() {
                let dest = Kind::Primitive(j as u8 + 1);
                assert_eq!(total(source, dest), min <= lower && upper <= max);
                if source == Kind::Primitive(5) {
                    assert_eq!(total(Kind::UInt32, dest), total(source, dest));
                }
            }
            assert!(!total(Kind::Number, source));
            assert!(!total(Kind::Primitive(9), source));
            assert!(!total(Kind::Primitive(10), source));
        }
    }
}
