// SilicTS N1 interpreter arithmetic. Project license not selected.
use super::{
    bounds, compare, convert, numeric, operation, signed, Numeric, Primitive, Result, Value,
};
use crate::typed::numeric_bytecode::{unary, valid_primitive};
use std::cmp::Ordering;

#[cfg(not(all(target_os = "espidf", feature = "fixed-no-machine-trig-f32")))]
#[path = "numeric_sine.rs"]
mod sine;

/// Math kernels of the machine selectors. Only binary32 sine and cosine
/// differ from libm, in speed and not in any result bit. A fixed image can
/// omit any group, which leaves its name here without a use.
#[allow(unused_imports)]
mod kernels {
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-machine-trig-f32")))]
    pub(super) use super::sine::{cosf, sinf};
    pub(super) use libm::{cos, exp, expf, log, logf, sin, tan, tanf};
}

// Keep the low bits of trunc(x) without ever performing an out-of-range
// floating-point conversion. At exponent 116 even a one-ULP step is 2^64.
fn low_bits(x: f64) -> u64 {
    let bits = x.to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as i32 - 1023;
    if !(0..116).contains(&exponent) {
        return 0;
    }
    let significand = (bits & ((1u64 << 52) - 1)) | (1u64 << 52);
    let low = if exponent >= 52 {
        significand << (exponent - 52)
    } else {
        significand >> (52 - exponent)
    };
    if bits >> 63 != 0 {
        low.wrapping_neg()
    } else {
        low
    }
}

fn integer_conversion(kind: u8, op: usize, value: &Value) -> Result<Value> {
    let (min, max) = bounds(kind);
    let (n, exact) = match value {
        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
        Value::BigInt(integer) => (integer.machine_integer(op == 16), true),
        _ => match numeric(value).ok_or("integer conversion requires a numeric value")? {
            Numeric::Integer(n) => (n, true),
            Numeric::Float(x) => {
                if op == 16 {
                    return Ok(Value::primitive(Primitive::wrapped(kind, low_bits(x))));
                }
                if op == 17 && !x.is_finite() {
                    return Err("cannot truncate a non-finite value".into());
                }
                // Rust's cast truncates, clamps infinities and maps NaN to 0.
                // Every machine-width integer bound is strictly inside i128.
                (x as i128, x.is_finite() && x.fract() == 0.0)
            }
        },
    };
    let in_range = (min..=max).contains(&n);
    if op == 19 {
        return Ok(Value::Bool(exact && in_range));
    }
    if matches!(op, 0 | 17) && (!in_range || (op == 0 && !exact)) {
        return Err("primitive integer conversion is out of range or inexact".into());
    }
    let integer = if op == 18 { n.clamp(min, max) } else { n };
    Ok(Value::primitive(Primitive::wrapped(kind, integer as u64)))
}

fn matches_kind(kind: u8, value: &Value) -> bool {
    match value {
        Value::Number(_) => kind == 0,
        Value::Primitive(k, _) => *k == kind && (1..=9).contains(k),
        _ => false,
    }
}

fn checked(kind: u8, value: &Value) -> Result<Value> {
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    if let Value::BigInt(n) = value {
        return match kind {
            0 => Ok(Value::Number(n.to_number())),
            9 => Ok(Value::primitive(Primitive::wrapped(
                9,
                n.machine_single().to_bits() as u64,
            ))),
            _ => integer_conversion(kind, 0, value),
        };
    }
    if matches!(value, Value::Primitive(10, _)) {
        return Err("UVM40 f64 register requires Number".into());
    }
    if kind == 0 {
        return Ok(Value::Number(convert(10, value)?.float()));
    }
    convert(kind, value).map(Value::primitive)
}

fn absolute(value: &Value) -> Result<Value> {
    match value {
        Value::Number(x) => Ok(Value::Number(x.abs())),
        Value::Primitive(k, bits) => {
            let p = bits.unpack(*k);
            let result = if *k == 9 {
                p.bits & 0x7fff_ffff
            } else if signed(*k) && p.integer() < 0 {
                p.bits.wrapping_neg()
            } else {
                p.bits
            };
            Ok(Value::primitive(Primitive::wrapped(*k, result)))
        }
        _ => Err("invalid absolute value operand".into()),
    }
}

fn extrema(left: &Value, right: &Value, minimum: bool) -> Value {
    // Both arguments have the same known kind. Keep the selected bits,
    // including signed zeros and NaNs. Do not convert large integers.
    let take_left = match compare(left, right) {
        None => super::is_nan(left),
        Some(Ordering::Less) => minimum,
        Some(Ordering::Greater) => !minimum,
        Some(Ordering::Equal) => match numeric(left) {
            Some(Numeric::Float(n)) if n == 0.0 => minimum == n.is_sign_negative(),
            _ => true,
        },
    };
    if take_left {
        left.clone()
    } else {
        right.clone()
    }
}

// Native code calls these scalar math entry points directly. There are no
// tagged values, operand windows or per-call precision decisions at this ABI.
// Use one selector table per width for both direct ABI exports and the
// checked boxed/scalar fallback. Omission requires a verified fixed image.
macro_rules! export_real {
    ($ty:ty, $compute:ident, $power:ident => $pow:ident, $pow_gate:literal;
        $($selector:literal => $name:ident, $implementation:ident, $gate:literal);+ $(;)?) => {
        $(
            #[cfg(not(all(target_os = "espidf", feature = $gate)))]
            #[no_mangle]
            pub extern "C" fn $name(x: $ty) -> $ty { kernels::$implementation(x) }
        )+
        #[cfg(not(all(target_os = "espidf", feature = $pow_gate)))]
        #[no_mangle]
        pub extern "C" fn $power(x: $ty, y: $ty) -> $ty {
            if !y.is_finite() && x.abs() == 1.0 { <$ty>::NAN } else { libm::$pow(x, y) }
        }

        // Keep operations at their original width. Even a temporary x + 0.5
        // rounds the representable predecessor of 0.5 up to the wrong integer.
        #[inline]
        fn $compute(op: usize, x: $ty) -> Result<$ty> {
            Ok(match op {
                $(
                    #[cfg(not(all(target_os = "espidf", feature = $gate)))]
                    $selector => kernels::$implementation(x),
                )+
                34 => x.sqrt(),
                26..=30 if x.is_nan() || x == 0.0 => x,
                26 => x.floor(),
                27 => x.ceil(),
                28 => x.trunc(),
                29 if x.is_infinite() => x,
                29 => {
                    let whole = x.trunc();
                    let fraction = x - whole;
                    if fraction >= 0.5 {
                        whole + 1.0
                    } else if fraction < -0.5 {
                        whole - 1.0
                    } else {
                        whole
                    }
                }
                30 => x.signum(),
                _ => return Err("invalid UVM40 primitive operation".into()),
            })
        }
    };
}

export_real!(f32, unary_f32, uvm_machine_pow_f32 => powf, "fixed-no-machine-pow-f32";
    31 => uvm_machine_sin_f32, sinf, "fixed-no-machine-trig-f32";
    32 => uvm_machine_cos_f32, cosf, "fixed-no-machine-trig-f32";
    33 => uvm_machine_tan_f32, tanf, "fixed-no-machine-trig-f32";
    35 => uvm_machine_exp_f32, expf, "fixed-no-machine-exp-f32";
    36 => uvm_machine_log_f32, logf, "fixed-no-machine-log-f32";
);
export_real!(f64, unary_f64, uvm_machine_pow_f64 => pow, "fixed-no-machine-pow-f64";
    31 => uvm_machine_sin_f64, sin, "fixed-no-machine-trig-f64";
    32 => uvm_machine_cos_f64, cos, "fixed-no-machine-trig-f64";
    33 => uvm_machine_tan_f64, tan, "fixed-no-machine-trig-f64";
    35 => uvm_machine_exp_f64, exp, "fixed-no-machine-exp-f64";
    36 => uvm_machine_log_f64, log, "fixed-no-machine-log-f64";
);

fn float_math(op: usize, value: &Value, rhs: Option<&Value>) -> Result<Value> {
    let single = |x: f32| Value::primitive(Primitive::wrapped(9, u64::from(x.to_bits())));
    Ok(match (value, rhs) {
        (Value::Number(x), None) => Value::Number(unary_f64(op, *x)?),
        (Value::Primitive(9, bits), None) => {
            let x = f32::from_bits(bits.unpack(9).bits as u32);
            single(unary_f32(op, x)?)
        }
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-machine-pow-f64")))]
        (Value::Number(x), Some(Value::Number(y))) => Value::Number(uvm_machine_pow_f64(*x, *y)),
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-machine-pow-f32")))]
        (Value::Primitive(9, a), Some(Value::Primitive(9, b))) => {
            let x = f32::from_bits(a.unpack(9).bits as u32);
            let y = f32::from_bits(b.unpack(9).bits as u32);
            single(uvm_machine_pow_f32(x, y))
        }
        _ => return Err("primitive numeric kind mismatch".into()),
    })
}

pub(crate) fn apply(kind: u8, op: usize, left: &Value, rhs: Option<&Value>) -> Result<Value> {
    if op > 37 || !valid_primitive(usize::from(kind) | op << 8, 1) || unary(op) != rhs.is_none() {
        return Err("invalid UVM40 primitive operation".into());
    }
    if op == 0 {
        return checked(kind, left);
    }
    if matches!(op, 16..=19) {
        if matches!(left, Value::Primitive(10, _)) {
            return Err("UVM40 f64 register requires Number".into());
        }
        return integer_conversion(kind, op, left);
    }
    if !matches_kind(kind, left) {
        return Err("primitive numeric kind mismatch".into());
    }
    if op >= 26 {
        return float_math(op, left, rhs);
    }
    if op == 20 {
        return absolute(left);
    }
    if let Some(right) = rhs {
        if op >= 23 {
            if !matches!(right, Value::Number(_) | Value::Primitive(1..=9, _)) {
                return Err("mixed comparison requires a numeric operand".into());
            }
            let order = compare(left, right);
            return Ok(Value::Bool(match op {
                23 => order == Some(Ordering::Equal),
                24 => order == Some(Ordering::Less),
                _ => matches!(order, Some(Ordering::Equal | Ordering::Less)),
            }));
        }
        if matches!(op, 10 | 11) {
            let Value::Primitive(k @ 1..=8, count) = right else {
                return Err("shift count must be an integer".into());
            };
            // Only the low five or six bits of the count can affect a
            // promoted shift. Sign extension also covers narrow counts.
            let n = count.unpack(*k).integer() as u64;
            return operation(
                kind,
                op,
                left,
                Some(&Value::primitive(Primitive::wrapped(kind, n))),
            );
        }
        if !matches_kind(kind, right) {
            return Err("primitive numeric kind mismatch".into());
        }
        if matches!(op, 21 | 22) {
            return Ok(extrema(left, right, op == 21));
        }
    }
    if kind != 0 {
        return operation(kind, op, left, rhs);
    }
    let Value::Number(a) = left else {
        unreachable!()
    };
    let b = if let Some(Value::Number(b)) = rhs {
        *b
    } else {
        0.0
    };
    Ok(match op {
        1 => Value::Number(a + b),
        2 => Value::Number(a - b),
        3 => Value::Number(a * b),
        4 => Value::Number(a / b),
        5 => Value::Number(a % b),
        6 => Value::Number(-a),
        12 => Value::Bool(*a == b),
        13 => Value::Bool(*a < b),
        14 => Value::Bool(*a <= b),
        _ => return Err("invalid UVM40 binary64 operation".into()),
    })
}

// Adopt the verified result width before assigning a built-in result.
pub(crate) fn result(opcode: u8, b: usize, c: usize, value: Value) -> Result<Value> {
    use crate::typed::{numeric_bytecode, Rep};
    let op = crate::Instruction { opcode, a: 0, b, c };
    match numeric_bytecode::result(op) {
        Some(Rep::Primitive(kind)) => checked(kind, &value),
        _ => Ok(value),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bigint::BigInt;
    fn int(k: u8, n: i128) -> Value {
        Value::primitive(Primitive::wrapped(k, n as u64))
    }
    fn unary_value(k: u8, op: usize, v: Value) -> Value {
        apply(k, op, &v, None).unwrap()
    }
    #[test]
    fn floating_math_preserves_width_and_signed_zero() {
        let f32_value = |x: f32| Value::primitive(Primitive::wrapped(9, u64::from(x.to_bits())));
        let single = |op, x| match unary_value(9, op, f32_value(x)) {
            Value::Primitive(9, bits) => bits.unpack(9).bits as u32,
            _ => panic!("expected an f32"),
        };
        let double = |op, x| match unary_value(0, op, Value::Number(x)) {
            Value::Number(value) => value.to_bits(),
            _ => panic!("expected an f64"),
        };
        for op in 26..=30 {
            for x in [0.0, -0.0, f64::from_bits(0x7ff8_0000_0000_0001)] {
                assert_eq!(double(op, x), x.to_bits());
                assert_eq!(single(op, x as f32), (x as f32).to_bits());
            }
            assert!(apply(0, op, &f32_value(1.5), None).is_err());
            assert!(apply(9, op, &Value::Number(1.5), None).is_err());
        }
        for (op, x, expected) in [
            (26, -0.25, -1.0f64),
            (27, -0.25, -0.0),
            (28, -0.75, -0.0),
            (29, -0.5, -0.0),
            (29, 0.5, 1.0),
            (29, -1.5, -1.0),
            (29, -1.75, -2.0),
            (29, f64::INFINITY, f64::INFINITY),
            (30, f64::NEG_INFINITY, -1.0),
            (30, 0.25, 1.0),
        ] {
            assert_eq!(double(op, x), expected.to_bits());
            assert_eq!(single(op, x as f32), (expected as f32).to_bits());
        }
        assert_eq!(single(29, f32::from_bits(0.5f32.to_bits() - 1)), 0);
        assert_eq!(double(29, f64::from_bits(0.5f64.to_bits() - 1)), 0);
    }

    #[test]
    fn real_math_uses_the_selected_width_and_handles_special_values() {
        let single = |x: f32| Value::primitive(Primitive::wrapped(9, u64::from(x.to_bits())));
        let run = |kind, op, x: f64, y: Option<f64>| {
            let arg = |n: f64| {
                if kind == 0 {
                    Value::Number(n)
                } else {
                    single(n as f32)
                }
            };
            match apply(kind, op, &arg(x), y.map(arg).as_ref()).unwrap() {
                Value::Number(v) if kind == 0 => v,
                Value::Primitive(9, bits) if kind == 9 => {
                    f32::from_bits(bits.unpack(9).bits as u32) as f64
                }
                _ => panic!("wrong floating result kind"),
            }
        };
        for (op, double, float) in [
            (31, libm::sin(0.75), libm::sinf(0.75)),
            (32, libm::cos(0.75), libm::cosf(0.75)),
            (33, libm::tan(0.75), libm::tanf(0.75)),
            (34, 0.75f64.sqrt(), 0.75f32.sqrt()),
            (35, libm::exp(0.75), libm::expf(0.75)),
            (36, libm::log(0.75), libm::logf(0.75)),
            (37, libm::pow(0.75, 1.5), libm::powf(0.75, 1.5)),
        ] {
            let exponent = (op == 37).then_some(1.5);
            assert_eq!(run(0, op, 0.75, exponent), double);
            assert_eq!(run(9, op, 0.75, exponent), f64::from(float));
            assert!(apply(6, op, &int(6, 1), exponent.map(Value::Number).as_ref()).is_err());
        }
        for k in [0, 9] {
            for op in [31, 33, 34] {
                assert_eq!(run(k, op, -0.0, None).to_bits(), (-0.0f64).to_bits());
            }
            for op in [32, 35] {
                assert_eq!(run(k, op, -0.0, None), 1.0);
            }
            assert_eq!(run(k, 36, 0.0, None), f64::NEG_INFINITY);
            for op in [34, 36] {
                assert!(run(k, op, -1.0, None).is_nan());
            }
            let pow = |x, y| run(k, 37, x, Some(y));
            assert_eq!(pow(f64::NAN, 0.0), 1.0);
            assert_eq!(pow(-0.0, 3.0).to_bits(), (-0.0f64).to_bits());
            assert_eq!(pow(-0.0, -3.0), f64::NEG_INFINITY);
            assert!(pow(-2.0, 0.5).is_nan());
            for exponent in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
                assert!(pow(1.0, exponent).is_nan());
                assert!(pow(-1.0, exponent).is_nan());
            }
        }
        let x = Value::Number(1.0);
        let y = single(1.0);
        assert!(apply(0, 37, &x, Some(&y)).is_err());
        assert!(apply(9, 37, &y, Some(&x)).is_err());
        assert!(apply(0, 37, &x, None).is_err());
        assert!(apply(9, 31, &y, Some(&y)).is_err());
        assert!(apply(9, 38, &y, Some(&y)).is_err());
    }

    #[test]
    fn float_to_integer_modes_keep_low_bits_and_bound_failures() {
        for (x, wrapped, clamped, fits) in [
            (f64::NAN, 0, 0, false),
            (f64::INFINITY, 0, 255, false),
            (f64::NEG_INFINITY, 0, 0, false),
            (255.0, 255, 255, true),
            (256.0, 0, 255, false),
            (-0.0, 0, 0, true),
            (-1.9, 255, 0, false),
            (8.3, 8, 8, false),
        ] {
            assert_eq!(unary_value(1, 16, Value::Number(x)), int(1, wrapped));
            assert_eq!(unary_value(1, 18, Value::Number(x)), int(1, clamped));
            assert_eq!(unary_value(1, 19, Value::Number(x)), Value::Bool(fits));
        }
        assert_eq!(unary_value(1, 17, Value::Number(-0.9)), int(1, 0));
        assert!(apply(1, 17, &Value::Number(-1.1), None).is_err());
        assert!(apply(1, 17, &Value::Number(f64::INFINITY), None).is_err());
        assert_eq!(low_bits(f64::from_bits(2f64.powi(64).to_bits() + 1)), 4096);
        assert_eq!(
            low_bits(-f64::from_bits(2f64.powi(64).to_bits() + 1)),
            0u64.wrapping_sub(4096)
        );
        assert_eq!(low_bits(f64::MAX), 0);
    }

    #[test]
    fn bigint_modes_do_not_round_through_number() {
        let wide =
            || Value::BigInt(BigInt::parse("-340282366920938463463374607431768211457").unwrap());
        assert_eq!(unary_value(7, 16, wide()), int(7, -1));
        assert_eq!(unary_value(2, 18, wide()), int(2, -128));
        assert_eq!(unary_value(8, 19, wide()), Value::Bool(false));
        assert!(apply(7, 0, &wide(), None).is_err());
        let n = Value::BigInt(BigInt::parse("9223372586610589697").unwrap());
        assert_eq!(
            unary_value(9, 0, n),
            Value::primitive(Primitive::wrapped(9, 0x5f00_0001))
        );
    }

    #[test]
    fn mixed_operands_check_dynamic_kinds_and_preserve_exact_order() {
        let large = int(7, (1i128 << 63) + 1);
        let close = Value::Number(2f64.powi(63));
        assert_eq!(
            apply(7, 23, &large, Some(&close)).unwrap(),
            Value::Bool(false)
        );
        assert_eq!(
            apply(0, 24, &close, Some(&large)).unwrap(),
            Value::Bool(true)
        );
        assert_eq!(
            apply(0, 25, &Value::Number(f64::NAN), Some(&large)).unwrap(),
            Value::Bool(false)
        );
        assert!(apply(7, 1, &large, Some(&close)).is_err());
        assert!(apply(7, 1, &large, None).is_err());
        assert!(apply(6, 10, &int(6, 2), Some(&Value::Number(1.0))).is_err());
        assert_eq!(
            apply(7, 10, &int(7, 1), Some(&int(2, -1))).unwrap(),
            int(7, 1i128 << 63)
        );
        assert_eq!(
            apply(8, 11, &int(8, -12), Some(&int(5, 65))).unwrap(),
            int(8, -6)
        );
        assert_eq!(unary_value(2, 20, int(2, -128)), int(2, -128));
        assert_eq!(
            apply(0, 4, &Value::Number(7.0), Some(&Value::Number(2.0))).unwrap(),
            Value::Number(3.5)
        );
        for (op, sign) in [(21, true), (22, false)] {
            for (a, b) in [(0.0, -0.0), (-0.0, 0.0)] {
                let r = apply(0, op, &Value::Number(a), Some(&Value::Number(b))).unwrap();
                assert_eq!(r.number().unwrap().is_sign_negative(), sign);
                let n = apply(0, op, &Value::Number(a), Some(&Value::Number(f64::NAN))).unwrap();
                assert!(n.number().unwrap().is_nan());
            }
        }
    }
}
