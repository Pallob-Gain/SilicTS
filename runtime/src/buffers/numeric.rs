// SilicTS UVM40 scalar binary reads. Project license not selected.
use super::{
    element_length, encoded_length, encoding, numeric_bounds, numeric_target, view, View, WIDTHS,
};
use crate::{primitives::Primitive, typed::numeric_bytecode::VERSION, Result, Value};

// A register fact describes the successful result, never the live receiver.
// Use exact primitive tags even for values that arrived through opaque slots.
pub(crate) fn numeric_load(version: usize, operation: usize, args: &[&Value]) -> Result<Value> {
    if version != VERSION {
        return Err("typed view loads require UVM40".into());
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
        (78..=80, [_, _] | [_, _, _]) => return search(operation, args),
        _ => return Err("invalid typed buffer load arguments".into()),
    };
    let count = i32::try_from(count).map_err(|_| "buffer length exceeds i32")?;
    Ok(Value::primitive(Primitive {
        kind: 6,
        bits: count as u64,
    }))
}

// Optional reads are relative to this view, including for subarrays. Avoid
// converting the index or the result through a binary64 intermediate.
pub(super) fn at(receiver: &Value, index: &Value) -> Result<Value> {
    let target = view(receiver)?;
    let Value::Primitive(6, bits) = index else {
        return Err("typed view at() requires i32".into());
    };
    let index = bits.0 as i32;
    let position = if index < 0 {
        target.length.checked_sub(index.unsigned_abs() as usize)
    } else {
        Some(index as usize)
    };
    match position {
        Some(i) if i < target.length => read_element(target, i),
        _ => Ok(Value::Undefined),
    }
}

pub(crate) fn numeric_element(receiver: &Value, index: usize) -> Result<Value> {
    match receiver {
        Value::ByteView(target) if index < target.length => read_element(target, index),
        Value::Buffer(bytes) if index < bytes.len() => Ok(Value::from(bytes[index])),
        _ => Err("buffer element is out of bounds".into()),
    }
}

fn read_element(target: &View, position: usize) -> Result<Value> {
    let kind = element_kind(target.kind).ok_or("DataView has no indexed elements")?;
    read(target, kind, position * target.width(), true)
}

pub(super) fn element_kind(view_kind: usize) -> Option<usize> {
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

pub(super) fn word(bytes: &[u8]) -> u64 {
    match bytes {
        [a] => u64::from(*a),
        [a, b] => u64::from(u16::from_le_bytes([*a, *b])),
        [a, b, c, d] => u64::from(u32::from_le_bytes([*a, *b, *c, *d])),
        [a, b, c, d, e, f, g, h] => u64::from_le_bytes([*a, *b, *c, *d, *e, *f, *g, *h]),
        _ => unreachable!("validated numeric element width"),
    }
}

fn search(op: usize, args: &[&Value]) -> Result<Value> {
    use crate::values::sequence::{search_key, search_range, SearchKey};

    let [receiver, needle, rest @ ..] = args else {
        return Err("invalid typed view search arguments".into());
    };
    let target = view(receiver)?;
    let kind = element_kind(target.kind).ok_or("DataView has no indexed elements")?;
    let reverse = op == 80;
    let range = search_range(target.length, rest.first().copied(), reverse)?;
    let found = if let Some(key) = search_key(kind as u8, needle, op == 78) {
        let data = target
            .backing
            .bytes
            .try_borrow()
            .map_err(|_| "buffer is in use")?;
        let bytes = &data[target.offset..target.offset + target.byte_length()];
        let width = target.width();
        let span = &bytes[range.start * width..range.end * width];
        // An exact one-byte key needs no per-element word decoding or float policy.
        let index = if let (1, SearchKey::Bits(bits @ 0..=255)) = (width, key) {
            let hit = |&b: &u8| b == bits as u8;
            if reverse {
                span.iter().rposition(hit)
            } else {
                span.iter().position(hit)
            }
        } else {
            let mut items = span.chunks_exact(width);
            let hit = |chunk: &[u8]| key.matches(word(chunk));
            if reverse {
                items.rposition(hit)
            } else {
                items.position(hit)
            }
        };
        index.map(|i| range.start + i)
    } else {
        None
    };
    if op == 78 {
        Ok(Value::Bool(found.is_some()))
    } else {
        Ok(Value::primitive(Primitive {
            kind: 6,
            bits: found.map_or(u32::MAX as u64, |index| index as u64),
        }))
    }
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
    use crate::buffers::{numeric_store, Other, Registry};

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
    fn machine_copies_preserve_integer_width_and_round_f32_once() {
        let mut registry = Registry::default();
        let source = registry.owned(17, 2, Other::exact(0)).unwrap(); // PackedArray<u64>
        let wide = (1u64 << 63) + (1 << 39) + 1;
        assert_ne!(wide as f32, wide as f64 as f32);
        for (i, bits) in [wide, u64::MAX].into_iter().enumerate() {
            numeric_store(37, &[&source, &p(6, i as u64), &p(7, bits)]).unwrap();
        }
        let mut copy = |op, kind| {
            registry
                .numeric_copy(
                    op,
                    &[&p(6, kind), &source, &Value::Null, &Value::Null],
                    Other::exact(0),
                )
                .unwrap()
        };
        let bytes = copy(2, 1);
        let floats = copy(2, 7);
        let doubles = copy(31, 10);
        let signed = copy(31, 8);
        for (i, bits) in [wide, u64::MAX].into_iter().enumerate() {
            let load =
                |v, kind: usize| numeric_load(VERSION, 57 + kind, &[v, &p(6, i as u64)]).unwrap();
            check(load(&bytes, 1), 1, bits & 255);
            check(load(&floats, 9), 9, (bits as f32).to_bits() as u64);
            check(load(&doubles, 10), 10, (bits as f64).to_bits());
            check(load(&signed, 8), 8, bits);
        }
        let negative = registry.owned(0, 1, Other::exact(0)).unwrap();
        numeric_store(47, &[&negative, &p(6, 0), &p(1, 0x80)]).unwrap();
        registry
            .numeric_copy(12, &[&signed, &negative, &p(6, 1)], Other::exact(0))
            .unwrap();
        check(
            numeric_load(VERSION, 65, &[&signed, &p(6, 1)]).unwrap(),
            8,
            (-128i64) as u64,
        );
    }

    #[test]
    fn machine_stores_saturate_floats_wrap_integers_and_clamp_ties_even() {
        let mut registry = Registry::default();
        let bytes = registry.owned(1, 7, Other::exact(0)).unwrap();
        let clamped = registry.owned(2, 7, Other::exact(0)).unwrap();
        let packed = registry.owned(11, 7, Other::exact(0)).unwrap();
        for (i, input) in [
            p(6, 300),
            Value::Number(300.7),
            Value::Number(-1.1),
            p(6, u32::MAX as u64),
            Value::Number(1.5),
            Value::Number(2.5),
            Value::Number(f64::NAN),
        ]
        .into_iter()
        .enumerate()
        {
            for (op, target) in [(8, &bytes), (49, &clamped), (37, &packed)] {
                let result = numeric_store(op, &[target, &p(6, i as u64), &input]).unwrap();
                if op == 49 {
                    check(result, 1, [255, 255, 0, 0, 2, 2, 0][i]);
                }
            }
        }
        let payload = |v| view(v).unwrap().backing.bytes.borrow().to_vec();
        assert_eq!(payload(&bytes), [44, 255, 0, 255, 1, 2, 0]);
        assert_eq!(payload(&packed), payload(&bytes));
        assert_eq!(payload(&clamped), [255, 255, 0, 0, 2, 2, 0]);
        registry
            .numeric_copy(
                11,
                &[
                    &clamped,
                    &Value::Number(3.5),
                    &p(6, 1),
                    &p(6, 3),
                    &Value::Null,
                ],
                Other::exact(0),
            )
            .unwrap();
        assert_eq!(payload(&clamped), [255, 4, 4, 0, 2, 2, 0]);
        assert!(numeric_store(49, &[&clamped, &p(7, u64::MAX), &p(1, 0)]).is_err());
        assert!(numeric_store(49, &[&clamped, &p(6, 0), &Value::Bool(true)]).is_err());
        let mut values = crate::values::Registry::default();
        let list = values.new_array(vec![Some(p(1, 42)), None], 0).unwrap();
        assert!(registry
            .numeric_copy(12, &[&clamped, &list, &Value::Null], Other::exact(0))
            .is_err());
        assert_eq!(payload(&clamped), [255, 4, 4, 0, 2, 2, 0]);
    }

    #[test]
    fn machine_aliasing_copies_preserve_source_and_reject_over_quota_scratch() {
        let mut registry = Registry::default();
        let backing = registry.allocate(12, Other::exact(0)).unwrap();
        backing.bytes.borrow_mut()[..4].copy_from_slice(&[1, 2, 3, 4]);
        let source = registry.view(backing.clone(), 1, 0, 4).unwrap();
        let words = registry.view(backing.clone(), 4, 0, 6).unwrap();
        let mut copy = |target, offset, budget| {
            registry.numeric_copy(12, &[target, &source, &p(6, offset)], Other::exact(budget))
        };
        let full = crate::MAX_STRING_STORAGE_BYTES - 12;
        assert!(copy(&words, 1, full).is_err());
        assert_eq!(&backing.bytes.borrow()[..5], &[1, 2, 3, 4, 0]);
        copy(&words, 2, full).unwrap(); // adjacent ranges require no scratch
        copy(&words, 1, full - 4).unwrap();
        assert_eq!(
            &backing.bytes.borrow()[..10],
            &[1, 2, 1, 0, 2, 0, 3, 0, 4, 0]
        );
        let target = registry.view(backing.clone(), 0, 0, 6).unwrap();
        registry
            .numeric_copy(12, &[&target, &source, &p(6, 1)], Other::exact(full))
            .unwrap();
        assert_eq!(&backing.bytes.borrow()[..5], &[1, 1, 2, 1, 0]);
        assert!(registry
            .numeric_copy(12, &[&target, &source, &p(6, 3)], Other::exact(0))
            .is_err());
        assert!(registry
            .numeric_copy(
                2,
                &[&p(6, 1), &source, &Value::Null, &Value::Null],
                Other::exact(full)
            )
            .is_err());
        assert_eq!(registry.storage_bytes(), 12);
    }

    #[test]
    fn byte_search_respects_signedness_and_subview_relative_positions() {
        let mut registry = Registry::default();
        let backing = registry.allocate(8, Other::exact(0)).unwrap();
        backing
            .bytes
            .borrow_mut()
            .copy_from_slice(&[9, 1, 34, 255, 34, 2, 9, 34]);
        for kind in [0, 1, 2, 10, 11, 12] {
            let bytes = registry.view(backing.clone(), kind, 1, 5).unwrap();
            let search = |op, needle: i32, start: i32| {
                numeric_load(
                    VERSION,
                    op,
                    &[&bytes, &Value::from(needle), &Value::from(start)],
                )
                .unwrap()
            };
            let missed = u32::MAX as u64;
            check(search(79, 34, 0), 6, 1);
            check(search(79, 34, 2), 6, 3);
            check(search(79, 34, -2), 6, 3);
            check(search(79, 34, 5), 6, missed);
            check(search(80, 34, 2), 6, 1);
            check(search(80, 34, -1), 6, 3);
            assert_eq!(search(78, 9, 0), Value::Bool(false));
            let signed = matches!(kind, 0 | 12);
            assert_eq!(search(78, -1, 0), Value::Bool(signed));
            assert_eq!(search(78, 255, 0), Value::Bool(!signed));
            check(search(79, 290, 0), 6, missed);
        }
    }

    #[test]
    fn machine_view_search_uses_exact_comparisons_nan_policy_and_relative_indices() {
        let mut registry = Registry::default();
        let backing = registry.allocate(20, Other::exact(0)).unwrap();
        let floats = registry.view(backing.clone(), 7, 4, 3).unwrap();
        for (i, bits) in [0x8000_0000, 0x7fc0_1234, 0].into_iter().enumerate() {
            numeric_store(54, &[&floats, &p(6, i as u64), &p(9, bits)]).unwrap();
        }
        let search = |op, needle: Value, start: Value| {
            numeric_load(VERSION, op, &[&floats, &needle, &start]).unwrap()
        };
        assert_eq!(
            search(78, Value::Number(f64::NAN), p(6, 0)),
            Value::Bool(true)
        );
        check(
            search(79, Value::Number(f64::NAN), p(6, 0)),
            6,
            u32::MAX as u64,
        );
        check(search(79, Value::Number(0.0), p(6, 0)), 6, 0);
        check(search(80, p(6, 0), p(6, u32::MAX as u64 - 1)), 6, 0);
        check(search(80, p(6, 0), p(6, 50)), 6, 2);
        let bytes = registry.owned(1, 1, Other::exact(0)).unwrap();
        assert_eq!(
            numeric_load(VERSION, 78, &[&bytes, &p(6, 256)]).unwrap(),
            Value::Bool(false)
        );
        let words = registry.owned(17, 1, Other::exact(0)).unwrap();
        numeric_store(37, &[&words, &p(6, 0), &p(7, u64::MAX)]).unwrap();
        check(
            numeric_load(VERSION, 79, &[&words, &p(7, u64::MAX)]).unwrap(),
            6,
            0,
        );
        check(
            numeric_load(VERSION, 79, &[&words, &Value::Number(u64::MAX as f64)]).unwrap(),
            6,
            u32::MAX as u64,
        );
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
    fn length_offset_and_byte_length_report_i32_in_uvm40() {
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
