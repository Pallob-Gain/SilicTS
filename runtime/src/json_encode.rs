// JSON output from verified native record descriptors. Project license not yet selected.
use super::*;
use std::fmt::Write;

// Keep integer output in the destination string. Sign extension is from
// the field's own width and never passes through an imprecise float.
pub(super) fn primitive(out: &mut String, value: crate::primitives::Primitive) {
    let bits = value.bits;
    match value.kind {
        1 | 3 | 5 => write!(out, "{}", bits as u32).unwrap(),
        2 => write!(out, "{}", bits as i8).unwrap(),
        4 => write!(out, "{}", bits as i16).unwrap(),
        6 => write!(out, "{}", bits as i32).unwrap(),
        7 => write!(out, "{bits}").unwrap(),
        8 => write!(out, "{}", bits as i64).unwrap(),
        9 if !f32::from_bits(bits as u32).is_finite() => out.push_str("null"),
        10 if !f64::from_bits(bits).is_finite() => out.push_str("null"),
        _ => out.push_str(&value.display()),
    }
}

// Only ordinary data slots qualify. Insertion order is the layout order,
// and no key can become an array index or require an escape. Reordered
// JSON and later shape changes automatically return to general enumeration.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
pub(super) fn record(
    props: &Properties,
    out: &mut String,
    seen: &mut Vec<usize>,
    depth: usize,
) -> Result<bool> {
    let layout = match props {
        Properties::Packed(packed) => &packed.layout,
        Properties::Mixed(mixed) => &mixed.layout,
        _ => return Ok(false),
    };
    if !layout.json_ordered { return Ok(false); }
    let mut first = true;
    for (index, field) in layout.fields()[..props.len()].iter().enumerate() {
        use crate::object_shapes::PropertyValue;
        let slot = match props {
            Properties::Packed(packed) => PropertyValue::Owned(packed.value(index)),
            Properties::Mixed(mixed) => mixed.get(index),
            _ => unreachable!(),
        };
        let value = slot.as_ref();
        #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
        if matches!(value, Value::Symbol(_)) { continue; }
        if matches!(value, Value::Undefined | Value::Callable(_)) { continue; }
        if !first { out.push(','); }
        first = false;
        out.push('"');
        out.push_str(&field.key);
        out.push_str("\":");
        // Managed fields may be recursive. Keep the existing cycle, depth
        // and length checks, including their precedence for nested values.
        json_value(value, out, seen, depth + 1)?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record_layout::{Layout, LayoutRef};
    use crate::primitives::Primitive;

    #[test]
    fn native_fields_use_declared_width_and_keep_output_order() {
        let mut registry = Registry::default();
        let layout = LayoutRef::new(Layout::new(vec![
            ("large".into(), 7), ("small".into(), 2), ("v".into(), 9), ("tail".into(), 13),
        ]).unwrap());
        assert!(layout.json_ordered);
        let record = registry.new_struct(&layout, &Value::Null, &[
            Some(Value::primitive(Primitive { kind: 7, bits: u64::MAX })),
            Some(Value::primitive(Primitive { kind: 2, bits: 255 })),
            Some(Value::from(f32::INFINITY)),
            Some(Value::String("ñ\n".into())),
        ], 0).unwrap();
        let json = registry.operation(128, &[&record], 0).unwrap();
        assert_eq!(json.display(), r#"{"large":18446744073709551615,"small":-1,"v":null,"tail":"ñ\n"}"#);
        for name in ["2", "q\"", "lf\n", "back\\"] {
            let layout = LayoutRef::new(Layout::new(vec![("v".into(), 2), (name.into(), 2)]).unwrap());
            assert!(!layout.json_ordered);
        }
    }
}
