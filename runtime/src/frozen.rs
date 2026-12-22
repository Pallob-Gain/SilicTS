// SilicTS frozen thread data: one immutable block shared by every receiver.
// Project license not selected.
//
// Plain arrays and objects sent through Shared, Signal, SignalQueue, spawn
// captures or a worker result are frozen once into a flat block of native nodes
// behind one Arc. Receiving costs one atomic increment whatever the size; reads
// index the block in place. The block holds no Rc/RefCell, so it is Send + Sync.
// Received values are read-only: writes fail (and are compile errors in the SDK
// types). Sending a received value again shares its block instead of copying.
use super::values::{array_index, numeric_array_index};
use super::*;
#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
use super::text::json_output::JsonText;
use std::sync::Arc;

/// The same logical limits as copied thread data (threading.rs).
const MAX_NODES: usize = 512;
const MAX_DEPTH: usize = 32;
const MAX_BYTES: usize = 16 * 1024;
const MAX_LEAF_BYTES: usize = 4096;
/// Accounting charge for each container, element and field.
const NODE_BYTES: usize = 16;
/// Objects with more fields than this also keep a key-sorted index.
const LINEAR_FIELDS: usize = 8;
const NONE: u32 = u32::MAX;
pub(super) const READ_ONLY: &str =
    "received thread data is read-only; build a new value and send it to change it";

#[derive(Clone, Copy, Debug)]
struct Span {
    start: u32,
    len: u32,
}
impl Span {
    fn range(self) -> std::ops::Range<usize> {
        self.start as usize..self.start as usize + self.len as usize
    }
}
/// Subtree totals, kept so that re-sending a node can be bounded without a walk.
#[derive(Clone, Copy, Debug)]
struct Shape {
    bytes: u32,
    nodes: u16,
    height: u16,
}
#[derive(Clone, Copy, Debug)]
enum Node {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    Primitive(primitives::Primitive),
    String(Span),
    Buffer(Span),
    Date(f64),
    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
    BigInt(u8, Span),
    /// Elements are `items[span]`; NONE marks a hole.
    Array(Span, Shape),
    /// Fields are `fields[span]` in Object.keys order. `sorted` starts a
    /// key-sorted permutation in `sorted`, or is NONE for small objects.
    Object(Span, u32, Shape),
    /// A container frozen in another block, shared without copying.
    Foreign(u32),
}

#[derive(Debug)]
pub(crate) struct Block {
    nodes: Box<[Node]>,
    items: Box<[u32]>,
    fields: Box<[(Span, u32)]>,
    sorted: Box<[u32]>,
    /// String, key, Buffer and BigInt bytes. String and key spans are UTF-8.
    data: Box<[u8]>,
    foreign: Box<[Frozen]>,
}
impl Block {
    fn bytes(&self, span: Span) -> &[u8] {
        &self.data[span.range()]
    }
    fn text(&self, span: Span) -> &str {
        // Spans come only from Rust strings copied in by the builder.
        std::str::from_utf8(self.bytes(span)).expect("frozen thread text is UTF-8")
    }
}

/// A reference to one array or object node of a frozen block.
#[derive(Clone, Debug)]
pub(crate) struct Frozen {
    block: Arc<Block>,
    node: u32,
}

/// Freeze a plain array or object, or share a received one. Ok(None) means the
/// tree holds typed-array views, which stay on the copying path because their
/// backing stores belong to each owner's buffer registry.
pub(super) fn freeze(value: &Value) -> Result<Option<Frozen>> {
    if let Value::Frozen(frozen) = value {
        return Ok(Some(frozen.clone()));
    }
    let mut builder = Builder::default();
    let Some((node, _)) = builder.value(value, 0)? else {
        return Ok(None);
    };
    Ok(Some(Frozen {
        block: Arc::new(Block {
            nodes: builder.nodes.into(),
            items: builder.items.into(),
            fields: builder.fields.into(),
            sorted: builder.sorted.into(),
            data: builder.data.into(),
            foreign: builder.foreign.into(),
        }),
        node,
    }))
}

#[derive(Default)]
struct Builder {
    nodes: Vec<Node>,
    items: Vec<u32>,
    fields: Vec<(Span, u32)>,
    sorted: Vec<u32>,
    data: Vec<u8>,
    foreign: Vec<Frozen>,
    count: usize,
    bytes: usize,
    path: Vec<usize>,
}
impl Builder {
    fn charge(&mut self, nodes: usize, bytes: usize) -> Result<()> {
        self.count += nodes;
        self.bytes = self.bytes.saturating_add(bytes);
        if self.count > MAX_NODES {
            return Err("thread data exceeds 512 values".into());
        }
        if self.bytes > MAX_BYTES {
            return Err("thread data exceeds 16384 bytes".into());
        }
        Ok(())
    }
    fn enter(&mut self, id: usize, depth: usize) -> Result<()> {
        if depth >= MAX_DEPTH {
            return Err("thread data nesting exceeds 32 levels".into());
        }
        if self.path.contains(&id) {
            return Err("thread data cannot contain a cycle".into());
        }
        self.path.push(id);
        Ok(())
    }
    fn span(&mut self, bytes: &[u8]) -> Span {
        let start = self.data.len() as u32;
        self.data.extend_from_slice(bytes);
        Span {
            start,
            len: bytes.len() as u32,
        }
    }
    fn push(&mut self, node: Node) -> u32 {
        self.nodes.push(node);
        (self.nodes.len() - 1) as u32
    }
    /// Returns the node and its container height, or None for typed-array views.
    fn value(&mut self, value: &Value, depth: usize) -> Result<Option<(u32, u16)>> {
        let (count, bytes) = (self.count, self.bytes);
        match value {
            Value::Frozen(frozen) => {
                let shape = frozen.shape();
                if depth + shape.height as usize > MAX_DEPTH {
                    return Err("thread data nesting exceeds 32 levels".into());
                }
                self.charge(shape.nodes as usize, shape.bytes as usize)?;
                self.foreign.push(frozen.clone());
                let node = Node::Foreign((self.foreign.len() - 1) as u32);
                Ok(Some((self.push(node), shape.height)))
            }
            Value::Array(reference) => {
                self.enter(Rc::as_ptr(reference) as usize, depth)?;
                let array = reference.borrow();
                #[cfg(any(
                    not(target_os = "espidf"),
                    feature = "regexp",
                    feature = "iterator-protocols"
                ))]
                if array.named_properties.as_ref().is_some_and(|properties| {
                    properties.borrow().properties.len() != 0
                        || properties.borrow().symbol_storage_bytes() != 0
                }) {
                    return Err("arrays with named properties cannot cross threads".into());
                }
                self.charge(1, NODE_BYTES)?;
                // Reject before reserving slots for an oversized array.
                if self.count + array.items.len() > MAX_NODES {
                    return Err("thread data exceeds 512 values".into());
                }
                // Reserve this array's slots first: nested containers append theirs after.
                let (start, len) = (self.items.len(), array.items.len());
                self.items.resize(start + len, NONE);
                let mut height = 0;
                for (index, item) in array.items.iter().enumerate() {
                    match item {
                        Some(item) => {
                            let Some((node, child)) = self.value(item, depth + 1)? else {
                                return Ok(None);
                            };
                            self.items[start + index] = node;
                            height = height.max(child);
                        }
                        None => self.charge(1, NODE_BYTES)?,
                    }
                }
                drop(array);
                self.path.pop();
                let span = Span {
                    start: start as u32,
                    len: len as u32,
                };
                let shape = self.shape(count, bytes, height + 1);
                Ok(Some((self.push(Node::Array(span, shape)), height + 1)))
            }
            Value::Object(reference) => {
                self.enter(Rc::as_ptr(reference) as usize, depth)?;
                let object = reference.borrow();
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                let symbols = object
                    .symbols
                    .as_ref()
                    .is_some_and(|properties| !properties.is_empty());
                #[cfg(not(any(not(target_os = "espidf"), feature = "iterator-protocols")))]
                let symbols = false;
                // Only object literals: a class instance, null-prototype object or
                // capability wrapper would lose its identity or behavior.
                if object.prototype.is_some()
                    || !object.has_implicit_prototype()
                    || !object.private.is_empty()
                    || symbols
                {
                    return Err("thread data supports plain objects and arrays, not class instances, Symbol keys or capabilities".into());
                }
                self.charge(1, NODE_BYTES)?;
                let mut entries = Vec::new();
                for property in &object.properties {
                    if property.accessor {
                        return Err("thread data cannot contain accessor properties".into());
                    }
                    if property.enumerable {
                        entries.push(property);
                    }
                }
                // Store fields in Object.keys order: integer keys ascending, then
                // insertion order. Keys, JSON and for-in then read them directly.
                entries.sort_by(|a, b| match (array_index(a.key), array_index(b.key)) {
                    (Some(a), Some(b)) => a.cmp(&b),
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    _ => std::cmp::Ordering::Equal,
                });
                if self.count + entries.len() > MAX_NODES {
                    return Err("thread data exceeds 512 values".into());
                }
                // Reserve this object's fields first: nested objects append theirs after.
                let (start, len) = (self.fields.len(), entries.len());
                let empty = Span { start: 0, len: 0 };
                self.fields.resize(start + len, (empty, NONE));
                let mut height = 0;
                for (index, property) in entries.iter().enumerate() {
                    self.charge(1, NODE_BYTES + property.key.len())?;
                    let key = self.span(property.key.as_bytes());
                    let Some((node, child)) = self.value(&property.value, depth + 1)? else {
                        return Ok(None);
                    };
                    self.fields[start + index] = (key, node);
                    height = height.max(child);
                }
                drop(entries);
                drop(object);
                self.path.pop();
                let sorted = if len > LINEAR_FIELDS {
                    let first = self.sorted.len();
                    self.sorted.extend(0..len as u32);
                    let (fields, data) = (&self.fields[start..], &self.data);
                    self.sorted[first..].sort_unstable_by(|a, b| {
                        data[fields[*a as usize].0.range()].cmp(&data[fields[*b as usize].0.range()])
                    });
                    first as u32
                } else {
                    NONE
                };
                let span = Span {
                    start: start as u32,
                    len: len as u32,
                };
                let shape = self.shape(count, bytes, height + 1);
                Ok(Some((self.push(Node::Object(span, sorted, shape)), height + 1)))
            }
            _ => {
                let node = match value {
                    Value::Undefined => Node::Undefined,
                    Value::Null => Node::Null,
                    Value::Bool(value) => Node::Bool(*value),
                    Value::Number(value) => Node::Number(*value),
                    Value::Primitive(k, bits) => Node::Primitive(bits.unpack(*k)),
                    Value::Date(time) => Node::Date(**time),
                    Value::String(text) => {
                        if text.len() > MAX_LEAF_BYTES {
                            return Err("thread data exceeds 4096 bytes".into());
                        }
                        Node::String(self.span(text.as_bytes()))
                    }
                    Value::Buffer(bytes) => {
                        if bytes.len() > MAX_LEAF_BYTES {
                            return Err("thread data exceeds 4096 bytes".into());
                        }
                        Node::Buffer(self.span(bytes))
                    }
                    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                    Value::BigInt(value) => {
                        let (sign, bytes) = value.owned_bytes();
                        if bytes.len() > MAX_LEAF_BYTES {
                            return Err("thread data exceeds 4096 bytes".into());
                        }
                        Node::BigInt(sign, self.span(&bytes))
                    }
                    Value::ByteView(view) if matches!(view.kind, 1 | 10 | 11..=20) => {
                        return Ok(None)
                    }
                    _ => return Err("thread data must be a scalar, copied bytes, a Date, or plain arrays and objects of them".into()),
                };
                let payload = match node {
                    Node::String(span) | Node::Buffer(span) => span.len as usize,
                    #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                    Node::BigInt(_, span) => span.len as usize,
                    _ => 0,
                };
                self.charge(1, NODE_BYTES + payload)?;
                Ok(Some((self.push(node), 0)))
            }
        }
    }
    fn shape(&self, count: usize, bytes: usize, height: u16) -> Shape {
        Shape {
            bytes: (self.bytes - bytes) as u32,
            nodes: (self.count - count) as u16,
            height,
        }
    }
}

impl Frozen {
    fn node(&self) -> Node {
        self.block.nodes[self.node as usize]
    }
    fn shape(&self) -> Shape {
        match self.node() {
            Node::Array(_, shape) | Node::Object(_, _, shape) => shape,
            _ => unreachable!("frozen references name containers"),
        }
    }
    pub(super) fn is_array(&self) -> bool {
        matches!(self.node(), Node::Array(..))
    }
    /// The subtree's logical bytes, charged for each live reference like other
    /// shared immutable payloads.
    pub(super) fn bytes(&self) -> usize {
        self.shape().bytes as usize
    }
    pub(super) fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.block, &other.block) && self.node == other.node
    }
    fn child(&self, node: u32) -> Value {
        let block = &*self.block;
        match block.nodes[node as usize] {
            Node::Undefined => Value::Undefined,
            Node::Null => Value::Null,
            Node::Bool(value) => Value::Bool(value),
            Node::Number(value) => Value::Number(value),
            Node::Primitive(value) => Value::primitive(value),
            Node::String(span) => Value::String(block.text(span).into()),
            Node::Buffer(span) => Value::Buffer(Rc::from(block.bytes(span))),
            Node::Date(time) => Value::Date(Rc::new(time)),
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            Node::BigInt(sign, span) => Value::BigInt(
                bigint::BigInt::from_bytes(sign, block.bytes(span))
                    .expect("frozen thread BigInt was canonical"),
            ),
            Node::Array(..) | Node::Object(..) => Value::Frozen(Frozen {
                block: self.block.clone(),
                node,
            }),
            Node::Foreign(index) => Value::Frozen(block.foreign[index as usize].clone()),
        }
    }
    /// Array length, or None for an object.
    pub(super) fn len(&self) -> Option<usize> {
        match self.node() {
            Node::Array(span, _) => Some(span.len as usize),
            _ => None,
        }
    }
    /// Elements (including holes) of an array, or fields of an object.
    pub(super) fn key_count(&self) -> usize {
        match self.node() {
            Node::Array(span, _) | Node::Object(span, _, _) => span.len as usize,
            _ => 0,
        }
    }
    /// Element `index` (a hole or missing element reads as undefined).
    pub(super) fn item(&self, index: usize) -> Value {
        self.present_item(index).unwrap_or(Value::Undefined)
    }
    /// Checked indexing distinguishes a hole from a stored undefined value.
    pub(super) fn present_item(&self, index: usize) -> Option<Value> {
        self.slot(index).map(|node| self.child(node))
    }
    fn slot(&self, index: usize) -> Option<u32> {
        let Node::Array(span, _) = self.node() else {
            return None;
        };
        let node = *self.block.items[span.range()].get(index)?;
        (node != NONE).then_some(node)
    }
    fn field(&self, key: &str) -> Option<u32> {
        let Node::Object(span, sorted, _) = self.node() else {
            return None;
        };
        let block = &*self.block;
        let fields = &block.fields[span.range()];
        if sorted == NONE {
            return fields
                .iter()
                .find(|(name, _)| block.bytes(*name) == key.as_bytes())
                .map(|(_, node)| *node);
        }
        let order = &block.sorted[sorted as usize..sorted as usize + fields.len()];
        order
            .binary_search_by(|position| block.bytes(fields[*position as usize].0).cmp(key.as_bytes()))
            .ok()
            .map(|found| fields[order[found] as usize].1)
    }
    /// A property read. Numeric array indices avoid formatting a key string.
    pub(super) fn get(&self, key: &Value) -> Result<Value> {
        if self.is_array() {
            if let Some(index) = numeric_array_index(key) {
                return Ok(self.item(index));
            }
        }
        match key {
            Value::String(key) => Ok(self.get_str(key)),
            Value::Number(_) | Value::Primitive(..) => Ok(self.get_str(&key.display())),
            _ => Err("property keys require strings or numbers".into()),
        }
    }
    pub(super) fn get_str(&self, key: &str) -> Value {
        match self.len() {
            Some(len) if key == "length" => Value::Number(len as f64),
            Some(_) => array_index(key).map_or(Value::Undefined, |index| self.item(index)),
            None => self.field(key).map_or(Value::Undefined, |node| self.child(node)),
        }
    }
    /// Own keys and "length" (no prototype data is stored in a frozen block).
    pub(super) fn has(&self, key: &str) -> bool {
        match self.len() {
            Some(_) if key == "length" => true,
            Some(_) => array_index(key).is_some_and(|index| self.slot(index).is_some()),
            None => self.field(key).is_some(),
        }
    }
    pub(super) fn keys(&self) -> Vec<String> {
        match self.node() {
            Node::Array(span, _) => self.block.items[span.range()]
                .iter()
                .enumerate()
                .filter(|(_, node)| **node != NONE)
                .map(|(index, _)| index.to_string())
                .collect(),
            Node::Object(span, _, _) => self.block.fields[span.range()]
                .iter()
                .map(|(key, _)| self.block.text(*key).to_owned())
                .collect(),
            _ => Vec::new(),
        }
    }
    /// The elements of an array, sharing nested containers.
    pub(super) fn items(&self, range: std::ops::Range<usize>) -> Vec<Option<Value>> {
        let Node::Array(span, _) = self.node() else {
            return Vec::new();
        };
        self.block.items[span.range()][range]
            .iter()
            .map(|node| (*node != NONE).then(|| self.child(*node)))
            .collect()
    }
    /// A new mutable ordinary copy of this level only; nested containers stay
    /// shared. Used for rare read-only operations without a frozen fast path.
    pub(super) fn shallow_copy(&self, registry: &mut values::Registry, other: usize) -> Result<Value> {
        if let Some(len) = self.len() {
            return registry.new_array(self.items(0..len), other);
        }
        let Node::Object(span, _, _) = self.node() else {
            unreachable!("frozen references name containers")
        };
        let object = registry.new_object(None, other)?;
        let Value::Object(reference) = &object else {
            unreachable!()
        };
        for (key, node) in self.block.fields[span.range()].iter() {
            let property = values::Property::data(self.block.text(*key).to_owned(), self.child(*node));
            registry.put(reference, property, other)?;
        }
        Ok(object)
    }
    /// indexOf/includes without allocating for scalar and string elements.
    pub(super) fn find(&self, needle: &Value, start: usize, includes: bool) -> Option<usize> {
        let Node::Array(span, _) = self.node() else {
            return None;
        };
        let block = &*self.block;
        block.items[span.range()]
            .iter()
            .enumerate()
            .skip(start)
            .find(|(_, node)| {
                if **node == NONE {
                    return includes && matches!(needle, Value::Undefined);
                }
                match (block.nodes[**node as usize], needle) {
                    (Node::Number(a), Value::Number(b)) => a == *b || (includes && a.is_nan() && b.is_nan()),
                    (Node::String(span), Value::String(text)) => block.bytes(span) == text.as_bytes(),
                    (Node::Bool(a), Value::Bool(b)) => a == *b,
                    (Node::Null, Value::Null) | (Node::Undefined, Value::Undefined) => true,
                    // Fixed-width numbers compare across kinds; keep ordinary equality.
                    (_, Value::Primitive(..)) | (Node::Primitive(_), _) => self.child(**node) == *needle,
                    (Node::Number(_) | Node::String(_) | Node::Bool(_) | Node::Null | Node::Undefined, _) => false,
                    _ => self.child(**node) == *needle,
                }
            })
            .map(|(index, _)| index)
    }
    /// Array.prototype.join and string conversion, matching ordinary arrays.
    pub(super) fn join(&self, separator: &str, depth: usize) -> Result<String> {
        if depth > 32 {
            return Err("array string conversion exceeds 32 levels or contains a cycle".into());
        }
        let Node::Array(span, _) = self.node() else {
            return Ok("[object Object]".into());
        };
        let block = &*self.block;
        let mut text = String::new();
        for (index, node) in block.items[span.range()].iter().enumerate() {
            if index > 0 {
                text.push_str(separator);
            }
            if *node != NONE {
                match block.nodes[*node as usize] {
                    Node::Null | Node::Undefined => {}
                    Node::String(span) => text.push_str(block.text(span)),
                    _ => match self.child(*node) {
                        Value::Frozen(child) => text.push_str(&child.join(",", depth + 1)?),
                        value => text.push_str(&value.display()),
                    },
                }
            }
            if text.len() > MAX_STRING_BYTES {
                return Err("produced string exceeds 65536 bytes".into());
            }
        }
        Ok(text)
    }
    pub(super) fn display(&self) -> String {
        match self.len() {
            Some(len) => format!("[Array length={len}]"),
            None => "[object Object]".into(),
        }
    }
    /// JSON.stringify of this container, matching ordinary values.
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    pub(super) fn json(&self, out: &mut JsonText, depth: usize) -> Result<()> {
        if depth > 32 {
            return Err("JSON nesting exceeds 32 levels".into());
        }
        let block = &*self.block;
        match self.node() {
            Node::Array(span, _) => {
                out.ascii("[");
                for (index, node) in block.items[span.range()].iter().enumerate() {
                    if index > 0 {
                        out.ascii(",");
                    }
                    if *node == NONE || !self.json_node(*node, out, depth + 1)? {
                        out.ascii("null");
                    }
                }
                out.ascii("]");
            }
            Node::Object(span, _, _) => {
                out.ascii("{");
                let mut first = true;
                for (key, node) in block.fields[span.range()].iter() {
                    if matches!(block.nodes[*node as usize], Node::Undefined) {
                        continue;
                    }
                    if !first {
                        out.ascii(",");
                    }
                    first = false;
                    out.text(block.text(*key));
                    out.ascii(":");
                    self.json_node(*node, out, depth + 1)?;
                }
                out.ascii("}");
            }
            _ => unreachable!("frozen references name containers"),
        }
        if out.len() > MAX_STRING_BYTES {
            return Err("JSON result exceeds 65536 bytes".into());
        }
        Ok(())
    }
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    fn json_node(&self, node: u32, out: &mut JsonText, depth: usize) -> Result<bool> {
        let block = &*self.block;
        match block.nodes[node as usize] {
            Node::Undefined => return Ok(false),
            Node::String(span) => out.text(block.text(span)),
            Node::Array(..) | Node::Object(..) => {
                Frozen {
                    block: self.block.clone(),
                    node,
                }
                .json(out, depth)?;
            }
            Node::Foreign(index) => block.foreign[index as usize].json(out, depth)?,
            #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
            Node::BigInt(..) => {
                return Err("JSON cannot serialize BigInt; convert it to a string explicitly".into())
            }
            Node::Null => out.ascii("null"),
            Node::Bool(value) => out.ascii(if value { "true" } else { "false" }),
            Node::Number(value) => super::primitives::json_f64(out, value),
            Node::Primitive(value) => super::values::json_encode::primitive(out, value),
            Node::Buffer(_) | Node::Date(_) => {
                return Err("JSON supports ordinary objects, arrays, and primitive values".into())
            }
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn op(native: &mut NativeState, op: usize, args: &[&Value]) -> Result<Value> {
        native.values.operation(op, args, 0)
    }
    fn text(value: &str) -> Value {
        Value::String(value.into())
    }
    fn object(native: &mut NativeState, fields: Vec<(&str, Value)>) -> Value {
        let object = native.values.new_object(None, 0).unwrap();
        let Value::Object(reference) = &object else {
            unreachable!()
        };
        for (key, value) in fields {
            native
                .values
                .put(reference, values::Property::data(key.into(), value), 0)
                .unwrap();
        }
        object
    }
    fn tracks(native: &mut NativeState) -> Value {
        let tags = native.values.new_array(vec![Some(text("a")), Some(text("b"))], 0).unwrap();
        let first = object(native, vec![("title", text("One")), ("seconds", Value::Number(61.0)), ("tags", tags)]);
        // Integer-like keys enumerate first, as in Object.keys.
        let second = object(native, vec![("title", text("Two")), ("2", Value::Bool(true)), ("seconds", Value::Number(0.5))]);
        native
            .values
            .new_array(vec![Some(first), None, Some(second), Some(Value::Null)], 0)
            .unwrap()
    }

    #[test]
    fn frozen_reads_match_ordinary_values() {
        let mut native = NativeState::default();
        let ordinary = tracks(&mut native);
        let frozen = Value::Frozen(freeze(&ordinary).unwrap().unwrap());
        let n = Value::Number;
        // Property, index and length reads; nested reads share one node identity.
        assert_eq!(op(&mut native, 1, &[&frozen, &text("length")]).unwrap(), n(4.0));
        let second = op(&mut native, 1, &[&frozen, &n(2.0)]).unwrap();
        assert_eq!(op(&mut native, 1, &[&second, &text("title")]).unwrap(), text("Two"));
        assert_eq!(op(&mut native, 1, &[&frozen, &n(2.0)]).unwrap(), second);
        assert_eq!(op(&mut native, 1, &[&frozen, &n(9.0)]).unwrap(), Value::Undefined);
        assert_eq!(op(&mut native, 1, &[&second, &text("missing")]).unwrap(), Value::Undefined);
        // in / hasOwn / keys / isArray / typeof / String / JSON match the ordinary tree.
        assert_eq!(op(&mut native, 3, &[&frozen, &n(1.0)]).unwrap(), Value::Bool(false));
        assert_eq!(op(&mut native, 48, &[&second, &text("seconds")]).unwrap(), Value::Bool(true));
        let keys = op(&mut native, 4, &[&second]).unwrap();
        assert_eq!(op(&mut native, 14, &[&keys, &Value::Undefined]).unwrap(), text("2,title,seconds"));
        assert_eq!(op(&mut native, 47, &[&frozen]).unwrap(), Value::Bool(true));
        assert_eq!(op(&mut native, 47, &[&second]).unwrap(), Value::Bool(false));
        assert_eq!(op(&mut native, 34, &[&frozen]).unwrap(), text("object"));
        for value in [&ordinary, &frozen] {
            assert_eq!(op(&mut native, 36, &[value]).unwrap(), text("[object Object],,[object Object],"));
        }
        let json = |native: &mut NativeState, value: &Value| op(native, 128, &[value]).unwrap();
        assert_eq!(json(&mut native, &frozen), json(&mut native, &ordinary));
        // join, indexOf/includes, slice and concat read in place.
        let first = op(&mut native, 1, &[&frozen, &n(0.0)]).unwrap();
        let tags = op(&mut native, 1, &[&first, &text("tags")]).unwrap();
        assert_eq!(op(&mut native, 14, &[&tags, &text("+")]).unwrap(), text("a+b"));
        assert_eq!(op(&mut native, 12, &[&tags, &text("b"), &Value::Undefined]).unwrap(), n(1.0));
        assert_eq!(op(&mut native, 13, &[&frozen, &Value::Undefined, &Value::Undefined]).unwrap(), Value::Bool(true));
        assert_eq!(op(&mut native, 12, &[&frozen, &second, &Value::Undefined]).unwrap(), n(2.0));
        let slice = op(&mut native, 10, &[&frozen, &n(2.0), &Value::Undefined]).unwrap();
        assert_eq!(op(&mut native, 1, &[&slice, &n(0.0)]).unwrap(), second);
        let ordinary_tags = native.values.new_array(vec![Some(text("z"))], 0).unwrap();
        let joined = op(&mut native, 16, &[&ordinary_tags, &tags]).unwrap();
        assert_eq!(op(&mut native, 14, &[&joined, &Value::Undefined]).unwrap(), text("z,a,b"));
        let joined = op(&mut native, 16, &[&tags, &ordinary_tags]).unwrap();
        assert_eq!(op(&mut native, 14, &[&joined, &Value::Undefined]).unwrap(), text("a,b,z"));
        // for-of yields elements; holes read as undefined.
        let iterator = op(&mut native, 173, &[&frozen, &n(0.0)]).unwrap();
        let mut seen = Vec::new();
        loop {
            let result = op(&mut native, 174, &[&iterator]).unwrap();
            if op(&mut native, 1, &[&result, &text("done")]).unwrap() == Value::Bool(true) {
                break;
            }
            let value = op(&mut native, 1, &[&result, &text("value")]).unwrap();
            seen.push(op(&mut native, 34, &[&value]).unwrap().display());
        }
        assert_eq!(seen.join(","), "object,undefined,object,object");
        // Iterator protocols find the same builtin method as on ordinary arrays.
        let method = op(&mut native, 1, &[&frozen, &Value::Symbol(1)]).unwrap();
        assert_eq!(method, op(&mut native, 1, &[&ordinary, &Value::Symbol(1)]).unwrap());
        assert_eq!(op(&mut native, 1, &[&second, &Value::Symbol(1)]).unwrap(), Value::Undefined);
        // Object.assign and spread copy fields out; writes into frozen data fail.
        let target = object(&mut native, Vec::new());
        op(&mut native, 17, &[&target, &second]).unwrap();
        assert_eq!(op(&mut native, 1, &[&target, &text("title")]).unwrap(), text("Two"));
        for (operation, args) in [
            (2, vec![&second, &text("title"), &text("x")]),
            (6, vec![&frozen, &n(1.0)]),
            (7, vec![&frozen]),
            (25, vec![&second, &text("title")]),
            (17, vec![&second, &target]),
        ] {
            assert_eq!(op(&mut native, operation, &args).unwrap_err(), READ_ONLY);
        }
        assert_eq!(op(&mut native, 1, &[&second, &text("title")]).unwrap(), text("Two"));
        // Rare reads without a fast path still work on a first-level copy.
        let shallow = op(&mut native, 16, &[&tags]).unwrap();
        assert!(matches!(shallow, Value::Array(_)));
    }

    #[test]
    fn wide_objects_use_sorted_keys_and_resending_shares_blocks() {
        let mut native = NativeState::default();
        let fields: Vec<(String, Value)> = (0..20).map(|i| (format!("k{:02}", 19 - i), Value::Number(i as f64))).collect();
        let wide = object(&mut native, fields.iter().map(|(k, v)| (k.as_str(), v.clone())).collect());
        let frozen = freeze(&wide).unwrap().unwrap();
        for (key, value) in &fields {
            assert_eq!(frozen.get_str(key), *value);
        }
        assert_eq!(frozen.get_str("k20"), Value::Undefined);
        assert_eq!(frozen.keys()[0], "k19");
        // Nested containers keep their parent's fields and items contiguous.
        let inner = object(&mut native, vec![("x", Value::Number(1.0)), ("y", Value::Number(2.0))]);
        let list = native.values.new_array(vec![Some(Value::Number(3.0))], 0).unwrap();
        let nested = object(&mut native, vec![("a", inner), ("b", list), ("c", text("end"))]);
        let nested = freeze(&nested).unwrap().unwrap();
        assert_eq!(nested.keys(), ["a", "b", "c"]);
        assert_eq!(nested.get_str("c"), text("end"));
        let Value::Frozen(inner) = nested.get_str("a") else {
            panic!("nested object expected")
        };
        assert_eq!(inner.keys(), ["x", "y"]);
        let Value::Frozen(list) = nested.get_str("b") else {
            panic!("nested array expected")
        };
        assert_eq!((list.len(), list.item(0)), (Some(1), Value::Number(3.0)));
        // A received value sent again shares its block; nesting it stores a reference.
        let again = freeze(&Value::Frozen(frozen.clone())).unwrap().unwrap();
        assert!(again.same(&frozen));
        let outer = native
            .values
            .new_array(vec![Some(Value::Frozen(frozen.clone())), Some(Value::Frozen(frozen.clone()))], 0)
            .unwrap();
        let outer = freeze(&outer).unwrap().unwrap();
        let (Value::Frozen(a), Value::Frozen(b)) = (outer.item(0), outer.item(1)) else {
            panic!("shared children expected")
        };
        assert!(a.same(&frozen) && b.same(&frozen));
        assert_eq!(outer.bytes(), NODE_BYTES + 2 * frozen.bytes());
        // Nested references still count toward the 16 KiB bound.
        let shared = native.values.new_array(vec![Some(Value::Frozen(frozen.clone())); 40], 0).unwrap();
        assert!(freeze(&shared).unwrap_err().contains("512 values"));
        // Typed-array views stay on the copying path.
        let mut source = NativeState::default();
        let view = source.buffers.operation(31, &[&Value::Number(1.0), &Value::Number(2.0), &Value::Null, &Value::Null], 0).unwrap();
        let holder = source.values.new_array(vec![Some(view)], 0).unwrap();
        assert!(freeze(&holder).unwrap().is_none());
    }
}
