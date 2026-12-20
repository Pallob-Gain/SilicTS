// JSON output from verified native record descriptors. Project license not yet selected.
use super::*;
use std::fmt::Write;

// Keep integer output in the destination string. Sign extension is from
// the field's own width and never passes through an imprecise float.
#[inline]
pub(super) fn primitive(out: &mut String, value: crate::primitives::Primitive) {
    let bits = value.bits;
    match value.kind {
        1 | 3 | 5 => write!(out, "{}", bits as u32).unwrap(),
        2 => write!(out, "{}", bits as i8).unwrap(),
        4 => write!(out, "{}", bits as i16).unwrap(),
        6 => write!(out, "{}", bits as i32).unwrap(),
        7 => write!(out, "{bits}").unwrap(),
        8 => write!(out, "{}", bits as i64).unwrap(),
        9 => crate::primitives::json_f32(out, f32::from_bits(bits as u32)),
        10 => crate::primitives::json_f64(out, f64::from_bits(bits)),
        _ => out.push_str(&value.display()),
    }
}

#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
use crate::{aot::{FixedEncoder, FixedField}, record_layout::{JsonFields, JsonSlot}};

#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
impl FixedEncoder {
    pub const fn new(
        fields: &'static [FixedField],
        write: fn(&mut RecordWriter<'_>) -> Result<()>,
    ) -> Self {
        Self { fields, write }
    }

    /// Only the registration generator uses this. Group adjacent fields of
    /// the same kind into one bounded loop. Limit the number of emitted calls
    /// per layout, not its field count. Keys stay in the linked descriptor.
    #[cfg(not(target_os = "espidf"))]
    pub fn registration(fields: &[(String, u8)], table: &str, class_id: u16) -> Option<String> {
        let layout = crate::record_layout::Layout::new(fields.to_vec()).ok()?;
        if !layout.json_ordered { return None; }
        let mut body = String::new();
        for (index, run) in fields.chunk_by(|a, b| a.1 == b.1).enumerate() {
            if index == 8 { return None; }
            let kind = run[0].1;
            if run.len() == 1 {
                writeln!(body, "                writer.field::<{kind}>()?;").unwrap();
            } else {
                writeln!(body, "                writer.run::<{kind}>({})?;", run.len()).unwrap();
            }
        }
        Some(format!("{{\n            static PLAN: uvm_runtime::aot::FixedEncoder = uvm_runtime::aot::FixedEncoder::new({table}, |writer| {{\n{body}                Ok(())\n            }});\n            uvm_runtime::aot::FixedLayout::encoded(&PLAN, {class_id})\n        }}"))
    }
}

// The fixed reader and owner-created layouts use the same checked output
// operations. Only a physical reference slot can need recursive encoding.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
pub struct RecordWriter<'a> {
    fields: JsonFields<'a>,
    out: &'a mut String,
    seen: &'a mut Vec<usize>,
    depth: usize,
    first: bool,
}

#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
impl RecordWriter<'_> {
    #[inline]
    fn key(&mut self, field: &FixedField) {
        if !self.first { self.out.push(','); }
        self.first = false;
        self.out.push('"');
        self.out.push_str(&field.key);
        self.out.push_str("\":");
    }

    #[inline]
    pub fn run<const KIND: u8>(&mut self, count: usize) -> Result<()> {
        for _ in 0..count { self.field::<KIND>()?; }
        Ok(())
    }

    // Index and order are internal. The callback cannot skip getters or
    // change key order. Kind 0 is the shared dynamic-layout implementation.
    #[inline]
    pub fn field<const KIND: u8>(&mut self) -> Result<()> {
        let (field, slot) = self.fields.next::<KIND>().ok_or("invalid JSON record encoder")?;
        let bits = match slot {
            JsonSlot::Bits(bits) => bits,
            JsonSlot::Root(value) => {
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                if matches!(value, Value::Symbol(_)) { return Ok(()); }
                if matches!(value, Value::Undefined | Value::Callable(_)) { return Ok(()); }
                self.key(field);
                // Preserve depth, cycle, key escaping and error ordering.
                json_value(value, self.out, self.seen, self.depth + 1)?;
                return Ok(());
            }
        };
        let kind = if KIND == 0 { field.kind } else { KIND };
        self.key(field);
        if self.depth >= 32 { return Err("JSON nesting exceeds 32 levels".into()); }
        match kind {
            12 => self.out.push_str(if bits == 0 { "false" } else { "true" }),
            11 => crate::primitives::json_f64(self.out, f64::from_bits(bits)),
            _ => primitive(self.out, crate::primitives::Primitive { kind, bits }),
        }
        if self.out.len() > MAX_STRING_BYTES { return Err("JSON result exceeds 65536 bytes".into()); }
        Ok(())
    }
}

// Only ordinary data slots qualify. Insertion order is the layout order,
// and no key can become an array index or require an escape. Reordered
// JSON and later shape changes automatically return to general enumeration.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
pub(super) fn record(
    id: usize,
    props: &Properties,
    out: &mut String,
    seen: &mut Vec<usize>,
    depth: usize,
) -> Result<bool> {
    let (layout, fields) = match props {
        Properties::Packed(packed) => (&packed.layout, JsonFields::packed(packed)),
        Properties::Mixed(mixed) => (&mixed.layout, JsonFields::mixed(mixed)),
        _ => return Ok(false),
    };
    if !layout.json_ordered { return Ok(false); }
    // Scalar and string-only leaves cannot form a cycle. Avoid allocating
    // the active path stack unless a recursive value actually exists.
    let recursive = fields.recursive();
    if recursive { seen.push(id); }
    if fields.len() == layout.len() {
        out.reserve(layout.json_capacity().min(MAX_STRING_BYTES.saturating_sub(out.len())));
    }
    out.push('{');
    let mut writer = RecordWriter { fields, out, seen, depth, first: true };
    // An object still under construction may have only a prefix present.
    if let Some(plan) = layout.encoder().filter(|_| writer.fields.len() == layout.len()) {
        (plan.write)(&mut writer)?;
        if writer.fields.len() != 0 { return Err("incomplete JSON record encoder".into()); }
    } else {
        while writer.fields.len() != 0 { writer.field::<0>()?; }
    }
    out.push('}');
    if recursive { seen.pop(); }
    Ok(true)
}

// Plain shaped and open-key records already contain both the names and
// values. Keep their references borrowed instead of materializing an
// Object.keys array, sorting it and looking every slot up a second time.
// Any accessor or array-index key requiring reordering falls back before
// the first byte. Non-enumerable fields do not participate in key order.
pub(super) fn ordinary(
    props: &Properties, out: &mut String, seen: &mut Vec<usize>, depth: usize,
) -> Result<bool> {
    let mut last_index = None;
    let mut strings = false;
    for entry in props {
        if !entry.enumerable { continue; }
        if entry.accessor { return Ok(false); }
        if let Some(index) = array_index(entry.key) {
            if strings || last_index.is_some_and(|old| old >= index) { return Ok(false); }
            last_index = Some(index);
        } else {
            strings = true;
        }
    }
    let mut first = true;
    for entry in props {
        if !entry.enumerable { continue; }
        append(&mut first, entry.key, &entry.value, out, seen, depth)?;
    }
    Ok(true)
}

pub(super) fn append(
    first: &mut bool, key: &str, value: &Value, out: &mut String, seen: &mut Vec<usize>, depth: usize,
) -> Result<()> {
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    if matches!(value, Value::Symbol(_)) { return Ok(()); }
    if matches!(value, Value::Undefined | Value::Callable(_)) { return Ok(()); }
    if !*first { out.push(','); }
    *first = false;
    crate::json_string(out, key);
    out.push(':');
    json_value(value, out, seen, depth + 1)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::record_layout::{Layout, LayoutRef};
    use crate::primitives::Primitive;

    #[test]
    fn floats_append_exact_text_at_both_precision_boundaries() {
        macro_rules! check {
            ($ty:ty, $kind:expr, $format:path) => {{
                let tiny = (1e-6 as $ty).to_bits();
                let large = (1e21 as $ty).to_bits();
                let prefix = "é earlier exponent 1e-7 ";
                for bits in [0, 1, tiny - 1, tiny, tiny + 1, large - 1, large, large + 1,
                    <$ty>::MAX.to_bits(), <$ty>::INFINITY.to_bits(), <$ty>::NAN.to_bits()] {
                    let x = <$ty>::from_bits(bits);
                    for value in [x, -x] {
                        let expected = if value.is_finite() { $format(value) } else { "null".into() };
                        let mut out = prefix.to_owned();
                        primitive(&mut out, Primitive { kind: $kind, bits: u64::from(value.to_bits()) });
                        assert_eq!(out, format!("{prefix}{expected}"));
                    }
                }
            }};
        }
        check!(f32, 9, crate::primitives::format_f32);
        check!(f64, 10, crate::primitives::format_f64);
    }

    #[test]
    fn linked_writer_matches_ordinary_slots_byte_for_byte_and_at_limits() {
        use crate::aot::FixedLayout;
        static FIELDS: &[FixedField] = &[
            FixedField::new("n", 7, 0), FixedField::new("signed", 2, 8),
            FixedField::new("f", 9, 12), FixedField::new("d", 10, 16),
            FixedField::new("ready", 12, 24), FixedField::new("omit", 13, 0),
            FixedField::new("é", 13, 1),
        ];
        static PLAN: FixedEncoder = FixedEncoder::new(FIELDS, |w| {
            w.field::<7>()?; w.field::<2>()?; w.field::<9>()?; w.field::<10>()?;
            w.field::<12>()?; w.field::<13>()?; w.field::<13>()
        });
        static LINKED: FixedLayout = FixedLayout::encoded(&PLAN, 0);
        let layout = LayoutRef::Fixed(&LINKED.layout);
        let owned = Layout::new(FIELDS.iter().map(|f| (f.key.to_string(), f.kind)).collect()).unwrap();
        assert_eq!(owned.owned_storage_bytes(), layout.owned_storage_bytes());
        assert_eq!(layout.storage_bytes(), 0);
        let encode = |value: &Value, depth, prefix| {
            let mut out = " ".repeat(prefix);
            let result = json_value(value, &mut out, &mut Vec::new(), depth);
            (result, out)
        };
        for (single, double) in [
            (-0.0, -0.0), (f32::from_bits(1), f64::MAX), (f32::NAN, f64::NEG_INFINITY),
            (f32::INFINITY, f64::NAN), (f32::MIN, 3.125),
        ] {
            let fields = [
                Some(Value::primitive(Primitive { kind: 7, bits: u64::MAX })),
                Some(Value::primitive(Primitive { kind: 2, bits: 128 })),
                Some(Value::primitive(Primitive { kind: 9, bits: u64::from(single.to_bits()) })),
                Some(Value::primitive(Primitive { kind: 10, bits: double.to_bits() })),
                Some(Value::Bool(true)), Some(Value::Undefined),
                Some(Value::String("λ\n\"\\\u{0001}".into())),
            ];
            let mut registry = Registry::default();
            let native = registry.new_struct(&layout, &Value::Null, &fields, 0).unwrap();
            let normal = registry.new_object(None, 0).unwrap();
            let target = object(&normal).unwrap();
            for (key, value) in FIELDS.iter().zip(fields) {
                registry.put_data(target, &key.key, value.unwrap(), 0).unwrap();
            }
            for (depth, prefix) in [(0, 0), (31, 0), (32, 0), (0, MAX_STRING_BYTES - 8)] {
                let expected = encode(&normal, depth, prefix);
                assert_eq!(expected.0.is_ok(), depth < 32 && prefix == 0);
                assert_eq!(encode(&native, depth, prefix), expected);
            }
        }
    }

    #[test]
    fn borrowed_fields_preserve_order_escaping_omission_and_recursive_identity() {
        let mut registry = Registry::default();
        for (input, expected) in [
            (r#"{"first":1,"1":2,"0":3}"#, r#"{"0":3,"1":2,"first":1}"#),
            (r#"{"0":1,"1":2,"z":3,"a":4}"#, r#"{"0":1,"1":2,"z":3,"a":4}"#),
            (r#"{"x":0,"y":2,"x":1,"q\"":"\n"}"#, r#"{"x":1,"y":2,"q\"":"\n"}"#),
            (r#"{"f":0,"a":1,"g":2,"b":3,"h":4,"c":5,"i":6,"d":7,"j":8}"#,
             r#"{"f":0,"a":1,"g":2,"b":3,"h":4,"c":5,"i":6,"d":7,"j":8}"#),
        ] {
            let record = registry.parse_json(input, 0).unwrap();
            registry.put_data(object(&record).unwrap(), "skip", Value::Undefined, 0).unwrap();
            assert_eq!(registry.operation(128, &[&record], 0).unwrap().display(), expected);
        }
        let layout = LayoutRef::new(Layout::new(vec![("nested".into(), 13)]).unwrap());
        let owner = registry.new_struct(&layout, &Value::Null, &[Some(Value::Null)], 0).unwrap();
        let mut out = String::new();
        let mut seen = Vec::new();
        json_value(&owner, &mut out, &mut seen, 0).unwrap();
        assert_eq!(seen.capacity(), 0);
        assert_eq!(out, r#"{"nested":null}"#);
        registry.put_data(object(&owner).unwrap(), "nested", owner.clone(), 0).unwrap();
        assert!(registry.operation(128, &[&owner], 0).unwrap_err().contains("cyclic"));
        registry.put_data(object(&owner).unwrap(), "nested", Value::Undefined, 0).unwrap();
        assert_eq!(registry.operation(128, &[&owner], 0).unwrap().display(), "{}");
    }

    #[test]
    fn generated_runs_bound_code_size_and_recheck_each_field() {
        let wide: Vec<_> = (0..64).map(|i| (format!("key{i}"), 6)).collect();
        let code = FixedEncoder::registration(&wide, "FIELDS", 0).unwrap();
        assert!(code.contains("writer.run::<6>(64)?;"));
        assert_eq!(code.matches("writer.run").count(), 1);
        let alternating: Vec<_> = (0..9).map(|i| (format!("key{i}"), 5 + i % 2)).collect();
        assert!(FixedEncoder::registration(&alternating, "FIELDS", 0).is_none());
        static FIELDS: &[FixedField] = &[
            FixedField::new("a", 13, 0), FixedField::new("b", 13, 1),
            FixedField::new("c", 12, 0),
        ];
        static GOOD: FixedEncoder = FixedEncoder::new(FIELDS, |w| {
            w.run::<13>(2)?;
            w.field::<12>()
        });
        static BAD: FixedEncoder = FixedEncoder::new(FIELDS, |w| w.run::<13>(3));
        static GOOD_LAYOUT: crate::aot::FixedLayout = crate::aot::FixedLayout::encoded(&GOOD, 0);
        static BAD_LAYOUT: crate::aot::FixedLayout = crate::aot::FixedLayout::encoded(&BAD, 0);
        let fields = [Some(Value::Undefined), Some(Value::String("b".into())), Some(Value::Bool(true))];
        let mut registry = Registry::default();
        let mut encode = |layout| {
            let value = registry.new_struct(&LayoutRef::Fixed(layout), &Value::Null, &fields, 0).unwrap();
            registry.operation(128, &[&value], 0)
        };
        assert_eq!(encode(&GOOD_LAYOUT.layout).unwrap().display(), r#"{"b":"b","c":true}"#);
        assert!(encode(&BAD_LAYOUT.layout).unwrap_err().contains("invalid JSON record encoder"));
    }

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
