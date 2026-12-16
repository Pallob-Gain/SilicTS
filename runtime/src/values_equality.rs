// SilicTS bounded loose equality primitives. No project license selected.
// Scalar numeric parsing is also shared by BigInt, RegExp and dynamic updates.
// Probe/coercion remain separately selected; these users do not enable them.
// Application coercion hooks execute in compiler-generated ordinary functions.
#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
use super::MAX_STRING_BYTES;
#[cfg(any(not(target_os = "espidf"), feature = "loose-equality"))]
use super::{Result, Value};
#[cfg(any(not(target_os = "espidf"), feature = "loose-equality"))]
use crate::primitives;
#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
use crate::{buffers, date};
#[cfg(any(not(target_os = "espidf"), feature = "loose-equality"))]
use std::cmp::Ordering;

#[cfg(any(not(target_os = "espidf"), feature = "loose-equality"))]
fn object_like(value: &Value) -> bool {
    #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
    if matches!(value,Value::Symbol(_)){return false;}
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    if matches!(value, Value::BigInt(_)) {
        return false;
    }
    !matches!(
        value,
        Value::Undefined
            | Value::Null
            | Value::Number(_)
            | Value::Primitive(..)
            | Value::String(_)
            | Value::Bool(_)
    )
}

/// Resolve the callback-free part of IsLooselyEqual. Undefined asks generated
/// code to apply ToPrimitive to the one object operand, then try again.
#[cfg(any(not(target_os = "espidf"), feature = "loose-equality"))]
pub(super) fn probe(left: &Value, right: &Value) -> Result<Value> {
    if matches!(left, Value::Uninitialized | Value::Cell(_))
        || matches!(right, Value::Uninitialized | Value::Cell(_))
    {
        return Err("invalid internal value in loose equality".into());
    }
    let nullish = |value: &Value| matches!(value, Value::Null | Value::Undefined);
    if nullish(left) || nullish(right) {
        return Ok(Value::Bool(nullish(left) && nullish(right)));
    }
    match (object_like(left), object_like(right)) {
        (true, true) => return Ok(Value::Bool(left == right)),
        (true, false) | (false, true) => return Ok(Value::Undefined),
        _ => {}
    }
    #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
    if matches!(left,Value::Symbol(_))||matches!(right,Value::Symbol(_)){return Ok(Value::Bool(left==right));}
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    if matches!(left, Value::BigInt(_)) || matches!(right, Value::BigInt(_)) {
        return Ok(Value::Bool(
            crate::bigint::compare_values(left, right)? == Some(Ordering::Equal),
        ));
    }
    if let (Value::String(a), Value::String(b)) = (left, right) {
        return Ok(Value::Bool(a == b));
    }
    if let (Value::Bool(a), Value::Bool(b)) = (left, right) {
        return Ok(Value::Bool(a == b));
    }
    // Only string and Boolean operands are converted. In particular, a native
    // u64/i64 operand stays exact instead of passing through an f64 temporary.
    let convert = |value: &Value| match value {
        Value::String(text) => Value::Number(string_number(text)),
        Value::Bool(value) => Value::Number(u8::from(*value) as f64),
        _ => value.clone(),
    };
    Ok(Value::Bool(
        primitives::compare(&convert(left), &convert(right)) == Some(Ordering::Equal),
    ))
}

fn whitespace(character: char) -> bool {
    matches!(character, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// StringNumericLiteral grammar, not Rust's more permissive float spellings.
pub(super) fn string_number(text: &str) -> f64 {
    let text = text.trim_matches(whitespace);
    if text.is_empty() {
        return 0.0;
    }
    match text {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefix, width) in [
        ("0x", 4),
        ("0X", 4),
        ("0b", 1),
        ("0B", 1),
        ("0o", 3),
        ("0O", 3),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            return radix_number(digits, width);
        }
    }
    let bytes = text.as_bytes();
    let mut at = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    let integer_start = at;
    while bytes.get(at).is_some_and(u8::is_ascii_digit) {
        at += 1;
    }
    let mut digits = at - integer_start;
    if bytes.get(at) == Some(&b'.') {
        at += 1;
        let start = at;
        while bytes.get(at).is_some_and(u8::is_ascii_digit) {
            at += 1;
        }
        digits += at - start;
    }
    if digits == 0 {
        return f64::NAN;
    }
    if matches!(bytes.get(at), Some(b'e' | b'E')) {
        at += 1;
        if matches!(bytes.get(at), Some(b'+' | b'-')) {
            at += 1;
        }
        let start = at;
        while bytes.get(at).is_some_and(u8::is_ascii_digit) {
            at += 1;
        }
        if at == start {
            return f64::NAN;
        }
    }
    if at != bytes.len() {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

/// Convert a binary/octal/hex integer with one nearest-even rounding step.
/// Repeated f64 multiplication would round some long hexadecimal inputs twice.
fn radix_number(text: &str, width: usize) -> f64 {
    if text.is_empty() {
        return f64::NAN;
    }
    let mut bits = 0usize;
    let mut leading = 0u64;
    let mut guard = false;
    let mut sticky = false;
    for character in text.chars() {
        let Some(digit) = character.to_digit(1 << width) else {
            return f64::NAN;
        };
        for bit in (0..width).rev() {
            let set = digit & (1 << bit) != 0;
            if bits == 0 && !set {
                continue;
            }
            bits += 1;
            if bits <= 53 {
                leading = (leading << 1) | u64::from(set);
            } else if bits == 54 {
                guard = set;
            } else {
                sticky |= set;
            }
        }
    }
    if bits <= 53 {
        return leading as f64;
    }
    let mut exponent = bits - 1;
    if guard && (sticky || leading & 1 != 0) {
        leading += 1;
    }
    if leading == 1 << 53 {
        leading >>= 1;
        exponent += 1;
    }
    if exponent >= 1024 {
        return f64::INFINITY;
    }
    f64::from_bits(((exponent as u64 + 1023) << 52) | (leading & ((1 << 52) - 1)))
}

#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
fn typed_array_string(value: &Value, length: usize) -> Result<String> {
    let mut text = String::new();
    for index in 0..length {
        if index != 0 {
            text.push(',');
        }
        text.push_str(&buffers::element(value, index)?.display());
        if text.len() > MAX_STRING_BYTES {
            return Err("produced string exceeds 65536 bytes".into());
        }
    }
    Ok(text)
}

#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
fn date_string(time: f64) -> Result<String> {
    if !time.is_finite() {
        return Ok("Invalid Date".into());
    }
    let component = |kind| -> Result<i64> { Ok(date::get(time, kind)?.number()? as i64) };
    let day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][component(5)? as usize];
    let month = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ][component(3)? as usize];
    let year = component(2)?;
    let year = if year >= 0 {
        format!("{year:04}")
    } else {
        format!("-{:04}", year.unsigned_abs())
    };
    Ok(format!(
        "{day} {month} {:02} {year} {:02}:{:02}:{:02} GMT+0000 (Coordinated Universal Time)",
        component(4)?,
        component(6)?,
        component(7)?,
        component(8)?
    ))
}

#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
pub(super) fn builtin(value: &Value, mode: &Value) -> Result<Value> {
    let mode = mode.number()?;
    if mode != 0.0 && mode != 1.0 && mode != 2.0 {
        return Err("invalid loose equality coercion mode".into());
    }
    if mode == 1.0 {
        // Filled by the object metadata helper below. This mode is used only
        // after checking that no user property shadows the inherited method.
        return super::implicit_object_to_string(value);
    }
    Ok(match value {
        Value::Object(_) | Value::Array(_) => value.clone(),
        #[cfg(feature = "threading")]
        Value::Frozen(_) => value.clone(),
        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
        Value::BigInt(_) => value.clone(),
        Value::Undefined
        | Value::Null
        | Value::Bool(_)
        | Value::Number(_)
        | Value::Primitive(..)
        | Value::String(_) => value.clone(),
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        Value::RegExp(_) => Value::String(value.display().into()),
        Value::Date(time) => Value::String(date_string(**time)?.into()),
        Value::ArrayBuffer(_) => fixed_text!("[object ArrayBuffer]"),
        Value::ByteView(view) if view.kind == 9 => fixed_text!("[object DataView]"),
        Value::ByteView(view) if view.kind != 10 => {
            Value::String(typed_array_string(value, view.length)?.into())
        }
        Value::ByteView(_) | Value::Buffer(_) => Value::String(buffers::utf8_text(value)?),
        Value::Error(_) | Value::Map(_) | Value::Set(_) | Value::Promise(_) => {
            Value::String(value.display().into())
        }
        Value::Iterator(iterator) => Value::String(iterator.borrow().to_string_tag().into()),
        Value::Callable(_) => return Err("function source string coercion is unsupported".into()),
        _ => return Err("opaque native handles cannot be coerced for loose equality".into()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::values::Registry;
    use std::rc::Rc;
    fn equal(a: Value, b: Value) -> bool {
        let Value::Bool(result) = probe(&a, &b).unwrap() else {
            panic!("coercion required");
        };
        assert_eq!(probe(&b, &a).unwrap(), Value::Bool(result));
        result
    }
    #[test]
    fn loose_equality_scalar_conversions_and_exact_native_values() {
        assert!(equal(Value::Null, Value::Undefined));
        assert!(!equal(Value::Null, Value::Number(0.0)));
        assert!(!equal(Value::Undefined, Value::String("undefined".into())));
        assert!(equal(Value::Bool(false), Value::String(" \t".into())));
        assert!(equal(Value::Bool(true), Value::String("0x1".into())));
        assert!(!equal(Value::String("0".into()), Value::String("".into())));
        assert!(!equal(Value::Bool(false), Value::String("false".into())));
        assert!(equal(Value::Number(-0.0), Value::Number(0.0)));
        assert!(!equal(Value::Number(f64::NAN), Value::Number(f64::NAN)));
        let exact = Value::primitive(
            primitives::convert(7, &Value::String("9007199254740993".into())).unwrap(),
        );
        assert!(!equal(
            exact.clone(),
            Value::String("9007199254740993".into())
        ));
        assert!(equal(exact.clone(), exact));
        let small = Value::primitive(primitives::convert(1, &Value::Number(1.0)).unwrap());
        assert!(equal(small, Value::Bool(true)));
    }
    #[test]
    fn loose_equality_object_probe_keeps_identity_and_nullish_rules() {
        let mut registry = Registry::default();
        let object = registry.new_object(None, 0).unwrap();
        assert!(equal(object.clone(), object.clone()));
        assert!(!equal(
            object.clone(),
            registry.new_object(None, 0).unwrap()
        ));
        assert!(!equal(object.clone(), Value::Null));
        assert_eq!(
            probe(&object, &Value::Number(0.0)).unwrap(),
            Value::Undefined
        );
        assert_eq!(
            probe(&Value::Bool(false), &object).unwrap(),
            Value::Undefined
        );
    }
    #[test]
    fn loose_equality_numeric_string_grammar_and_whitespace() {
        for text in [
            "",
            " \t\r\n",
            "\u{feff}\u{2028}0\u{00a0}",
            "+0",
            "-0",
            "0x0",
            "0b0",
            "0o0",
        ] {
            assert_eq!(string_number(text), 0.0, "{text:?}");
        }
        for text in [".5", "0.5", "+.5", "5e-1"] {
            assert_eq!(string_number(text), 0.5);
        }
        for text in [
            "inf",
            "infinity",
            "-inf",
            "NaN",
            "+0x1",
            "-0x1",
            "0b2",
            "0o8",
            "0x",
            "1_0",
            "1e",
            ".",
            "+",
            "\u{0085}0",
            "\u{180e}0",
            "０",
        ] {
            assert!(string_number(text).is_nan(), "{text:?}");
        }
        assert_eq!(string_number("Infinity"), f64::INFINITY);
        assert_eq!(string_number("-Infinity"), f64::NEG_INFINITY);
        assert_eq!(string_number("0x20000000000001"), 9007199254740992.0);
        assert_eq!(string_number("0x20000000000003"), 9007199254740996.0);
        assert_eq!(
            string_number("0x2000000000000300000000000001"),
            f64::from_bits(0x46c0000000000002)
        );
        assert_eq!(
            string_number(&format!("0b1{}", "0".repeat(1024))),
            f64::INFINITY
        );
    }
    #[test]
    fn loose_equality_distinguishes_implicit_and_null_prototypes_without_growing_objects() {
        use crate::object_shapes::Properties;
        use crate::values::Object;
        use std::cell::RefCell;
        #[allow(dead_code)]
        struct PreviousObject {
            properties: Properties,
            prototype: Option<Rc<RefCell<Object>>>,
            constructor: Option<Value>,
            private: Vec<(Rc<RefCell<Object>>, Value)>,
            #[cfg(any(not(target_os="espidf"),feature="iterator-protocols"))]
            symbols: Option<Box<Vec<(u8,crate::values::Property)>>>,
        }
        assert_eq!(
            std::mem::size_of::<Object>(),
            std::mem::size_of::<PreviousObject>()
        );
        let mut registry = Registry::default();
        let ordinary = registry.operation(0, &[&Value::Null], 0).unwrap();
        let explicit = registry.operation(132, &[&Value::Null], 0).unwrap();
        assert_eq!(
            registry.operation(28, &[&ordinary], 0).unwrap(),
            Value::Bool(false)
        );
        assert!(registry.operation(27, &[&ordinary], 0).is_err());
        assert_eq!(
            builtin(&ordinary, &Value::Number(1.0)).unwrap(),
            Value::String("[object Object]".into())
        );
        assert_eq!(builtin(&explicit, &Value::Number(1.0)).unwrap(), explicit);
        let inherited = registry.operation(132, &[&ordinary], 0).unwrap();
        assert_eq!(
            builtin(&inherited, &Value::Number(1.0)).unwrap(),
            Value::String("[object Object]".into())
        );
        registry
            .operation(22, &[&ordinary, &Value::Null], 0)
            .unwrap();
        assert_eq!(builtin(&ordinary, &Value::Number(1.0)).unwrap(), ordinary);
        assert_eq!(builtin(&inherited, &Value::Number(1.0)).unwrap(), inherited);
        assert!(registry.operation(132, &[&Value::Undefined], 0).is_err());
    }
    #[test]
    fn loose_equality_error_and_selector_contracts() {
        let mut registry = Registry::default();
        let Value::Error(error) = registry
            .operation(133, &[&Value::String("conversion failed".into())], 0)
            .unwrap()
        else {
            panic!();
        };
        assert_eq!(error.name, "TypeError");
        assert_eq!(error.message, "conversion failed");
        for (operation, count) in [(130, 2), (131, 2), (132, 1), (133, 1)] {
            assert!(crate::values::valid_value_operation(operation, count));
            assert!(!crate::values::valid_value_operation(operation, count + 1));
            assert!(!crate::values::valid_value_operation(operation, count - 1));
        }
    }
    #[test]
    fn loose_equality_builtin_date_uses_utc_default_string() {
        assert_eq!(
            builtin(&Value::Date(Rc::new(0.0)), &Value::Number(0.0)).unwrap(),
            Value::String("Thu Jan 01 1970 00:00:00 GMT+0000 (Coordinated Universal Time)".into())
        );
        assert_eq!(date_string(f64::NAN).unwrap(), "Invalid Date");
    }
}
