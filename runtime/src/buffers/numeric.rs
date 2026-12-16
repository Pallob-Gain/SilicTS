// SilicTS UVM39 host preview of scalar binary reads. Project license not selected.
use super::{
    element_length, encoded_length, encoding, numeric_bounds, numeric_target, view, View, WIDTHS,
};
use crate::{primitives::Primitive, typed::numeric_bytecode::VERSION, Result, Value};

// A register fact describes the successful result, never the live receiver.
// Use exact primitive tags even for values that arrived through opaque slots.
pub(crate) fn numeric_load(version: usize, operation: usize, args: &[&Value]) -> Result<Value> {
    if version != VERSION {
        return Err("typed view loads require UVM39".into());
    }
    let count = match (operation, args) {
        (3, [receiver]) => element_length(receiver)?,
        (4, [receiver]) => byte_length(receiver)?,
        (5, [receiver]) => view(receiver)?.offset,
        (19, [Value::String(text), enc]) => encoded_length(text, encoding(enc)?)?,
        (19, [receiver, _]) => byte_length(receiver)?,
        (58..=67, [receiver, index]) => {
            let target = view(receiver)?;
            let kind = operation - 57;
            if element_kind(target.kind) != Some(kind) {
                return Err("typed view element kind mismatch".into());
            }
            let Value::Primitive(k @ 1..=8, bits) = index else {
                return Err("typed view index requires an integer".into());
            };
            let index = bits.unpack(*k);
            let position = index
                .integer_index()
                .filter(|&i| i < target.length)
                .ok_or_else(|| crate::typed::panic::wide_index(index, target.length))?;
            // Registry::view enforces aligned starts and a bounded backing.
            // Both the interpreter and firmware use the target's byte order.
            return read(target, kind, position * WIDTHS[kind + 10], true);
        }
        (68..=77, [receiver, offset, little]) => {
            let target = numeric_target(receiver)?;
            let kind = operation - 67;
            let Value::Primitive(6, bits) = offset else {
                return Err("numeric byte offset requires i32".into());
            };
            let offset = bits
                .unpack(6)
                .integer_index()
                .ok_or("numeric buffer offset is out of bounds")?;
            numeric_bounds(target, kind + 10, offset)?;
            return read(target, kind, offset, little.boolean()?);
        }
        _ => return Err("invalid typed buffer load arguments".into()),
    };
    let count = i32::try_from(count).map_err(|_| "buffer length exceeds i32")?;
    Ok(Value::primitive(Primitive {
        kind: 6,
        bits: count as u64,
    }))
}

fn element_kind(view_kind: usize) -> Option<usize> {
    Some(match view_kind {
        0 => 2,          // Int8Array
        1 | 2 | 10 => 1, // Uint8Array, Uint8ClampedArray, Buffer
        3 => 4,
        4 => 3,
        5 => 6,
        6 => 5,
        7 => 9,
        8 => 10,
        11..=20 => view_kind - 10, // PackedArray
        _ => return None,          // DataView has no bracket indexing.
    })
}

fn byte_length(value: &Value) -> Result<usize> {
    match value {
        Value::Buffer(bytes) => Ok(bytes.len()),
        Value::ArrayBuffer(backing) => Ok(backing.length),
        Value::ByteView(target) => Ok(target.byte_length()),
        _ => Err("expected a buffer or binary view".into()),
    }
}

// The caller has checked the offset against this view, independently of
// the backing's size. Byte-offset reads can be unaligned. Decode integers
// and f32 payloads without passing through a floating-point conversion.
fn read(target: &View, kind: usize, offset: usize, little: bool) -> Result<Value> {
    let data = target
        .backing
        .bytes
        .try_borrow()
        .map_err(|_| "buffer is in use")?;
    let start = target.offset + offset;
    let bytes = data
        .get(start..start + WIDTHS[kind + 10])
        .ok_or("invalid view backing")?;
    macro_rules! decode {
        ($word:ty) => {{
            let raw = bytes.try_into().map_err(|_| "invalid numeric width")?;
            let word = if little {
                <$word>::from_le_bytes(raw)
            } else {
                <$word>::from_be_bytes(raw)
            };
            u64::from(word)
        }};
    }
    let bits = match kind {
        1 | 2 => u64::from(bytes[0]),
        3 | 4 => decode!(u16),
        5 | 6 | 9 => decode!(u32),
        7 | 8 | 10 => decode!(u64),
        _ => unreachable!("typed load selector already checked"),
    };
    Ok(if kind == 10 {
        Value::Number(f64::from_bits(bits))
    } else {
        Value::primitive(Primitive {
            kind: kind as u8,
            bits,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::buffers::{Other, Registry};

    fn p(kind: u8, bits: u64) -> Value {
        Value::primitive(Primitive::new(kind, bits).unwrap())
    }

    fn sample(kind: usize) -> u64 {
        match kind {
            1 | 2 => 0x91,
            3 | 4 => 0x8123,
            5 | 6 => 0xf123_4567,
            7 | 8 => 0xfedc_ba98_7654_3211,
            9 => 0x7fc0_1234, // NaN payload must survive the load.
            10 => (-0.0f64).to_bits(),
            _ => unreachable!(),
        }
    }

    fn check(value: Value, kind: usize, bits: u64) {
        match value {
            Value::Number(v) if kind == 10 => assert_eq!(v.to_bits(), bits),
            Value::Primitive(k, raw) if kind < 10 => assert_eq!((k as usize, raw.0), (kind, bits)),
            other => panic!("wrong representation for storage kind {kind}: {other:?}"),
        }
    }

    #[test]
    fn indexed_reads_check_live_element_kind_and_subview_bounds() {
        let mut registry = Registry::default();
        for (view_kind, k) in [
            2, 1, 1, 4, 3, 6, 5, 9, 10, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
        ]
        .into_iter()
        .enumerate()
        {
            let width = WIDTHS[view_kind];
            let backing = registry.allocate(4 * width, Other::exact(0)).unwrap();
            let view = registry.view(backing.clone(), view_kind, width, 2).unwrap();
            if width > 1 {
                assert!(registry.view(backing.clone(), view_kind, 1, 1).is_err());
            }
            if k != 0 {
                backing.bytes.borrow_mut()[2 * width..3 * width]
                    .copy_from_slice(&sample(k).to_le_bytes()[..width]);
            }
            for requested in 1..=10 {
                let result = numeric_load(VERSION, 57 + requested, &[&view, &p(7, 1)]);
                if requested == k {
                    check(result.unwrap(), k, sample(k));
                    assert!(numeric_load(VERSION, 57 + requested, &[&view, &p(1, 2)]).is_err());
                } else {
                    assert!(
                        result.is_err(),
                        "view {view_kind} accepted read kind {requested}"
                    );
                }
            }
        }
    }

    #[test]
    fn checked_indices_never_wrap_or_round_via_number() {
        let mut registry = Registry::default();
        let view = registry.copy_bytes(&[9], 1, 0).unwrap();
        for kind in 1..=8 {
            check(
                numeric_load(VERSION, 58, &[&view, &p(kind, 0)]).unwrap(),
                1,
                9,
            );
        }
        for (index, exact) in [
            (p(2, 255), "-1"),
            (p(7, 1u64 << 32), "4294967296"),
            (p(7, u64::MAX), "18446744073709551615"),
            (p(8, 1u64 << 63), "-9223372036854775808"),
        ] {
            let error = numeric_load(VERSION, 58, &[&view, &index]).unwrap_err();
            assert!(error.contains(exact), "{error}");
        }
        for index in [p(9, 0), Value::Number(0.0), Value::Bool(false)] {
            assert!(numeric_load(VERSION, 58, &[&view, &index]).is_err());
        }
        assert!(numeric_load(VERSION, 58, &[&Value::Null, &p(6, 0)]).is_err());
        assert!(numeric_load(VERSION, 58, &[&view]).is_err());
        assert!(numeric_load(38, 58, &[&view, &p(6, 0)]).is_err());
    }

    #[test]
    fn byte_offset_reads_preserve_raw_bits_endianness_and_unaligned_subviews() {
        let mut registry = Registry::default();
        let backing = registry.allocate(16, Other::exact(0)).unwrap();
        for receiver in [9, 10] {
            for k in 1..=10 {
                let width = WIDTHS[k + 10];
                let view = registry
                    .view(backing.clone(), receiver, 2, width + 1)
                    .unwrap();
                for little in [false, true] {
                    let mut raw = sample(k).to_le_bytes();
                    if !little {
                        raw[..width].reverse();
                    }
                    // The last valid read starts at an unaligned byte.
                    backing.bytes.borrow_mut()[3..3 + width].copy_from_slice(&raw[..width]);
                    let read = |offset| {
                        numeric_load(VERSION, 67 + k, &[&view, &offset, &Value::Bool(little)])
                    };
                    check(read(p(6, 1)).unwrap(), k, sample(k));
                    for invalid in [p(6, 2), p(6, u32::MAX as u64), p(5, 1), Value::Number(1.0)] {
                        assert!(read(invalid).is_err());
                    }
                }
                for invalid in [Value::Null, p(1, 1)] {
                    assert!(numeric_load(VERSION, 67 + k, &[&view, &p(6, 1), &invalid]).is_err());
                }
            }
        }
        let array = registry.view(backing, 1, 0, 16).unwrap();
        assert!(numeric_load(VERSION, 68, &[&array, &p(6, 0), &Value::Bool(false)]).is_err());
    }

    #[test]
    fn length_offset_and_byte_length_report_i32_only_in_the_preview() {
        let mut registry = Registry::default();
        let backing = registry.allocate(16, Other::exact(0)).unwrap();
        let array = registry.view(backing, 4, 2, 3).unwrap();
        for (op, n) in [(3, 3), (4, 6), (5, 2)] {
            check(numeric_load(VERSION, op, &[&array]).unwrap(), 6, n);
            assert!(
                matches!(registry.operation(op, &[&array], 0), Ok(Value::Number(v)) if v == n as f64)
            );
        }
        check(
            numeric_load(VERSION, 19, &[&array, &Value::Undefined]).unwrap(),
            6,
            6,
        );
        check(
            numeric_load(
                VERSION,
                19,
                &[
                    &Value::String("abc".into()),
                    &Value::String("utf16le".into()),
                ],
            )
            .unwrap(),
            6,
            6,
        );
        assert!(numeric_load(38, 3, &[&array]).is_err());
        assert!(numeric_load(VERSION, 78, &[&array]).is_err());
    }
}
