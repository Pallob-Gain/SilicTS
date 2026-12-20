// SilicTS typed JSON projections. Project license not yet selected.
use super::*;

// The field actions leave three low bits free after schema verification.
// No extra field storage, per-request mask decoding or full-object shape cache.
const DISCARD: u8 = 1;
const NO_OBJECT: u8 = 2;
const SCALAR_ONLY: u8 = 4;
// The root is implicit. On child nodes the same bit identifies a path
// selected by the compiler. It never doubles as a growth proof there.
const NESTED: u8 = 4;

#[cfg(not(target_os = "espidf"))]
pub(super) fn retain(field: &Field) -> bool { field.flags & DISCARD == 0 }

#[cfg(not(target_os = "espidf"))]
pub(super) fn no_object(field: &Field) -> bool { field.flags & NO_OBJECT != 0 }

pub(super) fn selected(obj: &Object) -> bool {
    obj.fields.first().is_some_and(|f| f.flags & NESTED != 0)
}

pub(super) fn marked(bitmap: &[u8], id: usize) -> bool {
    bitmap.get(id / 8).is_some_and(|b| b & (1 << (id % 8)) != 0)
}

// Schema version 6 supplies a sorted UTF-8 set of observed names for
// a selected string dictionary. Only the lookup result is observable.
fn record_subset(reader: &mut Reader<'_>, nodes: &mut [Node]) -> crate::Result<()> {
    let Some(Node::Record(child)) = nodes.last() else { return Err(INVALID.into()) };
    let child = *child;
    let count = reader.count()?;
    if count == 0 { return Err(INVALID.into()); }
    let mut names: Vec<Cow<'static, str>> = Vec::with_capacity(count);
    for _ in 0..count {
        let key = reader.string(MAX_KEY)?;
        if names.last().is_some_and(|previous| previous >= &key) { return Err(INVALID.into()); }
        names.push(key);
    }
    reader.storage += count * size_of::<Cow<'static, str>>();
    *nodes.last_mut().unwrap() = Node::RecordSubset(child, names.into_boxed_slice());
    Ok(())
}

// A descriptor may be shared. Only a selected object or an explicitly
// marked array/tuple may lead to another projection. An unmarked parent
// must never receive an abbreviated child. Check this once on loading.
pub(super) fn nested(
    reader: &mut Reader<'_>,
    nodes: &mut [Node],
    version: u8,
    bitmap: &[u8],
) -> crate::Result<()> {
    let root = nodes.len() - 1;
    let open = version == 6;
    let mut has_subset = false;
    // Open dictionaries extend container masks, never scalar replacement.
    let version = if open { 4 } else { version };
    if !marked(bitmap, root) || bitmap[root / 8] >> (root % 8) != 1 {
        return Err(INVALID.into());
    }
    let mut reached = [0u8; MAX_NODES / 8];
    reached[root / 8] = 1 << (root % 8);
    for id in 0..nodes.len() {
        if !marked(bitmap, id) {
            let invalid = match &nodes[id] {
                Node::Object(obj) => obj.fields.iter().any(|f| marked(bitmap, f.child as usize)),
                Node::Array(child) | Node::Record(child) => marked(bitmap, *child as usize),
                Node::Tuple(ids) | Node::Union(ids, _) =>
                    ids.iter().any(|child| marked(bitmap, *child as usize)),
                _ => false,
            };
            if invalid { return Err(INVALID.into()); }
            continue;
        }
        if let Node::Record(child) = nodes[id] {
            // A retained dictionary entry is observable in its entirety.
            if !open || marked(bitmap, child as usize) { return Err(INVALID.into()); }
            record_subset(reader, &mut nodes[..=id])?;
            has_subset = true;
            continue;
        }
        // A collection is never scalarized and has no field mask.
        // Keep normal array construction, cardinality and checked indexing.
        // Its bit proves every use of this descriptor permits child masks.
        if version == 4 {
            let children: Option<&[u16]> = match &nodes[id] {
                Node::Array(child) if id != root => Some(std::slice::from_ref(child)),
                Node::Tuple(ids) if id != root => Some(ids),
                Node::Union(ids, _) => Some(ids),
                _ => None,
            };
            if let Some(children) = children {
                let mut descends = false;
                for &child in children {
                    let child = child as usize;
                    if marked(bitmap, child) {
                        reached[child / 8] |= 1 << (child % 8);
                        descends = true;
                    }
                }
                if !descends { return Err(INVALID.into()); }
                continue;
            }
        }
        install(reader, &mut nodes[..=id], version, id == root)?;
        let Node::Object(obj) = &nodes[id] else { return Err(INVALID.into()); };
        let mut descends = false;
        for field in obj.fields.iter() {
            let child = field.child as usize;
            if field.flags & DISCARD == 0 && marked(bitmap, child) {
                reached[child / 8] |= 1 << (child % 8);
                descends = true;
            }
        }
        if !descends && (id == root || version == 4 && obj.fields.iter().all(|f| f.flags & DISCARD == 0)) {
            return Err(INVALID.into());
        }
    }
    if open != has_subset || &reached[..bitmap.len()] != bitmap { return Err(INVALID.into()); }
    Ok(())
}


pub(super) fn install(
    reader: &mut Reader<'_>,
    nodes: &mut [Node],
    version: u8,
    root: bool,
) -> crate::Result<()> {
    let Some((Node::Object(object), children)) = nodes.split_last_mut() else {
        return Err(INVALID.into());
    };
    let fields = object.fields.to_mut();
    let count = fields.len();
    if !(1..=MAX_ITEMS).contains(&count) {
        return Err(INVALID.into());
    }
    let bits = reader.take(count.div_ceil(8))?;
    if count % 8 != 0 && bits[bits.len() - 1] >> (count % 8) != 0 {
        return Err(INVALID.into());
    }
    let mut kept = 0;
    let mut flat = true;
    let mut keys = 0;
    for (i, field) in fields.iter_mut().enumerate() {
        let scalar = matches!(
            children[field.child as usize],
            Node::Number | Node::Primitive(_) | Node::Text | Node::Bool
        );
        flat &= scalar;
        if bits[i / 8] & (1 << (i % 8)) == 0 {
            field.flags |= DISCARD;
        } else {
            kept += 1;
            keys += field.key.len();
            if version == 3 || version == 5 {
                let path = version == 5 && matches!(&children[field.child as usize],
                    Node::Object(obj) if selected(obj));
                if field.optional() || !(scalar || path) { return Err(INVALID.into()); }
            }
        }
    }
    if (matches!(version, 3 | 5) && kept != 1) || (version == 2 && kept == count)
        || (version == 4 && kept == 0)
    {
        return Err(INVALID.into());
    }
    if !root { fields[0].flags |= NESTED; }
    let single = kept == 0 || matches!(version, 3 | 5);
    // Small objects always use a linear lookup. A larger object needs
    // the compiler's checked permutation to resolve noncanonical keys.
    // Only compact projections use a u64 mask and u8 plan lengths.
    // Wider objects retain their indexed actions and use projected_object.
    if flat && count <= MAX_DIRECT && fields.iter().all(|f| !matches!(f.action,
        Action::Escaped | Action::IndexedEscaped)
        && (count < 8 || f.action != Action::Plain)) {
        for field in fields.iter_mut() {
            field.action = match children[field.child as usize] {
                Node::Number => Action::Number,
                Node::Text => Action::Text,
                Node::Bool => Action::Bool,
                Node::Primitive(_) => Action::Primitive,
                _ => unreachable!(),
            };
        }
        // A validation-only or single-result parse never uses a shape
        // cache. Keep the plan only if it carries an optional-field count.
        let required = fields.iter().filter(|f| !f.optional()).count();
        if !single || required != count {
            reader.storage += size_of::<Direct>();
            object.direct = Some(Box::new(Direct {
                shape_len: kept as u8,
                required_count: required as u8,
                key_bytes: u16::try_from(keys).map_err(|_| INVALID)?,
                ..Direct::default()
            }));
        }
    }
    if single {
        fields[0].flags |= NO_OBJECT;
        // A single retained path passes only through selected objects,
        // ending at a required scalar. Its siblings use discard(), including
        // disjoint nullable arrays, objects and base64. A dynamic value,
        // dictionary or tagged union can still build a temporary owner.
        // Refuse the shortcut even for an unused such descriptor.
        if root && (flat || children.iter().all(|n| matches!(n,
            Node::Bool | Node::Number | Node::Primitive(_) | Node::Text | Node::Literal(_)
            | Node::Object(_) | Node::Array(_) | Node::Tuple(_) | Node::Base64
            | Node::Union(_, None)))) {
            fields[0].flags |= SCALAR_ONLY;
        }
    }
    Ok(())
}

pub(super) fn scalar_only(root: &Node) -> bool {
    matches!(root, Node::Object(obj) if obj.fields[0].flags & SCALAR_ONLY != 0)
}

pub(super) fn flat_growth(object: &Object, input: usize) -> Option<usize> {
    // This bound covers retained registry owners. A scalar result
    // creates none. Assignment checks the exact register string bytes,
    // and the caller reserves MAX_STRING_BYTES for a thrown error.
    if object.fields[0].flags & SCALAR_ONLY != 0 {
        return Some(0);
    }
    let plan = object.direct.as_ref()?;
    Some(crate::values::flat_json_charge(usize::from(plan.shape_len),
        usize::from(plan.key_bytes) + input.min(MAX_DECODED)))
}

impl Cursor<'_> {
    // Commit only complete, bounded decimal tokens. Keep the comma before
    // any exceptional token for the ordinary decoder, including its item
    // index, quota and exact-width conversion. No error object per number.
    #[inline]
    pub(super) fn decimal_run(&mut self, limit: usize, narrow: bool) -> usize {
        let mut scan = *self;
        let mut count = 0;
        let max = if narrow { 38 } else { 308 };
        while count < limit {
            let start = scan.pos;
            if !scan.mantissa() || scan.pos - start > max { break; }
            if matches!(scan.peek(), Some(b'e' | b'E')) {
                let room = max - (scan.pos - start);
                let Some(power) = scan.small_exponent() else { break };
                // The magnitude before scaling is strictly less than
                // 10^(mantissa bytes). A negative exponent can only shrink it.
                if power > room as i32 { break; }
            }
            let next = scan.peek();
            if !matches!(next, Some(b',' | b']')) { break; }
            self.pos = scan.pos;
            count += 1;
            if next != Some(b',') { break; }
            scan.pos += 1;
        }
        count
    }

    #[inline]
    pub(super) fn skip_finite(&mut self, narrow: bool) -> Decoded<()> {
        let start = self.pos;
        let exponent = self.scan_number()?;
        // Decimal tokens of at most 38 or 308 bytes are smaller than
        // 10^38 or 10^308 respectively. Exponents and longer tokens
        // still use the exact target-width conversion and range check.
        let safe_digits = if narrow { 38 } else { 308 };
        if exponent || self.pos - start > safe_digits {
            let kind = if narrow { &Node::Primitive(9) } else { &Node::Number };
            numeric(&self.text[start..self.pos], kind, start)?;
        }
        Ok(())
    }

    // Retain only the field index. An unrecognized key in strip mode
    // consumes its value here, without restarting the enclosing record.
    #[inline(never)]
    fn projected_miss(
        &mut self, fields: &[Field], at: usize, next: usize, depth: usize, reject: bool,
    ) -> Decoded<Option<usize>> {
        self.pos = at;
        if let Some(field) = fields.get(next) {
            if field.optional() && field.lookahead() != 0 {
                let required = next + field.lookahead();
                if self.flat_key(&fields[required]).is_some() {
                    return Ok(Some(required));
                }
                self.pos = at;
            }
        }
        let key = self.quoted(Some(MAX_KEY))?;
        self.space();
        self.need(b':').map_err(|e| e.field(&key))?;
        if let Some(index) = Field::lookup(fields, &key) {
            self.space();
            return Ok(Some(index));
        }
        if reject {
            return Err(error("kind", at).field(&key));
        }
        self.skip(depth).map_err(|e| e.field(&key))?;
        Ok(None)
    }

    // Even unobserved schema strings consume decoded length budget. Check
    // escape validity, including surrogate pairs, without creating a String.
    pub(super) fn discard_text(&mut self, limit: usize) -> Decoded<usize> {
        let at = self.pos;
        self.pos += 1;
        let mut start = self.pos;
        let mut len = 0;
        loop {
            self.pos = crate::text::json_scan::string_end(self.text.as_bytes(), self.pos);
            match self.peek() {
                Some(c @ (b'"' | b'\\')) => {
                    len += self.pos - start;
                    if len > limit {
                        return Err(error("limit", at));
                    }
                    self.pos += 1;
                    if c == b'"' {
                        return Ok(len);
                    }
                    len += self.escape()?.len_utf8();
                    if len > limit {
                        return Err(error("limit", at));
                    }
                    start = self.pos;
                }
                Some(0..=31) | None => return Err(error("syntax", self.pos)),
                _ => self.pos += 1,
            }
        }
    }
}

impl<'a, 's> Decoder<'a, 's, '_> {
    // An unobserved subtree still has to pass exactly the same validation.
    // Specialize matching kinds only. Mismatches and complex variants use
    // value() so syntax errors still take precedence over kind errors.
    pub(super) fn discard(&mut self, node: &'s Node, depth: usize) -> Decoded<()> {
        self.cursor.space();
        let at = self.cursor.pos;
        if self.values == 0 {
            return Err(error("limit", at));
        }
        // For a disjoint nullable or mixed union, the first token
        // identifies a unique nonliteral kind. Never guess a discriminator.
        let token = self.cursor.peek();
        let node = match (node, token) {
            (Node::Union(ids, discriminator), Some(c @ (b'"' | b'[' | b'{'))) => {
                let kind = match c {
                    b'"' => Kind::Text,
                    b'[' => Kind::Array,
                    _ if discriminator.is_none() => Kind::Object,
                    _ => return self.value(node, depth).map(drop),
                };
                ids.iter().map(|&id| &self.schema.nodes[id as usize])
                    .find(|n| n.kind() == Some(kind) && !matches!(n, Node::Literal(_)))
                    .unwrap_or(node)
            }
            _ => node,
        };
        match (node, token) {
            #[cfg(any(not(target_os = "espidf"), feature = "json-base64"))]
            (Node::Base64, Some(b'"')) => {
                self.values -= 1;
                let (_, len) = self.cursor.base64::<false>(self.bytes)?;
                self.bytes -= len;
            }
            (Node::Text, Some(b'"')) => {
                self.values -= 1;
                self.bytes -= self.cursor.discard_text(self.bytes)?;
            }
            (Node::Number | Node::Primitive(9 | 10), Some(b'-' | b'0'..=b'9')) => {
                self.values -= 1;
                self.cursor.skip_finite(matches!(node, Node::Primitive(9)))?;
            }
            (Node::Primitive(_), Some(b'-' | b'0'..=b'9')) => {
                self.values -= 1;
                self.number_leaf(node)?;
            }
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            (Node::Record(id) | Node::RecordSubset(id, _), Some(b'{')) if depth < MAX_DEPTH => {
                self.values -= 1;
                self.cursor.pos += 1;
                self.projected_dictionary(*id, None, depth + 1)?;
            }
            (Node::Object(object), Some(b'{')) if depth < MAX_DEPTH => {
                self.values -= 1;
                self.cursor.pos += 1;
                self.projected_object(object, depth + 1, false)?;
            }
            (Node::Array(_) | Node::Tuple(_), Some(b'[')) if depth < MAX_DEPTH => {
                self.values -= 1;
                self.cursor.pos += 1;
                self.discard_array(node, depth + 1)?;
            }
            _ => {
                self.value(node, depth)?;
            }
        }
        Ok(())
    }

    // Retain only observed names. The compiler excludes iteration and
    // escaping dictionaries. Discarded keys borrow the source until the
    // closing brace, so escapes and duplicate spellings still compare by
    // decoded contents. Each key belongs to exactly one of the two indices.
    #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
    pub(super) fn projected_dictionary(
        &mut self,
        id: u16,
        names: Option<&[Cow<'static, str>]>,
        depth: usize,
    ) -> Decoded<Value> {
        let child = &self.schema.nodes[usize::from(id)];
        let result = if names.is_some() {
            self.registry.new_json_dict(self.other)?
        } else {
            Value::Undefined
        };
        let mut discarded = crate::record_dict::Dict::<Cow<'_, str>, ()>::default();
        let mut count = 0;
        loop {
            self.cursor.space();
            if self.cursor.eat(b'}') { return Ok(result); }
            if count != 0 {
                self.cursor.need(b',')?;
                self.cursor.space();
            }
            let at = self.cursor.pos;
            let key = self.cursor.quoted(Some(MAX_KEY))?;
            self.cursor.space();
            self.cursor.need(b':').map_err(|e| e.field(&key))?;
            let retained = match (&result, names) {
                (Value::Object(object), Some(names))
                    if names.binary_search_by(|n| n.as_ref().cmp(key.as_ref())).is_ok() => Some(object),
                _ => None,
            };
            // A duplicate wins even when its value or the next entry
            // would exceed the limits. Keep wire offsets and diagnostics.
            let duplicate = match retained {
                Some(o) => o.borrow().properties.find(&key).is_some(),
                None => discarded.find(&key).is_some(),
            };
            if duplicate { return Err(error("duplicate", at).field(&key)); }
            count += 1;
            if count > MAX_ITEMS { return Err(error("limit", at).field(&key)); }
            self.bytes = self.bytes.checked_sub(key.len()).ok_or_else(|| error("limit", at).field(&key))?;
            if let Some(object) = retained {
                let item = self.value(child, depth).map_err(|e| e.field(&key))?;
                self.registry.append_json_dict(object, key, item, self.other)?;
            } else {
                self.discard(child, depth).map_err(|e| e.field(&key))?;
                discarded.append(key, ());
            }
        }
    }

    fn discard_array(&mut self, node: &'s Node, depth: usize) -> Decoded<()> {
        // A discarded homogeneous float array does not need to enter
        // the recursive value decoder for each ordinary decimal.
        let numeric = match node {
            Node::Array(id) => match self.schema.nodes[*id as usize] {
                Node::Number | Node::Primitive(10) => Some(false),
                Node::Primitive(9) => Some(true),
                _ => None,
            },
            _ => None,
        };
        let mut count = 0;
        if let Some(narrow) = numeric {
            count = self.cursor.decimal_run(self.values.min(MAX_ITEMS), narrow);
            self.values -= count;
        }
        loop {
            self.cursor.space();
            if self.cursor.eat(b']') {
                break;
            }
            if count != 0 {
                self.cursor.need(b',')?;
                self.cursor.space();
            }
            if count >= MAX_ITEMS {
                return Err(error("limit", self.cursor.pos).index(count));
            }
            if let Some(narrow) = numeric {
                if self.values != 0 && matches!(self.cursor.peek(), Some(b'-' | b'0'..=b'9')) {
                    self.values -= 1;
                    self.cursor.skip_finite(narrow).map_err(|e| e.index(count))?;
                    count += 1;
                    continue;
                }
            }
            let id = match node {
                Node::Array(id) => *id,
                Node::Tuple(ids) => *ids
                    .get(count)
                    .ok_or_else(|| error("kind", self.cursor.pos).index(count))?,
                _ => unreachable!(),
            };
            self.discard(&self.schema.nodes[id as usize], depth)
                .map_err(|e| e.index(count))?;
            count += 1;
        }
        if matches!(node, Node::Tuple(ids) if count < ids.len()) {
            return Err(error("missing", self.cursor.pos - 1).index(count));
        }
        Ok(())
    }

    // The projection keeps only verified, plain scalar keys here. Keep
    // diagnostics and complex values out of the successful scalar loop.
    #[inline(never)]
    pub(super) fn projected_flat(&mut self, object: &'s Object, depth: usize) -> Option<Decoded<Value>> {
        let fields = &object.fields;
        let plan = object.direct.as_deref();
        let mut cursor = self.cursor;
        let mut bytes = self.bytes;
        let mut scalar = Value::Undefined;
        let mut indices = [0u8; MAX_DIRECT];
        // The result only needs the order of retained slots. After a
        // mismatch a single bitmap suffices for duplicate checks.
        let mut ordered = true;
        let mut seen = 0u64;
        let mut next = 0;
        let mut first = true;
        let single = fields[0].flags & NO_OBJECT != 0;
        let mut slots = if single {
            Vec::new()
        } else {
            self.registry.json_slots(usize::from(plan?.shape_len))
        };
        let mut charge = 0;
        let mut count = 0;
        let mut required = plan.map_or(fields.len(), |p| usize::from(p.required_count));
        cursor.space();
        while cursor.peek() != Some(b'}') {
            if !first && !cursor.eat(b',') { return None; }
            first = false;
            cursor.space();
            let at = cursor.pos;
            let index = if fields.get(next).is_some_and(|f| cursor.flat_key(f).is_some()) {
                next
            } else {
                let Some(i) = cursor.projected_miss(fields, at, next, depth, self.schema.bytes[1] != 0).ok()? else {
                    cursor.space();
                    continue;
                };
                if ordered {
                    if count == fields.len() { return None; }
                    seen = (1u64 << count) - 1;
                    ordered = false;
                }
                i
            };
            if !ordered {
                let bit = 1u64 << index;
                if seen & bit != 0 { return None; }
                seen |= bit;
            }
            next = index + 1;
            let field = &fields[index];
            required -= usize::from(!field.optional());
            count += 1;
            let keep = field.flags & DISCARD == 0;
            let value = match field.action {
                Action::Number if !keep => {
                    // Validate decimal syntax without converting ignored
                    // telemetry into software binary64 values on the MCU.
                    cursor.skip_finite(false).ok()?;
                    Value::Undefined
                }
                Action::Number => cursor.flat_number()?,
                Action::Text if !keep => {
                    if cursor.peek() != Some(b'"') { return None; }
                    bytes -= cursor.discard_text(bytes).ok()?;
                    Value::Undefined
                }
                Action::Text => {
                    let text = cursor.owned_text(bytes).ok()?;
                    bytes -= text.len();
                    charge += text.len();
                    Value::String(text)
                }
                Action::Bool => match cursor.text.as_bytes().get(cursor.pos..)? {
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
                Action::Primitive => {
                    let Node::Primitive(kind) = &self.schema.nodes[field.child as usize] else {
                        return None;
                    };
                    if !keep && matches!(kind, 9 | 10) {
                        cursor.skip_finite(*kind == 9).ok()?;
                        Value::Undefined
                    } else if let Some(primitive) = cursor.primitive_number(*kind) {
                        Value::primitive(primitive)
                    } else {
                        // Exponent notation can be valid for a float.
                        let at = cursor.pos;
                        numeric(cursor.number().ok()?, &Node::Primitive(*kind), at).ok()?
                    }
                }
                _ => return None,
            };
            if keep {
                if single {
                    scalar = value;
                } else {
                    indices[slots.len()] = index as u8;
                    charge += field.key.len();
                    slots.push(value);
                }
            }
            cursor.space();
            // A compiler-verified required-number run can validate skipped
            // telemetry without returning through action dispatch for every
            // item. A new key order or a retained value ends the run.
            if ordered && !field.optional() && field.lookahead() != 0 {
                for following in &fields[next..next + field.lookahead()] {
                    if following.flags & DISCARD == 0 { break; }
                    let before = cursor;
                    if !cursor.eat(b',') { return None; }
                    cursor.space();
                    if cursor.flat_key(following).is_none() {
                        cursor = before;
                        break;
                    }
                    cursor.skip_finite(false).ok()?;
                    cursor.space();
                    next += 1;
                    count += 1;
                    required -= 1;
                }
            }
        }
        if !cursor.eat(b'}') || required != 0 || count > self.values {
            return None;
        }
        let result = if single {
            Ok(scalar)
        } else {
            let plan = plan?;
            // The canonical cache is valid only for a complete retained
            // shape in declaration order. Omissions cannot install it.
            let scratch = Default::default();
            let cache = if slots.len() == usize::from(plan.shape_len)
                && (ordered || indices[..slots.len()].is_sorted()) {
                &plan.shape
            } else {
                &scratch
            };
            let keys = indices[..slots.len()].iter().map(|&i| fields[i as usize].key.as_ref());
            let shape = self.registry.schema_shape(cache, keys)?;
            self.registry.new_json_slots(shape, slots, charge, self.other).map_err(Into::into)
        };
        self.cursor = cursor;
        self.values -= count;
        self.bytes = bytes;
        Some(result)
    }

    // A selected object returns a subset or forwards one scalar. An
    // unobserved subtree validates without retaining any of its fields.
    pub(super) fn projected_object(
        &mut self,
        object: &'s Object,
        depth: usize,
        retain: bool,
    ) -> Decoded<Value> {
        let fields = &object.fields;
        if retain && matches!(fields[0].action,
            Action::Number | Action::Text | Action::Primitive | Action::Bool) {
            if let Some(value) = self.projected_flat(object, depth) {
                return value;
            }
        }
        let mut result = if retain && fields[0].flags & NO_OBJECT == 0 {
            self.registry.new_object(None, self.other)?
        } else {
            Value::Undefined
        };
        // In order, the prefix itself proves uniqueness and presence.
        // On the first reordering, materialize just that prefix in the
        // same bounded stack space, using native words on 32-bit targets.
        let mut ordered = true;
        let mut seen = [0u32; MAX_ITEMS / 32];
        let mut next = 0;
        let mut first = true;
        loop {
            self.cursor.space();
            if self.cursor.eat(b'}') {
                break;
            }
            if !first {
                self.cursor.need(b',')?;
                self.cursor.space();
            }
            first = false;
            let at = self.cursor.pos;
            let i = if fields.get(next).is_some_and(|f| {
                !matches!(f.action, Action::Escaped | Action::IndexedEscaped)
                    && self.cursor.flat_key(f).is_some()
            }) {
                next
            } else {
                let Some(i) = self.cursor.projected_miss(fields, at, next, depth, self.schema.bytes[1] != 0)? else {
                    continue;
                };
                i
            };
            let field = &fields[i];
            if ordered && i != next {
                seen[..next / 32].fill(u32::MAX);
                if next % 32 != 0 {
                    seen[next / 32] = (1u32 << (next % 32)) - 1;
                }
                ordered = false;
            }
            if !ordered {
                let bit = 1u32 << (i % 32);
                if seen[i / 32] & bit != 0 {
                    return Err(error("duplicate", at).field(&field.key));
                }
                seen[i / 32] |= bit;
            }
            next = i + 1;
            let child = &self.schema.nodes[field.child as usize];
            if !retain || field.flags & DISCARD != 0 {
                self.discard(child, depth).map_err(|e| e.field(&field.key))?;
            } else {
                let item = self.value(child, depth).map_err(|e| e.field(&field.key))?;
                if let Value::Object(out) = &result {
                    self.registry.append_schema_field(out, &field.key, item, self.other)?;
                } else {
                    result = item;
                }
            }
        }
        let start = if ordered { next } else { 0 };
        for (i, field) in fields.iter().enumerate().skip(start) {
            if !field.optional() && seen[i / 32] & (1 << (i % 32)) == 0 {
                return Err(error("missing", self.cursor.pos - 1).field(&field.key));
            }
        }
        Ok(result)
    }
}
