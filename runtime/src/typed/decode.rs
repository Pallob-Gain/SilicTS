// SilicTS typed JSON. Project license not yet selected.
// The host verifies schemas once. Decoding creates only the requested
// values, never a second JSON tree or an intermediate serialized representation.
use crate::{
    primitives::{self, Primitive},
    values::Registry,
    Value,
};
use std::borrow::Cow;
use std::cell::RefCell;
use std::mem::{size_of, size_of_val};

#[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
#[path = "projection.rs"]
mod projection;

#[path = "linked_json.rs"]
pub(crate) mod linked_json;

const MAX_INPUT: usize = 65536;
const MAX_DEPTH: usize = 16;
const MAX_VALUES: usize = 256;
const MAX_ITEMS: usize = 256;
const MAX_DECODED: usize = 16384;
const MAX_KEY: usize = 4096;
const MAX_NODES: usize = 256;
const MAX_DIRECT: usize = 64;
const INVALID: &str = "invalid typed JSON schema";

#[derive(Debug)]
pub(crate) struct Schema {
    fixed: Option<&'static linked_json::FixedJsonSchema>,
    bytes: Cow<'static, [u8]>,
    nodes: Box<[Node]>,
    storage: usize,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Action {
    Plain,
    Escaped,
    Indexed,
    IndexedEscaped,
    Number,
    Text,
    Primitive,
    Bool,
}

#[derive(Debug, Clone)]
pub struct Field {
    key: Cow<'static, str>,
    child: u8,
    ordinal: u8,
    flags: u8,
    action: Action,
}

impl Field {
    fn optional(&self) -> bool {
        self.flags & 0x80 != 0
    }

    fn lookahead(&self) -> usize {
        usize::from((self.flags >> 3) & 15)
    }

    // Only the compiler's flat plans may jump over optional fields or
    // specialize a run of required numbers. Bound the slice once at load.
    fn check_plan(fields: &[Self]) -> crate::Result<()> {
        for (i, field) in fields.iter().enumerate() {
            let n = field.lookahead();
            if n == 0 { continue; }
            let tail = fields.get(i + 1..=i + n).ok_or(INVALID)?;
            let valid = if field.optional() {
                !tail[n - 1].optional() && tail[..n - 1].iter().all(Self::optional)
            } else {
                field.action == Action::Number
                    && tail.iter().all(|next| !next.optional() && next.action == Action::Number)
            };
            if !valid { return Err(INVALID.into()); }
        }
        Ok(())
    }

    fn lookup(fields: &[Self], key: &str) -> Option<usize> {
        if fields.len() < 8 || matches!(fields[0].action, Action::Plain | Action::Escaped) {
            return fields.iter().position(|f| f.key == key);
        }
        let rank = fields
            .binary_search_by(|f| fields[f.ordinal as usize].key.as_ref().cmp(key))
            .ok()?;
        Some(fields[rank].ordinal as usize)
    }
}

// Remember at most one alternate key order. The shape cache itself uses
// weak references scoped to the registry. Never retain source bytes, values
// or object identities between inputs.
#[derive(Debug)]
struct Alternate {
    shape: crate::object_shapes::SchemaShape,
    indices: [u8; MAX_DIRECT],
    key_bytes: u16,
    len: u8,
    prefix: u8,
}

impl Default for Alternate {
    fn default() -> Self {
        Self { shape: Default::default(), indices: [0; MAX_DIRECT], key_bytes: 0, len: 0, prefix: 0 }
    }
}

#[derive(Debug, Default)]
struct Direct {
    shape: crate::object_shapes::SchemaShape,
    alternate: Option<Box<RefCell<Alternate>>>,
    // All counts fit within the existing word. The entire wire schema
    // is at most 65,536 bytes and a direct plan has at most 64 keys.
    key_bytes: u16,
    // Number of keys in the canonical cached shape.
    shape_len: u8,
    required_count: u8,
}

#[derive(Debug)]
struct Object<F = Cow<'static, [Field]>> {
    fields: F,
    direct: Option<Box<Direct>>,
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    layout: Option<crate::record_layout::LayoutRef>,
}

#[derive(Debug, PartialEq)]
enum Literal {
    Null,
    Bool(bool),
    Number(f64),
    Text(Cow<'static, str>),
}

// Preserve the original quota even when the field table lives in flash.
const NODE_CHARGE: usize = size_of::<Node<Box<[Field]>>>();

#[derive(Debug)]
enum Node<F = Cow<'static, [Field]>> {
    Any,
    Bool,
    Number,
    Text,
    Base64,
    Primitive(u8),
    Literal(Literal),
    Array(u16),
    Tuple(Box<[u16]>),
    Record(u16),
    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    RecordSubset(u16, Box<[Cow<'static, str>]>),
    Object(Object<F>),
    // Index in the first object branch's field table, when needed.
    Union(Box<[u16]>, Option<u16>),
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Null,
    Bool,
    Number,
    Text,
    Array,
    Object,
}

impl Node {
    fn record_child(&self) -> Option<u16> {
        match self {
            Self::Record(id) => Some(*id),
            #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
            Self::RecordSubset(id, _) => Some(*id),
            _ => None,
        }
    }

    fn kind(&self) -> Option<Kind> {
        Some(match self {
            Self::Literal(Literal::Null) => Kind::Null,
            Self::Bool | Self::Literal(Literal::Bool(_)) => Kind::Bool,
            Self::Number | Self::Primitive(_) | Self::Literal(Literal::Number(_)) => Kind::Number,
            Self::Text | Self::Base64 | Self::Literal(Literal::Text(_)) => Kind::Text,
            Self::Array(_) | Self::Tuple(_) => Kind::Array,
            Self::Record(_) | Self::Object(_) => Kind::Object,
            #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
            Self::RecordSubset(..) => Kind::Object,
            Self::Union(..) | Self::Any => return None,
        })
    }
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    fn packed_kind(&self) -> Option<u8> {
        match self {
            Self::Bool | Self::Literal(Literal::Bool(_)) => Some(12),
            Self::Number | Self::Literal(Literal::Number(_)) => Some(11),
            Self::Primitive(id) => Some(*id),
            _ => None,
        }
    }
}

struct Reader<'a> {
    data: &'a [u8],
    text: fn(&'a str) -> Cow<'static, str>,
    heights: Vec<u8>,
    height: u8,
    storage: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> crate::Result<&'a [u8]> {
        if n > self.data.len() {
            return Err(INVALID.into());
        }
        let (bytes, tail) = self.data.split_at(n);
        self.data = tail;
        Ok(bytes)
    }
    fn byte(&mut self) -> crate::Result<u8> {
        Ok(self.take(1)?[0])
    }
    fn word(&mut self) -> crate::Result<u16> {
        let bytes = self.take(2)?;
        Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
    }
    fn flag(&mut self) -> crate::Result<bool> {
        match self.byte()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(INVALID.into()),
        }
    }
    fn count(&mut self) -> crate::Result<usize> {
        let n = self.word()? as usize;
        if n > MAX_ITEMS {
            return Err(INVALID.into());
        }
        Ok(n)
    }
    fn string(&mut self, max: usize) -> crate::Result<Cow<'static, str>> {
        let len = self.word()? as usize;
        if len > max {
            return Err(INVALID.into());
        }
        self.storage += len;
        let value = std::str::from_utf8(self.take(len)?).map_err(|_| INVALID)?;
        Ok((self.text)(value))
    }
    fn child(&mut self) -> crate::Result<u16> {
        let id = self.word()?;
        self.checked_child(id)
    }
    fn checked_child(&mut self, id: u16) -> crate::Result<u16> {
        let height = self.heights.get(id as usize).ok_or(INVALID)?;
        self.height = self.height.max(1 + height);
        if self.height > 32 {
            return Err(INVALID.into());
        }
        Ok(id)
    }
    fn node(&mut self, nodes: &[Node], projected: bool) -> crate::Result<Node> {
        self.height = 1;
        let node = match self.byte()? {
            0 => Node::Literal(Literal::Null),
            1 => Node::Bool,
            2 => Node::Number,
            3 => Node::Text,
            4 => {
                let kind = self.byte()?;
                primitives::width(kind).ok_or(INVALID)?;
                Node::Primitive(kind)
            }
            5 => Node::Array(self.child()?),
            tag @ (6 | 15) => {
                let count = self.count()?;
                let mut fields: Vec<Field> = Vec::with_capacity(count);
                let mut leaves = 0;
                for _ in 0..count {
                    let key = self.string(MAX_KEY)?;
                    let plain = !key.bytes().any(|b| matches!(b, 0..=31 | b'"' | b'\\'));
                    let (child, ordinal, flags, action) = if tag == 6 {
                        if fields.iter().any(|f| f.key == key) {
                            return Err(INVALID.into());
                        }
                        let action = if plain { Action::Plain } else { Action::Escaped };
                        (self.child()? as u8, 0, u8::from(self.flag()?) << 7, action)
                    } else {
                        // A prior child always fits in eight bits. The second
                        // byte stores a compiler-selected field permutation.
                        let child = self.byte()?;
                        self.checked_child(child.into())?;
                        let ordinal = self.byte()?;
                        let encoded = self.byte()?;
                        let op = encoded & 7;
                        if encoded != op && op < 2 { return Err(INVALID.into()); }
                        let action = match (op, plain, &nodes[child as usize]) {
                            (0 | 1, true, _) => Action::Indexed,
                            (0 | 1, false, _) => Action::IndexedEscaped,
                            (2, true, Node::Number) => Action::Number,
                            (3, true, Node::Text) => Action::Text,
                            (4, true, Node::Primitive(_)) => Action::Primitive,
                            (5, true, Node::Bool) => Action::Bool,
                            _ => return Err(INVALID.into()),
                        };
                        leaves += usize::from(op >= 2);
                        (child, ordinal, if op == 1 { 0x80 } else { encoded & 0xf8 }, action)
                    };
                    fields.push(Field { key, child, ordinal, flags, action });
                }
                if tag == 15 {
                    let mut previous = None;
                    for field in &fields {
                        let key = fields.get(field.ordinal as usize).ok_or(INVALID)?.key.as_ref();
                        // Strict order of exactly count valid indices proves
                        // uniqueness of both the keys and the permutation.
                        if previous.is_some_and(|p| p >= key) {
                            return Err(INVALID.into());
                        }
                        previous = Some(key);
                    }
                }
                if leaves != 0
                    && (leaves != count || count > MAX_DIRECT
                        || !fields.iter().any(|f| f.optional() || f.action == Action::Text))
                {
                    return Err(INVALID.into());
                }
                if leaves != 0 {
                    Field::check_plan(&fields)?;
                }
                let required = fields.iter().take_while(|f| !f.optional()).count();
                let direct = if !projected && tag == 15 && (1..=MAX_DIRECT).contains(&count)
                    && (leaves != 0 || required >= 2 || required == count)
                    && fields.iter().any(|f| f.optional() || !matches!(nodes[f.child as usize],
                        Node::Bool | Node::Number | Node::Primitive(_)
                        | Node::Literal(Literal::Bool(_) | Literal::Number(_))))
                {
                    self.storage += size_of::<Direct>();
                    let key_bytes = fields.iter().map(|f| f.key.len()).sum::<usize>();
                    Some(Box::new(Direct {
                        key_bytes: u16::try_from(key_bytes).map_err(|_| INVALID)?,
                        shape_len: required as u8,
                        required_count: fields.iter().filter(|f| !f.optional()).count() as u8,
                        alternate: (leaves >= 8).then(|| {
                            self.storage += size_of::<RefCell<Alternate>>();
                            Box::new(RefCell::new(Alternate::default()))
                        }),
                        ..Direct::default()
                    }))
                } else {
                    None
                };
                // Charge the original owned key + metadata on both loaders.
                self.storage += fields.len() * size_of::<(Box<str>, u16, bool, bool)>();
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                let layout = {
                    use crate::record_layout::{Layout, MAX_FIELDS};
                    // Check eligibility first. Mixed schemas need no temporary
                    // copies of the keys preceding their first reference field.
                    if !projected && count > 0
                        && count <= MAX_FIELDS
                        && fields
                            .iter()
                            .all(|f| !f.optional() && nodes[f.child as usize].packed_kind().is_some())
                    {
                        let kinds = fields
                            .iter()
                            .map(|f| {
                                (
                                    f.key.to_string(),
                                    nodes[f.child as usize].packed_kind().unwrap(),
                                )
                            })
                            .collect();
                        let layout = Layout::new(kinds).ok();
                        if let Some(ref layout) = layout {
                            self.storage += layout.storage_bytes() + 2 * size_of::<usize>();
                        }
                        layout.map(crate::record_layout::LayoutRef::new)
                    } else {
                        None
                    }
                };
                Node::Object(Object {
                    fields: Cow::Owned(fields),
                    direct,
                    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                    layout,
                })
            }
            7 => Node::Record(self.child()?),
            8 => Node::Literal(Literal::Text(self.string(u16::MAX as usize)?)),
            tag @ (9 | 11) => {
                let count = self.count()?;
                let mut ids = Vec::with_capacity(count);
                for _ in 0..count {
                    ids.push(self.child()?);
                }
                self.storage += size_of_val(&ids[..]);
                if tag == 11 {
                    Node::Tuple(ids.into_boxed_slice())
                } else {
                    let discriminator = validate_union(nodes, &ids)?;
                    Node::Union(ids.into_boxed_slice(), discriminator)
                }
            }
            10 => Node::Any,
            12 => Node::Literal(Literal::Bool(self.flag()?)),
            13 => {
                let n = f64::from_le_bytes(self.take(8)?.try_into().map_err(|_| INVALID)?);
                if !n.is_finite() {
                    return Err(INVALID.into());
                }
                Node::Literal(Literal::Number(n))
            }
            14 if cfg!(any(not(target_os = "espidf"), feature = "json-base64")) => Node::Base64,
            _ => return Err(INVALID.into()),
        };
        self.heights.push(self.height);
        Ok(node)
    }
}

fn discriminator<'a>(nodes: &'a [Node], object: &Object, key: &str) -> Option<&'a Literal> {
    let field = object
        .fields
        .iter()
        .find(|f| !f.optional() && &*f.key == key)?;
    if let Node::Literal(lit) = &nodes[field.child as usize] {
        Some(lit)
    } else {
        None
    }
}

// Disallow speculative decoding. One JSON token, or a unique literal tag, must
// select the branch before any branch-specific values are constructed.
fn validate_union(nodes: &[Node], ids: &[u16]) -> crate::Result<Option<u16>> {
    if ids.len() < 2 {
        return Err(INVALID.into());
    }
    let mut objects = Vec::new();
    for (i, &id) in ids.iter().enumerate() {
        let node = &nodes[id as usize];
        let kind = node.kind().ok_or(INVALID)?;
        if let Node::Object(object) = node {
            objects.push(object);
        }
        for &earlier in &ids[..i] {
            let other = &nodes[earlier as usize];
            if id == earlier {
                return Err(INVALID.into());
            }
            if other.kind() != Some(kind) {
                continue;
            }
            match (node, other) {
                (Node::Literal(a), Node::Literal(b)) if a != b => {}
                (Node::Object(_), Node::Object(_)) => {}
                _ => return Err(INVALID.into()),
            }
        }
    }
    if objects.len() < 2 {
        return Ok(None);
    }
    let mut tags = Vec::with_capacity(objects.len());
    for (i, field) in objects[0].fields.iter().enumerate() {
        tags.clear();
        if objects.iter().all(|obj| {
            let Some(lit) = discriminator(nodes, obj, &field.key) else {
                return false;
            };
            if tags.contains(&lit) {
                return false;
            }
            tags.push(lit);
            true
        }) {
            return Ok(Some(i as u16));
        }
    }
    Err(INVALID.into())
}

impl Schema {
    #[cfg(feature = "threading")]
    pub(crate) fn fixed(&self) -> Option<&'static linked_json::FixedJsonSchema> {
        self.fixed
    }

    #[cfg(any(test, feature = "threading"))]
    pub(crate) fn parse(bytes: &[u8]) -> crate::Result<Self> {
        Self::from_wire(Cow::Owned(bytes.to_vec()))
    }

    // The executable identity and worker export both need the original wire.
    // Retain the checked reader's allocation, or map the immutable fixed image
    // directly. Borrow key and literal text only when its lifetime is static.
    pub(crate) fn from_wire(bytes: Cow<'static, [u8]>) -> crate::Result<Self> {
        let (nodes, storage) = match &bytes {
            Cow::Borrowed(data) => Self::read_nodes(data, Cow::Borrowed)?,
            Cow::Owned(data) => Self::read_nodes(data, |s| Cow::Owned(s.to_owned()))?,
        };
        Ok(Self {
            fixed: None,
            bytes,
            nodes,
            storage,
        })
    }

    fn read_nodes<'a>(
        bytes: &'a [u8],
        text: fn(&'a str) -> Cow<'static, str>,
    ) -> crate::Result<(Box<[Node]>, usize)> {
        let mut reader = Reader {
            data: bytes,
            text,
            heights: Vec::new(),
            height: 1,
            // Keep the old logical charge even when the bytes live in flash.
            storage: size_of::<(Box<[u8]>, Box<[Node]>, usize)>() + bytes.len(),
        };
        let version = reader.byte()?;
        if version != 1 && !(cfg!(any(not(target_os = "espidf"), feature = "json-projection"))
            && matches!(version, 2..=6)) {
            return Err(INVALID.into());
        }
        reader.flag()?;
        let n = reader.word()? as usize;
        if n == 0 || n > MAX_NODES {
            return Err(INVALID.into());
        }
        reader.heights.reserve_exact(n);
        let mut nodes = Vec::with_capacity(n);
        #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
        let bitmap = if version >= 4 { reader.take(n.div_ceil(8))? } else { &[] };
        for id in 0..n {
            let projected = version != 1 && id + 1 == n;
            #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
            let projected = projected || projection::marked(bitmap, id);
            let node = reader.node(&nodes, projected)?;
            nodes.push(node);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
        if version >= 4 {
            projection::nested(&mut reader, &mut nodes, version, bitmap)?;
        } else if version != 1 {
            projection::install(&mut reader, &mut nodes, version, true)?;
        }
        if !reader.data.is_empty() {
            return Err(INVALID.into());
        }
        let storage = reader.storage + NODE_CHARGE * nodes.len();
        Ok((nodes.into_boxed_slice(), storage))
    }

    pub(crate) fn bytes(&self) -> &[u8] {
        &self.bytes
    }
    pub(crate) fn storage_bytes(&self) -> usize {
        self.storage
    }

    // The loader verifies a flat scalar action list or a projection with
    // no retained or temporary container owners. Unknown keys are skipped
    // or rejected, duplicate names fail before insertion, and
    // unescaping UTF-8 can only shorten a string. The same bound covers
    // the slower out-of-order and escaped-key paths and incomplete objects.
    pub(crate) fn flat_growth(&self, input: usize) -> Option<usize> {
        let Node::Object(object) = self.nodes.last()? else { return None };
        #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
        if self.projected() {
            return projection::flat_growth(object, input);
        }
        let plan = object.direct.as_ref()?;
        if !matches!(object.fields.first()?.action,
            Action::Number | Action::Text | Action::Primitive | Action::Bool)
        { return None; }
        Some(crate::values::flat_json_charge(object.fields.len(), usize::from(plan.key_bytes) + input.min(MAX_DECODED)))
    }

    pub(crate) fn projected(&self) -> bool {
        self.bytes[0] != 1
    }

    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(crate) fn has_packed_layout(&self) -> bool {
        self.nodes.iter().any(|n| matches!(n, Node::Object(Object { layout: Some(_), .. })))
    }

    pub(crate) fn has_record(&self) -> bool {
        self.nodes.iter().any(|node| node.record_child().is_some())
    }

    pub(crate) fn has_base64(&self) -> bool {
        self.nodes.iter().any(|node| matches!(node, Node::Base64))
    }

    fn input_limit(&self) -> usize {
        if matches!(self.nodes.last(), Some(Node::Any)) {
            16384
        } else {
            MAX_INPUT
        }
    }

    pub(crate) fn utf8<'a>(&self, bytes: &'a [u8]) -> Decoded<&'a str> {
        let limit = self.input_limit();
        if bytes.len() > limit {
            return Err(error("limit", limit));
        }
        std::str::from_utf8(bytes).map_err(|e| error("syntax", e.valid_up_to()))
    }

    pub(crate) fn decode(
        &self,
        text: &str,
        registry: &mut Registry,
        _buffers: &mut crate::buffers::Registry,
        other: &mut usize,
    ) -> Decoded<Value> {
        // A dynamic root backs the SDK's existing bounded tryParse API.
        let root = &self.nodes[self.nodes.len() - 1];
        let dynamic = matches!(root, Node::Any);
        let input_limit = self.input_limit();
        if text.len() > input_limit {
            return Err(error("limit", input_limit));
        }
        // A generated reader validates the full input before its only
        // publication. The one allocation checks the entire charge. Avoid
        // setting up a recursive storage scope for that single operation.
        if let Some(result) = self.fixed.and_then(|plan| {
            plan.decode_ordered(text, root, registry, *other)
        }) {
            return result;
        }
        // No callbacks or asynchronous work can run while the builder owns
        // this scope. Its accounting snapshot is discarded even on data errors.
        let mut decode = |registry: &mut Registry| {
            let mut decoder = Decoder {
                cursor: Cursor { text, pos: 0 },
                dynamic,
                schema: self,
                registry,
                #[cfg(any(not(target_os = "espidf"), feature = "json-base64"))]
                buffers: _buffers,
                other: *other,
                values: MAX_VALUES,
                bytes: MAX_DECODED,
            };
            let result = decoder.value(root, 0).and_then(|value| {
                decoder.cursor.space();
                if decoder.cursor.pos == text.len() {
                    Ok(value)
                } else {
                    Err(error("syntax", decoder.cursor.pos))
                }
            });
            // Failed parses drop the entire tree, including any adopted
            // buffers. Only publish backing charges with a completed value.
            if result.is_ok() {
                *other = decoder.other;
            }
            result
        };
        // Closed projections never mutate the registry, even on malformed
        // input. In particular there is no live-owner scan for an unused
        // numeric array or an object on the way to a single scalar.
        #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
        if self.projected() && projection::scalar_only(root) {
            return decode(registry);
        }
        registry.with_storage_scope(|registry| Ok(decode(registry)))?
    }
}

type Decoded<T> = Result<T, DecodeError>;

#[derive(Debug)]
pub(crate) struct DecodeError {
    pub code: &'static str,
    pub path: String,
    pub offset: usize,
    pub fatal: Option<String>,
}

fn error(code: &'static str, offset: usize) -> DecodeError {
    DecodeError {
        code,
        offset,
        path: "$".into(),
        fatal: None,
    }
}

impl From<String> for DecodeError {
    fn from(message: String) -> Self {
        Self {
            fatal: Some(message),
            ..error("limit", 0)
        }
    }
}

impl DecodeError {
    // Build the path only on failure, while unwinding the verified nesting.
    // Limit rejected input's diagnostic storage before copying attacker-
    // supplied keys. Byte offsets remain exact even for truncated paths.
    fn prepend(&mut self, segment: &str) {
        const PATH_BYTES: usize = 128;
        fn prefix(text: &str, max: usize) -> usize {
            let mut n = text.len().min(max);
            while !text.is_char_boundary(n) {
                n -= 1;
            }
            n
        }
        let n = prefix(segment, PATH_BYTES);
        self.path.insert_str(1, &segment[..n]);
        if n < segment.len() || self.path.len() > PATH_BYTES {
            self.path.truncate(prefix(&self.path, PATH_BYTES - 3));
            self.path.push_str("...");
        }
    }
    fn field(mut self, key: &str) -> Self {
        self.prepend(key);
        self.prepend(".");
        self
    }
    fn index(mut self, index: usize) -> Self {
        self.prepend(&format!("[{index}]"));
        self
    }
}

enum Token<'a> {
    Null,
    Bool(bool),
    Number(&'a str),
    ComparedNumber(f64),
    Text(Cow<'a, str>),
    Array,
    Object,
}

impl Token<'_> {
    fn kind(&self) -> Kind {
        match self {
            Self::Null => Kind::Null,
            Self::Bool(_) => Kind::Bool,
            Self::Number(_) | Self::ComparedNumber(_) => Kind::Number,
            Self::Text(_) => Kind::Text,
            Self::Array => Kind::Array,
            Self::Object => Kind::Object,
        }
    }
    fn matches(&mut self, literal: &Literal) -> bool {
        // Only literal comparisons use binary64. Fixed-width integer schemas
        // retain the exact decimal spelling, even above 2^53. Cache a numeric
        // tag once for all candidate branches and the final scalar sink.
        if let (Self::Number(text), Literal::Number(_)) = (&*self, literal) {
            let Ok(number) = text.parse::<f64>() else {
                return false;
            };
            *self = Self::ComparedNumber(number);
        }
        match (&*self, literal) {
            (Self::Null, Literal::Null) => true,
            (Self::Bool(a), Literal::Bool(b)) => a == b,
            (Self::Text(a), Literal::Text(b)) => a.as_ref() == &**b,
            (Self::ComparedNumber(a), Literal::Number(b)) => a == b,
            _ => false,
        }
    }
}

// In a replay the validated permutation proves distinctness. Build a
// presence mask only if a key diverges from that permutation.
struct KeyOrder {
    indices: [u8; MAX_DIRECT],
    seen: u64,
    replay: u8,
}

#[derive(Clone, Copy)]
struct Cursor<'a> {
    text: &'a str,
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.pos).copied()
    }
    fn eat(&mut self, byte: u8) -> bool {
        if self.peek() == Some(byte) {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn need(&mut self, byte: u8) -> Decoded<()> {
        if self.eat(byte) {
            Ok(())
        } else {
            Err(error("syntax", self.pos))
        }
    }
    #[inline]
    fn space(&mut self) {
        self.pos = crate::text::json_scan::space(self.text.as_bytes(), self.pos);
    }
    fn hex(&mut self) -> Decoded<u32> {
        // An escaped surrogate pair uses eight digits. A small shared
        // table keeps all other bytes invalid, including signs and UTF-8.
        const HEX: [u8; 256] = {
            let mut digits = [u8::MAX; 256];
            let mut n = 0;
            while n < 16 {
                if n < 10 {
                    digits[(b'0' + n) as usize] = n;
                } else {
                    digits[(b'A' + n - 10) as usize] = n;
                    digits[(b'a' + n - 10) as usize] = n;
                }
                n += 1;
            }
            digits
        };
        if let Some(digits) = self.text.as_bytes()[self.pos..].first_chunk::<4>() {
            let [a, b, c, d] = digits.map(|digit| u32::from(HEX[usize::from(digit)]));
            if (a | b | c | d) < 16 {
                self.pos += 4;
                return Ok((a << 12) | (b << 8) | (c << 4) | d);
            }
        }
        // Report the first invalid byte precisely, even for truncated input.
        let mut n = 0;
        for _ in 0..4 {
            let digit = HEX[usize::from(self.peek().ok_or_else(|| error("syntax", self.pos))?)];
            if digit == u8::MAX {
                return Err(error("syntax", self.pos));
            }
            n = (n << 4) | u32::from(digit);
            self.pos += 1;
        }
        Ok(n)
    }
    fn escape(&mut self) -> Decoded<char> {
        let at = self.pos;
        let byte = self.peek().ok_or_else(|| error("syntax", at))?;
        self.pos += 1;
        Ok(match byte {
            b'"' | b'/' | b'\\' => byte as char,
            b'b' => '\x08',
            b'f' => '\x0c',
            b'n' => '\n',
            b'r' => '\r',
            b't' => '\t',
            b'u' => {
                let mut code = self.hex()?;
                if (0xd800..=0xdbff).contains(&code) {
                    if !self.eat(b'\\') || !self.eat(b'u') {
                        return Err(error("syntax", at - 1));
                    }
                    let low = self.hex()?;
                    if !(0xdc00..=0xdfff).contains(&low) {
                        return Err(error("syntax", at - 1));
                    }
                    code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                }
                char::from_u32(code).ok_or_else(|| error("syntax", at - 1))?
            }
            _ => return Err(error("syntax", at)),
        })
    }

    // A schema-order hit consumes both quotes and the key in one comparison.
    // Mismatches leave the cursor untouched for escape handling and diagnostics.
    fn ordered_key(&mut self, field: &Field) -> Option<()> {
        let start = self.pos + 1;
        let end = start + field.key.len();
        let bytes = self.text.as_bytes();
        if matches!(field.action, Action::Escaped | Action::IndexedEscaped)
            || bytes.get(self.pos) != Some(&b'"')
            || bytes.get(end) != Some(&b'"')
            || &bytes[start..end] != field.key.as_bytes()
        {
            return None;
        }
        self.pos = end + 1;
        // The validated schema already owns this key. Avoid slicing UTF-8
        // and checking its boundaries again for every field of every input.
        Some(())
    }

    // Verified flat actions only admit keys with no required escapes.
    // The common compact spelling checks both quotes and the colon with
    // one bounds check. Preserve the whitespace-tolerant ordered path.
    #[inline]
    fn flat_key(&mut self, field: &Field) -> Option<()> {
        let end = self.pos + field.key.len() + 3;
        if let Some([b'"', name @ .., b'"', b':']) = self.text.as_bytes().get(self.pos..end) {
            if name != field.key.as_bytes() {
                return None;
            }
            self.pos = end;
        } else {
            self.ordered_key(field)?;
            self.space();
            if !self.eat(b':') {
                return None;
            }
        }
        self.space();
        Some(())
    }

    // A bounded permutation preserves insertion order without intermediate
    // objects or a second scan. Only mismatches pay for lookup and seen bits.
    #[inline(never)]
    fn reordered_key<'s>(
        &mut self, fields: &'s [Field], i: usize, plan: &Direct, order: &mut Option<KeyOrder>,
    ) -> Option<&'s Field> {
        debug_assert!(i < fields.len() && fields.len() <= MAX_DIRECT);
        let start = self.pos;
        let first = order.is_none();
        if first {
            if let Some(alternate) = &plan.alternate {
                let saved = alternate.borrow();
                if i == usize::from(saved.prefix) && i < usize::from(saved.len) {
                    let field = &fields[usize::from(saved.indices[i])];
                    if self.flat_key(field).is_some() {
                        *order = Some(KeyOrder { indices: saved.indices, seen: 0, replay: saved.len });
                        return Some(field);
                    }
                    self.pos = start;
                }
            }
        }
        let order = order.get_or_insert_with(|| {
            let mut indices = [0; MAX_DIRECT];
            for (j, index) in indices[..i].iter_mut().enumerate() {
                *index = j as u8;
            }
            KeyOrder { indices, seen: (1u64 << i) - 1, replay: 0 }
        });
        if order.replay != 0 {
            for &index in &order.indices[..i] {
                order.seen |= 1u64 << index;
            }
            order.replay = 0;
        }
        // Resume sequentially after omissions. A skip hint points only to
        // the next required field and never substitutes for a key match.
        let next = if i == 0 { 0 } else { usize::from(order.indices[i - 1]) + 1 };
        let mut matched = None;
        if let Some(field) = fields.get(next) {
            if !first && self.flat_key(field).is_some() {
                matched = Some(next);
            } else if field.optional() && field.lookahead() != 0 {
                self.pos = start;
                let required = next + field.lookahead();
                if self.flat_key(&fields[required]).is_some() {
                    matched = Some(required);
                }
            }
        }
        let position = if let Some(index) = matched {
            index
        } else {
            self.pos = start;
            let key = self.quoted(Some(MAX_KEY)).ok()?;
            let position = Field::lookup(fields, &key)?;
            self.space();
            if !self.eat(b':') { return None; }
            self.space();
            position
        };
        let bit = 1u64 << position;
        if order.seen & bit != 0 { return None; }
        order.seen |= bit;
        order.indices[i] = position as u8;
        Some(&fields[position])
    }

    #[inline]
    fn flat_number(&mut self) -> Option<Value> {
        let at = self.pos;
        if let Some(n) = self.short_number() {
            Some(Value::Number(n))
        } else {
            numeric(self.number().ok()?, &Node::Number, at).ok()
        }
    }

    fn owned_text(&mut self, limit: usize) -> Decoded<crate::Str> {
        if let Some(text) = crate::Str::json_string(self.text, &mut self.pos, limit) {
            return Ok(text);
        }
        self.slow_text(limit)
    }

    fn field_text(&mut self, limit: usize, registry: &Registry, index: usize) -> Decoded<crate::Str> {
        if let Some(text) = registry.json_field_text(index, self.text, &mut self.pos, limit) {
            return Ok(text);
        }
        self.slow_text(limit)
    }

    fn slow_text(&mut self, limit: usize) -> Decoded<crate::Str> {
        if let Some(text) = crate::Str::json_escaped_ascii(self.text, &mut self.pos, limit) {
            return Ok(text);
        }
        if let Some(text) = self.escaped_text(limit) {
            return Ok(text);
        }
        Ok(self.quoted(Some(limit))?.as_ref().into())
    }

    // The simple ASCII path handles the common escaped telemetry case.
    // An escaped Unicode value otherwise grows a temporary String and
    // copies and hashes it again. Predict the required UTF-8 bytes,
    // then validate and decode directly into a fresh immutable value.
    #[inline(never)]
    fn escaped_text(&mut self, limit: usize) -> Option<crate::Str> {
        if self.peek() != Some(b'"') {
            return None;
        }
        // The first pass only predicts the allocation size. For a valid
        // \uXXXX, 0000–007F need one byte, 0080–07FF need two and all
        // other BMP scalars need three. Two UTF-16 surrogates contribute
        // two bytes each. No width prediction can make an escape valid.
        // The emitting pass still requires escape() to accept every group,
        // exact byte consumption and an exact output length.
        let mut pos = self.pos + 1;
        let mut len = 0;
        let input = self.text.as_bytes();
        loop {
            match input.get(pos..)? {
                [b'"', ..] => break,
                [b'\\', b'u', first, second, third, _, ..] => {
                    len += match first | 0x20 {
                        b'0' if *second == b'0' && *third < b'8' => 1,
                        b'0' if *second < b'8' => 2,
                        b'd' if *second >= b'8' => 2,
                        _ => 3,
                    };
                    pos += 6;
                }
                [b'\\', _, ..] => {
                    pos += 2;
                    len += 1;
                }
                [32..=255, ..] => {
                    pos += 1;
                    len += 1;
                }
                _ => return None,
            }
            if len > limit {
                return None;
            }
        }
        let mut read = *self;
        read.pos += 1;
        let mut complete = false;
        let chars = std::iter::from_fn(|| {
            if read.pos >= pos {
                complete = read.pos == pos;
                return None;
            }
            if read.eat(b'\\') {
                return read.escape().ok();
            }
            let ch = read.text[read.pos..].chars().next()?;
            read.pos += ch.len_utf8();
            Some(ch)
        });
        let text = crate::Str::json_decoded(len, chars)?;
        if !complete {
            return None;
        }
        self.pos = pos + 1;
        Some(text)
    }

    // No copy for plain keys and literals. None validates and discards a string,
    // including its escapes, without ever materializing its decoded bytes.
    fn quoted(&mut self, max: Option<usize>) -> Decoded<Cow<'a, str>> {
        let at = self.pos;
        self.need(b'"')?;
        let mut start = self.pos;
        let mut out: Option<String> = None;
        loop {
            self.pos = crate::text::json_scan::string_end(self.text.as_bytes(), self.pos);
            match self.peek() {
                Some(c @ (b'"' | b'\\')) => {
                    // These delimiters cannot occur inside a UTF-8 code point.
                    let chunk = &self.text[start..self.pos];
                    self.pos += 1;
                    if let Some(limit) = max {
                        if out.as_ref().map_or(0, String::len) + chunk.len() > limit {
                            return Err(error("limit", at));
                        }
                        if c == b'"' && out.is_none() {
                            return Ok(Cow::Borrowed(chunk));
                        }
                        out.get_or_insert_with(String::new).push_str(chunk);
                    }
                    if c == b'"' {
                        return Ok(match out {
                            Some(s) => Cow::Owned(s),
                            None => Cow::Borrowed(""),
                        });
                    }
                    let escaped = self.escape()?;
                    if let (Some(s), Some(limit)) = (&mut out, max) {
                        if s.len() + escaped.len_utf8() > limit {
                            return Err(error("limit", at));
                        }
                        s.push(escaped);
                    }
                    start = self.pos;
                }
                Some(0..=31) | None => return Err(error("syntax", self.pos)),
                _ => self.pos += 1,
            }
        }
    }

    // Standard padded Base64. Consume JSON escapes directly (notably \/).
    // No decoded string is created. For plain input the closing quote gives
    // the exact backing size before decoding the first quartet.
    #[cfg(any(not(target_os = "espidf"), feature = "json-base64"))]
    fn base64<const KEEP: bool>(&mut self, limit: usize) -> Decoded<(Vec<u8>, usize)> {
        self.need(b'"')?;
        let remaining = &self.text[self.pos..];
        let end = remaining
            .find('"')
            .ok_or_else(|| error("syntax", self.text.len()))?;
        let mut output = Vec::new();
        let mut discarded = 0;
        if KEEP {
            let raw = &remaining.as_bytes()[..end];
            let padding = usize::from(raw.ends_with(b"=")) + usize::from(raw.ends_with(b"=="));
            let capacity = (end / 4 * 3).saturating_sub(padding);
            output
                .try_reserve_exact(capacity.min(limit))
                .map_err(|_| DecodeError::from(String::from("buffer allocation failed")))?;
        }
        while !self.eat(b'"') {
            let mut data = [0u8; 4];
            let mut pad = 0;
            for i in 0..4 {
                let at = self.pos;
                let byte = self.peek().ok_or_else(|| error("syntax", at))?;
                if byte < 32 {
                    return Err(error("syntax", at));
                }
                self.pos += 1;
                let ch = if byte == b'\\' {
                    self.escape()?
                } else {
                    byte as char
                };
                if ch == '=' && i >= 2 {
                    // Unused bits in the last non-padding sextet must be zero.
                    if (i == 2 && data[1] & 15 != 0) || (i == 3 && pad == 0 && data[2] & 3 != 0) {
                        return Err(error("range", at));
                    }
                    pad += 1;
                    continue;
                }
                if pad != 0 {
                    return Err(error("range", at));
                }
                data[i] = match ch {
                    'A'..='Z' => ch as u8 - b'A',
                    'a'..='z' => ch as u8 - b'a' + 26,
                    '0'..='9' => ch as u8 - b'0' + 52,
                    '+' => 62,
                    '/' => 63,
                    _ => return Err(error("range", at)),
                };
            }
            if pad != 0 && self.peek() != Some(b'"') {
                return Err(error("range", self.pos));
            }
            let n = 3 - pad;
            let len = if KEEP { output.len() } else { discarded };
            if len + n > limit {
                return Err(error("limit", self.pos));
            }
            if !KEEP {
                discarded += n;
                continue;
            }
            let [a, b, c, d] = data;
            let decoded = [(a << 2) | (b >> 4), (b << 4) | (c >> 2), (c << 6) | d];
            // Padded malformed input can make the initial estimate short.
            if output.len() + n > output.capacity() {
                output
                    .try_reserve_exact(n)
                    .map_err(|_| DecodeError::from(String::from("buffer allocation failed")))?;
            }
            output.extend_from_slice(&decoded[..n]);
        }
        // Escapes can overestimate the decoded length. Do not retain that
        // surplus after the buffer registry charges its actual byte count.
        if KEEP {
            output.shrink_to_fit();
            Ok((output, 0))
        } else {
            Ok((output, discarded))
        }
    }

    #[inline]
    fn digits(&mut self) -> bool {
        let start = self.pos;
        for _ in 0..3 {
            if !matches!(self.peek(), Some(b'0'..=b'9')) { return start != self.pos; }
            self.pos += 1;
        }
        self.pos = crate::text::json_scan::digit_end(self.text.as_bytes(), self.pos);
        true
    }
    fn number(&mut self) -> Decoded<&'a str> {
        let start = self.pos;
        self.scan_number()?;
        Ok(&self.text[start..self.pos])
    }

    // Keep the scanner shared between retained values and projected runs.
    // On failure pos names the first invalid byte, including a leading zero.
    #[inline]
    fn mantissa(&mut self) -> bool {
        self.eat(b'-');
        if self.eat(b'0') {
            if matches!(self.peek(), Some(b'0'..=b'9')) { return false; }
        } else if !self.digits() { return false; }
        !self.eat(b'.') || self.digits()
    }

    #[inline]
    fn scan_number(&mut self) -> Decoded<bool> {
        if !self.mantissa() { return Err(error("syntax", self.pos)); }
        let exponent = self.eat(b'e') || self.eat(b'E');
        if exponent {
            if !self.eat(b'-') {
                self.eat(b'+');
            }
            if !self.digits() { return Err(error("syntax", self.pos)); }
        }
        Ok(exponent)
    }
    #[inline]
    fn first_group(&self) -> Option<(u32, usize, bool)> {
        let bytes = self.text.as_bytes();
        let negative = bytes.get(self.pos) == Some(&b'-');
        let start = self.pos + usize::from(negative);
        let (n, end) = crate::text::json_scan::digit_group(bytes, start);
        if end == start || (end - start > 1 && bytes[start] == b'0') {
            return None;
        }
        Some((n, end, negative))
    }

    // pos points to e/E. Leave malformed or very long exponents for the
    // grammar scanner so it can report its exact error offset.
    fn small_exponent(&mut self) -> Option<i32> {
        self.pos += 1;
        let negative = self.eat(b'-');
        if !negative { self.eat(b'+'); }
        let start = self.pos;
        let mut n = 0i32;
        while let Some(digit @ b'0'..=b'9') = self.peek() {
            if self.pos - start >= 3 { return None; }
            n = n * 10 + i32::from(digit - b'0');
            self.pos += 1;
        }
        (self.pos != start).then_some(if negative { -n } else { n })
    }

    // Keep the cursor unchanged until the entire shortcut succeeds. Apply
    // powers of ten in integer space before the only rounding operation.
    #[inline]
    fn short_decimal(&self) -> Option<(u32, u32, usize, bool)> {
        let bytes = self.text.as_bytes();
        let (mut magnitude, mut end, negative) = self.first_group()?;
        let mut places = 0;
        if bytes.get(end) == Some(&b'.') {
            end += 1;
            let start = self.pos + usize::from(negative);
            while let Some(&digit @ b'0'..=b'9') = bytes.get(end) {
                if end - start >= 10 {
                    return None;
                }
                magnitude = magnitude * 10 + u32::from(digit - b'0');
                end += 1;
                places += 1;
            }
            if places == 0 {
                return None;
            }
        }
        match bytes.get(end) {
            Some(b'e' | b'E') => {
                let mut scan = Self { text: self.text, pos: end };
                let scale = places as i32 - scan.small_exponent()?;
                if scale < 0 {
                    magnitude = magnitude.checked_mul(*crate::text::json_scan::POW10.get((-scale) as usize)?)?;
                    places = 0;
                } else if scale <= 9 {
                    places = scale as u32;
                } else {
                    return None;
                }
                end = scan.pos;
            }
            Some(b'0'..=b'9') => return None,
            _ => {}
        }
        Some((magnitude, places, end, negative))
    }

    fn short_number(&mut self) -> Option<f64> {
        let (mut n, places, end, negative) = self.short_decimal()?;
        self.pos = end;
        if places != 0 {
            // n / 10^p is dyadic exactly when 5^p divides n. For these
            // inputs an exponent adjustment replaces software double division.
            let odd = [1, 5, 25, 125, 625, 3125, 15625, 78125, 390625, 1953125][places as usize];
            let q = n / odd;
            if q * odd != n {
                // Both operands are exact. Divide once for correct rounding.
                let value = f64::from(n) / f64::from(odd << places);
                return Some(if negative { -value } else { value });
            }
            n = q;
        }
        Some(crate::text::json_scan::small_double(n, places, negative))
    }

    // An integer token has at most two complete groups plus two digits.
    // Overflow, fractions and malformed input return to number() so syntax
    // errors still precede range errors and retain their original offsets.
    fn primitive_number(&mut self, kind: u8) -> Option<Primitive> {
        if kind == 10 {
            return Some(Primitive { kind, bits: self.short_number()?.to_bits() });
        }
        if kind == 9 {
            let (n, places, end, negative) = self.short_decimal()?;
            // Dividing a rounded significand can double-round the result.
            // All admitted divisors fit exactly in binary32.
            if places != 0 && n > 1 << 24 {
                return None;
            }
            let mut value = n as f32;
            if places != 0 {
                value /= crate::text::json_scan::POW10[places as usize] as f32;
            }
            self.pos = end;
            let bits = (if negative { -value } else { value }).to_bits();
            return Some(Primitive { kind, bits: u64::from(bits) });
        }
        let (first, mut end, negative) = self.first_group()?;
        let bytes = self.text.as_bytes();
        let mut n = u64::from(first);
        if matches!(bytes.get(end), Some(b'0'..=b'9')) {
            let (second, next) = crate::text::json_scan::digit_group(bytes, end);
            n = n * u64::from(crate::text::json_scan::POW10[next - end]) + u64::from(second);
            end = next;
            if let Some(&digit @ b'0'..=b'9') = bytes.get(end) {
                // Even nineteen nines fit in u64.
                n = n * 10 + u64::from(digit - b'0');
                end += 1;
                if let Some(&digit @ b'0'..=b'9') = bytes.get(end) {
                    n = n.checked_mul(10)?.checked_add(u64::from(digit - b'0'))?;
                    end += 1;
                }
            }
        }
        if matches!(bytes.get(end), Some(b'0'..=b'9' | b'.' | b'e' | b'E')) {
            return None;
        }
        let mask = u64::MAX >> (64 - primitives::width(kind)?);
        let bits = if kind & 1 == 1 {
            if negative || n > mask {
                return None;
            }
            n
        } else {
            if n > (mask >> 1) + u64::from(negative) {
                return None;
            }
            if negative { n.wrapping_neg() & mask } else { n }
        };
        self.pos = end;
        Some(Primitive { kind, bits })
    }

    fn token(&mut self, limit: Option<usize>) -> Decoded<Token<'a>> {
        match self.peek() {
            Some(b'"') => Ok(Token::Text(self.quoted(limit)?)),
            Some(b'-' | b'0'..=b'9') => Ok(Token::Number(self.number()?)),
            Some(b'{') => {
                self.pos += 1;
                Ok(Token::Object)
            }
            Some(b'[') => {
                self.pos += 1;
                Ok(Token::Array)
            }
            Some(c @ (b'n' | b'f' | b't')) => {
                let (word, token) = match c {
                    b'n' => ("null", Token::Null),
                    b'f' => ("false", Token::Bool(false)),
                    _ => ("true", Token::Bool(true)),
                };
                for byte in word.bytes() {
                    self.need(byte)?;
                }
                Ok(token)
            }
            _ => Err(error("syntax", self.pos)),
        }
    }

    // Bit stack for discarded subtrees. Unknown arrays/objects do not consume
    // decoded-value slots but must obey the same nesting and syntax rules.
    fn skip(&mut self, depth: usize) -> Decoded<()> {
        let mut stack = 1u32;
        let mut level = depth;
        'next: loop {
            self.space();
            let token = self.token(None)?;
            if matches!(token, Token::Array | Token::Object) {
                if level >= MAX_DEPTH {
                    return Err(error("limit", self.pos - 1));
                }
                let object = matches!(token, Token::Object);
                self.space();
                if !self.eat(if object { b'}' } else { b']' }) {
                    stack = (stack << 1) | u32::from(object);
                    level += 1;
                    if object {
                        self.quoted(None)?;
                        self.space();
                        self.need(b':')?;
                    }
                    continue;
                }
            }
            while stack != 1 {
                self.space();
                let object = stack & 1 != 0;
                if self.eat(if object { b'}' } else { b']' }) {
                    stack >>= 1;
                    level -= 1;
                } else {
                    self.need(b',')?;
                    if object {
                        self.space();
                        self.quoted(None)?;
                        self.space();
                        self.need(b':')?;
                    }
                    continue 'next;
                }
            }
            return Ok(());
        }
    }
}

fn numeric(text: &str, node: &Node, at: usize) -> Decoded<Value> {
    let range = || error("range", at);
    let Node::Primitive(kind) = node else {
        let n = text.parse::<f64>().map_err(|_| range())?;
        return if n.is_finite() || matches!(node, Node::Any) {
            Ok(Value::Number(n))
        } else {
            Err(range())
        };
    };
    let bits = match *kind {
        9 => {
            let n = text.parse::<f32>().map_err(|_| range())?;
            if !n.is_finite() {
                return Err(range());
            }
            u64::from(n.to_bits())
        }
        10 => {
            let n = text.parse::<f64>().map_err(|_| range())?;
            if !n.is_finite() {
                return Err(range());
            }
            n.to_bits()
        }
        _ => {
            // Decode the digits exactly, including integers above 2^53. Fixed
            // integers require integer tokens, and never wrap on external input.
            let width = primitives::width(*kind).ok_or_else(range)?;
            let mask = u64::MAX >> (64 - width);
            if kind & 1 == 1 {
                let n = text.parse::<u64>().map_err(|_| range())?;
                if n > mask {
                    return Err(range());
                }
                n
            } else {
                let n = text.parse::<i64>().map_err(|_| range())?;
                let max = (mask >> 1) as i64;
                if n > max || n < !max {
                    return Err(range());
                }
                n as u64 & mask
            }
        }
    };
    Ok(Value::primitive(
        Primitive::new(*kind, bits).map_err(|_| range())?,
    ))
}

struct Decoder<'a, 's, 'r> {
    cursor: Cursor<'a>,
    schema: &'s Schema,
    registry: &'r mut Registry,
    #[cfg(any(not(target_os = "espidf"), feature = "json-base64"))]
    buffers: &'r mut crate::buffers::Registry,
    other: usize,
    dynamic: bool,
    values: usize,
    bytes: usize,
}

struct First<'a> {
    key: Cow<'a, str>,
    at: usize,
    token: Token<'a>,
}

impl<'a, 's> Decoder<'a, 's, '_> {
    #[cfg(any(not(target_os = "espidf"), feature = "json-base64"))]
    fn binary(&mut self) -> Decoded<Value> {
        let (bytes, _) = self.cursor.base64::<true>(self.bytes)?;
        let length = bytes.len();
        // other includes all existing backing bytes. adopt_bytes charges them
        // itself, together with live ordinary objects. Resolve the conservative
        // bound only when pressure or quota decisions could actually change.
        let bound = self.registry.storage_bound();
        let retained = if bound.saturating_add(self.other).saturating_add(length)
            >= crate::MAX_STRING_STORAGE_BYTES * 3 / 4
        {
            self.registry.storage_bytes()
        } else {
            bound
        };
        let external = self.other.saturating_sub(self.buffers.storage_bytes());
        let result = self
            .buffers
            .adopt_bytes(bytes, external.saturating_add(retained))?;
        self.other += length;
        self.bytes -= length;
        Ok(result)
    }

    fn number_leaf(&mut self, node: &Node) -> Decoded<Value> {
        let at = self.cursor.pos;
        if matches!(node, Node::Number) {
            if let Some(n) = self.cursor.short_number() {
                return Ok(Value::Number(n));
            }
        } else if let Node::Primitive(kind) = node {
            if let Some(value) = self.cursor.primitive_number(*kind) {
                return Ok(Value::primitive(value));
            }
        }
        numeric(self.cursor.number()?, node, at)
    }

    fn value(&mut self, node: &'s Node, depth: usize) -> Decoded<Value> {
        self.cursor.space();
        let at = self.cursor.pos;
        if self.dynamic && depth > 8 {
            return Err(error("limit", at));
        }
        self.values = self
            .values
            .checked_sub(1)
            .ok_or_else(|| error("limit", at))?;
        #[cfg(any(not(target_os = "espidf"), feature = "json-base64"))]
        if self.cursor.peek() == Some(b'"')
            && match node {
                Node::Base64 => true,
                Node::Union(ids, _) => ids
                    .iter()
                    .any(|&id| matches!(self.schema.nodes[id as usize], Node::Base64)),
                _ => false,
            }
        {
            return self.binary();
        }
        // The schema fixes these leaf types. Skip union resolution and the
        // general token representation only after observing the required kind.
        // Mismatches still pass through token() to prioritize syntax errors.
        match (node, self.cursor.peek()) {
            (Node::Object(_), Some(b'{')) if depth < MAX_DEPTH => {
                // The opening delimiter and the verified schema select the
                // object without a general token or a second kind dispatch.
                self.cursor.pos += 1;
                return self.object(node, depth + 1, None);
            }
            (Node::Number | Node::Primitive(_), Some(b'-' | b'0'..=b'9')) => {
                return self.number_leaf(node);
            }
            (Node::Text, Some(b'"')) => {
                let text = self.cursor.owned_text(self.bytes)?;
                self.bytes -= text.len();
                return Ok(Value::String(text));
            }
            _ => {}
        }
        let mut token = self.cursor.token(Some(self.bytes))?;
        if depth >= MAX_DEPTH && matches!(token, Token::Array | Token::Object) {
            return Err(error("limit", at));
        }
        let mut selected = node;
        if let Node::Union(ids, discriminator) = node {
            if let (Token::Object, Some(index)) = (&token, discriminator) {
                let (object, first) = self.tagged(ids, *index, depth + 1)?;
                return self.object(object, depth + 1, first);
            }
            selected = ids
                .iter()
                .map(|&id| &self.schema.nodes[id as usize])
                .find(|candidate| match candidate {
                    Node::Literal(lit) => token.matches(lit),
                    _ => candidate.kind() == Some(token.kind()),
                })
                .ok_or_else(|| error("variant", at))?;
        }
        if selected.kind().is_some_and(|k| k != token.kind()) {
            return Err(error("kind", at));
        }
        if let Node::Literal(lit) = selected {
            if !token.matches(lit) {
                return Err(error("variant", at));
            }
        }
        match token {
            Token::Object => self.object(selected, depth + 1, None),
            Token::Array => self.array(selected, depth + 1),
            _ => self.scalar(token, selected, at),
        }
    }

    fn scalar(&mut self, token: Token<'a>, node: &Node, at: usize) -> Decoded<Value> {
        match token {
            Token::Null => Ok(Value::Null),
            Token::Bool(v) => Ok(Value::Bool(v)),
            Token::Text(text) => {
                self.bytes = self
                    .bytes
                    .checked_sub(text.len())
                    .ok_or_else(|| error("limit", at))?;
                Ok(Value::String(text.as_ref().into()))
            }
            Token::Number(text) => numeric(text, node, at),
            Token::ComparedNumber(n) => Ok(Value::Number(n)),
            _ => Err(error("kind", at)),
        }
    }

    // The common discriminator-first case consumes the tag once. A late tag
    // requires only syntax lookahead over the preceding bytes, never trial
    // decoding or allocating values for branches that will be discarded.
    fn tagged(
        &mut self,
        ids: &[u16],
        index: u16,
        depth: usize,
    ) -> Decoded<(&'s Node, Option<First<'a>>)> {
        let nodes = &self.schema.nodes;
        let key = ids
            .iter()
            .find_map(|&id| match &nodes[id as usize] {
                Node::Object(obj) => Some(&*obj.fields[index as usize].key),
                _ => None,
            })
            .ok_or_else(|| error("variant", self.cursor.pos))?;
        let mut scan = self.cursor;
        let mut first = true;
        loop {
            scan.space();
            if scan.peek() == Some(b'}') {
                return Err(error("missing", scan.pos).field(key));
            }
            if !first {
                scan.need(b',')?;
                scan.space();
            }
            let name = scan.quoted(Some(MAX_KEY))?;
            scan.space();
            scan.need(b':')?;
            scan.space();
            if name == key {
                let at = scan.pos;
                let mut token = scan.token(Some(self.bytes)).map_err(|e| e.field(key))?;
                for &id in ids {
                    let node = &nodes[id as usize];
                    if let Node::Object(object) = node {
                        if discriminator(nodes, object, key).is_some_and(|lit| token.matches(lit)) {
                            // A projected branch validates the entire wire object,
                            // including a discarded discriminator. Replay from the
                            // opening key without charging or swapping its order.
                            #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
                            if self.schema.projected() && projection::selected(object) {
                                return Ok((node, None));
                            }
                            if first {
                                self.cursor = scan;
                                return Ok((
                                    node,
                                    Some(First {
                                        key: name,
                                        at,
                                        token,
                                    }),
                                ));
                            }
                            return Ok((node, None));
                        }
                    }
                }
                return Err(error("variant", at).field(key));
            }
            scan.skip(depth).map_err(|e| e.field(&name))?;
            first = false;
        }
    }

    // Only flat records enter this path. A failed match changes no registry
    // state, value budget, or input position. The ordinary decoder then owns
    // the original input, including all quota and syntax error precedence.
    // The slot vector moves directly into the returned object on success.
    #[inline(never)] // Keep the order scratch out of recursive object frames.
    fn flat_object(
        &mut self,
        fields: &[Field],
        plan: &Direct,
    ) -> Option<Decoded<Value>> {
        let required = usize::from(plan.required_count);
        if self.values < required { return None; }
        let mut bytes = self.bytes;
        let mut cursor = self.cursor;
        let mut order: Option<KeyOrder> = None;
        // Avoid retaining a large vector when most fields may be absent.
        let capacity = fields.len().min(required * 2 + 1);
        let mut slots = self.registry.json_slots(capacity);
        while slots.len() < fields.len() {
            let i = slots.len();
            if i != 0 && !cursor.eat(b',') {
                if i < required { return None; }
                break;
            }
            cursor.space();
            let key_start = cursor.pos;
            let expected = match &order {
                None => Some(&fields[i]),
                Some(o) if i < usize::from(o.replay) => Some(&fields[usize::from(o.indices[i])]),
                _ => None,
            };
            let field = if let Some(field) = expected.filter(|f| cursor.flat_key(f).is_some()) {
                field
            } else {
                // A whitespace-tolerant match can consume the quote before a
                // malformed colon. Retry from the original opening byte.
                cursor.pos = key_start;
                cursor.reordered_key(fields, i, plan, &mut order)?
            };
            let at = cursor.pos;
            let value = match field.action {
                Action::Text => {
                    let text = cursor.field_text(bytes, self.registry, i).ok()?;
                    bytes = bytes.checked_sub(text.len())?;
                    Value::String(text)
                }
                Action::Bool => match cursor.text.as_bytes().get(at..)? {
                    [b't', b'r', b'u', b'e', ..] => {
                        cursor.pos += 4;
                        Value::Bool(true)
                    }
                    [b'f', b'a', b'l', b's', b'e', ..] => {
                        cursor.pos += 5;
                        Value::Bool(false)
                    }
                    _ => return None,
                },
                Action::Number => cursor.flat_number()?,
                Action::Primitive => {
                    let node @ Node::Primitive(kind) = &self.schema.nodes[field.child as usize] else {
                        return None;
                    };
                    if let Some(value) = cursor.primitive_number(*kind) {
                        Value::primitive(value)
                    } else {
                        numeric(cursor.number().ok()?, node, at).ok()?
                    }
                }
                _ => return None,
            };
            slots.push(value);
            cursor.space();
            // Only required numbers may have a non-optional hint. Consume
            // the verified run directly until a key breaks declaration order.
            if field.flags != 0 && !field.optional() && order.is_none() {
                for next in &fields[i + 1..=i + field.lookahead()] {
                    let before = cursor;
                    if !cursor.eat(b',') { return None; }
                    cursor.space();
                    if cursor.flat_key(next).is_none() {
                        cursor = before;
                        break;
                    }
                    slots.push(cursor.flat_number()?);
                    cursor.space();
                }
            }
        }
        if !cursor.eat(b'}') {
            return None;
        }
        let values = self.values.checked_sub(slots.len())?;
        let mut key_bytes = usize::from(plan.key_bytes);
        let shape = if order.is_none() && slots.len() == fields.len() {
            self.registry.schema_shape(&plan.shape, fields.iter().map(|f| f.key.as_ref()))?
        } else {
            let index = |i: usize| order.as_ref().map_or(i, |o| usize::from(o.indices[i]));
            let count = slots.len();
            let wire = (0..count).map(|i| &fields[index(i)]);
            let mut saved = plan.alternate.as_deref().map(RefCell::borrow_mut);
            let hit = saved.as_ref().is_some_and(|s| count == usize::from(s.len)
                && order.as_ref().map_or(s.prefix == s.len, |o| o.replay == s.len));
            if !hit {
                // Uniqueness plus the required count proves that every omitted
                // field is optional. Charge only keys that are actually present.
                if count < fields.len() {
                    let mut present = 0;
                    key_bytes = 0;
                    for f in wire.clone() {
                        present += usize::from(!f.optional());
                        key_bytes += f.key.len();
                    }
                    if present != required { return None; }
                }
                if let Some(s) = &mut saved {
                    s.shape = Default::default();
                    s.key_bytes = key_bytes as u16;
                    s.len = count as u8;
                    s.prefix = (0..count).take_while(|&i| index(i) == i).count() as u8;
                    for i in 0..count {
                        s.indices[i] = index(i) as u8;
                    }
                }
            }
            let uncached = Default::default();
            let cache = if let Some(s) = &saved {
                key_bytes = usize::from(s.key_bytes);
                &s.shape
            } else {
                &uncached
            };
            self.registry.schema_shape(cache, wire.map(|f| f.key.as_ref()))?
        };
        let text_and_keys = key_bytes + (self.bytes - bytes);
        self.bytes = bytes;
        self.values = values;
        self.cursor = cursor;
        Some(self.registry.new_json_slots(shape, slots, text_and_keys, self.other).map_err(Into::into))
    }

    fn object(
        &mut self,
        node: &'s Node,
        depth: usize,
        mut first: Option<First<'a>>,
    ) -> Decoded<Value> {
        let (fields, direct) = match node {
            #[cfg(any(not(target_os = "espidf"), all(feature = "json-record", feature = "json-projection")))]
            Node::RecordSubset(id, names) if first.is_none() && !self.dynamic => {
                return self.projected_dictionary(*id, Some(names), depth);
            }
            Node::Object(obj) => {
                #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
                if self.schema.projected() && (projection::selected(obj)
                    || depth == 1 && matches!(self.schema.nodes.last(), Some(Node::Object(_))))
                {
                    return self.projected_object(obj, depth, true);
                }
                let mut direct = obj.direct.as_deref();
                if let Some(plan) = direct {
                    if matches!(obj.fields[0].action, Action::Number | Action::Text | Action::Primitive | Action::Bool) {
                        if first.is_none() {
                            if let Some(result) = self.flat_object(&obj.fields, plan) {
                                return result;
                            }
                        }
                        // The flat cache belongs to the complete shape. Never
                        // let a fallback install its shorter required prefix.
                        if usize::from(plan.shape_len) < obj.fields.len() {
                            direct = None;
                        }
                    }
                }
                (Some(&*obj.fields), direct)
            }
            _ => (None, None),
        };
        let mut seen = [0u64; MAX_ITEMS / 64];
        let value = match node {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Node::Object(Object {
                layout: Some(layout),
                ..
            }) => self.registry.new_record(layout.clone(), self.other)?,
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            n if !self.dynamic && n.record_child().is_some() => self.registry.new_json_dict(self.other)?,
            _ => self.registry.new_object(None, self.other)?,
        };
        let Value::Object(object) = &value else {
            return Err(error("kind", self.cursor.pos));
        };
        if self.dynamic {
            // Object.create(null) has an explicit null prototype marker.
            object.borrow_mut().constructor = Some(Value::Undefined);
        } else if let Some(fields) = fields {
            // The object cannot escape before required-field validation.
            // A shared shape for the required prefix avoids intermediate
            // shapes. Later fields append in wire order. Missing optionals
            // must never add keys, slots or quota charges.
            let shape = direct.and_then(|plan| {
                let prefix = &fields[..usize::from(plan.shape_len)];
                self.registry.schema_shape(&plan.shape, prefix.iter().map(|f| f.key.as_ref()))
            });
            if let Some(shape) = shape {
                let slots = Vec::with_capacity(shape.keys().len());
                object.borrow_mut().properties = crate::object_shapes::Properties::Shaped {
                    shape, slots,
                };
            } else if !fields.is_empty() && fields.len() <= 16 {
                if let crate::object_shapes::Properties::Shaped { slots, .. } =
                    &mut object.borrow_mut().properties
                {
                    let required = fields.iter().take_while(|f| !f.optional()).count();
                    slots.reserve_exact(required);
                }
            }
        }
        let mut count = 0;
        loop {
            self.cursor.space();
            if first.is_none() && self.cursor.eat(b'}') {
                break;
            }
            let (key, at, prefetched, ordered) = if let Some(item) = first.take() {
                (item.key, item.at, Some(item.token), None)
            } else {
                if count > 0 {
                    self.cursor.need(b',')?;
                    self.cursor.space();
                }
                let at = self.cursor.pos;
                let (key, ordered) = match fields
                    .and_then(|fields| fields.get(count))
                    .and_then(|field| self.cursor.ordered_key(field).map(|()| field.key.as_ref()))
                {
                    Some(key) => (Cow::Borrowed(key), Some(count)),
                    None => {
                        let limit = if self.dynamic { self.bytes } else { MAX_KEY };
                        (self.cursor.quoted(Some(limit))?, None)
                    }
                };
                self.cursor.space();
                self.cursor.need(b':').map_err(|e| e.field(&key))?;
                (key, at, None, ordered)
            };
            count += 1;
            let child = if let Some(fields) = fields {
                // The common schema-order case needs one key comparison.
                // Out-of-order fields still go through the duplicate bitset.
                let found = ordered.or_else(|| Field::lookup(fields, &key));
                let Some(i) = found else {
                    if self.schema.bytes[1] != 0 {
                        return Err(error("kind", at).field(&key));
                    }
                    self.cursor.skip(depth).map_err(|e| e.field(&key))?;
                    continue;
                };
                let bit = 1u64 << (i % 64);
                if seen[i / 64] & bit != 0 {
                    return Err(error("duplicate", at).field(&key));
                }
                seen[i / 64] |= bit;
                &self.schema.nodes[fields[i].child as usize]
            } else {
                if !self.dynamic && object.borrow().properties.find(&key).is_some() {
                    return Err(error("duplicate", at).field(&key));
                }
                if count > MAX_ITEMS {
                    return Err(error("limit", at).field(&key));
                }
                self.bytes = self
                    .bytes
                    .checked_sub(key.len())
                    .ok_or_else(|| error("limit", at).field(&key))?;
                if let Some(id) = node.record_child() {
                    &self.schema.nodes[id as usize]
                } else {
                    node
                }
            };
            let item = if let Some(token) = prefetched {
                self.values = self
                    .values
                    .checked_sub(1)
                    .ok_or_else(|| error("limit", at).field(&key))?;
                self.scalar(token, child, at)
            } else {
                self.value(child, depth)
            }
            .map_err(|e| e.field(&key))?;
            if fields.is_some() {
                self.registry
                    .append_schema_field(object, &key, item, self.other)?;
            } else {
                #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
                if !self.dynamic && node.record_child().is_some() {
                    self.registry.append_json_dict(object, key, item, self.other)?;
                    continue;
                }
                self.registry.put_data(object, &key, item, self.other)?;
            }
        }
        if let Some(fields) = fields {
            for (i, field) in fields.iter().enumerate() {
                if !field.optional() && seen[i / 64] & (1 << (i % 64)) == 0 {
                    return Err(error("missing", self.cursor.pos - 1).field(&field.key));
                }
            }
        }
        Ok(value)
    }

    fn array(&mut self, node: &'s Node, depth: usize) -> Decoded<Value> {
        // The element type is invariant for a declared array. A short tuple
        // also tells us how many slots it needs, without pre-scanning input.
        let (element, capacity) = match node {
            Node::Array(id) => (&self.schema.nodes[*id as usize], 0),
            Node::Tuple(ids) if ids.len() <= 16 => (node, ids.len()),
            _ => (node, 0),
        };
        let value = self
            .registry
            .new_array(Vec::with_capacity(capacity), self.other)?;
        let Value::Array(items) = &value else {
            return Err(error("kind", self.cursor.pos));
        };
        let mut count = 0;
        loop {
            self.cursor.space();
            if self.cursor.eat(b']') {
                break;
            }
            if count > 0 {
                self.cursor.need(b',')?;
                self.cursor.space();
            }
            if count >= MAX_ITEMS {
                return Err(error("limit", self.cursor.pos).index(count));
            }
            let child = if let Node::Tuple(ids) = node {
                let id = *ids
                    .get(count)
                    .ok_or_else(|| error("kind", self.cursor.pos).index(count))?;
                &self.schema.nodes[id as usize]
            } else {
                element
            };
            // Numeric leaves cannot recurse or retain strings. Preserve the
            // per-element value and storage limits, including the failure
            // index. Mismatched tokens still take the full syntax path.
            let (item, extra) = if matches!(child, Node::Number | Node::Primitive(_))
                && matches!(self.cursor.peek(), Some(b'-' | b'0'..=b'9'))
            {
                if self.values == 0 {
                    return Err(error("limit", self.cursor.pos).index(count));
                }
                self.values -= 1;
                (self.number_leaf(child).map_err(|e| e.index(count))?, 0)
            } else {
                let item = self.value(child, depth).map_err(|e| e.index(count))?;
                let bytes = item.string_bytes();
                (item, bytes)
            };
            self.registry
                .check_growth(size_of::<Value>() + extra, self.other)?;
            items.borrow_mut().items.push(Some(item));
            count += 1;
        }
        if matches!(node, Node::Tuple(ids) if count < ids.len()) {
            return Err(error("missing", self.cursor.pos - 1).index(count));
        }
        Ok(value)
    }
}

#[cfg(all(test, not(target_os = "espidf")))]
mod tests {
    use super::*;

    fn schema(nodes: &[&[u8]]) -> Schema {
        let mut bytes = vec![1, 0, nodes.len() as u8, 0];
        for node in nodes {
            bytes.extend_from_slice(node);
        }
        let schema = Schema::parse(&bytes).unwrap();
        assert_eq!(schema.bytes(), bytes);
        assert!(schema.storage_bytes() >= bytes.len());
        schema
    }

    // Registry teardown clears container references. Tests that inspect a
    // value keep their own registry alive through the assertions.
    fn parse(schema: &Schema, input: &str) -> Decoded<()> {
        schema
            .decode(
                input,
                &mut Registry::default(),
                &mut crate::buffers::Registry::default(),
                &mut 0,
            )
            .map(drop)
    }

    fn field(value: &Value, key: &str) -> Value {
        let Value::Object(object) = value else {
            panic!("not an object")
        };
        let object = object.borrow();
        assert!(object.prototype.is_none());
        let properties = &object.properties;
        let field = properties.get(properties.find(key).unwrap()).unwrap();
        field.value.as_ref().clone()
    }

    #[test]
    fn base64_fields_use_canonical_standard_encoding_and_json_escapes() {
        let s = schema(&[&[14], &[0], &[9, 2, 0, 0, 0, 1, 0]]);
        assert!(s.has_base64());
        assert!(!schema(&[&[3]]).has_base64());
        let mut registry = Registry::default();
        let mut buffers = crate::buffers::Registry::default();
        for (text, expected) in [
            (r#""""#, &[][..]),
            (r#""AA==""#, &[0]),
            (r#""AQI=""#, &[1, 2]),
            (r#""AQID""#, &[1, 2, 3]),
            (r#""AAEC\/v8=""#, &[0, 1, 2, 254, 255]),
            (r#""\u002fw\u003d\u003d""#, &[255]),
        ] {
            let mut other = 0;
            let value = s
                .decode(text, &mut registry, &mut buffers, &mut other)
                .unwrap();
            assert_eq!(crate::buffers::bytes(&value).unwrap().as_ref(), expected);
            assert_eq!(other, expected.len());
            assert_eq!(buffers.storage_bytes(), other);
        }
        assert_eq!(buffers.storage_bytes(), 0);
        assert_eq!(
            s.decode("null", &mut registry, &mut buffers, &mut 0)
                .unwrap(),
            Value::Null
        );
        for bad in [
            "A",
            "AA",
            "AAA",
            "A===",
            "A?==",
            "AA=A",
            "AA==AA==",
            "AAA==",
            "AB==",
            "AAB=",
            "AA-_",
            "AA =",
            "\u{e9}===",
        ] {
            let input = format!("\"{bad}\"");
            assert_eq!(parse(&s, &input).unwrap_err().code, "range", "{bad}");
        }
        for bad in [r#""\uD800""#, r#""\z===""#, "\"A\n==\"", "\"AA=="] {
            assert_eq!(parse(&s, bad).unwrap_err().code, "syntax", "{bad}");
        }
    }

    #[test]
    fn base64_charges_decoded_bytes_and_rolls_back_failed_values() {
        let s = schema(&[&[14], &[3], &[11, 2, 0, 0, 0, 1, 0]]);
        let mut registry = Registry::default();
        let mut buffers = crate::buffers::Registry::default();
        let kept = buffers.adopt_bytes(vec![7; 5], 0).unwrap();
        let mut other = 5;
        let prefix = "AAAA".repeat(5461); // 16383 decoded bytes
        let over = format!(r#"["{prefix}","ab"]"#);
        let exact = format!(r#"["{prefix}","a"]"#);
        let error = s
            .decode(&over, &mut registry, &mut buffers, &mut other)
            .unwrap_err();
        assert_eq!((error.code, error.path.as_str()), ("limit", "$[1]"));
        let error = s
            .decode(r#"["YQ==","ok"]!"#, &mut registry, &mut buffers, &mut other)
            .unwrap_err();
        assert_eq!(error.code, "syntax");
        assert_eq!(other, 5);
        assert_eq!(buffers.storage_bytes(), 5);
        assert_eq!(registry.storage_bytes(), 0);
        let v = s
            .decode(&exact, &mut registry, &mut buffers, &mut other)
            .unwrap();
        assert_eq!(other, 5 + 16383);
        assert_eq!(buffers.storage_bytes(), other);
        drop(v);
        assert_eq!(buffers.storage_bytes(), 5);
        let direct = schema(&[&[14]]);
        let mut full = crate::MAX_STRING_STORAGE_BYTES;
        let error = direct
            .decode(r#""YQ==""#, &mut registry, &mut buffers, &mut full)
            .unwrap_err();
        assert!(error.fatal.is_some());
        assert_eq!(full, crate::MAX_STRING_STORAGE_BYTES);
        assert_eq!(buffers.storage_bytes(), 5);
        full -= 1;
        let one = direct
            .decode(r#""YQ==""#, &mut registry, &mut buffers, &mut full)
            .unwrap();
        assert_eq!(full, crate::MAX_STRING_STORAGE_BYTES);
        assert_eq!(crate::buffers::bytes(&one).unwrap().as_ref(), b"a");
        assert_eq!(crate::buffers::bytes(&kept).unwrap().as_ref(), &[7; 5]);
    }

    #[test]
    fn validates_wire_before_use() {
        for bytes in [
            &[1, 2, 1, 0, 0][..],
            &[1, 0, 0, 0],
            &[1, 0, 1, 0, 15],
            &[1, 0, 3, 0, 14, 3, 9, 2, 0, 0, 0, 1, 0],
            &[1, 0, 1, 0, 1, 0],
            &[1, 0, 1, 0, 4, 11],
            &[1, 0, 1, 0, 5, 0, 0],
            &[1, 0, 1, 0, 8, 1, 0, 255],
            &[1, 0, 1, 0, 11, 1, 1],
            &[1, 0, 2, 0, 1, 6, 1, 0, 1, 0, b'x', 0, 0, 2],
            &[1, 0, 3, 0, 2, 4, 1, 9, 2, 0, 0, 0, 1, 0],
            &[1, 0, 3, 0, 6, 0, 0, 6, 0, 0, 9, 2, 0, 0, 0, 1, 0],
        ] {
            assert!(Schema::parse(bytes).is_err(), "{bytes:?}");
        }
        let mut nested = vec![1, 0, 33, 0, 1];
        for i in 0..32 {
            nested.extend_from_slice(&[5, i, 0]);
        }
        assert!(Schema::parse(&nested).is_err());
    }

    #[test]
    fn fixed_schema_borrows_names_and_literals_from_immutable_wire() {
        static WIRE: &[u8] = &[
            1, 0, 2, 0, 8, 2, 0, b'o', b'k', 6, 1, 0, 1, 0, b'x', 0, 0, 0,
        ];
        let linked = Schema::from_wire(Cow::Borrowed(WIRE)).unwrap();
        let Node::Object(object) = &linked.nodes[1] else {
            panic!()
        };
        let Node::Literal(Literal::Text(tag)) = &linked.nodes[0] else {
            panic!()
        };
        let range = WIRE.as_ptr_range();
        assert!(range.contains(&object.fields[0].key.as_ptr()));
        assert!(range.contains(&tag.as_ptr()));
        parse(&linked, r#"{"x":"ok"}"#).unwrap();
        assert_eq!(parse(&linked, r#"{"x":"no"}"#).unwrap_err().code, "variant");
        let wire = WIRE.to_vec();
        let address = wire.as_ptr();
        let owned = Schema::from_wire(Cow::Owned(wire)).unwrap();
        assert_eq!(owned.bytes().as_ptr(), address);
        assert_eq!(owned.storage_bytes(), linked.storage_bytes());
    }

    #[test]
    fn numeric_array_leaves_preserve_limits_and_exact_integer_errors() {
        let s = schema(&[&[4, 7], &[5, 0, 0]]);
        let mut registry = Registry::default();
        let Value::Array(value) = s
            .decode(
                "[0, 18446744073709551615]",
                &mut registry,
                &mut crate::buffers::Registry::default(),
                &mut 0,
            )
            .unwrap()
        else {
            panic!()
        };
        assert!(matches!(
            value.borrow().items[1],
            Some(Value::Primitive(7, crate::primitives::Bits(u64::MAX)))
        ));
        for (text, code, at) in [
            ("[0,1.0]", "range", 3),
            ("[0,01]", "syntax", 4),
            ("[0,null]", "kind", 3),
            ("[0,falsx]", "syntax", 7),
        ] {
            let e = parse(&s, text).unwrap_err();
            assert_eq!((e.code, e.path.as_str(), e.offset), (code, "$[1]", at));
        }
        let list = schema(&[&[2], &[5, 0, 0]]);
        let full = format!("[{}0]", "0,".repeat(MAX_VALUES - 2));
        parse(&list, &full).unwrap();
        let overflow = format!("[{}0]", "0,".repeat(MAX_VALUES - 1));
        let e = parse(&list, &overflow).unwrap_err();
        assert_eq!(
            (e.code, e.path.as_str(), e.offset),
            ("limit", "$[255]", 511)
        );
    }

    #[test]
    fn integer_shortcut_preserves_signed_zero_and_number_errors() {
        let s = schema(&[&[2]]);
        for text in [
            "0",
            "-0",
            "7",
            "-12",
            "999999999",
            "-999999999",
            "1000000000",
            "9007199254740993",
            "7.5",
            "-2e-100",
            "-0E+20",
        ] {
            let Value::Number(n) = s
                .decode(
                    text,
                    &mut Registry::default(),
                    &mut crate::buffers::Registry::default(),
                    &mut 0,
                )
                .unwrap()
            else {
                panic!("expected a number")
            };
            assert_eq!(
                n.to_bits(),
                text.parse::<f64>().unwrap().to_bits(),
                "{text}"
            );
        }
        for (text, code, at) in [
            ("-01", "syntax", 2),
            ("-", "syntax", 1),
            ("1.", "syntax", 2),
            ("1E+", "syntax", 3),
            ("1e999", "range", 0),
            ("42x", "syntax", 2),
            ("tru!", "syntax", 3),
            ("null", "kind", 0),
        ] {
            let err = parse(&s, text).unwrap_err();
            assert_eq!((err.code, err.offset), (code, at), "{text}");
        }
    }

    fn device_schema(planned: bool) -> Schema {
        let object = if planned {
            [15, 3, 0, 1, 0, b'x', 0, 0, 2, 1, 0, b'y', 1, 1, 3, 1, 0, b'z', 2, 2, 5]
        } else {
            [6, 3, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 1, 0, 0, 1, 0, b'z', 2, 0, 0]
        };
        schema(&[&[2], &[3], &[1], &object])
    }

    fn project(s: &Schema, version: u8, mask: u8) -> crate::Result<Schema> {
        let mut bytes = s.bytes().to_vec();
        bytes[0] = version;
        bytes.push(mask);
        Schema::parse(&bytes)
    }

    fn nested_schema(base: &Schema, version: u8, bitmap: u8, masks: &[u8]) -> crate::Result<Schema> {
        let mut bytes = base.bytes().to_vec();
        bytes[0] = version;
        bytes.insert(4, bitmap);
        bytes.extend_from_slice(masks);
        Schema::parse(&bytes)
    }

    #[test]
    fn nested_projection_masks_check_reachability_optional_ancestors_and_padding() {
        // { a: { x:number, y:string }, b?: { x:number, y:string } }
        let s = schema(&[
            &[2], &[3], &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 1, 0, 0],
            &[6, 2, 0, 1, 0, b'a', 2, 0, 0, 1, 0, b'b', 2, 0, 1],
        ]);
        for (v, bits, masks) in [
            (4, 12, &[1][..]), (4, 12, &[1, 1, 0]), (4, 4, &[1]), (4, 8, &[1]),
            (4, 28, &[1, 1]), (4, 13, &[1, 1, 1]), (4, 12, &[4, 1]),
            (4, 12, &[1, 4]), (4, 12, &[3, 1]), (4, 12, &[0, 1]),
            (5, 12, &[1, 2]), (5, 12, &[3, 1]), (5, 12, &[2, 3]),
        ] {
            assert!(nested_schema(&s, v, bits, masks).is_err(), "{v} {bits} {masks:?}");
        }
        let plan = nested_schema(&s, 4, 12, &[1, 3]).unwrap();
        let mut registry = Registry::default();
        let mut buffers = crate::buffers::Registry::default();
        for input in [
            r#"{"a":{"x":1,"y":"first"}}"#,
            r#"{"b":{"y":"second","x":2},"a":{"y":"first","x":1}}"#,
        ] {
            let value = plan.decode(input, &mut registry, &mut buffers, &mut 0).unwrap();
            let a = field(&value, "a");
            assert_eq!(field(&a, "x"), Value::Number(1.0));
            let Value::Object(a) = a else { panic!() };
            assert!(a.borrow().properties.find("y").is_none());
            let Value::Object(root) = &value else { panic!() };
            assert_eq!(root.borrow().properties.find("b").is_some(), input.contains("second"));
            if input.contains("second") {
                assert_eq!(field(&field(&value, "b"), "x"), Value::Number(2.0));
            }
        }
        // A shared child reachable through an unprojected array cannot
        // silently acquire a restricted view from a separate direct use.
        let shared = schema(&[
            &[2], &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 0, 0, 0],
            &[5, 1, 0], &[6, 2, 0, 1, 0, b'a', 1, 0, 0, 1, 0, b'b', 2, 0, 0],
        ]);
        assert!(nested_schema(&shared, 4, 10, &[1, 3]).is_err());
    }

    #[test]
    fn nested_projection_marks_collection_paths_and_keeps_checked_positions() {
        // { data: [Row, Row[]], other: number }, Row = { x:number, note:string }.
        let full = schema(&[
            &[2], &[3],
            &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 4, 0, b'n', b'o', b't', b'e', 1, 0, 0],
            &[5, 2, 0], &[11, 2, 0, 2, 0, 3, 0],
            &[6, 2, 0, 4, 0, b'd', b'a', b't', b'a', 4, 0, 0,
                5, 0, b'o', b't', b'h', b'e', b'r', 0, 0, 0],
        ]);
        for (version, bitmap, masks) in [
            (5, 60, &[1, 1][..]), // scalar plans must not cross a collection
            (4, 52, &[1, 1]), (4, 44, &[1, 1]), // unmarked array or tuple
            (4, 48, &[1]), (4, 60, &[1, 2]), // no selected descendant
            (4, 60, &[1, 1, 1]), // no extra mask for an array or tuple
        ] {
            assert!(nested_schema(&full, version, bitmap, masks).is_err());
        }
        let plan = nested_schema(&full, 4, 60, &[1, 1]).unwrap();
        let mut r = Registry::default();
        let mut b = crate::buffers::Registry::default();
        for (input, len) in [
            (r#"{"data":[{"x":1,"note":"a"},[]],"other":0}"#, 0),
            (r#"{"other":2,"data":[{"note":"a","x":1},[{"x":2,"note":"b"},{"note":"c","x":3}]]}"#, 2),
        ] {
            let result = plan.decode(input, &mut r, &mut b, &mut 0).unwrap();
            let Value::Array(tuple) = field(&result, "data") else { panic!() };
            let tuple = tuple.borrow();
            assert_eq!(tuple.items.len(), 2);
            assert_eq!(field(tuple.items[0].as_ref().unwrap(), "x"), Value::Number(1.0));
            let Some(Value::Array(rows)) = &tuple.items[1] else { panic!() };
            let rows = rows.borrow();
            assert_eq!(rows.items.len(), len);
            for (i, row) in rows.items.iter().enumerate() {
                let value = row.as_ref().unwrap();
                assert_eq!(field(value, "x"), Value::Number((i + 2) as f64));
                let Value::Object(owner) = value else { panic!() };
                assert!(owner.borrow().properties.find("note").is_none());
            }
        }
        for input in [
            r#"{"data":[{"x":1,"note":"ok"}],"other":0}"#,
            r#"{"data":[{"x":1,"note":"ok"},[],0],"other":0}"#,
            r#"{"data":[{"x":1,"note":true},[]],"other":0}"#,
            r#"{"data":[{"x":1,"note":"ok"},[{"x":2,"note":"ok"},{"x":3}]],"other":0}"#,
            r#"{"data":[{"x":1,"note":"ok"},[{"x":2,"note":"ok","note":"again"}]],"other":0}"#,
        ] {
            let expected = parse(&full, input).unwrap_err();
            let actual = parse(&plan, input).unwrap_err();
            assert_eq!((actual.code, actual.path, actual.offset), (expected.code, expected.path, expected.offset));
        }
    }

    #[test]
    fn nested_scalar_projection_preserves_validation_paths_limits_and_charges() {
        // { a:{ b:{ x:number, y:string } }, rows:number[] }
        let s = schema(&[
            &[2], &[3], &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 1, 0, 0],
            &[6, 1, 0, 1, 0, b'b', 2, 0, 0], &[5, 0, 0],
            &[6, 2, 0, 1, 0, b'a', 3, 0, 0, 4, 0, b'r', b'o', b'w', b's', 4, 0, 0],
        ]);
        let scalar = nested_schema(&s, 5, 44, &[1, 1, 1]).unwrap();
        let partial = nested_schema(&s, 4, 44, &[1, 1, 1]).unwrap();
        let mut r = Registry::default();
        let mut b = crate::buffers::Registry::default();
        let mut other = 0;
        let good = r#"{"rows":[1],"a":{"b":{"y":"\uD83D\uDE80","\u0078":-0}}}"#;
        assert!(matches!(scalar.decode(good, &mut r, &mut b, &mut other),
            Ok(Value::Number(x)) if x == 0.0 && x.is_sign_negative()));
        assert_eq!((r.storage_bytes(), b.storage_bytes(), other), (0, 0, 0));
        assert_eq!(scalar.flat_growth(good.len()), Some(0));
        for bad in [
            r#"{"a":{"b":{"x":4,"y":"\uD800"}},"rows":[]}"#,
            r#"{"a":{"b":{"x":4,"y":0}},"rows":[]}"#,
            r#"{"a":{"b":{"x":4}},"rows":[]}"#,
            r#"{"a":{"b":{"x":4,"y":"s","\u0079":"s"}},"rows":[]}"#,
            r#"{"a":{"b":{"x":4,"y":"s"}},"rows":[1,true]}"#,
            r#"{"a":{"b":{"x":4,"y":"s"}},"rows":[]}!"#,
            &format!(r#"{{"a":{{"b":{{"x":1,"y":"{}"}}}},"rows":[]}}"#, "a".repeat(MAX_DECODED + 1)),
            &format!(r#"{{"a":{{"b":{{"x":1,"y":"s"}}}},"rows":[{}]}}"#, ["1"; 253].join(",")),
        ] {
            let expected = parse(&s, bad).unwrap_err();
            for plan in [&scalar, &partial] {
                let actual = parse(plan, bad).unwrap_err();
                assert_eq!((actual.code, &actual.path, actual.offset), (expected.code, &expected.path, expected.offset));
            }
        }
    }

    #[test]
    fn projected_flat_consumes_extensions_and_permutations_in_one_pass() {
        // a, b?, c?, d..g required numeric run, h?. Retain a and f.
        let mut object = vec![15, 8, 0];
        for (i, flag) in [2, 146, 138, 26, 2, 2, 2, 130].into_iter().enumerate() {
            object.extend_from_slice(&[1, 0, b'a' + i as u8, 0, i as u8, flag]);
        }
        let base = schema(&[&[2], &object]);
        let plan = project(&base, 2, 33).unwrap();
        let Node::Object(root) = plan.nodes.last().unwrap() else { panic!() };
        let mut registry = Registry::default();
        let mut held = Vec::new();
        for (text, count, a, f, position) in [
            (r#"{"extra":{"ignored":[{}]},"a":0,"d":4,"e":5,"f":6,"g":7}"#, 5, 0, 6, 0),
            (r#"{"f":8,"e":0,"d":1,"a":42,"h":0,"g":2,"extra":"\u2020"}"#, 6, 42, 8, 1),
            (r#"{"f":3,"e":0,"d":1,"a":9,"g":2,"extra":"\u2020"}"#, 5, 9, 3, 1),
            (r#"{"a":4,"b":0,"c":1,"d":2,"e":3,"more":[],"\u0066":1e2,"g":-0,"h":7,"tail":1}"#,
                8, 4, 100, 0),
            (r#"{"b":1,"a":2,"g":7,"f":5,"e":2,"d":9}"#, 6, 2, 5, 0),
        ] {
            let mut d = Decoder {
                cursor: Cursor { text, pos: 1 }, schema: &plan, registry: &mut registry,
                buffers: &mut crate::buffers::Registry::default(), other: 0, dynamic: false,
                values: count, bytes: 0,
            };
            // A successful fallback would hide an extra scan of the input.
            let value = d.projected_flat(root, 1).unwrap().unwrap();
            assert_eq!((d.cursor.pos, d.values, d.bytes), (text.len(), 0, 0));
            held.push((value, a, f, position));
        }
        for (value, a, f, position) in held {
            let Value::Object(out) = &value else { panic!() };
            assert_eq!(out.borrow().properties.find("a"), Some(position));
            assert_eq!(out.borrow().properties.find("f"), Some(1 - position));
            assert_eq!(field(&value, "a"), Value::Number(a as f64));
            assert_eq!(field(&value, "f"), Value::Number(f as f64));
        }
        for bad in [
            r#"{"a":0,"d":4,"e":5,"f":6,"g":7,"extra":[1,]}"#,
            r#"{"f":6,"a":0,"d":4,"e":5,"f":1,"g":7}"#,
            r#"{"a":0,"d":4,"e":5,"extra":false,"g":7}"#,
            r#"{"a":0,"d":4,"e":1e409,"f":6,"g":7}"#,
            r#"{"a":0,"d":4,"e":01,"f":6,"g":7}"#,
            r#"{"a":0,"d":4,"e":5,"f":6,"g":7,"extra":{"x":"\uD800"}}"#,
        ] {
            let a = parse(&base, bad).unwrap_err();
            let b = parse(&plan, bad).unwrap_err();
            assert_eq!((a.code, a.path, a.offset), (b.code, b.path, b.offset));
        }
        let mut reject = plan.bytes().to_vec();
        reject[1] = 1;
        let e = parse(&Schema::parse(&reject).unwrap(), r#"{"extra":1}"#).unwrap_err();
        assert_eq!((e.code, e.path.as_str(), e.offset), ("kind", "$.extra", 1));
    }

    #[test]
    fn projected_full_bitmap_rejects_duplicate_after_all_64_fields() {
        let mut object = vec![15, 64, 0];
        let mut entries = Vec::new();
        for i in 0..64u8 {
            object.extend_from_slice(&[3, 0]);
            object.extend_from_slice(format!("k{i:02}").as_bytes());
            object.extend_from_slice(&[0, i, 0]);
            entries.push(format!(r#""k{i:02}":{i}"#));
        }
        let mut bytes = schema(&[&[2], &object]).bytes().to_vec();
        bytes[0] = 3;
        bytes.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 128]);
        let scalar = Schema::parse(&bytes).unwrap();
        let Node::Object(root) = scalar.nodes.last().unwrap() else { panic!() };
        assert!(root.direct.is_none());
        for _ in 0..2 {
            let body = entries.join(",");
            let good = format!(r#"{{{body},"unknown":null}}"#);
            let mut r = Registry::default();
            let result = scalar.decode(&good, &mut r, &mut crate::buffers::Registry::default(), &mut 0);
            assert_eq!(result.unwrap(), Value::Number(63.0));
            let bad = format!(r#"{{{body},"k63":1}}"#);
            assert_eq!(parse(&scalar, &bad).unwrap_err().code, "duplicate");
            entries.reverse();
        }
    }

    #[test]
    fn wide_projected_masks_cover_last_field_without_extending_the_direct_plan() {
        // 256 declared fields, with 65 required prefix entries and one
        // required tail. The independent per-input value limit stays 256.
        let mut object = vec![15, 0, 1];
        let mut entries = Vec::new();
        for i in 0..=u8::MAX {
            let optional = (65..255).contains(&i);
            object.extend_from_slice(&[4, 0]);
            object.extend_from_slice(format!("k{i:03}").as_bytes());
            object.extend_from_slice(&[0, i, u8::from(optional)]);
            if !optional {
                entries.push(format!(r#""k{i:03}":{i}"#));
            }
        }
        let full = schema(&[&[2], &object]);
        let mut bytes = full.bytes().to_vec();
        bytes[0] = 3;
        bytes.extend_from_slice(&[0; 31]);
        assert!(Schema::parse(&bytes).is_err());
        bytes.push(0x80);
        let scalar = Schema::parse(&bytes).unwrap();
        let Node::Object(root) = scalar.nodes.last().unwrap() else { panic!() };
        assert!(root.direct.is_none());
        assert_eq!(root.fields[0].action, Action::Indexed);
        assert_eq!(scalar.flat_growth(4096), Some(0));
        // A second selected field is legal only for a record projection.
        bytes[full.bytes().len() + 8] = 1;
        assert!(Schema::parse(&bytes).is_err());
        bytes[0] = 2;
        let pair = Schema::parse(&bytes).unwrap();
        let mut r = Registry::default();
        let mut b = crate::buffers::Registry::default();
        for _ in 0..2 {
            let input = format!("{{{}}}", entries.join(","));
            assert_eq!(scalar.decode(&input, &mut r, &mut b, &mut 0).unwrap(), Value::Number(255.0));
            assert_eq!(r.storage_bytes(), 0);
            let value = pair.decode(&input, &mut r, &mut b, &mut 0).unwrap();
            assert_eq!(field(&value, "k064"), Value::Number(64.0));
            assert_eq!(field(&value, "k255"), Value::Number(255.0));
            let Value::Object(owner) = value else { panic!() };
            assert_eq!(owner.borrow().properties.len(), 2);
            entries.reverse();
        }
        // The first mismatch can be at an exact word boundary, beyond
        // bit 63, a duplicate of the prefix, or a missing required tail.
        let prefix = entries[..65].join(",");
        for input in [
            format!(r#"{{{},"k031":4}}"#, entries[..32].join(",")),
            format!(r#"{{{},"k063":4}}"#, entries[..64].join(",")),
            format!(r#"{{{prefix},"k064":4,"k255":1}}"#),
            format!(r#"{{{prefix},"k255":1,"k255":2}}"#),
            format!(r#"{{{prefix},"k254":"bad","k255":1}}"#),
            format!("{{{prefix}}}"),
            format!("{{{}}}", (0..=255).map(|i| format!(r#""k{i:03}":{i}"#)).collect::<Vec<_>>().join(",")),
        ] {
            let expected = parse(&full, &input).unwrap_err();
            for plan in [&scalar, &pair] {
                let actual = parse(plan, &input).unwrap_err();
                assert_eq!((actual.code, &actual.path, actual.offset),
                    (expected.code, &expected.path, expected.offset));
            }
        }
    }

    #[test]
    fn projected_float_arrays_check_width_without_retaining_backings() {
        // { a: string, b: f32[], c: f64[] }
        let base = schema(&[
            &[3], &[4, 9], &[4, 10], &[5, 1, 0], &[5, 2, 0],
            &[6, 3, 0, 1, 0, b'a', 0, 0, 0, 1, 0, b'b', 3, 0, 0, 1, 0, b'c', 4, 0, 0],
        ]);
        let scalar = project(&base, 3, 1).unwrap();
        let good = r#"{"b":[0,-0,1.25,3.4028234e38],"c":[1e308,0.0001],"a":"\u00e9"}"#;
        let mut r = Registry::default();
        let mut b = crate::buffers::Registry::default();
        assert_eq!(scalar.decode(good, &mut r, &mut b, &mut 0).unwrap(), Value::String("é".into()));
        assert_eq!((scalar.flat_growth(good.len()), r.storage_bytes(), b.storage_bytes()), (Some(0), 0, 0));
        for bad in [
            r#"{"b":[-0,3.4028236e38],"c":[],"a":"ok"}"#,
            r#"{"b":[false],"c":[],"a":"ok"}"#,
            r#"{"b":[0,1,2,-03],"c":[],"a":"x"}"#,
            r#"{"b":[0,1,2,3.],"c":[],"a":"x"}"#,
            r#"{"b":[1,2,3,],"c":[],"a":"x"}"#,
            r#"{"b":[1,2,3,4X],"c":[],"a":"x"}"#,
            r#"{"b":[0,1,2,-],"c":[],"a":"x"}"#,
            r#"{"b":[0,1,2, 200e102],"c":[],"a":"x"}"#,
            &format!(r#"{{"b":[{}0],"c":[],"a":"ok"}}"#, "1,".repeat(MAX_ITEMS)),
            r#"{"b":[1],"c":[0,1e309],"a":"ok"}"#,
            r#"{"b":[],"c":[1.2e+],"a":"ok"}"#,
            &format!(r#"{{"b":[{}],"c":[],"a":"ok"}}"#, "9".repeat(39)),
            &format!(r#"{{"b":[],"c":[{}],"a":"ok"}}"#, "9".repeat(309)),
        ] {
            let a = parse(&base, bad).unwrap_err();
            let b = parse(&scalar, bad).unwrap_err();
            assert_eq!((a.code, a.path, a.offset), (b.code, b.path, b.offset));
        }
        // Both open shapes may still allocate while validating dropped data.
        for child in [&[7u8, 0, 0][..], &[10]] {
            let open = schema(&[&[2], child, &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 1, 0, 0]]);
            assert_eq!(project(&open, 3, 1).unwrap().flat_growth(40), None);
        }
    }

    #[test]
    fn projection_masks_are_checked_before_use() {
        let s = device_schema(true);
        for (version, mask) in [(2, 7), (2, 8), (3, 0), (3, 3), (3, 8), (4, 1)] {
            assert!(project(&s, version, mask).is_err());
        }
        let optional = schema(&[&[2], &[6, 1, 0, 1, 0, b'x', 0, 0, 1]]);
        assert!(project(&optional, 3, 1).is_err());
        let array = schema(&[&[2], &[5, 0, 0]]);
        assert!(project(&array, 2, 0).is_err());
        let mut bytes = project(&s, 2, 1).unwrap().bytes().to_vec();
        bytes.pop();
        assert!(Schema::parse(&bytes).is_err());
        bytes.extend([0, 0]);
        assert!(Schema::parse(&bytes).is_err());
    }

    #[test]
    fn projected_root_validates_skipped_fields_without_retaining_the_object() {
        let s = device_schema(true);
        let input = r#"{"z":true,"y":"\uD83D\uDE80","x":-0}"#;
        let mut registry = Registry::default();
        let mut buffers = crate::buffers::Registry::default();
        let before = registry.storage_bytes();
        for (version, mask, expected) in [
            (2, 0, Value::Undefined),
            (3, 1, Value::Number(-0.0)),
            (3, 2, Value::String("🚀".into())),
            (3, 4, Value::Bool(true)),
        ] {
            let plan = project(&s, version, mask).unwrap();
            let value = plan.decode(input, &mut registry, &mut buffers, &mut 0).unwrap();
            assert_eq!(value, expected);
            if let Value::Number(n) = value { assert!(n.is_sign_negative()); }
            assert_eq!(registry.storage_bytes(), before);
            for bad in [
                r#"{"z":false,"x":1}"#, r#"{"x":1,"y":"\uD800","z":false}"#,
                r#"{"x":1e9999,"y":"s","z":true}"#,
                &format!(r#"{{"x":{},"y":"s","z":true}}"#, "9".repeat(309)),
                r#"{"x":2.3e,"z":true,"y":"s"}"#, r#"{"x":1,"y":[],"z":true}"#,
                r#"{"z":true,"y":"a","x":1,"\u0079":"b"}"#, r#"{"x":2,"y":"s","z":false}!"#,
                r#"{"x":2,"y" 0,"z":true}"#, r#"{"x":2,"y":"s","z":false,"more":[}"#,
                &format!(r#"{{"x":1,"y":"{}\u20ac","z":false}}"#, "a".repeat(MAX_DECODED - 2)),
            ] {
                let a = parse(&s, bad).unwrap_err();
                let b = parse(&plan, bad).unwrap_err();
                assert_eq!((a.code, a.path, a.offset), (b.code, b.path, b.offset));
            }
        }
        let subset = project(&s, 2, 5).unwrap();
        let result = subset.decode(input, &mut registry, &mut buffers, &mut 0).unwrap();
        assert_eq!(field(&result, "z"), Value::Bool(true));
        let Value::Object(out) = result else { panic!() };
        assert!(out.borrow().properties.find("y").is_none());
    }

    #[test]
    fn projected_nullable_binary_and_arrays_validate_without_backings() {
        // {x: number, b: Base64 | null, a: number[] | null}
        let s = schema(&[
            &[2], &[14], &[0], &[9, 2, 0, 1, 0, 2, 0], &[5, 0, 0],
            &[9, 2, 0, 4, 0, 2, 0], &[6, 3, 0, 1, 0, b'x', 0, 0, 0,
                1, 0, b'b', 3, 0, 0, 1, 0, b'a', 5, 0, 0],
        ]);
        let plan = project(&s, 3, 1).unwrap();
        for input in [r#"{"x":1,"b":"\/w==","a":[1,2]}"#, r#"{"x":1,"b":null,"a":null}"#] {
            let mut r = Registry::default();
            let mut b = crate::buffers::Registry::default();
            let mut other = 0;
            let value = plan.decode(input, &mut r, &mut b, &mut other).unwrap();
            assert_eq!(value, Value::Number(1.0));
            assert_eq!((r.storage_bytes(), b.storage_bytes(), other), (0, 0, 0));
        }
        for input in [
            r#"{"x":1,"b":"AB==","a":[]}"#,
            r#"{"x":1,"b":"QQ==","a":[false]}"#,
            r#"{"x":1,"b":"QQ==","a":false}"#,
            &format!(r#"{{"x":1,"b":"{}","a":null}}"#, "AAAA".repeat(MAX_DECODED / 3 + 1)),
        ] {
            let a = parse(&s, input).unwrap_err();
            let b = parse(&plan, input).unwrap_err();
            assert_eq!((a.code, a.path, a.offset), (b.code, b.path, b.offset));
        }
    }

    #[test]
    fn projected_nested_objects_and_arrays_keep_paths_and_limits() {
        // {x: number, rows: {id: number}[]}
        let s = schema(&[
            &[2], &[6, 1, 0, 2, 0, b'i', b'd', 0, 0, 0], &[5, 1, 0],
            &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 4, 0, b'r', b'o', b'w', b's', 2, 0, 0],
        ]);
        let plan = project(&s, 3, 1).unwrap();
        assert_eq!(plan.flat_growth(32), Some(0));
        let mut r = Registry::default();
        let before = r.storage_bytes();
        let input = r#"{"rows":[{"id":1},{"id":2}],"x":5}"#;
        assert_eq!(plan.decode(input, &mut r, &mut crate::buffers::Registry::default(), &mut 0).unwrap(),
                   Value::Number(5.0));
        assert_eq!(r.storage_bytes(), before);
        for bad in [
            r#"{"x":2,"rows":[{"id":1},{"id":false}]}"#,
            r#"{"x":2,"rows":[{}]}"#,
            r#"{"x":2,"rows":[{"id":1,"id":1}]}"#,
            &format!(r#"{{"x":1,"rows":[{}]}}"#, [r#"{"id":1}"#; 130].join(",")),
        ] {
            let a = parse(&s, bad).unwrap_err();
            let b = parse(&plan, bad).unwrap_err();
            assert_eq!((a.code, a.path, a.offset), (b.code, b.path, b.offset));
        }
    }

    #[test]
    fn rejects_corrupted_field_actions_ordinals_and_forward_references() {
        let s = device_schema(true);
        let at = 4 + 3 + 3;
        for (relative, replacement) in [
            (3, 3), // forward child
            (4, 1), // duplicated ordinal
            (4, 3), // out of range
            (5, 0), // partial flat layout
            (5, 128), // high bit is reserved for explicit leaf actions
            (5, 129),
            (5, 131), // optional text action on number
            (5, 3), // number misread as text
            (5, 255),
            (8, b'x'), // duplicate name
            (8, b'a'), // incorrect sort order
            (8, b'"'), // a raw quote cannot occur in an ordered key
        ] {
            let mut bytes = s.bytes().to_vec();
            bytes[at + relative] = replacement;
            assert!(Schema::parse(&bytes).is_err(), "{bytes:?}");
        }
    }

    #[test]
    fn numeric_runs_and_cached_orders_check_every_key_and_optional_boundary() {
        // a, b?, c?, d, e, f, g, h?. The b/c hints skip to d, which
        // starts a run of four required numeric fields.
        let flags = [2, 146, 138, 26, 2, 2, 2, 130];
        let mut object = vec![15, 8, 0];
        for (i, flag) in flags.into_iter().enumerate() {
            object.extend_from_slice(&[1, 0, b'a' + i as u8, 0, i as u8, flag]);
        }
        let s = schema(&[&[2], &object]);
        for (i, malformed) in [
            (0, 10),  // numeric run crosses an optional
            (1, 138), // skip ends on another optional
            (2, 146), // skip crosses a required key
            (3, 42),  // run exceeds the schema
            (3, 8),   // metadata on a general action
            (7, 138), // skip exceeds the schema
        ] {
            let mut wire = s.bytes().to_vec();
            wire[5 + 3 + i * 6 + 5] = malformed;
            assert!(Schema::parse(&wire).is_err());
        }
        let Node::Object(node) = s.nodes.last().unwrap() else { panic!() };
        let plan = node.direct.as_deref().unwrap();
        let input = |keys: &str, base: usize| {
            let fields = keys.chars().enumerate().map(|(i, c)| format!(r#""{c}":{}"#, i + base))
                .collect::<Vec<_>>();
            format!("{{{}}}", fields.join(","))
        };
        let mut registry = Registry::default();
        let mut held = Vec::new();
        for (base, keys) in [
            "abcdefgh", "adefg", "adefg", "adegf", "abcdefgh", "abcdefg",
            "gfeda", "gfeda", "gfedah", "gfeda", "gfeadc", "acdefg", "acdefg",
        ].into_iter().enumerate() {
            let text = input(keys, base);
            let mut decoder = Decoder {
                cursor: Cursor { text: &text, pos: 1 }, schema: &s, registry: &mut registry,
                buffers: &mut crate::buffers::Registry::default(), other: 0, dynamic: false,
                values: keys.len(), bytes: MAX_DECODED,
            };
            let value = decoder.flat_object(&node.fields, plan).unwrap().unwrap();
            assert_eq!(decoder.values, 0);
            assert_eq!(decoder.cursor.pos, text.len());
            if keys != "abcdefgh" {
                let alt = plan.alternate.as_ref().unwrap().borrow();
                assert_eq!(usize::from(alt.len), keys.len());
                assert!(alt.indices[..keys.len()].iter().copied().eq(keys.bytes().map(|b| b - b'a')));
            }
            held.push((keys, value));
        }
        for (base, (keys, value)) in held.iter().enumerate() {
            let Value::Object(obj) = value else { panic!() };
            for (i, c) in keys.chars().enumerate() {
                let key = c.to_string();
                assert_eq!(obj.borrow().properties.find(&key), Some(i));
                assert_eq!(field(value, &key), Value::Number((i + base) as f64));
            }
        }
        // Changing a previously cached suffix must reconstruct the seen
        // bits. The old shape cannot hide duplicates or supply missing keys.
        for (keys, code) in [("acdefa", "duplicate"), ("acdef", "missing"), ("acdefgg", "duplicate")] {
            let error = parse(&s, &input(keys, 0)).unwrap_err();
            assert_eq!(error.code, code);
        }
        parse(&s, &input("acdefg", 0)).unwrap();
    }

    #[test]
    fn wide_flat_slots_keep_the_wire_permutation_and_error_boundaries() {
        let make = |planned: bool, optional: bool| {
            let mut object = vec![if planned { 15 } else { 6 }, 64, 0];
            for i in 0..64u8 {
                object.extend_from_slice(&[3, 0]);
                object.extend_from_slice(format!("f{i:02}").as_bytes());
                let child = u8::from(i == 7);
                let flag = u8::from(optional && i % 4 == 1);
                let action = if planned { (2 + child) | (flag << 7) } else { flag };
                object.extend_from_slice(&[child, if planned { i } else { 0 }, action]);
            }
            schema(&[&[2], &[3], &object])
        };
        let input = |indices: Vec<u8>| {
            let pairs = indices.into_iter().map(|i| {
                if i == 7 { r#""f07":"\u6771""#.to_owned() } else { format!(r#""f{i:02}":{i}"#) }
            }).collect::<Vec<_>>();
            format!("{{{}}}", pairs.join(","))
        };
        let ordered = input((0..64).collect());
        let reversed = input((0..64).rev().collect());
        let escaped = reversed.replace("f63", "\\u006663");
        let tail = input((0..62).chain([63, 62]).collect());
        let sparse = input((0..64).filter(|i| i % 4 != 1).collect());
        let sparse_rev = input((0..64).rev().filter(|i| i % 4 != 1).collect());
        let duplicate = input((0..62).chain([63, 63]).collect());
        let missing = input((0..63).collect());
        let wrong = reversed.replace("\"f32\":32", "\"f32\":false");
        let malformed = tail.replace("\"f62\":62", "\"f62\" 62");
        let unknown = ordered.replace('}', ",\"extra\":[7]}");
        let observe = |schema: &Schema, registry: &mut Registry, text: &str, other| {
            let result = schema.decode(text, registry, &mut crate::buffers::Registry::default(), &mut { other });
            result.map(|v| (registry.operation(128, &[&v], 0).unwrap(), registry.storage_bytes()))
                .map_err(|e| (e.code, e.path, e.offset, e.fatal))
        };
        for optional in [false, true] {
            let planned = make(true, optional);
            let plain = make(false, optional);
            let Node::Object(object) = planned.nodes.last().unwrap() else { panic!() };
            let plan = object.direct.as_deref().unwrap();
            let mut a = Registry::default();
            let mut b = Registry::default();
            // Check the fast path itself. A decoder that always fell back
            // would also pass the external parity checks below.
            let mut held = Vec::new();
            for text in [&reversed, &ordered, &tail, &escaped, &sparse, &sparse_rev] {
                let partial = text == &sparse || text == &sparse_rev;
                if partial && !optional { continue; }
                let count = if partial { 48 } else { 64 };
                let mut decoder = Decoder {
                    cursor: Cursor { text, pos: 1 }, schema: &planned, registry: &mut a,
                    buffers: &mut crate::buffers::Registry::default(), other: 0, dynamic: false,
                    values: count, bytes: MAX_DECODED,
                };
                let value = decoder.flat_object(&object.fields, plan).unwrap().unwrap();
                assert_eq!(decoder.values, 0);
                assert_eq!(decoder.cursor.pos, text.len());
                assert_eq!(field(&value, "f63"), Value::Number(63.0));
                held.push(value);
            }
            drop(held);
            assert_eq!(a.storage_bytes(), 0);
            let (_, charge) = observe(&plain, &mut b, if optional { &sparse } else { &ordered }, 0).unwrap();
            let quota = crate::MAX_STRING_STORAGE_BYTES - charge;
            for text in [&unknown, &ordered, &sparse, &reversed, &sparse_rev, &tail, &escaped,
                &duplicate, &missing, &malformed, &wrong, &ordered]
            {
                for other in [0, quota, quota + 1] {
                    assert_eq!(observe(&planned, &mut a, text, other), observe(&plain, &mut b, text, other),
                        "optional={optional} other={other} {text}");
                }
            }
        }
    }

    #[test]
    fn flat_growth_bounds_retained_bytes_across_ordered_and_fallback_paths() {
        let planned = device_schema(true);
        assert!(device_schema(false).flat_growth(80).is_none());
        assert!(schema(&[&[2]]).flat_growth(80).is_none());
        let mut registry = Registry::default();
        let mut buffers = crate::buffers::Registry::default();
        let mut owners = Vec::new();
        for input in [
            r#"{"x":1,"y":"😃","z":false}"#,
            r#"{"z":true,"x":42,"y":"hello"}"#,
            r#"{"x":0,"\u0079":"\uD83D\uDE03","z":true}"#,
            r#"{"x":1,"y":"a","z":true,"skip":[{"a":0}]}"#,
        ] {
            let initial = registry.storage_bytes();
            let bound = planned.flat_growth(input.len()).unwrap();
            owners.push(planned.decode(input, &mut registry, &mut buffers, &mut 0).unwrap());
            let actual = registry.storage_bytes() - initial;
            assert!(actual > 0 && actual <= bound, "{actual} / {bound} for {input}");
        }
        drop(owners);
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[test]
    fn flat_slots_preserve_identity_owner_charge_and_input_validation() {
        use crate::object_shapes::Properties;
        use std::rc::Rc;
        let planned = device_schema(true);
        let plain = device_schema(false);
        let mut a = Registry::default();
        let mut b = Registry::default();
        let read = |s: &Schema, input: &str, r: &mut Registry, other| {
            s.decode(input, r, &mut crate::buffers::Registry::default(), &mut { other })
        };
        let shape = |v: &Value| {
            let Value::Object(object) = v else { panic!() };
            let owner = object.borrow();
            let Properties::Shaped { shape, .. } = &owner.properties else { panic!() };
            shape.clone()
        };
        let input = r#"{"x":-0,"y":"lamp","z":true}"#;
        let x = read(&planned, input, &mut a, 0).unwrap();
        let cost = a.storage_bytes();
        let y = read(&planned, r#" { "x" : 1.5, "y":"🚀\u00e9", "z" : false } "#, &mut a, 0).unwrap();
        assert_ne!(x, y);
        assert!(Rc::ptr_eq(&shape(&x), &shape(&y)));
        assert_eq!(field(&x, "y"), Value::String("lamp".into()));
        assert_eq!(field(&y, "y"), Value::String("🚀é".into()));
        assert_eq!(field(&y, "x"), Value::Number(1.5));
        assert!(matches!(field(&x, "x"), Value::Number(v) if v.is_sign_negative()));
        assert_eq!(field(&y, "z"), Value::Bool(false));
        let z = read(&planned, input, &mut b, 0).unwrap();
        assert!(!Rc::ptr_eq(&shape(&x), &shape(&z)));
        drop((x, y, z));
        assert_eq!(a.storage_bytes(), 0);
        assert_eq!(b.storage_bytes(), 0);
        let quota = crate::MAX_STRING_STORAGE_BYTES - cost;
        for other in [0, quota, quota + 1, crate::MAX_STRING_STORAGE_BYTES] {
            for text in [
                input,
                r#"{"x":0,"z":true,"y":"a"}"#,
                r#"{"z":true,"y":"lamp","x":-0}"#,
                r#"{"\u0079":"a","x":1,"z":false}"#,
                r#"{"x" "y":"a","z":false,"x":1}"#,
                r#"{"x":1,"y" "z":false,"y":"a"}"#,
                r#"{"z":true,"y":"a","z":false}"#,
                r#"{"y":"a","x":1,"z":"wrong"}"#,
                r#"{"x":1,"y":"a","z":true,"z":false}"#,
                r#"{"x":1,"y":"a","z":true,"skip":[{"a":0}]}"#,
                r#"{"x":1,"y":"a","\u007a":false}"#,
                r#"{"x":1,"y":"a","z":truE}"#,
                r#"{"x":1,"y":"a","z":trueX}"#,
                r#"{"x":1,"y":"a","z":1}"#,
                r#"{"x":1,"y":"a"}"#,
                r#"{"x":01,"y":"a","z":false}"#,
                r#"{"x":1e999,"y":"a","z":false}"#,
                r#"{"x":1,"y":"\uD800","z":false}"#,
            ] {
                let result = |s: &Schema, r: &mut Registry| {
                    let value = read(s, text, r, other);
                    value.map(|v| (r.operation(128, &[&v], 0).unwrap(), r.storage_bytes()))
                        .map_err(|e| (e.fatal, e.code, e.offset, e.path))
                };
                assert_eq!(result(&planned, &mut a), result(&plain, &mut b), "{text} {other}");
            }
        }
    }

    #[cfg(feature = "reuse-json-block")]
    #[test]
    fn flat_reuse_parses_fresh_values_with_other_live_owners() {
        let schema = device_schema(true);
        let inputs = [r#"{"x":7,"y":"lamp","z":true}"#, r#"{"x":8,"y":"desk","z":false}"#];
        let iterations = std::env::var("UVM_JSON_BENCH_ITERATIONS").ok()
            .and_then(|v| v.parse::<usize>().ok()).unwrap_or(16).clamp(2, 500_000);
        for count in [0, 192] {
            let mut registry = Registry::default();
            let mut buffers = crate::buffers::Registry::default();
            let roots: Vec<_> = (0..count).map(|_| registry.new_object(None, 0).unwrap()).collect();
            let initial = registry.storage_bytes();
            let mut previous = None;
            let started = std::time::Instant::now();
            for i in 0..iterations {
                let text = std::hint::black_box(inputs[i % 2]);
                let value = schema.decode(text, &mut registry, &mut buffers, &mut 0).unwrap();
                if i < 2 {
                    assert_eq!(field(&value, "y"), Value::String(if i == 0 { "lamp" } else { "desk" }.into()));
                }
                let Value::Object(owner) = value else { panic!() };
                let address = std::rc::Rc::as_ptr(&owner);
                assert_eq!(*previous.get_or_insert(address), address);
                registry.recycle_json(owner);
            }
            let elapsed = started.elapsed();
            if iterations > 16 {
                eprintln!("flat JSON with {count} other owners: {} ns/parse", elapsed.as_nanos() / iterations as u128);
            }
            assert_eq!(registry.storage_bytes(), initial);
            assert_eq!(registry.container_slots(), roots.len());
        }
    }

    #[test]
    fn nested_direct_records_match_incremental_order_charges_and_error_precedence() {
        let make = |planned| {
            let object = if planned {
                [15, 3, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 2, 1, 0, 1, 0, b'z', 1, 2, 0]
            } else {
                [6, 3, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 2, 0, 0, 1, 0, b'z', 1, 0, 0]
            };
            schema(&[&[3], &[2], &[5, 1, 0], &object])
        };
        let direct = make(true);
        let incremental = make(false);
        let observe = |schema: &Schema, text: &str, other| {
            let mut registry = Registry::default();
            let result = schema.decode(text, &mut registry, &mut crate::buffers::Registry::default(), &mut { other });
            match result {
                Ok(value) => {
                    let Value::Object(object) = &value else { panic!() };
                    let borrow = object.borrow();
                    if let crate::object_shapes::Properties::Shaped { shape, slots } = &borrow.properties {
                        assert_eq!(shape.keys().len(), slots.len());
                    }
                    drop(borrow);
                    Ok((registry.operation(128, &[&value], 0).unwrap(), registry.storage_bytes()))
                }
                Err(e) => {
                    assert_eq!(registry.storage_bytes(), 0);
                    Err((e.code, e.path, e.offset, e.fatal))
                }
            }
        };
        let canonical = r#"{"x":"lamp","y":[1,2,3],"z":9}"#;
        let (_, bytes) = observe(&direct, canonical, 0).unwrap();
        let quota = crate::MAX_STRING_STORAGE_BYTES - bytes;
        for other in [0, quota - 1, quota, quota + 1, quota + 64] {
            for text in [
                canonical,
                r#"{"x":"abc","z":9,"y":[-0]}"#,
                r#"{"y":[],"x":"hi","z":-1}"#,
                r#"{"x":"lamp","skip":{"k":"v"},"\u0079":[1,2,3],"z":9}"#,
                r#"{"x":"lamp","y":[1,2],"y":[0],"z":9}"#,
                r#"{"x":"lamp","y":[1,2],"z":null}"#,
                r#"{"x":"lamp","y":[1,2]}"#,
                r#"{"x":"lamp","y":[1,2,]}"#,
                r#"{"x":"lamp","y":[1,2,"oops"]}"#,
            ] {
                assert_eq!(observe(&direct, text, other), observe(&incremental, text, other), "{text} {other}");
            }
        }
    }

    #[test]
    fn nested_optional_shape_preserves_absence_order_and_quota() {
        let make = |planned| {
            let row = if planned {
                [15, 3, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 2, 1, 0, 1, 0, b'z', 1, 2, 1]
            } else {
                [6, 3, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 2, 0, 0, 1, 0, b'z', 1, 0, 1]
            };
            schema(&[&[3], &[2], &[5, 1, 0], &row])
        };
        let planned = make(true);
        let plain = make(false);
        let Node::Object(object) = planned.nodes.last().unwrap() else { panic!() };
        assert_eq!(object.direct.as_ref().unwrap().shape_len, 2);
        assert!(planned.flat_growth(200).is_none());
        let observe = |schema: &Schema, text: &str, other| {
            let mut registry = Registry::default();
            let mut buffers = crate::buffers::Registry::default();
            let result = schema.decode(text, &mut registry, &mut buffers, &mut { other });
            result.map(|v| {
                let Value::Object(object) = &v else { panic!() };
                if let crate::object_shapes::Properties::Shaped { shape, slots } = &object.borrow().properties {
                    assert_eq!(shape.keys().len(), slots.len());
                }
                (registry.operation(128, &[&v], 0).unwrap(), registry.storage_bytes())
            }).map_err(|e| {
                assert_eq!(registry.storage_bytes(), 0);
                (e.code, e.path, e.offset, e.fatal)
            })
        };
        let canonical = r#"{"x":"東京","y":[1,2,3]}"#;
        let quota = crate::MAX_STRING_STORAGE_BYTES - observe(&plain, canonical, 0).unwrap().1;
        for text in [
            canonical,
            r#"{"x":"東京","y":[1,2,3],"z":42}"#,
            r#"{"y":[],"x":"hi"}"#,
            r#"{"x":"a","z":1,"y":[7]}"#,
            r#"{"z":2,"x":"a","y":[7]}"#,
            r#"{"x":"a","a":"b","\u0079":[]}"#,
            r#"{"x":"a","z":1}"#,
            r#"{"x":"a","y":[],"z":1,"z":2}"#,
            r#"{"x":"a","y":[true],"z":1}"#,
        ] {
            for other in [0, quota - 1, quota, quota + 1, crate::MAX_STRING_STORAGE_BYTES] {
                assert_eq!(observe(&planned, text, other), observe(&plain, text, other), "{text} {other}");
            }
        }
    }

    #[test]
    fn escaped_text_keeps_exact_hash_across_the_deferred_prefix() {
        for prefix in 0..=17 {
            let head = "x".repeat(prefix);
            for (escape, plain) in [(r#"\u6771"#, "東"), (r#"\ud83d\ude80"#, "🚀"), (r#"\n"#, "\n")] {
                let input = format!(r#""{head}{escape}",0"#);
                let expected = format!("{head}{plain}");
                let mut probe = Cursor { text: &input, pos: 0 };
                assert!(probe.escaped_text(expected.len() - 1).is_none());
                assert_eq!(probe.pos, 0);
                let actual = probe.escaped_text(expected.len()).unwrap();
                assert_eq!(&*actual, expected.as_str());
                assert_eq!(&input[probe.pos..], ",0");
                assert_eq!(actual.utf16_len(), expected.encode_utf16().count());
                let reference = crate::Str::from(expected.as_str());
                assert_eq!(actual.fingerprint(), reference.fingerprint());
                assert_eq!(actual.fingerprint(), reference.fingerprint());
            }
        }
    }

    #[test]
    fn long_unicode_text_matches_general_unescape_and_preserves_failures() {
        for prefix in [0, 1, 15, 16, 17, 257] {
            let prefix = "x".repeat(prefix);
            let wire = r#"a\"é\u0000\u007F\u0080\u07ff\u0800\u6771\u4eac\ud83d\ude80\n🔥"#.repeat(64);
            let input = format!(" \"{prefix}{wire}\",next");
            let src = Cursor { text: &input, pos: 1 };
            let mut fallback = src;
            let decoded = fallback.quoted(Some(MAX_DECODED)).unwrap();
            let mut probe = src;
            assert!(probe.escaped_text(decoded.len() - 1).is_none());
            assert_eq!(probe.pos, src.pos);
            let text = probe.escaped_text(decoded.len()).unwrap();
            assert_eq!(probe.pos, fallback.pos);
            assert_eq!(&*text, decoded.as_ref());
            assert_eq!(text.utf16_len(), decoded.encode_utf16().count());
            assert_eq!(text.fingerprint(), crate::Str::from(decoded.as_ref()).fingerprint());
        }
        let prefix = r#"\u6771"#.repeat(128);
        for tail in [r#"\u-123""#, r#"\udc00""#, r#"\ud800""#, r#"\ud800\u0041""#, "\\", "\n", "é"] {
            let input = format!("\"{prefix}{tail}");
            let mut probe = Cursor { text: &input, pos: 0 };
            let mut general = probe;
            assert!(probe.escaped_text(MAX_DECODED).is_none());
            assert_eq!(probe.pos, 0);
            let expected = general.quoted(Some(MAX_DECODED)).unwrap_err();
            let actual = probe.owned_text(MAX_DECODED).unwrap_err();
            assert_eq!((expected.code, expected.offset), (actual.code, actual.offset));
        }
        for i in 0u8..=255 {
            let text = format!("000{}", char::from(i));
            let mut cursor = Cursor { text: &text, pos: 0 };
            assert_eq!(cursor.hex().ok(), char::from(i).to_digit(16));
        }
    }

    #[test]
    fn ordered_keys_preserve_escaped_names_input_order_and_failure_charges() {
        let s = schema(&[
            &[2],
            &[3],
            &[1],
            &[
                6, 3, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 1, 0, 0, 1, 0, b'z', 2, 0, 0,
            ],
        ]);
        let mut cost = None;
        for (input, first) in [
            (r#"{"x":-0,"y":"lamp","z":true}"#, "x"),
            (r#"{"z":true,"y":"lamp","\u0078":-0}"#, "z"),
            (r#"{"xx":false,"x":-0,"y":"l\u0061mp","z":true}"#, "x"),
        ] {
            let mut registry = Registry::default();
            let value = s
                .decode(
                    input,
                    &mut registry,
                    &mut crate::buffers::Registry::default(),
                    &mut 0,
                )
                .unwrap();
            assert!(matches!(field(&value,"x"),Value::Number(n) if n.is_sign_negative()));
            assert!(matches!(field(&value,"y"),Value::String(t) if t.as_ref() == "lamp"));
            let Value::Object(obj) = &value else { panic!() };
            assert_eq!(obj.borrow().properties.find(first), Some(0));
            let bytes = registry.storage_bytes();
            assert_eq!(*cost.get_or_insert(bytes), bytes);
            drop(value);
            assert_eq!(registry.storage_bytes(), 0);
        }
        // A previously seen key can occur exactly at its expected ordinal.
        let dupe = parse(&s, r#"{"y":"a","y":"b"}"#).unwrap_err();
        assert_eq!(
            (dupe.code, dupe.offset, dupe.path.as_str()),
            ("duplicate", 9, "$.y")
        );
        let mut registry = Registry::default();
        let mut other = crate::MAX_STRING_STORAGE_BYTES - cost.unwrap() + 1;
        let err = s
            .decode(
                r#"{"x":-0,"y":"lamp","z":true}"#,
                &mut registry,
                &mut crate::buffers::Registry::default(),
                &mut other,
            )
            .unwrap_err();
        assert!(err.fatal.is_some());
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[test]
    fn planned_utf8_keys_match_literal_and_escaped_spellings_without_retaining_input() {
        let s = schema(&[&[3], &[15, 1, 0, 2, 0, 0xc3, 0xa9, 0, 0, 3]]);
        let mut registry = Registry::default();
        for input in [r#"{"é":"lamp"}"#, r#"{"\u00e9":"lamp"}"#] {
            let text = String::from(input);
            let value = s
                .decode(&text, &mut registry, &mut crate::buffers::Registry::default(), &mut 0)
                .unwrap();
            drop(text);
            assert_eq!(field(&value, "é"), Value::String("lamp".into()));
        }
        for (input, code, offset) in [
            (r#"{"é":"lamp"}!"#, "syntax", 13),
            (r#"{"é":"lamp","\u00e9":"again"}"#, "duplicate", 13),
            (r#"{"é":false}"#, "kind", 6),
            ("   []", "kind", 3),
        ] {
            let error = parse(&s, input).unwrap_err();
            assert_eq!((error.code, error.offset), (code, offset));
        }
    }

    #[test]
    fn schema_keys_that_require_escaping_never_match_invalid_input() {
        for (key, good, bad) in [
            (b'"', r#"{"\"":1}"#, r#"{""":1}"#),
            (b'\\', r#"{"\\":1}"#, r#"{"\":1}"#),
            (b'\n', r#"{"\n":1}"#, "{\"\n\":1}"),
        ] {
            let s = schema(&[&[2], &[6, 1, 0, 1, 0, key, 0, 0, 0]]);
            parse(&s, good).unwrap();
            assert_eq!(parse(&s, bad).unwrap_err().code, "syntax");
        }
    }

    #[test]
    fn packed_record_retains_exact_integer_bits() {
        let s = schema(&[
            &[4, 7],
            &[4, 8],
            &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 1, 0, 0],
        ]);
        for text in [
            r#"{"x":18446744073709551615,"y":-9223372036854775808}"#,
            r#"{"y":-9223372036854775808,"x":18446744073709551615}"#,
        ] {
            let mut registry = Registry::default();
            let v = s
                .decode(
                    text,
                    &mut registry,
                    &mut crate::buffers::Registry::default(),
                    &mut 0,
                )
                .unwrap();
            assert!(matches!(
                field(&v, "x"),
                Value::Primitive(7, crate::primitives::Bits(u64::MAX))
            ));
            assert!(matches!(
                field(&v, "y"),
                Value::Primitive(8, crate::primitives::Bits(0x8000_0000_0000_0000))
            ));
            if text.starts_with("{\"x") {
                let Value::Object(obj) = v else { panic!() };
                assert!(obj.borrow().properties.is_packed());
            }
        }
        for (kind, text) in [
            (1, "256"),
            (2, "-129"),
            (7, "18446744073709551616"),
            (8, "1e0"),
            (9, "1e39"),
            (10, "1e309"),
        ] {
            assert_eq!(
                parse(&schema(&[&[4, kind]]), text).unwrap_err().code,
                "range"
            );
        }
        assert_eq!(parse(&schema(&[&[2]]), "1e309").unwrap_err().code, "range");
    }

    #[test]
    fn discarded_subtrees_validate_syntax_without_managed_allocations() {
        let s = schema(&[&[1], &[6, 1, 0, 1, 0, b'x', 0, 0, 0]]);
        let mut registry = Registry::default();
        let text = format!(
            r#"{{"z":[{{"data":"{}"}},null,-12.5e-2,[]],"x":true}}"#,
            "\\u006A".repeat(9000)
        );
        let obj = s
            .decode(
                &text,
                &mut registry,
                &mut crate::buffers::Registry::default(),
                &mut 0,
            )
            .unwrap();
        // The one packed scalar leaf is registered but never advances the GC
        // interval. No object or array is built for the skipped subtree.
        assert_eq!(registry.objects.len(), 1);
        assert!(registry.arrays.is_empty());
        assert_eq!(registry.allocations, 0);
        assert_eq!(field(&obj, "x"), Value::Bool(true));
        for bad in [
            "[1,]",
            r#"{"x":1,}"#,
            r#""\ud800""#,
            r#""\u+123""#,
            "1.e3",
            "01",
            "[[]{}]",
        ] {
            let text = format!(r#"{{"skip":{bad},"x":true}}"#);
            let err = parse(&s, &text).unwrap_err();
            assert_eq!(err.code, "syntax", "{bad}");
            assert_eq!(err.path, "$.skip");
        }
        let mut reject = s.bytes().to_vec();
        reject[1] = 1;
        assert_eq!(
            parse(&Schema::parse(&reject).unwrap(), &text)
                .unwrap_err()
                .code,
            "kind"
        );
    }

    #[test]
    fn declared_key_errors_have_utf8_offsets_and_paths() {
        let s = schema(&[
            &[3],
            &[1],
            &[6, 2, 0, 1, 0, b'x', 0, 0, 0, 1, 0, b'y', 1, 0, 1],
            &[5, 2, 0],
        ]);
        assert!(parse(&s, r#"[{"x":"\ud83d\ude00"}]"#).is_ok());
        for (text, code, path, offset) in [
            (r#"[{}]"#, "missing", "$[0].x", 2),
            (r#"[{"x":null}]"#, "kind", "$[0].x", 6),
            (r#"[{"x":"a","y":null}]"#, "kind", "$[0].y", 14),
            (
                "[{\"x\":\"\u{00e9}\",\"\\u0078\":\"b\"}]",
                "duplicate",
                "$[0].x",
                11,
            ),
        ] {
            let err = parse(&s, text).unwrap_err();
            assert_eq!(
                (err.code, err.path.as_str(), err.offset),
                (code, path, offset)
            );
        }
    }

    #[test]
    fn bounds_diagnostics_and_rejects_bad_escapes_on_character_boundaries() {
        let s = schema(&[&[1], &[7, 0, 0], &[5, 1, 0]]);
        let key = "\u{1F600}".repeat(1024);
        let input = format!(r#"[{{"{key}":0}}]"#);
        let e = parse(&s, &input).unwrap_err();
        assert_eq!((e.code, e.offset), ("kind", input.find('0').unwrap()));
        assert!(e.path.starts_with("$[0].\u{1F600}") && e.path.ends_with("..."));
        assert!(e.path.len() <= 128);
        let over = format!(r#"[{{"{key}x":true}}]"#);
        assert_eq!(parse(&s, &over).unwrap_err().code, "limit");
        let dynamic = schema(&[&[10]]);
        for bad in [
            "\"\\\u{00e9}\"",
            "\"\\u1\u{00e9}00\"",
            "\"\\ud83d\u{1F600}\"",
            r#""\u+041""#,
            r#""\u00g0""#,
            "tru\u{00e9}",
        ] {
            let e = parse(&dynamic, bad).unwrap_err();
            assert_eq!(e.code, "syntax");
            assert!(bad.is_char_boundary(e.offset));
        }
        let long = format!(r#"{{"{}":?}}"#, "\u{00E9}".repeat(8188));
        let e = parse(&dynamic, &long).unwrap_err();
        assert_eq!(e.code, "syntax");
        assert!(e.path.len() <= 128 && e.path.ends_with("..."));
        assert_eq!(e.offset, long.find('?').unwrap());
    }

    #[test]
    fn integer_groups_match_signed_and_unsigned_wire_ranges() {
        for kind in 1..=8 {
            let node = Node::Primitive(kind);
            let width = primitives::width(kind).unwrap();
            let max = (1i128 << (width - u32::from(kind & 1 == 0))) - 1;
            let min = if kind & 1 == 0 { -max - 1 } else { 0 };
            for value in [
                min - 1, min, min + 1, -1, 0, 1, 999_999_999, 1_000_000_001,
                9_007_199_254_740_993, 999_999_999_999_999_999, 1_000_000_000_000_000_000,
                9_999_999_999_999_999_999, 10_000_000_000_000_000_001, max - 1, max, max + 1,
            ] {
                let input = format!("[{value}]");
                let mut c = Cursor { text: &input, pos: 1 };
                let fast = c.primitive_number(kind);
                match numeric(&input[1..input.len() - 1], &node, 1) {
                    Ok(Value::Primitive(_, expected)) => {
                        let actual = fast.unwrap();
                        assert_eq!((actual.kind, actual.bits), (kind, expected.0), "{input}");
                        assert_eq!(c.pos, input.len() - 1);
                    }
                    Err(_) => {
                        assert!(fast.is_none(), "{input}");
                        assert_eq!(c.pos, 1);
                    }
                    _ => unreachable!(),
                }
            }
        }
        let s = schema(&[&[4, 7]]);
        for (text, code, at) in [
            ("-0", "range", 0),
            ("1e0", "range", 0),
            ("1.0", "range", 0),
            ("18446744073709551616", "range", 0),
            ("123456789012345678901", "range", 0),
            ("18446744073709551616e+", "syntax", 22),
            ("-01", "syntax", 2),
        ] {
            let err = parse(&s, text).unwrap_err();
            assert_eq!((err.code, err.offset), (code, at), "{text}");
        }
    }

    #[test]
    fn short_float_leaves_match_wire_rounding_at_every_decimal_scale() {
        let mut seed = 17u32;
        for places in 0..=8 {
            for i in 0..320 {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                // Include powers of two, exact dyadics and general decimal fractions.
                let n = match i {
                    0 => 0,
                    1..=30 => 1 << (i - 1),
                    31..=33 => (1 << 24) + i - 32,
                    34..=63 => i * 5u32.pow(places),
                    _ => seed % 1_000_000_000,
                };
                let mut literal = format!("{n:0width$}", width = places as usize + 1);
                if places != 0 {
                    literal.insert(literal.len() - places as usize, '.');
                }
                for sign in ["", "-"] {
                    let text = format!("{sign}{literal}");
                    let mut c = Cursor { text: &text, pos: 0 };
                    assert_eq!(c.short_number().unwrap().to_bits(), text.parse::<f64>().unwrap().to_bits());
                    assert_eq!(c.pos, text.len());
                    c.pos = 0;
                    if let Some(v) = c.primitive_number(9) {
                        assert_eq!(v.bits, u64::from(text.parse::<f32>().unwrap().to_bits()), "{text}");
                        assert_eq!(c.pos, text.len());
                    } else {
                        assert!(places != 0 && n > 1 << 24);
                        assert_eq!(c.pos, 0);
                    }
                }
            }
        }
    }

    #[test]
    fn short_exponents_round_once_and_preserve_the_delimiter() {
        for input in ["1.2e3", "1.2E-4", "-0e+9", "-0.0e-08", "1e-009", "4e9", "429496729e1",
            "1.2345678e+02", "-16777217e+0", "1.25e1", "0.00000001E+7"] {
            let text = format!("{input},0");
            let mut c = Cursor { text: &text, pos: 0 };
            assert_eq!(c.short_number().unwrap().to_bits(), input.parse::<f64>().unwrap().to_bits());
            assert_eq!(c.peek(), Some(b','));
            c.pos = 0;
            assert_eq!(c.primitive_number(9).unwrap().bits, u64::from(input.parse::<f32>().unwrap().to_bits()));
            assert_eq!(c.peek(), Some(b','));
        }
        let mut c = Cursor { text: "16777217e-1", pos: 0 };
        assert!(c.primitive_number(9).is_none()); // an inexact f32 numerator must fall back
        assert_eq!(c.pos, 0);
    }

    #[test]
    fn short_decimals_are_exact_and_failed_scans_never_advance() {
        for input in ["0.0", "-0.00", "-12.75", "0.12345678", "99999999.9", "1.005", "0.01"] {
            let mut c = Cursor { text: input, pos: 0 };
            assert_eq!(c.short_number().unwrap().to_bits(), input.parse::<f64>().unwrap().to_bits());
            assert_eq!(c.pos, input.len());
        }
        for input in ["-0.", "00.0", ".5", "1.000000000", "1e+10", "1E-10", "-1.2e", "1e+", "1e--2", "429496730e1"] {
            let mut c = Cursor { text: input, pos: 0 };
            assert_eq!(c.short_number(), None);
            assert_eq!(c.pos, 0);
        }
    }

    #[test]
    fn numeric_tag_cache_preserves_signed_zero_and_null_discriminators() {
        let mut token = Token::Number("-0");
        assert!(!token.matches(&Literal::Number(7.0)));
        assert!(matches!(token, Token::ComparedNumber(n) if n.is_sign_negative()));
        assert!(token.matches(&Literal::Number(0.0)));

        let s = schema(&[
            &[0],
            &[13, 0, 0, 0, 0, 0, 0, 0, 0],
            &[6, 1, 0, 1, 0, b't', 0, 0, 0],
            &[6, 1, 0, 1, 0, b't', 1, 0, 0],
            &[9, 2, 0, 2, 0, 3, 0],
        ]);
        parse(&s, r#"{"t":null}"#).unwrap();
        for input in [r#"{"t":-0}"#, r#"{"x":1,"t":-0e5}"#] {
            let mut registry = Registry::default();
            let output = s
                .decode(
                    input,
                    &mut registry,
                    &mut crate::buffers::Registry::default(),
                    &mut 0,
                )
                .unwrap();
            assert!(matches!(field(&output,"t"),Value::Number(n) if n.is_sign_negative()));
        }
        for (input, code, offset) in [
            (r#"{"t":1e309}"#, "variant", 5),
            (r#"{"t":1e+}"#, "syntax", 8),
            (r#"{"t":00}"#, "syntax", 6),
            (r#"{"t":null,"t":0}"#, "duplicate", 10),
        ] {
            let e = parse(&s, input).unwrap_err();
            assert_eq!((e.code, e.path.as_str(), e.offset), (code, "$.t", offset));
        }
    }

    #[test]
    fn tagged_union_discards_unselected_fields_and_accepts_late_tag() {
        let s = schema(&[
            &[8, 1, 0, b'a'],
            &[8, 1, 0, b'b'],
            &[2],
            &[6, 2, 0, 1, 0, b't', 0, 0, 0, 1, 0, b'x', 2, 0, 0],
            &[6, 1, 0, 1, 0, b't', 1, 0, 0],
            &[9, 2, 0, 3, 0, 4, 0],
        ]);
        for text in [r#"{"t":"a","x":3}"#, r#"{"x":3,"t":"a"}"#] {
            let mut registry = Registry::default();
            let value = s
                .decode(
                    text,
                    &mut registry,
                    &mut crate::buffers::Registry::default(),
                    &mut 0,
                )
                .unwrap();
            assert_eq!(field(&value, "x"), Value::Number(3.0));
        }
        assert!(parse(&s, r#"{"x":false,"t":"b"}"#).is_ok());
        for (text, code) in [
            (r#"{"t":"c"}"#, "variant"),
            (r#"{"x":1}"#, "missing"),
            (r#"{"t":"b","t":"a"}"#, "duplicate"),
        ] {
            let err = parse(&s, text).unwrap_err();
            assert_eq!((err.code, err.path.as_str()), (code, "$.t"));
        }
    }


    #[test]
    fn projected_dictionary_validates_unretained_values_before_and_after_indexing() {
        let full = schema(&[&[4, 1], &[7, 0, 0]]);
        let subset = nested_schema(&full, 6, 2, &[1, 0, 1, 0, b'z']).unwrap();
        assert!(subset.has_record());
        assert!(linked_json::FixedJsonSchema::registration(subset.bytes(), 100).unwrap()
            .contains("RecordSubset(0, &[S::text("));
        for bad in [&[0, 0][..], &[1, 0, 2, 0, b'z'], &[2, 0, 1, 0, b'z', 1, 0, b'z'],
            &[2, 0, 1, 0, b'z', 1, 0, b'a'], &[1, 0, 1, 0, 255]] {
            assert!(nested_schema(&full, 6, 2, bad).is_err());
        }
        for n in [6, 7, 8, 9, 254, 255] {
            let fields = (0..n).map(|i| format!(r#""k{i}":1"#)).collect::<Vec<_>>().join(",");
            for tail in [r#""z":17}"#, r#""k\u0030":"#, r#""extra":256}"#, r#""z":3}!"#] {
                let input = format!("{{{fields},{tail}");
                let error = |s: &Schema| parse(s, &input).err().map(|e| (e.code, e.path, e.offset));
                assert_eq!(error(&subset), error(&full), "{input}");
            }
        }
        let mut registry = Registry::default();
        let selected = subset.decode(r#"{"x":6,"z":17}"#, &mut registry,
            &mut crate::buffers::Registry::default(), &mut 0).unwrap();
        assert_eq!(field(&selected, "z"), Value::from(17u8));
        // Ordinary property reads still yield undefined, but the ignored
        // name and value are no longer retained as an empty placeholder.
        assert_eq!(registry.operation(1, &[&selected, &Value::String("x".into())], 0).unwrap(), Value::Undefined);
        let Value::Object(selected) = selected else { panic!("dictionary required") };
        assert_eq!(selected.borrow().properties.len(), 1);
        for input in [r#"{"z":1,"x":0,"\u007a":?}"#, r#"{"\u0078":1,"z":0,"x":?}"#,
            r#"{"x":1,"k":true}"#, r#"{"x":0,}"#, r#"{"x":256}"#] {
            let error = |s: &Schema| parse(s, input).err().map(|e| (e.code, e.path, e.offset));
            assert_eq!(error(&subset), error(&full), "{input}");
        }
        let text = schema(&[&[3], &[7, 0, 0]]);
        let mask = nested_schema(&text, 6, 2, &[1, 0, 1, 0, b'z']).unwrap();
        for size in [MAX_DECODED - 2, MAX_DECODED - 1, MAX_DECODED] {
            let input = format!(r#"{{"a":"{}","z":""}}"#, " ".repeat(size));
            let error = |s: &Schema| parse(s, &input).err().map(|e| (e.code, e.path, e.offset));
            assert_eq!(error(&mask), error(&text), "{size}");
        }
    }

    #[test]
    fn discarded_dictionary_validates_without_a_managed_owner() {
        let full = schema(&[
            &[4,1], &[7,0,0],
            &[6,2,0, 1,0,b'd',1,0,0, 1,0,b'n',0,0,0],
        ]);
        let scalar = project(&full, 3, 2).unwrap();
        let mut registry = Registry::default();
        let selected = scalar.decode(r#"{"d":{"hello":3,"world":5},"n":17}"#, &mut registry,
            &mut crate::buffers::Registry::default(), &mut 0).unwrap();
        assert_eq!(selected, Value::from(17u8));
        assert_eq!(registry.storage_bytes(), 0);
        for input in [r#"{"d":{"a":1,"\u0061":?},"n":1}"#, r#"{"n":4,"d":{"x":256}}"#,
            r#"{"n":4,"d":{"a":1,}}"#, r#"{"n":4,"d":[1]}"#] {
            let error = |s: &Schema| parse(s, input).err().map(|e| (e.code, e.path, e.offset));
            assert_eq!(error(&scalar), error(&full), "{input}");
        }
    }

    #[test]
    fn projected_union_keeps_input_diagnostics_when_discriminator_is_first_or_last() {
        let full = schema(&[
            &[8, 1, 0, b'a'], &[8, 1, 0, b'b'], &[4, 1],
            &[6, 2, 0, 1, 0, b't', 0, 0, 0, 1, 0, b'x', 2, 0, 0],
            &[6, 2, 0, 1, 0, b't', 1, 0, 0, 1, 0, b'x', 2, 0, 0],
            &[9, 2, 0, 3, 0, 4, 0],
        ]);
        let subset = nested_schema(&full, 4, 0b11_1000, &[2, 2]).unwrap();
        for text in [r#"{"t":"a","x":1}"#, r#"{"x":1,"t":"b"}"#,
            r#"{"t":"a","x":256}"#, r#"{"t":"c","x":0}"#, r#"{"x":2,"t":"a","t":"a"}"#,
            r#"{"t":"b","x":1}!"#, r#"{"t":"b","x":1,"x":"#] {
            let error = |s: &Schema| parse(s, text).err().map(|e| (e.code, e.path, e.offset));
            assert_eq!(error(&subset), error(&full), "{text}");
        }
    }

    #[test]
    fn record_dictionary_preserves_wire_order_duplicate_checks_and_mutations() {
        let s = schema(&[&[2], &[7, 0, 0]]);
        assert!(s.has_record());
        assert!(!schema(&[&[2]]).has_record());
        let mut registry = Registry::default();
        let mut buffers = crate::buffers::Registry::default();
        // The root consumes one of the 256 decoded values.
        let fields = (0..255).map(|i| format!(r#""p{i}":{i}"#)).collect::<Vec<_>>().join(",");
        let object = s.decode(&format!("{{{fields}}}"), &mut registry, &mut buffers, &mut 0).unwrap();
        let Value::Object(owner) = &object else { panic!() };
        let normal = registry.new_object(None, 0).unwrap();
        let Value::Object(reference) = &normal else { panic!() };
        for i in 0..255 {
            let key = format!("p{i}");
            let expected = Value::Number(i as f64);
            assert_eq!(field(&object, &key), expected);
            assert_eq!(owner.borrow().properties.get(i).unwrap().key, key);
            registry.put_data(reference, &key, expected, 0).unwrap();
        }
        assert_eq!(owner.borrow().properties.storage_bytes(), reference.borrow().properties.storage_bytes());
        assert!(owner.borrow().properties.find("absent").is_none());
        // Duplicate detection precedes the limit and value syntax, including escaped keys.
        let duplicate = format!("{{{fields},\"\\u007012\":?}}");
        assert_eq!(parse(&s, &duplicate).unwrap_err().code, "duplicate");
        assert_eq!(parse(&s, &format!("{{{fields},\"extra\":1}}")).unwrap_err().code, "limit");
        registry.put_data(owner, "p254", Value::Number(-1.0), 0).unwrap();
        registry.put_data(owner, "new", Value::Number(8.0), 0).unwrap();
        assert_eq!(field(&object, "p254"), Value::Number(-1.0));
        assert_eq!(field(&object, "new"), Value::Number(8.0));
        assert!(matches!(owner.borrow().properties, crate::object_shapes::Properties::Record(_)));
        // A descriptor change must preserve the new key and discard the compact index.
        let charge = owner.borrow().properties.storage_bytes();
        owner.borrow_mut().properties.dictionary()[1].writable = false;
        assert_eq!(owner.borrow().properties.storage_bytes(), charge);
        assert_eq!(field(&object, "new"), Value::Number(8.0));
        assert!(!owner.borrow().properties.get(1).unwrap().writable);
    }

    #[test]
    fn tuple_record_and_literal_union() {
        let mut number = vec![13];
        number.extend_from_slice(&42f64.to_le_bytes());
        let s = schema(&[
            &[0],
            &[12, 1],
            &number,
            &[9, 3, 0, 0, 0, 1, 0, 2, 0],
            &[7, 3, 0],
            &[11, 2, 0, 4, 0, 2, 0],
        ]);
        assert!(parse(&s, r#"[{"a":null,"b":true,"c":42},42]"#).is_ok());
        assert_eq!(
            parse(&s, r#"[{"a":false},42]"#).unwrap_err().code,
            "variant"
        );
        assert_eq!(parse(&s, "[{}]").unwrap_err().code, "missing");
        assert_eq!(parse(&s, "[{},42,42]").unwrap_err().code, "kind");
    }

    #[test]
    fn dynamic_root_keeps_try_parse_limits_and_duplicates() {
        let s = schema(&[&[10]]);
        let mut registry = Registry::default();
        let obj = s
            .decode(
                r#"{"__proto__":1,"__proto__":2,"x":1e309}"#,
                &mut registry,
                &mut crate::buffers::Registry::default(),
                &mut 0,
            )
            .unwrap();
        assert!(matches!(&obj, Value::Object(o) if !o.borrow().has_implicit_prototype()));
        assert_eq!(field(&obj, "__proto__"), Value::Number(2.0));
        assert_eq!(field(&obj, "x"), Value::Number(f64::INFINITY));
        for (depth, success) in [(8, true), (9, false)] {
            let text = format!("{}0{}", "[".repeat(depth), "]".repeat(depth));
            assert_eq!(parse(&s, &text).is_ok(), success);
        }
        for (n, success) in [(254, true), (255, false)] {
            let text = format!("[{}0]", "0,".repeat(n));
            assert_eq!(parse(&s, &text).is_ok(), success);
        }
        assert!(parse(&s, &format!("{}0", " ".repeat(16383))).is_ok());
        assert_eq!(parse(&s, &" ".repeat(16385)).unwrap_err().code, "limit");
    }
}
