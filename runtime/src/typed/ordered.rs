// Per-schema fixed JSON readers. Project license not yet selected.
use super::*;
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
use crate::record_layout::Packed;

impl Cursor<'_> {
    // Preserve exact key matching, including UTF-8 byte length. Giving both
    // operands the same compile-time extent lets LLVM use fixed-size loads.
    #[inline]
    fn fixed_member_key<const LEN: usize>(&mut self, name: &str) -> Option<()> {
        if !self.eat(b',') { return None; }
        self.space();
        let input = self.text.as_bytes().get(self.pos..)?;
        let [b'"', key @ .., b'"', b':'] = input.get(..LEN.checked_add(3)?)? else { return None };
        let actual: &[u8; LEN] = key.try_into().ok()?;
        let expected: &[u8; LEN] = name.as_bytes().try_into().ok()?;
        if actual != expected { return None; }
        self.pos += LEN + 3;
        self.space();
        Some(())
    }

    // A width-known integer up to u32 needs at most one final digit
    // after the first 9-digit group. No 64-bit multiply, variable shift,
    // or floating-point conversion runs in the narrow integer reader.
    // A miss never advances the cursor, so the generic decoder can report
    // syntax and range errors in their original order and at exact offsets.
    #[inline]
    fn ordered_primitive<const KIND: u8>(&mut self) -> Option<Primitive> {
        let mask = match KIND {
            1 | 2 => u32::from(u8::MAX),
            3 | 4 => u32::from(u16::MAX),
            5 | 6 => u32::MAX,
            _ => return self.primitive_number(KIND),
        };
        let (mut n, mut end, negative) = self.first_group()?;
        let bytes = self.text.as_bytes();
        if let Some(&digit @ b'0'..=b'9') = bytes.get(end) {
            n = n.checked_mul(10)?.checked_add(u32::from(digit - b'0'))?;
            end += 1;
        }
        if matches!(bytes.get(end), Some(b'0'..=b'9' | b'.' | b'e' | b'E')) { return None; }
        let bits = if KIND & 1 == 1 {
            if negative || n > mask { return None; }
            n
        } else {
            if n > (mask >> 1) + u32::from(negative) { return None; }
            if negative { n.wrapping_neg() & mask } else { n }
        };
        self.pos = end;
        Some(Primitive { kind: KIND, bits: u64::from(bits) })
    }
}

/// Compiler-generated callbacks only see this bounded cursor and a fresh,
/// unpublished record. The cursor and its fields cannot escape a decode.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
pub struct OrderedReader<'a> {
    cursor: Cursor<'a>,
    record: Packed,
}

#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
impl OrderedReader<'_> {
    // Const parameters let rustc specialize the key comparison and scanner
    // by width. The key bytes themselves stay in the package's flash span.
    #[inline]
    pub fn field<const KIND: u8, const LEN: usize>(&mut self) -> Option<()> {
        let cursor = &mut self.cursor;
        let i = self.record.len();
        let field = self.record.layout.fields().get(i)?;
        if i > 0 { cursor.fixed_member_key::<LEN>(&field.key)?; }
        let bits = match KIND {
            12 => match cursor.text.as_bytes().get(cursor.pos..)? {
                [b't', b'r', b'u', b'e', ..] => { cursor.pos += 4; 1 }
                [b'f', b'a', b'l', b's', b'e', ..] => { cursor.pos += 5; 0 }
                _ => return None,
            },
            11 => cursor.short_number()?.to_bits(),
            _ => cursor.ordered_primitive::<KIND>()?.bits,
        };
        self.record.push_json(KIND, bits)?;
        cursor.space();
        Some(())
    }
}

#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
impl FixedJsonSchema {
    /// This callback is emitted from the same verified schema as FIELDS.
    /// The compiler excludes optional fields, literals and escaped names.
    pub const fn ordered(mut self, read: fn(&mut OrderedReader<'_>) -> Option<()>) -> Self {
        self.read = Some(Reader::Packed(read));
        self
    }

    pub(in crate::typed::decode) fn ordered_record(&self, text: &str, root: &Node) -> Option<Packed> {
        let Reader::Packed(read) = self.read.as_ref()? else { return None };
        let Node::Object(object) = root else { return None };
        let layout = object.layout.as_ref()?;
        if layout.len() + 1 > MAX_VALUES { return None; }
        let mut cursor = Cursor { text, pos: 0 };
        cursor.space();
        if !cursor.eat(b'{') { return None; }
        cursor.space();
        cursor.flat_key(object.fields.first()?)?;
        let mut target = OrderedReader { cursor, record: Packed::new(layout.clone()) };
        read(&mut target)?;
        if target.record.len() != layout.len() || !target.cursor.eat(b'}') { return None; }
        target.cursor.space();
        if target.cursor.pos != text.len() { return None; }
        Some(target.record)
    }
}

// A mixed scalar record has a fixed slot order and may retain strings.
// A projected schema can also return one scalar or validation-only success.
#[derive(Debug)]
pub(super) enum Reader {
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    Packed(fn(&mut OrderedReader<'_>) -> Option<()>),
    Flat(Option<&'static [u8]>, fn(&mut FlatReader<'_>) -> Option<()>),
}

pub struct FlatReader<'a> {
    cursor: Cursor<'a>,
    fields: &'a [Field],
    index: usize,
    bytes: usize,
    charge: usize,
    scalar: Option<Value>,
    slots: Vec<Value>,
}

impl FlatReader<'_> {
    // Every call handles a statically selected token kind. The checked
    // reader remains authoritative on all mismatches and diagnostics.
    #[inline]
    pub fn field<const KIND: u8, const LEN: usize, const KEEP: bool>(&mut self) -> Option<()> {
        let cursor = &mut self.cursor;
        let field = self.fields.get(self.index)?;
        if self.index > 0 { cursor.fixed_member_key::<LEN>(&field.key)?; }
        let item = match KIND {
            #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
            13 if !KEEP => {
                if cursor.peek() != Some(b'"') { return None; }
                self.bytes -= cursor.discard_text(self.bytes).ok()?;
                Value::Undefined
            }
            #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
            9..=11 if !KEEP => {
                cursor.skip_finite(KIND == 9).ok()?;
                Value::Undefined
            }
            13 => {
                let text = cursor.owned_text(self.bytes).ok()?;
                self.bytes -= text.len();
                self.charge += text.len();
                Value::String(text)
            }
            12 => match cursor.text.as_bytes().get(cursor.pos..)? {
                [b't', b'r', b'u', b'e', ..] => { cursor.pos += 4; Value::Bool(true) }
                [b'f', b'a', b'l', b's', b'e', ..] => { cursor.pos += 5; Value::Bool(false) }
                _ => return None,
            },
            11 => Value::Number(cursor.short_number()?),
            _ => Value::primitive(cursor.ordered_primitive::<KIND>()?),
        };
        if KEEP {
            self.charge += LEN;
            if let Some(scalar) = &mut self.scalar { *scalar = item; }
            else { self.slots.push(item); }
        }
        self.index += 1;
        cursor.space();
        Some(())
    }
}

impl FixedJsonSchema {
    pub const fn flat(mut self, indices: Option<&'static [u8]>, read: fn(&mut FlatReader<'_>) -> Option<()>) -> Self {
        self.read = Some(Reader::Flat(indices, read));
        self
    }

    pub(in crate::typed::decode) fn decode_ordered(
        &self, text: &str, root: &Node, registry: &mut Registry, other: usize,
    ) -> Option<Decoded<Value>> {
        match self.read.as_ref()? {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Reader::Packed(_) => {
                let packed = self.ordered_record(text, root)?;
                Some(registry.allocate_record(
                    crate::object_shapes::Properties::Packed(packed), None, other,
                ).map_err(Into::into))
            }
            Reader::Flat(indices, read) => {
                let Node::Object(obj) = root else { return None };
                let fields = obj.fields.as_ref();
                if fields.len() + 1 > MAX_VALUES { return None; }
                let mut cursor = Cursor { text, pos: 0 };
                cursor.space();
                if !cursor.eat(b'{') { return None; }
                cursor.space();
                cursor.flat_key(fields.first()?)?;
                let mut target = FlatReader {
                    cursor, fields, index: 0, bytes: MAX_DECODED, charge: 0,
                    scalar: indices.is_none().then_some(Value::Undefined),
                    slots: indices.map_or_else(Vec::new, |ids| registry.json_slots(ids.len())),
                };
                read(&mut target)?;
                if target.index != fields.len() || !target.cursor.eat(b'}') { return None; }
                target.cursor.space();
                if target.cursor.pos != text.len() { return None; }
                if let Some(scalar) = target.scalar { return Some(Ok(scalar)); }
                let ids = (*indices)?;
                let plan = obj.direct.as_ref()?;
                if ids.len() != target.slots.len() || ids.len() != usize::from(plan.shape_len) {
                    return None;
                }
                let keys = ids.iter().map(|&i| fields[usize::from(i)].key.as_ref());
                let shape = registry.schema_shape(&plan.shape, keys)?;
                Some(registry.new_json_slots(shape, target.slots, target.charge, other).map_err(Into::into))
            }
        }
    }
}

#[cfg(not(target_os = "espidf"))]
fn flat(schema: &Schema, obj: &Object) -> String {
    use std::fmt::Write;
    let fields = obj.fields.as_ref();
    if fields.is_empty() || fields.len() > MAX_DIRECT { return String::new(); }
    let single = schema.projected() && projection::no_object(&fields[0]);
    if !single && obj.direct.is_none() { return String::new(); }
    let mut body = String::new();
    let mut kept = Vec::new();
    for (index, field) in fields.iter().enumerate() {
        if field.optional() { return String::new(); }
        let kind = match field.action {
            Action::Bool => 12,
            Action::Text => 13,
            Action::Number => 11,
            Action::Primitive => {
                let Node::Primitive(kind) = schema.nodes[field.child as usize] else { return String::new() };
                kind
            }
            _ => return String::new(),
        };
        let keep = !schema.projected() || projection::retain(field);
        if keep { kept.push(index as u8); }
        writeln!(body, "        reader.field::<{kind}, {}, {keep}>()?;", field.key.len()).unwrap();
    }
    let order = if single { "None".into() } else { format!("Some(&{kept:?})") };
    format!(".flat({order}, |reader| {{\n{body}        Some(())\n    }})")
}

#[cfg(not(target_os = "espidf"))]
pub(super) fn generate(schema: &Schema) -> String {
    use std::fmt::Write;
    let Some(Node::Object(obj)) = schema.nodes.last() else { return String::new() };
    let Some(layout) = &obj.layout else { return flat(schema, obj) };
    let mut code = ".ordered(|reader| {\n".to_string();
    for (field, slot) in obj.fields.iter().zip(layout.fields()) {
        // A literal needs equality validation beyond the scalar range.
        if matches!(field.action, Action::Escaped | Action::IndexedEscaped)
            || matches!(schema.nodes[field.child as usize], Node::Literal(_))
        {
            return String::new();
        }
        writeln!(code, "        reader.field::<{}, {}>()?;", slot.kind, field.key.len()).unwrap();
    }
    code.push_str("        Some(())\n    })");
    code
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aot::FixedField;

    #[test]
    fn native_integer_reader_agrees_with_the_general_scanner() {
        fn check<const KIND: u8>(text: &str) {
            let mut narrow = Cursor { text, pos: 0 };
            let mut reference = Cursor { text, pos: 0 };
            let result = narrow.ordered_primitive::<KIND>().map(|v| (v.kind, v.bits));
            let expected = reference.primitive_number(KIND).map(|v| (v.kind, v.bits));
            assert_eq!((result, narrow.pos), (expected, reference.pos), "{KIND} {text}");
        }
        for text in ["", "-", "00", "-0", "0,", "-128", "-129", "255", "256", "65535", "65536",
            "32768", "-32768", "2147483647", "-2147483648", "-2147483649", "4294967295]",
            "4294967296", "9999999999999999999999", "1.0", "2e0", "-1E+0"] {
            check::<1>(text); check::<2>(text); check::<3>(text);
            check::<4>(text); check::<5>(text); check::<6>(text);
        }
        let mut c = Cursor { text: ", \"é\": 3", pos: 0 };
        c.fixed_member_key::<2>("é").unwrap();
        assert_eq!(c.peek(), Some(b'3'));
        let mut wrong = Cursor { text: ", \"é\": 3", pos: 0 };
        assert!(wrong.fixed_member_key::<2>("ï").is_none());
    }

    #[test]
    fn generated_ordered_words_exact_offsets_and_fallback() {
        use FixedJsonSchema as S;
        use FixedJsonNode as N;
        static WIRE: &[u8] = &[
            1,0,4,0, 4,7,4,9,1, 6,3,0,
            1,0,b'x',0,0,0, 1,0,b'y',1,0,0, 1,0,b'z',2,0,0,
        ];
        static FIELDS: &[FixedField] = &[
            FixedField::new("x", 7, 0), FixedField::new("y", 9, 8), FixedField::new("z", 12, 12),
        ];
        static LAYOUT: FixedLayout = FixedLayout::new(FIELDS);
        static NODES: &[N] = &[
            N::Primitive(7), N::Primitive(9), N::Bool,
            N::Object { fields: &[
                S::field("x",0,0,0,Action::Plain),
                S::field("y",1,0,0,Action::Plain),
                S::field("z",2,0,0,Action::Plain),
            ], direct: None, layout: Some(&LAYOUT) },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).ordered(|reader| {
            reader.field::<7, 1>()?;
            reader.field::<9, 1>()?;
            reader.field::<12, 1>()?;
            Some(())
        });
        let control = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        assert_eq!(control.storage, fast.storage);
        assert!(control.has_packed_layout());
        let code = S::registration(PLAN.wire, 100).unwrap();
        assert!(code.contains("reader.field::<7, 1>()?;"));
        assert!(!code.contains("FixedEncoder"));
        let roundtrip = S::registration_with_encoding(PLAN.wire, 100, true).unwrap();
        assert!(roundtrip.contains("FixedEncoder::new(FIELDS"));
        assert!(roundtrip.contains("writer.field::<7>()?;"));
        let input = r#"{"x":9007199254740993,"y":-0.0,"z":true}"#;
        let record = PLAN.ordered_record(input, fast.nodes.last().unwrap()).unwrap();
        assert_eq!(record.native_scalar_at(0, 7), Some(9007199254740993));
        assert_eq!(record.native_scalar_at(1, 9), Some(1 << 31));
        assert_eq!(record.native_scalar_at(2, 12), Some(1));
        for data in [input, r#"{"z":true,"y":3.25,"x":0}"#, r#"{"\u0078":0,"y":1,"z":false}"#,
            r#"{"x":18446744073709551616,"y":0,"z":false}"#,
            r#"{"x":1,"y":2,"z":true,"x":3}"#, r#"{"x":1,"y":1e999,"z":true}"#,
            r#"{"x":1,"y":2,"z":false}x"#, r#"{"x":1,"y":2}"#, r#"{"x":1.0}"#]
        {
            let parse = |schema: &Schema| {
                let mut registry = Registry::default();
                schema.decode(data, &mut registry, &mut crate::buffers::Registry::default(), &mut 0)
                    .map(|v| (registry.operation(128, &[&v], 0).unwrap(), registry.storage_bytes()))
                    .map_err(|e| (e.code, e.path, e.offset))
            };
            assert_eq!(parse(&control), parse(&fast), "{data}");
        }
    }
}
