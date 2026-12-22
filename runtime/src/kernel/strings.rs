// SilicTS native string ADD. Project license not selected.
use crate::{register, typed, Result, Str, Value, MAX_STRING_BYTES};
use std::borrow::Cow;

// Integral binary64 below 2^53, including either signed zero. All other
// cases retain the existing display formatter, including its rounding.
#[inline]
pub(crate) fn integral(bits: u64) -> Option<(bool, u64)> {
    if bits << 1 == 0 {
        return Some((false, 0));
    }
    let exponent = ((bits >> 52) & 0x7ff) as u32;
    if !(1023..=1075).contains(&exponent) {
        return None;
    }
    let shift = 1075 - exponent;
    let significand = (bits & ((1 << 52) - 1)) | (1 << 52);
    let magnitude = significand >> shift;
    (magnitude << shift == significand).then_some((bits >> 63 != 0, magnitude))
}

pub(crate) fn decimal(buf: &mut [u8; 24], negative: bool, mut n: u64) -> &str {
    let mut at = buf.len();
    // Keep wide divisions off the 32-bit path. At most two 1e9 chunks
    // precede the leading word, including for u64::MAX.
    while n > u32::MAX as u64 {
        let q = n / 1_000_000_000;
        let mut low = (n - q * 1_000_000_000) as u32;
        for _ in 0..9 {
            at -= 1;
            buf[at] = b'0' + (low % 10) as u8;
            low /= 10;
        }
        n = q;
    }
    let mut high = n as u32;
    loop {
        at -= 1;
        buf[at] = b'0' + (high % 10) as u8;
        high /= 10;
        if high == 0 {
            break;
        }
    }
    if negative {
        at -= 1;
        buf[at] = b'-';
    }
    // SAFETY: each emitted byte is an ASCII sign or digit.
    unsafe { std::str::from_utf8_unchecked(&buf[at..]) }
}

fn render<'a>(value: &Value, buf: &'a mut [u8; 24]) -> Cow<'a, str> {
    let integer = match value {
        Value::Null => return Cow::Borrowed("null"),
        Value::Undefined => return Cow::Borrowed("undefined"),
        Value::Bool(b) => return Cow::Borrowed(if *b { "true" } else { "false" }),
        Value::Number(n) => integral(n.to_bits()),
        Value::Primitive(kind, bits) if (1..=8).contains(kind) => {
            let raw = bits.unpack(*kind).bits;
            let signed = match kind {
                2 => Some(raw as i8 as i64),
                4 => Some(raw as i16 as i64),
                6 => Some(raw as i32 as i64),
                8 => Some(raw as i64),
                _ => None,
            };
            Some(signed.map_or((false, raw), |n| (n < 0, n.unsigned_abs())))
        }
        _ => None,
    };
    match integer {
        Some((negative, n)) => Cow::Borrowed(decimal(buf, negative, n)),
        None => Cow::Owned(value.display()),
    }
}

// Explicit conversion and concatenation share the stack formatter. Small
// labels stay in the slot. Only longer results need a counted allocation.
pub(crate) fn numeric_text(value: &Value) -> Str {
    let mut digits = [0; 24];
    Str::concat("", &render(value, &mut digits))
}

#[inline]
fn text<'a>(value: &'a Value, rendered: &'a str) -> &'a str {
    match value {
        Value::String(v) => v,
        _ => rendered,
    }
}

// ADD has checked both operands, rejected Symbol, and found a String.
// The callback checks the result tag using a real string operand and
// commits the logical register charge. No change precedes that check.
pub(crate) fn add_into(
    registers: &mut [Option<Value>],
    dst: usize,
    a: usize,
    b: usize,
    charge: impl FnOnce(&Value, usize, usize) -> Result<()>,
) -> Result<()> {
    let (before, tail) = registers.split_at_mut_checked(dst).ok_or(typed::panic::BAD_REGISTER)?;
    let (slot, after) = tail.split_first_mut().ok_or(typed::panic::BAD_REGISTER)?;
    // A source equal to the destination has no independent borrow. All
    // other sources stay in disjoint slices, even if a == b.
    let source = |id| -> Result<Option<&Value>> {
        if id < dst {
            register(before, id).map(Some)
        } else if id > dst {
            register(after, id - dst - 1).map(Some)
        } else {
            Ok(None)
        }
    };
    let x = source(a)?;
    let y = source(b)?;
    let left = x.or(slot.as_ref()).ok_or(crate::typed::panic::UNASSIGNED_REGISTER)?;
    let right = y.or(slot.as_ref()).ok_or(crate::typed::panic::UNASSIGNED_REGISTER)?;
    let mut buf = [0; 24];
    // At most one conversion. Keep it independent from all register
    // borrows so it never needs repeating after the output is validated.
    let (witness, converted) = match (left, right) {
        (Value::String(_), Value::String(_)) => (left, Cow::Borrowed("")),
        (Value::String(_), _) => (left, render(right, &mut buf)),
        (_, Value::String(_)) => (right, render(left, &mut buf)),
        _ => unreachable!(),
    };
    let prefix = text(left, &converted);
    let suffix = text(right, &converted);
    let len = prefix.len().saturating_add(suffix.len());
    if len > MAX_STRING_BYTES {
        return Err("produced string exceeds 65536 bytes".into());
    }
    if matches!(slot.as_ref(), Some(Value::String(old))
        if old.byte_len() == len && old.starts_with(prefix) && old.ends_with(suffix))
    {
        return Ok(());
    }
    charge(witness, slot.as_ref().map_or(0, Value::string_bytes), len)?;

    // All views into a slot must expire before any mutation, regardless
    // of the count. Aliases through other slots keep their own counts.
    let value = match (left, right) {
        (Value::String(value), _) if suffix.is_empty() => value.clone(),
        (_, Value::String(value)) if prefix.is_empty() => value.clone(),
        _ if len <= 6 => Str::concat(prefix, suffix),
        _ if x.is_some() && y.is_some() => {
            let first = x.unwrap();
            let prefix = text(first, &converted);
            let suffix = text(y.unwrap(), &converted);
            if let Some(Value::String(old)) = slot {
                let replaced = match first {
                    Value::String(value) => old.try_rebuild_appended(value, suffix),
                    _ => old.try_rebuild(prefix, suffix),
                };
                if replaced {
                    return Ok(());
                }
            }
            match first {
                Value::String(value) => value.append(suffix),
                _ => Str::concat(prefix, suffix),
            }
        }
        (Value::String(_), _) if x.is_none() && y.is_some() => {
            let suffix = text(y.unwrap(), &converted);
            let Some(Value::String(old)) = slot else { unreachable!() };
            old.append_into(suffix);
            return Ok(());
        }
        (Value::String(value), _) => value.append(suffix),
        _ => Str::concat(prefix, suffix),
    };
    *slot = Some(Value::String(value));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::primitives::Primitive;

    fn join(slots: &mut [Option<Value>], dst: usize, a: usize, b: usize) -> Result<()> {
        add_into(slots, dst, a, b, |_, _, _| Ok(()))
    }

    fn string(text: &str) -> Option<Value> {
        Some(Value::String(text.into()))
    }

    fn payload(slot: &Option<Value>) -> &Str {
        let Some(Value::String(text)) = slot else { panic!("missing text") };
        text
    }

    #[test]
    fn shrinking_rebuild_keeps_the_block_and_logical_charges() {
        let mut slots = [string("x"), string("abcdefghijklmnopqrstuvw"), string("123456")];
        let ptr = payload(&slots[1]).as_ptr();
        add_into(&mut slots, 1, 0, 2, |_, old, new| {
            assert_eq!((old, new), (23, 7));
            Ok(())
        }).unwrap();
        assert_eq!(payload(&slots[1]).as_ptr(), ptr);
        assert_eq!(payload(&slots[1]).as_str(), "x123456");
        slots[0] = string("🎵\0de");
        join(&mut slots, 1, 0, 2).unwrap();
        assert_eq!(payload(&slots[1]).as_ptr(), ptr);
        let expected = Str::from("🎵\0de123456");
        assert_eq!(payload(&slots[1]).utf16_len(), expected.utf16_len());
        assert_eq!(payload(&slots[1]).fingerprint(), expected.fingerprint());
        assert_eq!(payload(&slots[1]), &expected);
        add_into(&mut slots, 1, 0, 2, |_, _, _| panic!("already identical")).unwrap();
    }

    #[test]
    fn builder_append_preserves_pending_hash_and_distinct_aliases() {
        let input = "\"abcdefghijklmnopq\"";
        let json = Str::json_string(input, &mut 0, input.len()).unwrap();
        let mut slots = [Some(Value::String(json)), string("x")];
        let original = payload(&slots[0]).as_ptr();
        join(&mut slots, 0, 0, 1).unwrap();
        assert_eq!(payload(&slots[0]).as_ptr(), original);
        let alias = slots[0].clone();
        join(&mut slots, 0, 0, 1).unwrap();
        assert_ne!(payload(&slots[0]).as_ptr(), original);
        assert_eq!(payload(&alias).as_str(), "abcdefghijklmnopqx");
        let fresh = payload(&slots[0]).as_ptr();
        slots[1] = string("🎵");
        join(&mut slots, 0, 0, 1).unwrap();
        assert_eq!(payload(&slots[0]).as_ptr(), fresh);
        let expected = Str::from("abcdefghijklmnopqxx🎵");
        assert_eq!(payload(&slots[0]).fingerprint(), expected.fingerprint());
        assert_eq!(payload(&slots[0]).utf16_len(), expected.utf16_len());
        assert_eq!(payload(&slots[0]), &expected);
    }

    #[test]
    fn rebuilt_string_reuses_long_prefix_metadata_and_bounded_builder_space() {
        let input = "\"abcdefghijklmnop🎵q\"";
        let json = Str::json_string(input, &mut 0, input.len()).unwrap();
        let mut slots = [Some(Value::String(json)), string("old".repeat(12).as_str()), string("🙂")];
        let dst = payload(&slots[1]).as_ptr();
        join(&mut slots, 1, 0, 2).unwrap();
        let expected = Str::from("abcdefghijklmnop🎵q🙂");
        assert_eq!(payload(&slots[1]).as_ptr(), dst);
        assert_eq!(payload(&slots[1]).utf16_len(), expected.utf16_len());
        assert_eq!(payload(&slots[1]).fingerprint(), expected.fingerprint());
        assert_eq!(payload(&slots[0]).as_str(), "abcdefghijklmnop🎵q");

        let mut slots = [Some(Value::String(Str::concat("123", "456"))), string("x")];
        join(&mut slots, 0, 0, 1).unwrap();
        let prefix = payload(&slots[0]).as_ptr();
        for _ in 0..16 { join(&mut slots, 0, 0, 1).unwrap(); }
        assert_eq!(payload(&slots[0]).as_ptr(), prefix);
        assert_eq!(payload(&slots[0]).as_str(), "123456xxxxxxxxxxxxxxxxx");
    }

    #[test]
    fn self_add_and_right_alias_do_not_consume_inputs_early() {
        let mut slots = [string("abcd"), string("text:"), string("abcdefghij")];
        join(&mut slots, 0, 0, 0).unwrap();
        assert_eq!(payload(&slots[0]).as_str(), "abcdabcd");
        join(&mut slots, 0, 1, 0).unwrap();
        assert_eq!(payload(&slots[0]).as_str(), "text:abcdabcd");
        let alias = slots[2].clone();
        join(&mut slots, 2, 1, 1).unwrap();
        assert_eq!(payload(&alias).as_str(), "abcdefghij");
        assert_eq!(payload(&slots[2]).as_str(), "text:text:");
        slots[1] = Some(Value::Number(-123.0));
        join(&mut slots, 1, 1, 2).unwrap();
        assert_eq!(payload(&slots[1]).as_str(), "-123text:text:");
    }

    #[test]
    fn growth_failure_preserves_the_destination_and_length_precedes_quota() {
        let mut slots = [string(&"x".repeat(MAX_STRING_BYTES - 1)), string("y")];
        let ptr = payload(&slots[0]).as_ptr();
        let error = add_into(&mut slots, 0, 0, 1, |_, old, new| {
            assert_eq!((old, new), (MAX_STRING_BYTES - 1, MAX_STRING_BYTES));
            Err("quota".into())
        });
        assert_eq!(error.unwrap_err(), "quota");
        assert_eq!(payload(&slots[0]).as_ptr(), ptr);
        assert_eq!(payload(&slots[0]).len(), MAX_STRING_BYTES - 1);
        join(&mut slots, 0, 0, 1).unwrap();
        assert_eq!(payload(&slots[0]).len(), MAX_STRING_BYTES);
        let error = add_into(&mut slots, 0, 0, 1, |_, _, _| panic!("length must fail first"));
        assert_eq!(error.unwrap_err(), "produced string exceeds 65536 bytes");
        assert_eq!(payload(&slots[0]).len(), MAX_STRING_BYTES);
    }

    #[test]
    fn integral_formatting_matches_the_display_boundary() {
        let mut buf = [0; 24];
        for n in [0.0, -0.0, 0.125, -4.0, 1.5, f64::NAN, f64::INFINITY, f64::NEG_INFINITY,
            f64::MIN_POSITIVE, 4_294_967_295.0, -4_294_967_296.0, 9_007_199_254_740_991.0,
            9_007_199_254_740_992.0, f64::MAX] {
            let value = Value::Number(n);
            assert_eq!(render(&value, &mut buf), value.display());
        }
        for (kind, bits) in [(1, 0xff), (2, 0x80), (3, 0xffff), (4, 0x8000), (5, 0xffff_ffff),
            (6, 0x8000_0000), (7, u64::MAX), (8, 1 << 63), (9, 1.25f32.to_bits() as u64)] {
            let value = Value::primitive(Primitive::new(kind, bits).unwrap());
            assert_eq!(render(&value, &mut buf), value.display());
        }
    }
}
