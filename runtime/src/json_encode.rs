// JSON output from verified native record descriptors. Project license not yet selected.
use super::*;
#[cfg(not(target_os = "espidf"))]
use std::fmt::Write;

// Keep integer output in the destination string. Sign extension is from
// the field's own width and never passes through an imprecise float.
#[inline]
pub(crate) fn primitive(out: &mut JsonText, value: crate::primitives::Primitive) {
    let bits = value.bits;
    let signed = match value.kind {
        1 | 3 | 5 => return out.integer(false, u64::from(bits as u32)),
        2 => i64::from(bits as i8),
        4 => i64::from(bits as i16),
        6 => i64::from(bits as i32),
        7 => return out.integer(false, bits),
        8 => bits as i64,
        9 => return crate::primitives::json_f32(out, f32::from_bits(bits as u32)),
        _ => return crate::primitives::json_f64(out, f64::from_bits(bits)),
    };
    out.integer(signed < 0, signed.unsigned_abs());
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
    out: &'a mut JsonText,
    seen: &'a mut Vec<usize>,
    depth: usize,
    first: bool,
}

#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
impl RecordWriter<'_> {
    #[inline]
    fn key(&mut self, field: &FixedField) {
        self.out.plain_key(self.first, &field.key);
        self.first = false;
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
                if omitted(value) { return Ok(()); }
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
            12 => self.out.ascii(if bits == 0 { "false" } else { "true" }),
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
    out: &mut JsonText,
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
    let (recursive, text) = fields.roots();
    if recursive { seen.push(id); }
    out.expect(layout.json_capacity() + text);
    out.ascii("{");
    let mut writer = RecordWriter { fields, out, seen, depth, first: true };
    // An object still under construction may have only a prefix present.
    if let Some(plan) = layout.encoder().filter(|_| writer.fields.len() == layout.len()) {
        (plan.write)(&mut writer)?;
        if writer.fields.len() != 0 { return Err("incomplete JSON record encoder".into()); }
    } else {
        while writer.fields.len() != 0 { writer.field::<0>()?; }
    }
    out.ascii("}");
    if recursive { seen.pop(); }
    Ok(true)
}

// Encode the initializers of an object literal that nothing else observes.
// The output of a data record depends only on its values and their order, so
// it does not matter which storage the object would have used. A fresh record
// cannot contain itself, but its members still sit one level below it.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
pub(crate) fn literal(layout: &crate::record_layout::Layout, fields: &[Option<Value>]) -> Result<Value> {
    let mut text = 0;
    for value in fields.iter().flatten() {
        if let Value::String(value) = value { text += value.byte_len(); }
    }
    let mut out = JsonText::new();
    out.expect(layout.json_capacity() + text);
    out.ascii("{");
    let mut seen = Vec::new();
    let mut first = true;
    for (field, value) in layout.fields().iter().zip(fields) {
        let value = value.as_ref().ok_or(crate::typed::panic::UNASSIGNED_REGISTER)?;
        if omitted(value) { continue; }
        out.plain_key(first, &field.key);
        first = false;
        json_value(value, &mut out, &mut seen, 1)?;
    }
    out.ascii("}");
    if out.len() > MAX_STRING_BYTES { return Err("JSON result exceeds 65536 bytes".into()); }
    Ok(Value::String(out.finish()))
}

// Members with these values do not appear in an object.
#[inline]
fn omitted(value: &Value) -> bool {
    #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
    if matches!(value, Value::Symbol(_)) { return true; }
    matches!(value, Value::Undefined | Value::Callable(_))
}

// Plain shaped and open-key records already contain both the names and
// values. Keep their references borrowed instead of materializing an
// Object.keys array, sorting it and looking every slot up a second time.
// Any accessor or array-index key requiring reordering falls back before
// the first byte. Non-enumerable fields do not participate in key order.
pub(super) fn ordinary(
    props: &Properties, out: &mut JsonText, seen: &mut Vec<usize>, depth: usize,
) -> Result<bool> {
    let mut last_index = None;
    let mut strings = false;
    let mut size = 1;
    for entry in props {
        if !entry.enumerable { continue; }
        if entry.accessor { return Ok(false); }
        size += entry.key.len() + 9 + match &*entry.value { Value::String(text) => text.byte_len(), _ => 0 };
        if let Some(index) = array_index(entry.key) {
            if strings || last_index.is_some_and(|old| old >= index) { return Ok(false); }
            last_index = Some(index);
        } else {
            strings = true;
        }
    }
    out.expect(size);
    let mut first = true;
    for entry in props {
        if !entry.enumerable { continue; }
        append(&mut first, entry.key, &entry.value, out, seen, depth)?;
    }
    Ok(true)
}

pub(super) fn append(
    first: &mut bool, key: &str, value: &Value, out: &mut JsonText, seen: &mut Vec<usize>, depth: usize,
) -> Result<()> {
    if omitted(value) { return Ok(()); }
    if !*first { out.ascii(","); }
    *first = false;
    out.text(key);
    out.ascii(":");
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
                let prefix = "earlier exponent 1e-7 ";
                for bits in [0, 1, tiny - 1, tiny, tiny + 1, large - 1, large, large + 1,
                    <$ty>::MAX.to_bits(), <$ty>::INFINITY.to_bits(), <$ty>::NAN.to_bits()] {
                    let x = <$ty>::from_bits(bits);
                    for value in [x, -x] {
                        let expected = if value.is_finite() { $format(value) } else { "null".into() };
                        let mut out = JsonText::new();
                        out.ascii(prefix);
                        primitive(&mut out, Primitive { kind: $kind, bits: u64::from(value.to_bits()) });
                        assert_eq!(out.written(), format!("{prefix}{expected}"));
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
            let mut out = JsonText::new();
            out.ascii(&" ".repeat(prefix));
            let result = json_value(value, &mut out, &mut Vec::new(), depth);
            (result, out.len(), out.written().to_owned())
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
        let mut out = JsonText::new();
        let mut seen = Vec::new();
        json_value(&owner, &mut out, &mut seen, 0).unwrap();
        assert_eq!(seen.capacity(), 0);
        assert_eq!(out.written(), r#"{"nested":null}"#);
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

    // Integers skip the shortest-digit search. The cutoffs are the first
    // sizes at which the shortest text can differ from the exact decimal.
    #[test]
    fn integral_floats_keep_their_shortest_text() {
        macro_rules! check {
            ($ty:ty, $kind:expr, $limit:expr) => {{
                let limit = ($limit as $ty).to_bits();
                let mut samples = vec![0.0, 0.5, 1.0, 1.5, 9.0, 10.0, 99.0, 100.0, 65536.0, 1e6, 1e20];
                samples.extend((limit - 40..limit + 40).map(<$ty>::from_bits));
                samples.extend((1..64).map(|n| (n as $ty).exp2()));
                samples.extend((1..64).map(|n| (n as $ty).exp2() - 1.0));
                for x in samples {
                    for value in [x, -x] {
                        let mut out = JsonText::new();
                        primitive(&mut out, Primitive { kind: $kind, bits: u64::from(value.to_bits()) });
                        let expected = if value == 0.0 { "0".into() } else { value.to_string() };
                        assert_eq!(out.written(), expected);
                    }
                }
            }};
        }
        check!(f32, 9, 16_777_216.0);
        check!(f64, 10, 9_007_199_254_740_992.0);
    }

    #[test]
    fn literals_print_like_the_record_they_replace() {
        let mut registry = Registry::default();
        let list = registry.new_array(vec![Some(Value::Null), None, Some(Value::Undefined)], 0).unwrap();
        let inner = LayoutRef::new(Layout::new(vec![("n".into(), 6), ("t".into(), 13)]).unwrap());
        let nested = registry.new_struct(&inner, &Value::Null, &[
            Some(Value::from(-7)), Some(Value::String("q\"".into())),
        ], 0).unwrap();
        let layout = LayoutRef::new(Layout::new(vec![
            ("a".into(), 13), ("on".into(), 12), ("b".into(), 13), ("é".into(), 13), ("wide".into(), 8),
        ]).unwrap());
        let long = Value::String("line\n".repeat(200).as_str().into());
        for a in [Value::Null, Value::Undefined, Value::String("".into()), long, list.clone(), nested.clone()] {
            for b in [Value::Undefined, Value::String("\u{1f600}\u{1}".into()), nested.clone()] {
                for tail in [Value::Undefined, list.clone()] {
                    let fields = [Some(a.clone()), Some(Value::Bool(true)), Some(b.clone()), Some(tail),
                        Some(Value::primitive(Primitive { kind: 8, bits: i64::MIN as u64 }))];
                    let record = registry.new_struct(&layout, &Value::Null, &fields, 0).unwrap();
                    assert_eq!(literal(&layout, &fields).unwrap().display(), stringify(&record).unwrap().display());
                }
            }
        }
        // Errors come from the same member in the same order.
        let deep = (0..31).fold(Value::Null, |value, _| registry.new_array(vec![Some(value)], 0).unwrap());
        let deeper = registry.new_array(vec![Some(deep.clone())], 0).unwrap();
        let cyclic = registry.new_array(vec![Some(Value::Null)], 0).unwrap();
        if let Value::Array(items) = &cyclic { items.borrow_mut().items[0] = Some(cyclic.clone()); }
        let big = Value::String("x".repeat(40_000).as_str().into());
        for (a, b, error) in [
            (&deep, &Value::Null, None), (&deeper, &cyclic, Some("nesting")), (&cyclic, &deeper, Some("cyclic")),
            (&big, &Value::Null, None), (&big, &big, Some("65536")), (&big, &cyclic, Some("cyclic")),
        ] {
            let fields = [Some(a.clone()), Some(Value::Bool(false)), Some(b.clone()), Some(Value::Undefined), Some(Value::from(1i64))];
            let record = registry.new_struct(&layout, &Value::Null, &fields, 0).unwrap();
            match (literal(&layout, &fields), stringify(&record), error) {
                (Ok(left), Ok(right), None) => assert_eq!(left.display(), right.display()),
                (Err(left), Err(right), Some(text)) => {
                    assert_eq!(left, right);
                    assert!(left.contains(text), "{left}");
                }
                _ => panic!("different outcome"),
            }
        }
        if let Value::Array(items) = &cyclic { items.borrow_mut().items.clear(); }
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
