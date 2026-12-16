// SilicTS precomputed string switch. Project license not selected.
use super::{primitives::Primitive, Result, Value};

const INVALID: &str = "invalid string switch table";
const NO_MATCH: u8 = u8::MAX;

// A table is ordinary untrusted string data, never a source of code addresses.
// Bounds-check the header and selected record, even for hand-crafted packages.
// Other records are never read. A forged ordinal cannot redirect control outside
// the statically checked branch tree.
fn lookup(input: &super::text::Str, table: &[u8]) -> Result<u8> {
    let &[mode @ (1 | 2), slots @ (4 | 8 | 16 | 32 | 64), probe, weight, count @ 4..=32, ..] = table else {
        return Err(INVALID.into());
    };
    if count > slots || (mode == 1 && (probe > 126 || weight >= slots))
        || (mode == 2 && (!(1..32).contains(&probe) || weight >= 32))
    {
        return Err(INVALID.into());
    }
    let start = 5 + usize::from(slots) * 4;
    let keys = table.get(start..).ok_or(INVALID)?;
    if keys.len() > usize::from(count) * 127 {
        return Err(INVALID.into());
    }
    if input.len() > 127 {
        return Ok(NO_MATCH);
    }

    let projected = if mode == 1 {
        let byte = input.as_bytes().get(probe as usize).copied().unwrap_or(0);
        byte as usize + input.len() * weight as usize
    } else {
        let hash = input.fingerprint();
        ((hash ^ (hash >> probe)) >> weight) as usize
    };
    let slot = projected & (slots as usize - 1);
    let pos = 5 + slot * 4;
    let id = table[pos];
    let lo = table[pos + 1];
    let hi = table[pos + 2];
    let length = table[pos + 3];
    if id == 0 && (lo | hi | length) == 0 {
        return Ok(NO_MATCH);
    }
    if id == 0 || id > count || (lo | hi | length) > 127 {
        return Err(INVALID.into());
    }
    let offset = lo as usize | ((hi as usize) << 7);
    let expected = keys.get(offset..offset + length as usize).ok_or(INVALID)?;
    // This comparison is essential: arbitrary inputs can hash to a case slot.
    Ok(if input.as_bytes() == expected {
        id - 1
    } else {
        NO_MATCH
    })
}

pub(super) fn select(input: &Value, index: &Value, constants: &[Value]) -> Result<Value> {
    let &Value::Primitive(3, crate::primitives::Bits(bits)) = index else {
        return Err(INVALID.into());
    };
    let id = u16::try_from(bits).map_err(|_| INVALID)?;
    let Some(Value::String(table)) = constants.get(id as usize) else {
        return Err(INVALID.into());
    };
    let ordinal = match input {
        Value::String(s) => lookup(s, table.as_bytes())?,
        _ => NO_MATCH,
    };
    Ok(Value::primitive(Primitive {
        kind: 1,
        bits: ordinal as u64,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Four one-byte keys a..d indexed by the low two bits of their first byte.
    const TABLE: &[u8] = &[
        1, 4, 0, 0, 4, 4, 0, 0, 1, 1, 1, 0, 1, 2, 2, 0, 1, 3, 3, 0, 1, b'd', b'a', b'b', b'c',
    ];

    #[test]
    fn exact_bytes_decide_even_when_slot_and_length_collide() {
        for (index, input) in ["a", "b", "c", "d"].into_iter().enumerate() {
            assert_eq!(lookup(&input.into(), TABLE).unwrap() as usize, index);
        }
        for input in ["e", "ab", "", "\u{00e9}", &"a".repeat(128)] {
            assert_eq!(lookup(&input.into(), TABLE).unwrap(), NO_MATCH);
        }
        let index = Value::primitive(Primitive { kind: 3, bits: 0 });
        let table = Value::String(String::from_utf8(TABLE.to_vec()).unwrap().into());
        assert!(matches!(
            select(&Value::Number(1.0), &index, &[table]).unwrap(),
            Value::Primitive(1, crate::primitives::Bits(255))
        ));
    }

    #[test]
    fn validates_the_accessed_record_and_selector_operands() {
        assert!(!super::super::valid_value_operation(211, 1));
        assert!(super::super::valid_value_operation(211, 2));
        for len in 0..TABLE.len() {
            assert!(lookup(&"c".into(), &TABLE[..len]).is_err());
        }
        for (offset, value) in [
            (0, 0),
            (0, 2), // zero fold
            (0, 3),
            (1, 3),
            (2, 127),
            (3, 4),
            (4, 33),
            (9, 5),
            (10, 8),
            (11, 127),
            (12, 127),
        ] {
            let mut invalid = TABLE.to_vec();
            invalid[offset] = value;
            assert!(lookup(&"a".into(), &invalid).is_err(), "{offset}");
        }
        let input = Value::String("a".into());
        let id = Value::primitive(Primitive { kind: 3, bits: 0 });
        assert!(select(&input, &Value::Number(0.0), &[]).is_err());
        assert!(select(&input, &id, &[]).is_err());
        assert!(select(&input, &id, &[Value::Null]).is_err());
    }
}
