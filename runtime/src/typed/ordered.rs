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
        self.fixed_key::<LEN>(name)
    }

    #[inline]
    fn fixed_key<const LEN: usize>(&mut self, name: &str) -> Option<()> {
        let input = self.text.as_bytes().get(self.pos..)?;
        let [b'"', key @ .., b'"', b':'] = input.get(..LEN.checked_add(3)?)? else { return None };
        let actual: &[u8; LEN] = key.try_into().ok()?;
        let expected: &[u8; LEN] = name.as_bytes().try_into().ok()?;
        if actual != expected { return None; }
        self.pos += LEN + 3;
        self.space();
        Some(())
    }

    // A required row has a known successor at each position. Match the
    // comma, key and colon in one bounded span. Only padded JSON needs
    // separate scans on either side of the comma.
    #[inline]
    fn slot_key<const LEN: usize>(
        &mut self, fields: &[Field], index: usize, short: Option<&[u8; LEN]>,
    ) -> Option<()> {
        let bytes = self.text.as_bytes().get(self.pos..)?;
        let [b',', b'"', key @ .., b'"', b':'] = bytes.get(..LEN.checked_add(4)?)? else {
            return self.spaced_slot_key(fields.get(index)?);
        };
        let actual: &[u8; LEN] = key.try_into().ok()?;
        // Keep delimiters out of the short-key comparison. On Xtensa a
        // combined prefix over four bytes can lower to a call to memcmp.
        let expected = match short {
            Some(key) => key,
            None => fields.get(index)?.key.as_bytes().try_into().ok()?,
        };
        if actual != expected { return None; }
        self.pos += LEN + 4;
        self.space();
        Some(())
    }

    #[inline(never)]
    fn spaced_slot_key(&mut self, field: &Field) -> Option<()> {
        self.space();
        if !self.eat(b',') { return None; }
        self.space();
        self.flat_key(field)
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
    fn bits<const KIND: u8, const LEN: usize>(&mut self) -> Option<u64> {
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
        cursor.space();
        Some(bits)
    }

    #[inline]
    pub fn field<const KIND: u8, const LEN: usize>(&mut self) -> Option<()> {
        let bits = self.bits::<KIND, LEN>()?;
        self.record.push_json(KIND, bits)
    }

    // Literal discriminators must match before publishing a packed row.
    // Validate ±0 as equal, then keep the original sign in the stored value.
    #[inline]
    pub fn literal<const KIND: u8, const LEN: usize, const EXPECTED: u64>(&mut self) -> Option<()> {
        let bits = self.bits::<KIND, LEN>()?;
        if bits != EXPECTED && !(KIND == 11 && (bits | EXPECTED) << 1 == 0) { return None; }
        self.record.push_json(KIND, bits)
    }
}

#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
impl FixedJsonSchema {
    /// This callback is emitted from the same verified schema as FIELDS.
    /// The compiler excludes optional fields and escaped names.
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
    // Only an emitted optional schema references its decoder. Link-time
    // removal can discard the whole sparse path for required-only firmware.
    Optional(Option<u8>, OptionalFields, OptionalDecode),
}

type OptionalFields = fn(&mut OptionalReader<'_>) -> Option<()>;
type OptionalDecode = fn(
    &str, &Object, &mut Registry, usize, Option<u8>, OptionalFields,
) -> Option<crate::Result<Value>>;

pub struct FlatReader<'a> {
    cursor: Cursor<'a>,
    fields: &'a [Field],
    index: usize,
    bytes: usize,
    charge: usize,
    scalar: Option<Value>,
    slots: Vec<Value>,
    registry: &'a mut Registry,
}

impl<'a> FlatReader<'a> {
    #[inline]
    fn start<const OPTIONAL: bool>(
        text: &'a str, obj: &'a Object, capacity: Option<usize>, registry: &'a mut Registry,
    ) -> Option<Self> {
        let fields = obj.fields.as_ref();
        if fields.len() + 1 > MAX_VALUES { return None; }
        let mut cursor = Cursor { text, pos: 0 };
        cursor.space();
        if !cursor.eat(b'{') { return None; }
        cursor.space();
        if !OPTIONAL && capacity.is_some() { cursor.flat_key(fields.first()?)?; }
        Some(Self {
            cursor, fields, index: 0, bytes: MAX_DECODED, charge: 0,
            scalar: capacity.is_none().then_some(Value::Undefined),
            slots: capacity.map_or_else(Vec::new, |n| registry.json_slots(n)),
            registry,
        })
    }

    fn complete(&mut self) -> Option<()> {
        if self.index != self.fields.len() || !self.cursor.eat(b'}') { return None; }
        self.cursor.space();
        (self.cursor.pos == self.cursor.text.len()).then_some(())
    }

    // The reader stays where it is. Only its slots move into the record.
    fn publish(
        &mut self, ids: &[u8], cache: &crate::object_shapes::SchemaShape, other: usize,
    ) -> Option<crate::Result<Value>> {
        if ids.len() != self.slots.len() { return None; }
        let fields = self.fields;
        let keys = ids.iter().map(|&i| fields[usize::from(i)].key.as_ref());
        let shape = self.registry.schema_shape(cache, keys)?;
        let slots = std::mem::take(&mut self.slots);
        Some(self.registry.new_json_slots(shape, slots, self.charge, other))
    }

    // Complete rows check the first key before reserving slots. A scalar
    // projection never reserves slots, so its generated callback can check
    // the key with a compile-time length, including in nested objects.
    #[inline]
    fn claim<const LEN: usize>(&mut self) -> Option<()> {
        let field = self.fields.get(self.index)?;
        if self.index > 0 {
            self.cursor.fixed_member_key::<LEN>(&field.key)
        } else if self.scalar.is_some() {
            self.cursor.fixed_key::<LEN>(&field.key)
        } else {
            Some(())
        }
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    pub fn discard_tuple<const LEN: usize>(
        &mut self, read: impl FnOnce(&mut Self) -> Option<()>,
    ) -> Option<()> {
        self.claim::<LEN>()?;
        if !self.cursor.eat(b'[') { return None; }
        self.cursor.space();
        read(self)?;
        if !self.cursor.eat(b']') { return None; }
        self.cursor.space();
        self.index += 1;
        Some(())
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    pub fn tuple_item<const KIND: u8, const FIRST: bool>(&mut self) -> Option<()> {
        if !FIRST {
            if !self.cursor.eat(b',') { return None; }
            self.cursor.space();
        }
        self.item::<KIND, false>()?;
        self.cursor.space();
        Some(())
    }

    // The generated closure borrows this cursor for one required object.
    // Keep the decoded-text budget and scalar result shared across all
    // siblings. A miss discards the entire reader before checked decoding.
    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    pub fn nested<const LEN: usize>(
        &mut self, nodes: &'static [FixedJsonNode], read: impl FnOnce(&mut Self) -> Option<()>,
    ) -> Option<()> {
        let parent = self.fields;
        let index = self.index;
        self.claim::<LEN>()?;
        let field = parent.get(index)?;
        let FixedJsonNode::Object { fields, .. } = nodes.get(usize::from(field.child))? else { return None };
        if !self.cursor.eat(b'{') { return None; }
        self.cursor.space();
        if fields.is_empty() { return None; }
        // A row reader preclaims the first key before reading its value,
        // including in a discarded child. A scalar reader claims it later.
        if self.scalar.is_none() { self.cursor.flat_key(fields.first()?)?; }
        self.fields = fields;
        self.index = 0;
        read(self)?;
        if self.index != fields.len() || !self.cursor.eat(b'}') { return None; }
        self.cursor.space();
        self.fields = parent;
        self.index = index + 1;
        Some(())
    }

    // Static members have already been charged by the generator. Only
    // variable-length arrays spend this shared value budget at run time.
    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    pub fn discard_array<const KIND: u8, const LEN: usize>(&mut self, values: &mut usize) -> Option<()> {
        self.discard_items::<KIND, LEN>(values, |reader| reader.item::<KIND, false>().map(drop))
    }

    // The verifier allows at most one nonliteral branch of each token kind.
    // The generated reader lists those branches explicitly. Anything outside
    // them falls back to the checked decoder at the original byte and path.
    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    fn union_item<const NUM: u8, const NULL: bool, const BOOL: bool, const TEXT: bool>(
        &mut self,
    ) -> Option<()> {
        self.choice_item::<NUM, NULL, BOOL, TEXT>(&[], &[])
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    fn choice_item<const NUM: u8, const NULL: bool, const BOOL: bool, const TEXT: bool>(
        &mut self, nodes: &[FixedJsonNode], literals: &[u16],
    ) -> Option<()> {
        match self.cursor.peek()? {
            b'n' if NULL && self.cursor.text.as_bytes()[self.cursor.pos..].starts_with(b"null") => {
                self.cursor.pos += 4;
                Some(())
            }
            b't' | b'f' if BOOL => self.item::<12, false>().map(drop),
            b'"' if TEXT => self.item::<13, false>().map(drop),
            b'-' | b'0'..=b'9' if NUM != 0 => self.item::<NUM, false>().map(drop),
            _ if !literals.is_empty() => self.match_literal(nodes, literals).map(drop),
            _ => None,
        }
    }

    // A literal arm shares the checked reader's comparison, including
    // escaped text and the distinction between JSON numbers and typed
    // integers. No object or managed string is built for a discarded tag.
    fn match_literal(&mut self, nodes: &[FixedJsonNode], literals: &[u16]) -> Option<Token<'a>> {
        let mut token = self.cursor.token(Some(self.bytes)).ok()?;
        if let Token::Text(text) = &token { self.bytes = self.bytes.checked_sub(text.len())?; }
        for &id in literals {
            let literal = match nodes.get(usize::from(id))? {
                FixedJsonNode::Null => Literal::Null,
                FixedJsonNode::BoolValue(b) => Literal::Bool(*b),
                FixedJsonNode::TextValue(s) => Literal::Text(Cow::Borrowed(*s)),
                FixedJsonNode::NumberBits(bits) => Literal::Number(f64::from_bits(*bits)),
                _ => return None,
            };
            if token.matches(&literal) { return Some(token); }
        }
        None
    }

    #[inline]
    pub fn literal<const LEN: usize>(&mut self, nodes: &[FixedJsonNode], id: u16) -> Option<()> {
        self.claim::<LEN>()?;
        let value = match self.match_literal(nodes, &[id])? {
            Token::Null => Value::Null,
            Token::Bool(v) => Value::Bool(v),
            Token::ComparedNumber(v) => Value::Number(v),
            Token::Text(text) => {
                self.charge += text.len();
                Value::String(text.as_ref().into())
            }
            _ => return None,
        };
        self.charge += LEN;
        if let Some(scalar) = &mut self.scalar { *scalar = value; }
        else { self.slots.push(value); }
        self.index += 1;
        self.cursor.space();
        Some(())
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    pub fn discard_choices<const LEN: usize, const NUM: u8, const NULL: bool, const BOOL: bool, const TEXT: bool>(
        &mut self, nodes: &[FixedJsonNode], literals: &[u16], array: Option<&mut usize>,
    ) -> Option<()> {
        let consume = |reader: &mut Self| reader.choice_item::<NUM, NULL, BOOL, TEXT>(nodes, literals);
        if let Some(values) = array {
            return self.discard_items::<NUM, LEN>(values, consume);
        }
        self.claim::<LEN>()?;
        consume(self)?;
        self.cursor.space();
        self.index += 1;
        Some(())
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    pub fn discard_union<const LEN: usize, const NUM: u8, const NULL: bool, const BOOL: bool, const TEXT: bool>(
        &mut self,
    ) -> Option<()> {
        self.claim::<LEN>()?;
        self.union_item::<NUM, NULL, BOOL, TEXT>()?;
        self.cursor.space();
        self.index += 1;
        Some(())
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    pub fn discard_union_array<const LEN: usize, const NUM: u8, const NULL: bool, const BOOL: bool, const TEXT: bool>(
        &mut self, values: &mut usize,
    ) -> Option<()> {
        self.discard_items::<NUM, LEN>(values, Self::union_item::<NUM, NULL, BOOL, TEXT>)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-projection"))]
    #[inline]
    fn discard_items<const KIND: u8, const LEN: usize>(
        &mut self, values: &mut usize, item: impl Fn(&mut Self) -> Option<()>,
    ) -> Option<()> {
        self.claim::<LEN>()?;
        if !self.cursor.eat(b'[') { return None; }
        self.cursor.space();
        let limit = (*values).min(MAX_ITEMS);
        let mut count = if (9..=11).contains(&KIND) {
            self.cursor.decimal_run(limit, KIND == 9)
        } else { 0 };
        while !self.cursor.eat(b']') {
            if count == limit { return None; }
            if count != 0 {
                if !self.cursor.eat(b',') { return None; }
                self.cursor.space();
            }
            item(self)?;
            self.cursor.space();
            count += 1;
        }
        *values -= count;
        self.cursor.space();
        self.index += 1;
        Some(())
    }

    // Emitted only for complete, required rows. The first key was
    // checked before reserving the destination. Write into its final,
    // still private vector so any miss drops just the initialized prefix.
    #[inline]
    pub fn slot<const KIND: u8, const INDEX: usize, const LEN: usize>(
        &mut self, short: Option<&[u8; LEN]>,
    ) -> Option<()> {
        debug_assert_eq!(self.slots.len(), INDEX);
        if INDEX != 0 {
            self.cursor.slot_key(self.fields, INDEX, short)?;
        }
        let value = self.item::<KIND, true>()?;
        self.slots.push(value);
        Some(())
    }

    #[inline]
    pub fn finish_slots<const KEY_BYTES: usize>(&mut self) -> Option<()> {
        self.index = self.slots.len();
        self.charge += KEY_BYTES;
        self.cursor.space();
        Some(())
    }

    // Every call handles a statically selected token kind. The checked
    // reader remains authoritative on all mismatches and diagnostics.
    #[inline]
    pub fn field<const KIND: u8, const LEN: usize, const KEEP: bool>(&mut self) -> Option<()> {
        self.claim::<LEN>()?;
        self.value::<KIND, LEN, KEEP>()
    }

    #[inline]
    fn item<const KIND: u8, const KEEP: bool>(&mut self) -> Option<Value> {
        let cursor = &mut self.cursor;
        Some(match KIND {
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
                let text = cursor.field_text(self.bytes, self.registry, self.slots.len()).ok()?;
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
        })
    }

    #[inline]
    fn value<const KIND: u8, const LEN: usize, const KEEP: bool>(&mut self) -> Option<()> {
        let item = self.item::<KIND, KEEP>()?;
        if KEEP {
            self.charge += LEN;
            if let Some(scalar) = &mut self.scalar { *scalar = item; }
            else { self.slots.push(item); }
        }
        self.index += 1;
        self.cursor.space();
        Some(())
    }
}

// Only schemas with optional members need to track which keys were
// present. A skipped member consumes neither a comma nor a value slot.
pub struct OptionalReader<'a> {
    flat: FlatReader<'a>,
    started: bool,
    indices: [u8; MAX_DIRECT],
}

impl OptionalReader<'_> {
    // Keep the local index array out of required-only decoders.
    #[inline(never)]
    fn decode(
        text: &str, obj: &Object, registry: &mut Registry, other: usize,
        kept: Option<u8>, read: OptionalFields,
    ) -> Option<crate::Result<Value>> {
        let plan = obj.direct.as_ref()?;
        let capacity = kept.map(|n| usize::from(n).min(2 * usize::from(plan.required_count) + 1));
        let mut reader = OptionalReader {
            flat: FlatReader::start::<true>(text, obj, capacity, registry)?,
            started: false, indices: [0; MAX_DIRECT],
        };
        read(&mut reader)?;
        let flat = &mut reader.flat;
        flat.complete()?;
        if let Some(scalar) = flat.scalar.take() { return Some(Ok(scalar)); }
        let ids = reader.indices.get(..flat.slots.len())?;
        // The cached shape is only for complete retained key sets. Different
        // subsets can have equal slot counts and still require distinct keys.
        let scratch = Default::default();
        let cache = if ids.len() == usize::from(kept?) { &plan.shape } else { &scratch };
        flat.publish(ids, cache, other)
    }

    #[inline]
    pub fn field<const KIND: u8, const LEN: usize, const KEEP: bool, const OPTIONAL: bool>(
        &mut self,
    ) -> Option<()> {
        let flat = &mut self.flat;
        let field = flat.fields.get(flat.index)?;
        let before = flat.cursor.pos;
        let matched = if self.started {
            flat.cursor.fixed_member_key::<LEN>(&field.key)
        } else {
            flat.cursor.flat_key(field)
        };
        if OPTIONAL && matched.is_none() {
            flat.cursor.pos = before;
            flat.index += 1;
            return Some(());
        }
        matched?;
        self.started = true;
        if KEEP && flat.scalar.is_none() {
            *self.indices.get_mut(flat.slots.len())? = flat.index as u8;
        }
        // A present key with an invalid value must never count as absent.
        flat.value::<KIND, LEN, KEEP>()
    }
}

impl FixedJsonSchema {
    pub const fn optional(mut self, kept: Option<u8>, read: fn(&mut OptionalReader<'_>) -> Option<()>) -> Self {
        self.read = Some(Reader::Optional(kept, read, OptionalReader::decode));
        self
    }

    pub const fn flat(mut self, indices: Option<&'static [u8]>, read: fn(&mut FlatReader<'_>) -> Option<()>) -> Self {
        self.read = Some(Reader::Flat(indices, read));
        self
    }

    // Nothing means that the input needs the checked decoder. An error is a
    // failed publication and therefore fatal.
    pub(in crate::typed::decode) fn decode_ordered(
        &self, text: &str, root: &Node, registry: &mut Registry, other: usize,
    ) -> Option<crate::Result<Value>> {
        match self.read.as_ref()? {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Reader::Packed(_) => {
                let packed = self.ordered_record(text, root)?;
                Some(registry.allocate_record(
                    crate::object_shapes::Properties::Packed(packed), None, other,
                ))
            }
            Reader::Flat(indices, read) => {
                let Node::Object(obj) = root else { return None };
                let mut target = FlatReader::start::<false>(text, obj, indices.map(|ids| ids.len()), registry)?;
                read(&mut target)?;
                target.complete()?;
                if let Some(scalar) = target.scalar.take() { return Some(Ok(scalar)); }
                let ids = (*indices)?;
                if let Some(plan) = obj.direct.as_ref() {
                    if ids.len() != usize::from(plan.shape_len) { return None; }
                    return target.publish(ids, &plan.shape, other);
                }
                // A projected row with discarded subtrees has no persistent
                // shape cache. Resolve its complete retained key order once
                // and publish only after the entire input has been validated.
                target.publish(ids, &Default::default(), other)
            }
            Reader::Optional(kept, read, decode) => {
                let Node::Object(obj) = root else { return None };
                decode(text, obj, registry, other, *kept, *read)
            }
        }
    }
}

// A verified scalar projection has at most one retained path. A row
// projection may retain several scalar fields from the root. Expand
// each edge of a shared descriptor separately, charging the expanded tree
// against a single code-size and value budget. No per-value depth counter
// or temporary registry owner is needed in these ordered readers.
#[cfg(not(target_os = "espidf"))]
fn projected_tree(schema: &Schema, obj: &Object) -> Option<String> {
    fn scalar_kind(node: &Node) -> Option<u8> {
        match node {
            Node::Number => Some(11),
            Node::Bool => Some(12),
            Node::Text => Some(13),
            Node::Primitive(kind) => Some(*kind),
            _ => None,
        }
    }
    // A disjoint union selects nonliteral branches by token kind. Every
    // literal candidate must still compare equal to its exact schema value.
    fn choices(schema: &Schema, ids: &[u16], len: usize, array: bool) -> Option<String> {
        let mut literals = Vec::new();
        let (mut num, mut null, mut boolean, mut text) = (0, false, false, false);
        for &id in ids {
            match &schema.nodes[usize::from(id)] {
                Node::Literal(Literal::Null) => null = true,
                Node::Literal(_) => literals.push(id),
                Node::Bool => boolean = true,
                Node::Text => text = true,
                leaf @ (Node::Primitive(_) | Node::Number) => num = scalar_kind(leaf)?,
                _ => return None,
            }
        }
        let types = format!("{len}, {num}, {null}, {boolean}, {text}");
        Some(if !literals.is_empty() {
            let arg = if array { "Some(&mut values)" } else { "None" };
            format!("reader.discard_choices::<{types}>(NODES, &{literals:?}, {arg})?;")
        } else if array {
            format!("reader.discard_union_array::<{types}>(&mut values)?;")
        } else {
            format!("reader.discard_union::<{types}>()?;")
        })
    }
    fn emit(
        schema: &Schema, obj: &Object, selected: bool, depth: usize,
        remaining: &mut usize, code: &mut String,
    ) -> Option<bool> {
        use std::fmt::Write;
        if depth >= MAX_DEPTH.min(4) || obj.fields.is_empty() { return None; }
        *remaining = remaining.checked_sub(obj.fields.len())?;
        if selected && depth != 0 && !projection::no_object(&obj.fields[0]) { return None; }
        let mut arrays = false;
        let indent = "    ".repeat(depth + 2);
        for field in obj.fields.iter() {
            if field.optional() || matches!(field.action, Action::Escaped | Action::IndexedEscaped) {
                return None;
            }
            let keep = selected && projection::retain(field);
            let len = field.key.len();
            let kind = match &schema.nodes[usize::from(field.child)] {
                Node::Object(child) => {
                    if keep && (!projection::no_object(&obj.fields[0]) || !projection::selected(child)) { return None; }
                    writeln!(code, "{indent}reader.nested::<{len}>(NODES, |reader| {{").unwrap();
                    arrays |= emit(schema, child, keep, depth + 1, remaining, code)?;
                    writeln!(code, "{indent}    Some(())\n{indent}}})?;").unwrap();
                    continue;
                }
                Node::Tuple(ids) if !keep && depth + 1 < MAX_DEPTH => {
                    if ids.len() > MAX_ITEMS { return None; }
                    *remaining = remaining.checked_sub(ids.len())?;
                    writeln!(code, "{indent}reader.discard_tuple::<{len}>(|reader| {{").unwrap();
                    for (i, &id) in ids.iter().enumerate() {
                        let kind = scalar_kind(&schema.nodes[usize::from(id)])?;
                        writeln!(code, "{indent}    reader.tuple_item::<{kind}, {}>()?;", i == 0).unwrap();
                    }
                    writeln!(code, "{indent}    Some(())\n{indent}}})?;").unwrap();
                    continue;
                }
                Node::Union(ids, None) if !keep => {
                    writeln!(code, "{indent}{}", choices(schema, ids, len, false)?).unwrap();
                    continue;
                }
                Node::Literal(_) => {
                    let id = u16::from(field.child);
                    if keep {
                        writeln!(code, "{indent}reader.literal::<{len}>(NODES, {id})?;").unwrap();
                    } else {
                        writeln!(code, "{indent}{}", choices(schema, &[id], len, false)?).unwrap();
                    }
                    continue;
                }
                Node::Array(id) if !keep && depth + 1 < MAX_DEPTH => {
                    match &schema.nodes[usize::from(*id)] {
                        Node::Union(ids, None) => {
                            writeln!(code, "{indent}{}", choices(schema, ids, len, true)?).unwrap();
                        }
                        Node::Literal(_) => {
                            writeln!(code, "{indent}{}", choices(schema, &[*id], len, true)?).unwrap();
                        }
                        leaf => {
                            let kind = scalar_kind(leaf)?;
                            writeln!(code, "{indent}reader.discard_array::<{kind}, {len}>(&mut values)?;").unwrap();
                        }
                    }
                    arrays = true;
                    continue;
                }
                leaf => scalar_kind(leaf)?,
            };
            writeln!(code, "{indent}reader.field::<{kind}, {len}, {keep}>()?;").unwrap();
        }
        Some(arrays)
    }
    let limit = MAX_DIRECT.min(MAX_VALUES - 1);
    let mut remaining = limit;
    let retained = if projection::no_object(&obj.fields[0]) {
        "None".to_string()
    } else {
        let ids: Vec<_> = obj.fields.iter().enumerate()
            .filter_map(|(i, f)| projection::retain(f).then_some(i as u8)).collect();
        format!("Some(&{ids:?})")
    };
    let mut code = format!(".flat({retained}, |reader| {{\n");
    let mut body = String::new();
    if emit(schema, obj, true, 0, &mut remaining, &mut body)? {
        let values = MAX_VALUES - 1 - (limit - remaining);
        code.push_str(&format!("        let mut values = {values};\n"));
    }
    code.push_str(&body);
    code.push_str("        Some(())\n    })");
    Some(code)
}

#[cfg(not(target_os = "espidf"))]
fn flat(schema: &Schema, obj: &Object) -> String {
    use std::fmt::Write;
    let fields = obj.fields.as_ref();
    if fields.is_empty() || fields.len() > MAX_DIRECT { return String::new(); }
    let single = schema.projected() && projection::no_object(&fields[0]);
    if !schema.projected() && fields.iter().any(|f| matches!(schema.nodes[usize::from(f.child)], Node::Literal(_))) {
        return projected_tree(schema, obj).unwrap_or_default();
    }
    if schema.projected() && (!single || projection::scalar_only(schema.nodes.last().unwrap()))
        && fields.iter().any(|f| matches!(schema.nodes[usize::from(f.child)], Node::Object(_) | Node::Array(_) | Node::Tuple(_) | Node::Union(_, None) | Node::Literal(_)))
    {
        return projected_tree(schema, obj).unwrap_or_default();
    }
    if !single && obj.direct.is_none() { return String::new(); }
    let mut body = String::new();
    let mut kept = Vec::new();
    let optional = fields.iter().any(Field::optional);
    let full = !optional && !schema.projected();
    for (index, field) in fields.iter().enumerate() {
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
        if full {
            // The first key is checked before reserving slots. Inline only
            // short successor keys, using bytes so source text cannot escape.
            let key = if index != 0 && field.key.len() <= 4 {
                format!("Some(&{:?})", field.key.as_bytes())
            } else { "None".to_string() };
            writeln!(body, "        reader.slot::<{kind}, {index}, {}>({key})?;", field.key.len()).unwrap();
        } else if optional {
            writeln!(body, "        reader.field::<{kind}, {}, {keep}, {}>()?;", field.key.len(), field.optional()).unwrap();
        } else {
            writeln!(body, "        reader.field::<{kind}, {}, {keep}>()?;", field.key.len()).unwrap();
        }
    }
    let method = if optional { "optional" } else { "flat" };
    let order = if single { "None".into() }
        else if optional { format!("Some({})", kept.len()) }
        else { format!("Some(&{kept:?})") };
    let finish = if full {
        let bytes = obj.direct.as_ref().unwrap().key_bytes;
        format!("reader.finish_slots::<{bytes}>()")
    } else { "Some(())".into() };
    format!(".{method}({order}, |reader| {{\n{body}        {finish}\n    }})")
}

#[cfg(not(target_os = "espidf"))]
pub(super) fn generate(schema: &Schema) -> String {
    use std::fmt::Write;
    let Some(Node::Object(obj)) = schema.nodes.last() else { return String::new() };
    let Some(layout) = &obj.layout else { return flat(schema, obj) };
    let mut code = ".ordered(|reader| {\n".to_string();
    for (field, slot) in obj.fields.iter().zip(layout.fields()) {
        if matches!(field.action, Action::Escaped | Action::IndexedEscaped) { return String::new(); }
        let literal = match &schema.nodes[field.child as usize] {
            Node::Literal(Literal::Number(n)) => Some(n.to_bits()),
            Node::Literal(Literal::Bool(v)) => Some(u64::from(*v)),
            Node::Literal(_) => return String::new(),
            _ => None,
        };
        if let Some(bits) = literal {
            writeln!(code, "        reader.literal::<{}, {}, {bits}>()?;", slot.kind, field.key.len()).unwrap();
        } else {
            writeln!(code, "        reader.field::<{}, {}>()?;", slot.kind, field.key.len()).unwrap();
        }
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
    fn optional_members_preserve_shape_order_charges_and_error_priority() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            1,0,4,0, 3,4,1,1, 15,3,0,
            1,0,b'a',0,0,131, 1,0,b'b',1,1,4, 1,0,b'c',2,2,133,
        ];
        static NODES: &[N] = &[
            N::Text, N::Primitive(1), N::Bool,
            N::Object { fields: &[
                S::field("a",0,0,128,Action::Text),
                S::field("b",1,1,0,Action::Primitive),
                S::field("c",2,2,128,Action::Bool),
            ], direct: Some((3,0,1,false)), layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).optional(Some(3), |reader| {
            reader.field::<13, 1, true, true>()?;
            reader.field::<1, 1, true, false>()?;
            reader.field::<12, 1, true, true>()?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains(".optional(Some(3)"));
        assert!(code.contains("reader.field::<13, 1, true, true>()?;"));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        assert_eq!(checked.storage, fast.storage);
        let root = fast.nodes.last().unwrap();

        // Keep the full shape and equal-length subsets alive together.
        let mut registry = Registry::default();
        let mut live = Vec::new();
        let samples = [r#"{"a":"aa","b":1,"c":true}"#, r#"{"b":2,"c":false}"#,
            r#"{"a":"x\u20ac","b":3}"#, r#"{"b":255}"#, r#"{"a":"b","b":0,"c":true}"#];
        for text in samples {
            let value = PLAN.decode_ordered(text, root, &mut registry, 0).unwrap().unwrap();
            live.push(value);
        }
        for (value, expected) in live.iter().zip(samples) {
            let mut reference = Registry::default();
            let parsed = checked.decode(expected, &mut reference, &mut Default::default(), &mut 0).unwrap();
            assert_eq!(registry.operation(128, &[value], 0), reference.operation(128, &[&parsed], 0));
        }
        let parse = |schema: &Schema, text: &str| {
            let mut registry = Registry::default();
            schema.decode(text, &mut registry, &mut Default::default(), &mut 0)
                .map(|value| (registry.operation(128, &[&value], 0).unwrap(), registry.storage_bytes()))
                .map_err(|e| (e.code, e.path, e.offset))
        };
        for text in [r#"{"a":"s","b":1}"#, r#"{"b":2}"#, r#"{"b":3,"c":false}"#] {
            assert_eq!(parse(&checked, text), parse(&fast, text));
        }
        for text in [r#"{}"#, r#"{"a":null,"b":1}"#, r#"{"b":1,"c":null}"#,
            r#"{"b":1,"b":null}"#, r#"{"a":"one","b":1,"a":2}"#, r#"{"b":1,}"#,
            r#"{"a":"s" "b":1}"#, r#"{,"b":1}"#, r#"{"b":256}"#, r#"{"c":false,"b":2}"#,
            r#"{"b":2,"a":"s"}"#, r#"{"\u0062":2}"#, r#"{"b":2}x"#] {
            assert!(PLAN.decode_ordered(text, root, &mut Registry::default(), 0).is_none(), "{text}");
            assert_eq!(parse(&checked, text), parse(&fast, text), "{text}");
        }
    }

    #[test]
    fn optional_projected_siblings_validate_even_when_discarded() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            3,0,4,0, 3,4,1,1, 6,3,0,
            1,0,b'a',0,0,1, 1,0,b'b',1,0,0, 1,0,b'c',2,0,1, 2,
        ];
        static NODES: &[N] = &[
            N::Text, N::Primitive(1), N::Bool,
            N::Object { fields: &[
                S::field("a",0,0,135,Action::Text),
                S::field("b",1,0,0,Action::Primitive),
                S::field("c",2,0,129,Action::Bool),
            ], direct: Some((1,1,1,false)), layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).optional(None, |reader| {
            reader.field::<13, 1, false, true>()?;
            reader.field::<1, 1, true, false>()?;
            reader.field::<12, 1, false, true>()?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains(".optional(None"));
        assert!(code.contains("reader.field::<12, 1, false, true>()?;"));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        assert_eq!(checked.storage, fast.storage);
        let root = fast.nodes.last().unwrap();
        for text in [r#"{"b":7}"#, r#"{"a":"escaped\\n","b":7}"#, r#"{"b":7,"c":true}"#] {
            let mut registry = Registry::default();
            let value = PLAN.decode_ordered(text, root, &mut registry, 0).unwrap().unwrap();
            assert_eq!(value, checked.decode(text, &mut registry, &mut Default::default(), &mut 0).unwrap());
        }
        for text in [r#"{"b":7,"c":1}"#, r#"{"a":"\q","b":7}"#, r#"{"a":null,"b":7}"#,
            r#"{"b":7,"c":false,"c":1}"#, r#"{"a":"s"}"#] {
            assert!(PLAN.decode_ordered(text, root, &mut Registry::default(), 0).is_none());
            let failure = |schema: &Schema| {
                let e = schema.decode(text, &mut Registry::default(), &mut Default::default(), &mut 0).unwrap_err();
                (e.code, e.path, e.offset)
            };
            assert_eq!(failure(&checked), failure(&fast));
        }
    }

    #[test]
    fn optional_projection_selects_present_keys_and_checks_discarded_required_values() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            2,0,4,0, 3,4,1,1, 6,3,0,
            1,0,b'a',0,0,1, 1,0,b'b',1,0,0, 1,0,b'c',2,0,1, 5,
        ];
        static NODES: &[N] = &[
            N::Text, N::Primitive(1), N::Bool,
            N::Object { fields: &[
                S::field("a",0,0,128,Action::Text),
                S::field("b",1,0,1,Action::Primitive),
                S::field("c",2,0,128,Action::Bool),
            ], direct: Some((2,2,1,false)), layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).optional(Some(2), |reader| {
            reader.field::<13, 1, true, true>()?;
            reader.field::<1, 1, false, false>()?;
            reader.field::<12, 1, true, true>()?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains(".optional(Some(2)"));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        assert_eq!(checked.storage, fast.storage);
        let root = fast.nodes.last().unwrap();
        let mut registry = Registry::default();
        let mut live = Vec::new();
        for text in [r#"{"a":"a","b":7,"c":false}"#, r#"{"b":255,"c":true}"#, r#"{"a":"a","b":3}"#] {
            let result = PLAN.decode_ordered(text, root, &mut registry, 0).unwrap().unwrap();
            let mut reference = Registry::default();
            let expected = checked.decode(text, &mut reference, &mut Default::default(), &mut 0).unwrap();
            assert_eq!(registry.operation(128, &[&result], 0), reference.operation(128, &[&expected], 0));
            live.push(result);
        }
        for text in [r#"{"a":"s","b":256}"#, r#"{"a":"s","c":false}"#] {
            assert!(PLAN.decode_ordered(text, root, &mut registry, 0).is_none());
            assert!(fast.decode(text, &mut registry, &mut Default::default(), &mut 0).is_err());
        }
    }

    #[test]
    fn nested_projection_keeps_one_leaf_and_checks_reused_discarded_subtrees() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        // Both p and a reference the same descriptor. Only p.x may survive.
        static WIRE: &[u8] = &[
            5,0,4,0, 12, 4,1, 3,
            6,2,0, 1,0,b'x',0,0,0, 1,0,b'y',1,0,0,
            6,3,0, 1,0,b'p',2,0,0, 1,0,b'a',2,0,0, 1,0,b'z',1,0,0,
            1,1,
        ];
        static NODES: &[N] = &[
            N::Primitive(1), N::Text,
            N::Object { fields: &[
                S::field("x",0,0,6,Action::Primitive),
                S::field("y",1,0,1,Action::Text),
            ], direct: None, layout: None },
            N::Object { fields: &[
                S::field("p",2,0,6,Action::Plain),
                S::field("a",2,0,1,Action::Plain),
                S::field("z",1,0,1,Action::Plain),
            ], direct: None, layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 5, NODES).flat(None, |reader| {
            reader.nested::<1>(NODES, |reader| {
                reader.field::<1, 1, true>()?;
                reader.field::<13, 1, false>()?;
                Some(())
            })?;
            reader.nested::<1>(NODES, |reader| {
                reader.field::<1, 1, false>()?;
                reader.field::<13, 1, false>()?;
                Some(())
            })?;
            reader.field::<13, 1, false>()?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert_eq!(code.matches("reader.nested::<1>(NODES, |reader|").count(), 2);
        assert_eq!(code.matches("reader.field::<1, 1, true>").count(), 1);
        assert_eq!(code.matches("reader.field::<1, 1, false>").count(), 1);
        let mut escaped = WIRE.to_vec();
        escaped[WIRE.iter().position(|&b| b == b'x').unwrap()] = b'"';
        assert!(!S::registration(&escaped, 0).unwrap().contains(".flat("));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        assert_eq!(checked.storage, fast.storage);
        let root = fast.nodes.last().unwrap();
        let parse = |schema: &Schema, text: &str| {
            let mut registry = Registry::default();
            let result = schema.decode(text, &mut registry, &mut Default::default(), &mut 0)
                .map_err(|e| (e.code, e.path, e.offset));
            assert_eq!(registry.storage_bytes(), 0);
            result
        };
        let budget = |len| format!(r#"{{"p":{{"x":7,"y":"\u20ac"}},"a":{{"x":0,"y":"{}"}},"z":"!"}}"#, "s".repeat(len));
        for text in [r#" {"p": { "x":255, "y":"\n" }, "a":{"x":9,"y":"ok"},"z":"end"} "#,
            &budget(MAX_DECODED - 4)]
        {
            let mut registry = Registry::default();
            let value = PLAN.decode_ordered(text, root, &mut registry, 0).unwrap().unwrap();
            assert_eq!(Ok(value), parse(&checked, text));
            assert_eq!(registry.storage_bytes(), 0);
        }
        for text in [
            r#"{"p":{"y":"s","x":1},"a":{"x":2,"y":"t"},"z":""}"#,
            r#"{"p":{"\u0078":1,"y":"s"},"a":{"x":2,"y":"t"},"z":""}"#,
            r#"{"p":{"x":1,"y":"s"},"a":{"x":2,"x":3,"y":"t"},"z":""}"#,
            r#"{"p":{"x":1,"y":"s"},"a":{"x":2},"z":""}"#,
            r#"{"p":{"x":1,"y":"s"},"a":{"x":256,"y":"t"},"z":""}"#,
            r#"{"p":{"x":1,"y":"s"},"a":{"x":2,"y":"\uD800"},"z":""}"#,
            r#"{"p":{"x":1,"y":"s"},"a":null,"z":""}"#,
            r#"{"p":{"x":1,"y":"s"},"a":{"x":2,"y":"t"},"z":""}!"#,
            &budget(MAX_DECODED - 3),
        ] {
            assert!(PLAN.decode_ordered(text, root, &mut Registry::default(), 0).is_none(), "{text}");
            assert_eq!(parse(&checked, text), parse(&fast, text), "{text}");
        }
    }

    #[test]
    fn projected_arrays_share_the_remaining_value_budget_and_validate_every_element() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            3,0,5,0, 4,1, 4,9, 5,0,0, 5,1,0,
            6,3,0, 1,0,b'i',0,0,0, 1,0,b'a',2,0,0, 1,0,b'b',3,0,0,
            1,
        ];
        static NODES: &[N] = &[
            N::Primitive(1), N::Primitive(9), N::Array(0), N::Array(1),
            N::Object { fields: &[
                S::field("i",0,0,6,Action::Plain),
                S::field("a",2,0,1,Action::Plain),
                S::field("b",3,0,1,Action::Plain),
            ], direct: None, layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).flat(None, |reader| {
            let mut values = 252;
            reader.field::<1, 1, true>()?;
            reader.discard_array::<1, 1>(&mut values)?;
            reader.discard_array::<9, 1>(&mut values)?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains("let mut values = 252;"));
        assert!(code.contains("reader.discard_array::<1, 1>(&mut values)?;"));
        assert!(code.contains("reader.discard_array::<9, 1>(&mut values)?;"));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        let root = fast.nodes.last().unwrap();
        let parse = |schema: &Schema, text: &str| {
            schema.decode(text, &mut Registry::default(), &mut Default::default(), &mut 0)
                .map_err(|e| (e.code, e.path, e.offset))
        };
        let budget = |n| format!(r#"{{"i":8,"a":[{}],"b":[2]}}"#, vec!["0"; n].join(","));
        for text in [r#"{"i":7,"a":[0, 255],"b":[0.5,2e3, -1, 3.2e38 ]}"#,
            r#"{"i":7,"a":[],"b":[ ]}"#, &budget(MAX_VALUES - 5)]
        {
            let mut registry = Registry::default();
            let value = PLAN.decode_ordered(text, root, &mut registry, 0).unwrap().unwrap();
            assert_eq!(Ok(value), parse(&checked, text));
            assert_eq!(registry.storage_bytes(), 0);
        }
        for text in [
            r#"{"i":7,"a":[256],"b":[]}"#, r#"{"i":7,"a":[1],"b":[2,4e38]}"#,
            r#"{"i":7,"a":[1],"b":[1,]}"#, r#"{"i":7,"a":[1 2],"b":[false]}"#,
            r#"{"i":7,"a":[1],"b":[-0.5,null]}"#, &budget(MAX_VALUES - 4),
        ] {
            assert!(PLAN.decode_ordered(text, root, &mut Registry::default(), 0).is_none());
            assert_eq!(parse(&checked, text), parse(&fast, text), "{text}");
        }
    }

    #[test]
    fn generated_scalar_unions_validate_width_text_budget_and_each_array_token() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            3,0,7,0, 4,1, 0, 1, 3, 9,4,0, 0,0,1,0,2,0,3,0, 5,4,0,
            6,3,0, 1,0,b'v',4,0,0, 1,0,b'i',0,0,0, 1,0,b'a',5,0,0,
            2,
        ];
        static NODES: &[N] = &[
            N::Primitive(1), N::Null, N::Bool, N::Text, N::Union(&[0,1,2,3], None), N::Array(4),
            N::Object { fields: &[
                S::field("v",4,0,7,Action::Plain),
                S::field("i",0,0,0,Action::Plain),
                S::field("a",5,0,1,Action::Plain),
            ], direct: None, layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).flat(None, |reader| {
            let mut values = 252;
            reader.discard_union::<1, 1, true, true, true>()?;
            reader.field::<1, 1, true>()?;
            reader.discard_union_array::<1, 1, true, true, true>(&mut values)?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains("reader.discard_union::<1, 1, true, true, true>()?;"));
        assert!(code.contains("reader.discard_union_array::<1, 1, true, true, true>(&mut values)?;"));
        let mut literal = WIRE.to_vec();
        literal.splice(7..8, [12, 1]); // literal true must reject false
        let literal_code = S::registration(&literal, 0).unwrap();
        assert!(literal_code.contains("reader.discard_choices::<1, 1, true, false, true>(NODES, &[2], None)?;"));
        assert!(literal_code.contains("reader.discard_choices::<1, 1, true, false, true>(NODES, &[2], Some(&mut values))?;"));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        let root = fast.nodes.last().unwrap();
        let parse = |schema: &Schema, text: &str| {
            schema.decode(text, &mut Registry::default(), &mut Default::default(), &mut 0)
                .map_err(|e| (e.code, e.path, e.offset))
        };
        let budget = |n| format!(r#"{{"v":"\u20ac","i":7,"a":["{}"]}}"#, "x".repeat(n));
        for text in [
            r#"{"v":null,"i":7,"a":[null, 255, "ok",true, false, "\ud83d\ude80"]}"#,
            r#"{"v":0,"i":7,"a":[]}"#, &budget(MAX_DECODED - 3),
        ] {
            let mut registry = Registry::default();
            let value = PLAN.decode_ordered(text, root, &mut registry, 0).unwrap().unwrap();
            assert_eq!(Ok(value), parse(&checked, text));
            assert_eq!(registry.storage_bytes(), 0);
        }
        for text in [
            r#"{"v":-1,"i":7,"a":[]}"#, r#"{"v":nul,"i":7,"a":[]}"#,
            r#"{"v":true,"i":7,"a":[256]}"#, r#"{"v":false,"i":7,"a":["\ud800"]}"#,
            r#"{"v":0,"v":null,"i":7,"a":[]}"#, r#"{"v":1,"i":7,"a":[null,{}]}"#,
            r#"{"v":true,"i":7,"a":[nullx]}"#, &budget(MAX_DECODED - 2),
        ] {
            assert!(PLAN.decode_ordered(text, root, &mut Registry::default(), 0).is_none());
            assert_eq!(parse(&checked, text), parse(&fast, text));
        }
        // A missing token kind cannot be accepted via the numeric fast path.
        let Node::Object(obj) = root else { unreachable!() };
        for text in [r#"{"v":7}"#, r#"{"v":true}"#] {
            let mut registry = Registry::default();
            let mut reader = FlatReader::start::<false>(text, obj, None, &mut registry).unwrap();
            reader.claim::<1>().unwrap();
            assert!(reader.union_item::<0, true, false, true>().is_none());
        }
    }

    #[test]
    fn tuple_projection_charges_each_item_before_variable_arrays() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            3,0,6,0, 4,1, 3, 1, 11,3,0, 0,0,1,0,2,0, 5,0,0,
            6,3,0, 1,0,b't',3,0,0, 1,0,b'i',0,0,0, 1,0,b'a',4,0,0, 2,
        ];
        static NODES: &[N] = &[
            N::Primitive(1), N::Text, N::Bool, N::Tuple(&[0,1,2]), N::Array(0),
            N::Object { fields: &[
                S::field("t",3,0,7,Action::Plain),
                S::field("i",0,0,0,Action::Plain),
                S::field("a",4,0,1,Action::Plain),
            ], direct: None, layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 3, NODES).flat(None, |reader| {
            let mut values = 249;
            reader.discard_tuple::<1>(|reader| {
                reader.tuple_item::<1, true>()?;
                reader.tuple_item::<13, false>()?;
                reader.tuple_item::<12, false>()?;
                Some(())
            })?;
            reader.field::<1, 1, true>()?;
            reader.discard_array::<1, 1>(&mut values)?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains("let mut values = 249;"));
        assert!(code.contains("reader.tuple_item::<1, true>()?;"));
        assert!(code.contains("reader.tuple_item::<13, false>()?;"));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        let root = fast.nodes.last().unwrap();
        let parse = |schema: &Schema, text: &str| {
            schema.decode(text, &mut Registry::default(), &mut Default::default(), &mut 0)
                .map_err(|e| (e.code, e.path, e.offset))
        };
        let sample = |key: &str, tuple: &str, count| {
            format!(r#"{{"{key}":[ {tuple} ],"i":5,"a":[{}]}}"#, vec!["1"; count].join(","))
        };
        for (key, tuple, count, ordered) in [
            ("t", r#"255, "\u00e9", true"#, 249, true),
            ("t", r#"0,"",false"#, 250, false),
            ("t", r#"0,"""#, 0, false),
            ("t", r#"0,"",true,true"#, 0, false),
            ("t", r#"256,"",true"#, 0, false),
            ("t", r#"0,"\udc00",false"#, 0, false),
            ("t", r#"0,"",null"#, 0, false),
            ("k", r#"0,"",true"#, 0, false),
            (r#"\u0074"#, r#"0,"",true"#, 0, false),
        ] {
            let input = sample(key, tuple, count);
            assert_eq!(PLAN.decode_ordered(&input, root, &mut Registry::default(), 0).is_some(), ordered);
            assert_eq!(parse(&checked, &input), parse(&fast, &input));
        }
    }

    #[test]
    fn nested_validation_limits_expanded_descriptors_and_depth() {
        fn generated(width: u8, depth: u8) -> bool {
            let mut wire = vec![2,0,depth + 1,0, 1];
            for child in 0..depth {
                wire.extend([6,width,0]);
                for i in 0..width { wire.extend([1,0,b'a' + i,child,0,0]); }
            }
            wire.push(0);
            let code = FixedJsonSchema::registration(&wire, 0).unwrap();
            assert!(!code.contains(", true>()?;"));
            code.contains("reader.nested::<")
        }
        assert!(generated(3, 3));
        assert!(!generated(4, 3));
        assert!(generated(1, 4));
        assert!(!generated(1, 5));
    }

    #[test]
    fn packed_literal_fields_compare_before_publication_without_changing_zero_sign() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            1,0,3,0, 13,0,0,0,0,0,0,0,0, 12,1, 6,2,0,
            1,0,b'x',0,0,0, 1,0,b'y',1,0,0,
        ];
        static FIELDS: &[FixedField] = &[
            FixedField::new("x", 11, 0), FixedField::new("y", 12, 8),
        ];
        static LAYOUT: FixedLayout = FixedLayout::new(FIELDS);
        static NODES: &[N] = &[
            N::NumberBits(0), N::BoolValue(true),
            N::Object { fields: &[
                S::field("x",0,0,0,Action::Plain),
                S::field("y",1,0,0,Action::Plain),
            ], direct: None, layout: Some(&LAYOUT) },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 2, NODES).ordered(|reader| {
            reader.literal::<11, 1, 0>()?;
            reader.literal::<12, 1, 1>()?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains("reader.literal::<11, 1, 0>()?;"));
        assert!(code.contains("reader.literal::<12, 1, 1>()?;"));
        let schema = PLAN.instantiate();
        let root = schema.nodes.last().unwrap();
        let row = PLAN.ordered_record(r#"{"x":-0.0,"y":true}"#, root).unwrap();
        assert_eq!(row.native_scalar_at(0,11), Some(1 << 63));
        for s in [r#"{"x":1,"y":true}"#, r#"{"x":0,"y":false}"#, r#"{"x":0,"x":0,"y":true}"#] {
            assert!(PLAN.ordered_record(s, root).is_none());
            assert!(schema.decode(s, &mut Registry::default(), &mut Default::default(), &mut 0).is_err());
        }
    }

    fn required_row() -> (&'static [u8], &'static FixedJsonSchema) {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            1,0,3,0, 3,4,1, 15,2,0,
            1,0,b'a',0,0,3, 1,0,b'b',1,1,4,
        ];
        static NODES: &[N] = &[
            N::Text, N::Primitive(1),
            N::Object { fields: &[
                S::field("a",0,0,0,Action::Text),
                S::field("b",1,1,0,Action::Primitive),
            ], direct: Some((2,2,2,false)), layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 2, NODES).flat(Some(&[0,1]), |reader| {
            reader.slot::<13, 0, 1>(None)?;
            reader.slot::<1, 1, 1>(Some(b"b"))?;
            reader.finish_slots::<2>()
        });
        (WIRE, &PLAN)
    }

    #[test]
    fn required_slots_validate_before_publication() {
        let (wire, plan) = required_row();
        let code = FixedJsonSchema::registration(wire, 0).unwrap();
        assert!(code.contains("reader.slot::<13, 0, 1>(None)?;"));
        assert!(code.contains("reader.slot::<1, 1, 1>(Some(&[98]))?;"));
        assert!(code.contains("reader.finish_slots::<2>()"));
        let fast = plan.instantiate();
        let root = fast.nodes.last().unwrap();
        let checked = Schema::parse(wire).unwrap();
        let parse = |schema: &Schema, text: &str| {
            let mut registry = Registry::default();
            schema.decode(text, &mut registry, &mut Default::default(), &mut 0)
                .map(|value| (registry.operation(128, &[&value], 0).unwrap(), registry.storage_bytes()))
                .map_err(|e| (e.code, e.path, e.offset))
        };
        for text in [r#"{"a":"abc","b":255}"#, r#" { "a": "x\u20ac" , "b" : 12 } "#,
            r#"{"a":"hello","b": 7 }"#, r#"{"a" : "x","b":1}"#] {
            assert!(plan.decode_ordered(text, root, &mut Registry::default(), 0).unwrap().is_ok());
            assert_eq!(parse(&fast, text), parse(&checked, text));
        }
        let mut registry = Registry::default();
        for text in [r#"{"a":"abc","c":1}"#, r#"{"a":"x","b":256}"#, r#"{"a":"x","b":"#,
            r#"{"a":"x","a":"y","b":1}"#, r#"{"a":"x","b":2}x"#, r#"{"b":2,"a":"x"}"#] {
            assert!(plan.decode_ordered(text, root, &mut registry, 0).is_none(), "{text}");
            assert_eq!(registry.storage_bytes(), 0);
            assert_eq!(parse(&fast, text), parse(&checked, text));
        }
        assert!(plan.decode_ordered(r#"{"a":"abc","b":1}"#, root, &mut registry,
            crate::MAX_STRING_STORAGE_BYTES).unwrap().is_err());
        assert_eq!(registry.storage_bytes(), 0);
    }

    #[test]
    fn ordered_and_checked_json_share_live_text_without_reusing_the_row() {
        let (wire, plan) = required_row();
        for schema in [plan.instantiate(), Schema::parse(wire).unwrap()] {
            let mut registry = Registry::default();
            let mut buffers = crate::buffers::Registry::default();
            let label = "device-name-".repeat(16);
            let get = |row: &Value| {
                let Value::Object(owner) = row else { panic!() };
                let owner = owner.borrow();
                let field = owner.properties.get(0).unwrap();
                let Value::String(text) = field.value.as_ref() else { panic!() };
                text.clone()
            };
            let first = format!(r#"{{"a":"{label}","b":1}}"#);
            let second = format!(r#"{{"a":"{label}","b":2}}"#);
            let a = schema.decode(&first, &mut registry, &mut buffers, &mut 0).unwrap();
            let charge = registry.storage_bytes();
            let b = if schema.fixed.is_some() {
                plan.decode_ordered(&second, schema.nodes.last().unwrap(), &mut registry, 0).unwrap().unwrap()
            } else {
                schema.decode(&second, &mut registry, &mut buffers, &mut 0).unwrap()
            };
            assert_ne!(a, b);
            assert_eq!(get(&a).as_ptr(), get(&b).as_ptr());
            assert_eq!(registry.storage_bytes(), 2 * charge);
            let invalid = format!(r#"{{"a":"{label}","b":256}}"#);
            assert!(schema.decode(&invalid, &mut registry, &mut buffers, &mut 0).is_err());
            let too_long = format!(r#"{{"a":"{}","b":1}}"#, "x".repeat(MAX_DECODED + 1));
            assert!(schema.decode(&too_long, &mut registry, &mut buffers, &mut 0).is_err());
            assert_eq!(registry.storage_bytes(), 2 * charge);
        }
    }

    #[test]
    fn retained_mixed_literals_match_escaped_text_before_publication() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            1,0,3,0, 8,2,0,b'o',b'k', 12,1, 6,2,0,
            1,0,b'x',0,0,0, 1,0,b'y',1,0,0,
        ];
        static NODES: &[N] = &[
            N::TextValue("ok"), N::BoolValue(true),
            N::Object { fields: &[
                S::field("x",0,0,0,Action::Plain),
                S::field("y",1,0,0,Action::Plain),
            ], direct: None, layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 2, NODES).flat(Some(&[0, 1]), |reader| {
            reader.literal::<1>(NODES, 0)?;
            reader.literal::<1>(NODES, 1)?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains("reader.literal::<1>(NODES, 0)?;"));
        let schema = PLAN.instantiate();
        let root = schema.nodes.last().unwrap();
        let mut registry = Registry::default();
        let value = PLAN.decode_ordered(r#"{"x":"o\u006b","y":true}"#, root, &mut registry, 0)
            .unwrap().unwrap();
        assert_eq!(registry.operation(1, &[&value, &Value::String("x".into())], 0).unwrap(),
            Value::String("ok".into()));
        for s in [r#"{"x":"no","y":true}"#, r#"{"x":"ok","y":false}"#, r#"{"x":"ok","x":true}"#] {
            assert!(PLAN.decode_ordered(s, root, &mut registry, 0).is_none());
        }
    }

    #[test]
    fn retained_row_validates_discarded_subtrees_and_literal_arrays() {
        use FixedJsonNode as N;
        use FixedJsonSchema as S;
        static WIRE: &[u8] = &[
            2,0,8,0, 4,1, 3, 12,1, 8,2,0,b'o',b'k', 9,3,0,0,0,2,0,3,0, 5,4,0,
            6,1,0, 1,0,b't',2,0,0,
            6,4,0, 1,0,b'a',5,0,0, 1,0,b'i',0,0,0, 1,0,b'n',6,0,0, 1,0,b's',1,0,0, 10,
        ];
        static NODES: &[N] = &[
            N::Primitive(1), N::Text, N::BoolValue(true), N::TextValue("ok"),
            N::Union(&[0,2,3], None), N::Array(4),
            N::Object { fields: &[S::field("t",2,0,0,Action::Plain)], direct: None, layout: None },
            N::Object { fields: &[
                S::field("a",5,0,1,Action::Plain), S::field("i",0,0,0,Action::Plain),
                S::field("n",6,0,1,Action::Plain), S::field("s",1,0,0,Action::Plain),
            ], direct: None, layout: None },
        ];
        static PLAN: S = S::new(WIRE, 0, WIRE.len(), 7, NODES).flat(Some(&[1, 3]), |reader| {
            let mut values = 250;
            reader.discard_choices::<1, 1, false, false, false>(NODES, &[2,3], Some(&mut values))?;
            reader.field::<1, 1, true>()?;
            reader.nested::<1>(NODES, |reader| {
                reader.discard_choices::<1, 0, false, false, false>(NODES, &[2], None)?;
                Some(())
            })?;
            reader.field::<13, 1, true>()?;
            Some(())
        });
        let code = S::registration(WIRE, 0).unwrap();
        assert!(code.contains(".flat(Some(&[1, 3])"));
        assert!(code.contains("let mut values = 250;"));
        assert!(code.contains("reader.discard_choices::<1, 1, false, false, false>(NODES, &[2, 3]"));
        let checked = Schema::parse(WIRE).unwrap();
        let fast = PLAN.instantiate();
        let root = fast.nodes.last().unwrap();
        let parse = |schema: &Schema, text: &str| {
            let mut registry = Registry::default();
            schema.decode(text, &mut registry, &mut Default::default(), &mut 0)
                .map(|v| (registry.operation(128, &[&v], 0).unwrap(), registry.storage_bytes()))
                .map_err(|e| (e.code, e.path, e.offset))
        };
        let with = |s: &str| format!(r#"{{"a":[{s}],"i":2,"n":{{"t":true}},"s":"hello"}}"#);
        for s in [with("0,255,true,\"ok\",\"o\\u006b\""), with(""), with(&["1";250].join(","))] {
            PLAN.decode_ordered(&s, root, &mut Registry::default(), 0).unwrap().unwrap();
            assert_eq!(parse(&checked, &s), parse(&fast, &s));
        }
        for s in [
            with("256"), with("\"bad\""), with("false"), with("null"), with("1,"),
            with(&["1";251].join(",")), with("0").replace("true","false"),
            with("true").replace("\"s\"", "\"i\""),
            r#"{"s":"reordered","n":{"t":true},"a":[],"i":2}"#.into(),
        ] {
            assert!(PLAN.decode_ordered(&s, root, &mut Registry::default(), 0).is_none());
            assert_eq!(parse(&checked, &s), parse(&fast, &s));
        }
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
