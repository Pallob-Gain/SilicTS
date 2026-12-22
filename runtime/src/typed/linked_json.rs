// SilicTS fixed JSON schema plans. Project license not selected.
// Only the verified generator may supply these tables to the fixed loader.
// No input text, key validation, union planning or projection planning is
// repeated on the target. Mutable shape caches always belong to the owner.
use super::*;
use crate::aot::FixedLayout;

#[path = "ordered.rs"]
mod ordered;

#[derive(Debug)]
pub enum FixedJsonNode {
    Null,
    Bool,
    Number,
    Text,
    Any,
    Base64,
    Primitive(u8),
    BoolValue(bool),
    NumberBits(u64),
    TextValue(&'static str),
    Array(u16),
    Record(u16),
    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    RecordSubset(u16, &'static [&'static str]),
    Tuple(&'static [u16]),
    Union(&'static [u16], Option<u16>),
    Object {
        fields: &'static [Field],
        // bytes of keys, cached prefix, required count, alternate order
        direct: Option<(u16, u8, u8, bool)>,
        layout: Option<&'static FixedLayout>,
    },
}

#[derive(Debug)]
pub struct FixedJsonSchema {
    read: Option<ordered::Reader>,
    pub offset: usize,
    pub wire: &'static [u8],
    pub nodes: &'static [FixedJsonNode],
    // The checked reader charges original text even when flash owns it.
    pub(crate) storage: usize,
}

impl FixedJsonSchema {
    pub const fn new(
        image: &'static [u8], offset: usize, len: usize, text_bytes: usize,
        nodes: &'static [FixedJsonNode],
    ) -> Self {
        let wire = Self::span(image, offset, len);
        assert!(len >= 5 && len <= 65536 && !nodes.is_empty() && nodes.len() <= MAX_NODES);
        assert!(wire[0] == 1 || cfg!(any(not(target_os = "espidf"), feature = "json-projection")));
        assert!(u16::from_le_bytes([wire[2], wire[3]]) as usize == nodes.len());
        if !cfg!(any(not(target_os = "espidf"), feature = "json-base64")) {
            let mut i = 0;
            while i < nodes.len() {
                assert!(!matches!(nodes[i], FixedJsonNode::Base64));
                i += 1;
            }
        }
        // Compute the checked decoder's charge at target compile time. A
        // host usize cannot stand in for a device pointer. No bytes owned
        // by a cache or its alternate shape may disappear from the quota.
        let mut storage = size_of::<(Box<[u8]>, Box<[Node]>, usize)>()
            + len + text_bytes + nodes.len() * NODE_CHARGE;
        let mut i = 0;
        while i < nodes.len() {
            match nodes[i] {
                #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
                FixedJsonNode::RecordSubset(_, keys) => {
                    storage += keys.len() * size_of::<Cow<'static, str>>();
                }
                FixedJsonNode::Tuple(ids) | FixedJsonNode::Union(ids, _) => {
                    storage += ids.len() * size_of::<u16>();
                }
                FixedJsonNode::Object { fields, direct, layout } => {
                    storage += fields.len() * size_of::<(Box<str>, u16, bool, bool)>();
                    if let Some((_, _, _, alternate)) = direct {
                        storage += size_of::<Direct>();
                        if alternate { storage += size_of::<RefCell<Alternate>>(); }
                    }
                    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                    if let Some(layout) = layout {
                        storage += layout.layout.owned_storage_bytes() + 2 * size_of::<usize>();
                    }
                    #[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
                    assert!(layout.is_none());
                }
                _ => {}
            }
            i += 1;
        }
        Self {
            read: None,
            offset, wire, storage, nodes,
        }
    }

    pub const fn span(image: &'static [u8], at: usize, len: usize) -> &'static [u8] {
        image.split_at(at).1.split_at(len).0
    }

    pub const fn text(image: &'static [u8], at: usize, len: usize) -> &'static str {
        match std::str::from_utf8(Self::span(image, at, len)) {
            Ok(s) => s,
            Err(_) => panic!("invalid fixed schema UTF-8"),
        }
    }

    pub const fn field(key: &'static str, child: u8, ordinal: u8, flags: u8, action: Action) -> Field {
        Field { key: Cow::Borrowed(key), child, ordinal, flags, action }
    }

    pub(crate) fn instantiate(&'static self) -> Schema {
        use FixedJsonNode as P;
        let nodes: Box<[Node]> = self.nodes.iter().map(|node| match *node {
            P::Null => Node::Literal(Literal::Null),
            P::Bool => Node::Bool,
            P::Number => Node::Number,
            P::Text => Node::Text,
            P::Any => Node::Any,
            P::Base64 => Node::Base64,
            P::Primitive(kind) => Node::Primitive(kind),
            P::BoolValue(v) => Node::Literal(Literal::Bool(v)),
            P::NumberBits(bits) => Node::Literal(Literal::Number(f64::from_bits(bits))),
            P::TextValue(s) => Node::Literal(Literal::Text(Cow::Borrowed(s))),
            P::Array(id) => Node::Array(id),
            P::Record(id) => Node::Record(id),
            #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
            P::RecordSubset(id, keys) => Node::RecordSubset(id,
                keys.iter().map(|&name| Cow::Borrowed(name)).collect()),
            P::Tuple(ids) => Node::Tuple(ids.into()),
            P::Union(ids, key) => Node::Union(ids.into(), key),
            P::Object { fields, direct, layout } => {
                let direct = direct.map(|(key_bytes, shape_len, required_count, alternate)| {
                    let alternate = alternate.then(|| Box::new(RefCell::new(Alternate::default())));
                    Box::new(Direct { key_bytes, shape_len, required_count, alternate, ..Direct::default() })
                });
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                let layout = layout.map(|desc| crate::record_layout::LayoutRef::Fixed(&desc.layout));
                #[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
                let _ = layout;
                Node::Object(Object {
                    fields: Cow::Borrowed(fields),
                    direct,
                    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                    layout,
                })
            }
        }).collect();
        Schema {
            fixed: Some(self), flat: Schema::flat_base(self.wire, &nodes),
            bytes: Cow::Borrowed(self.wire), nodes, storage: self.storage,
        }
    }
}

// Only the host compiler sees schema internals. Emit numeric metadata
// and references into FIXED_IMAGE, including for arbitrary UTF-8 keys.
// The wire's text payloads occur in node and field order. Advancing past
// the first match always leaves the next payload available, even for
// duplicate names, empty strings and substrings of earlier metadata.
#[cfg(not(target_os = "espidf"))]
impl FixedJsonSchema {
    pub fn registration(wire: &[u8], start: usize) -> crate::Result<String> {
        Self::registration_with_encoding(wire, start, false)
    }

    pub fn registration_with_encoding(wire: &[u8], start: usize, encode: bool) -> crate::Result<String> {
        use std::fmt::Write;
        let schema = Schema::from_wire(Cow::Owned(wire.to_vec()))?;
        let mut at = 0;
        let mut text_bytes = 0;
        let mut name_bytes = 0;
        let mut text = |key: &str| -> crate::Result<String> {
            let len = key.len();
            if len != 0 {
                at += wire[at..].windows(len).position(|w| w == key.as_bytes()).ok_or(INVALID)?;
            }
            let offset = at + start;
            at += len;
            text_bytes += len;
            Ok(format!("S::text(FIXED_IMAGE, {offset}, {len})"))
        };
        let mut rows = String::new();
        for node in schema.nodes.iter() {
            let entry = match node {
                Node::Any => "Any".into(),
                Node::Bool => "Bool".into(),
                Node::Number => "Number".into(),
                Node::Text => "Text".into(),
                Node::Base64 => "Base64".into(),
                Node::Primitive(k) => format!("Primitive({k})"),
                Node::Literal(Literal::Null) => "Null".into(),
                Node::Literal(Literal::Bool(b)) => format!("BoolValue({b})"),
                Node::Literal(Literal::Number(n)) => format!("NumberBits({})", n.to_bits()),
                Node::Literal(Literal::Text(s)) => format!("TextValue({})", text(s)?),
                Node::Array(id) => format!("Array({id})"),
                Node::Record(id) => format!("Record({id})"),
                Node::RecordSubset(id, keys) => {
                    let mut names = String::new();
                    // Lookup names follow *all* node declarations, after
                    // the bitmap. Do not advance the declaration cursor.
                    for key in keys {
                        let len = key.len();
                        let at = if len == 0 { 0 } else {
                            wire.windows(len).rposition(|span| span == key.as_bytes()).ok_or(INVALID)?
                        };
                        name_bytes += len;
                        write!(names, "S::text(FIXED_IMAGE, {}, {len}),", at + start).unwrap();
                    }
                    format!("RecordSubset({id}, &[{names}])")
                }
                Node::Tuple(ids) => format!("Tuple(&{ids:?})"),
                Node::Union(ids, key) => format!("Union(&{ids:?}, {key:?})"),
                Node::Object(obj) => {
                    let mut fields = String::new();
                    let mut layout = String::new();
                    for (index, field) in obj.fields.iter().enumerate() {
                        let key = text(&field.key)?;
                        writeln!(fields, "            S::field({key}, {}, {}, {}, uvm_runtime::aot::FixedJsonAction::{:?}),",
                            field.child, field.ordinal, field.flags, field.action).unwrap();
                        if let Some(plan) = &obj.layout {
                            let f = &plan.fields()[index];
                            writeln!(layout, "            uvm_runtime::aot::FixedField::new({key}, {}, {}),", f.kind, f.offset).unwrap();
                        }
                    }
                    let direct = obj.direct.as_ref().map(|d|
                        (d.key_bytes, d.shape_len, d.required_count, d.alternate.is_some()));
                    let layout = if layout.is_empty() { "None".into() } else {
                        let init = obj.layout.as_ref().filter(|_| encode)
                            .and_then(|plan| {
                                let fields: Vec<_> = plan.fields().iter()
                                    .map(|f| (f.key.to_string(), f.kind)).collect();
                                crate::aot::FixedEncoder::registration(&fields, "FIELDS", 0)
                            }).unwrap_or_else(|| "uvm_runtime::aot::FixedLayout::new(FIELDS)".into());
                        format!("{{\n            static FIELDS: &[uvm_runtime::aot::FixedField] = &[\n{layout}            ];\n            static LAYOUT: uvm_runtime::aot::FixedLayout = {init};\n            Some(&LAYOUT)\n        }}")
                    };
                    format!("Object {{ fields: &[\n{fields}        ], direct: {direct:?}, layout: {layout} }}")
                }
            };
            writeln!(rows, "        N::{entry},").unwrap();
        }
        text_bytes += name_bytes;
        let reader = ordered::generate(&schema);
        // Keep the arrays in named statics. Passing a temporary array
        // containing a Cow directly to a const function can require Drop.
        Ok(format!("    {{\n    static NODES: &[N] = &[\n{rows}    ];\n    S::new(FIXED_IMAGE, {start}, {}, {text_bytes}, NODES){reader}\n    }},\n", wire.len()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoding_reaches_packed_records_inside_typed_arrays() {
        // Array<{ x: i32, y: i32 }> places the layout on a child node.
        let wire = [1, 0, 3, 0, 4, 6, 6, 2, 0,
            1, 0, b'x', 0, 0, 0, 1, 0, b'y', 0, 0, 0, 5, 1, 0];
        let code = FixedJsonSchema::registration_with_encoding(&wire, 100, true).unwrap();
        assert!(code.contains("writer.run::<6>(2)?;"));
        let decode_only = FixedJsonSchema::registration(&wire, 100).unwrap();
        assert!(!decode_only.contains("writer."));
    }

    #[test]
    fn generated_plans_share_field_names_but_not_mutable_caches() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[1,0,4,0, 2,3,1, 15,3,0, 1,0,b'x',0,0,2, 1,0,b'y',1,1,3, 1,0,b'z',2,2,5];
        static NODES: &[N] = &[
                N::Number, N::Text, N::Bool,
                N::Object { fields: &[
                    S::field("x",0,0,0,Action::Number),
                    S::field("y",1,1,0,Action::Text),
                    S::field("z",2,2,0,Action::Bool),
                ], direct: Some((3,3,3,false)), layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES);
        let checked = Schema::parse(PLAN.wire).unwrap();
        let left = PLAN.instantiate();
        let right = PLAN.instantiate();
        assert_eq!(left.storage, checked.storage);
        let (Node::Object(a),Node::Object(b)) = (&left.nodes[3], &right.nodes[3]) else { panic!() };
        assert_eq!(a.fields.as_ptr(), b.fields.as_ptr());
        assert!(!std::ptr::eq(a.direct.as_deref().unwrap(), b.direct.as_deref().unwrap()));
        for data in [r#"{"x":2,"y":"t","z":true}"#,r#"{"z":true,"y":"t","x":2}"#,r#"{"x":true}"#] {
            let parse = |schema: &Schema| {
                let mut registry = Registry::default();
                schema.decode(data, &mut registry, &mut crate::buffers::Registry::default(), &mut 0)
                    .map(|v| registry.operation(128, &[&v], 0).unwrap())
                    .map_err(|e| (e.code, e.path, e.offset))
            };
            assert_eq!(parse(&checked), parse(&left));
            assert_eq!(parse(&checked), parse(&right));
        }
        let code = S::registration(PLAN.wire, 100).unwrap();
        assert!(code.contains("S::text(FIXED_IMAGE, 112, 1)"));
        assert!(code.contains("direct: Some((3, 3, 3, false))"));
        assert!(S::registration(&PLAN.wire[..26], 100).is_err());
    }
}
