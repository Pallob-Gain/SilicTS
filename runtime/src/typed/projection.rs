// SilicTS typed JSON projections. Project license not yet selected.
use super::*;

// The field actions leave three low bits free after schema verification.
// No extra field storage, per-request mask decoding or full-object shape cache.
const DISCARD: u8 = 1;
const NO_OBJECT: u8 = 2;
const SCALAR_ONLY: u8 = 4;
// Versions 4 and 5 do not use the flat growth shortcut. The same spare
// bit marks each selected node instead. Nothing is added to a Field.
const NESTED: u8 = 4;

pub(super) fn selected(obj: &Object) -> bool {
    obj.fields.first().is_some_and(|f| f.flags & NESTED != 0)
}

pub(super) fn marked(bitmap: &[u8], id: usize) -> bool {
    bitmap.get(id / 8).is_some_and(|b| b & (1 << (id % 8)) != 0)
}

// A descriptor may be shared. Only a selected object can reach another
// selected object. A complete object, tuple, union, array or dictionary
// must never receive an abbreviated child. Check this once on loading.
pub(super) fn nested(
    reader: &mut Reader<'_>,
    nodes: &mut [Node],
    version: u8,
    bitmap: &[u8],
) -> crate::Result<()> {
    let root = nodes.len() - 1;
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
        install(reader, &mut nodes[..=id], version)?;
        let Node::Object(obj) = &nodes[id] else { return Err(INVALID.into()); };
        let mut descends = false;
        for field in &obj.fields {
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
    if &reached[..bitmap.len()] != bitmap { return Err(INVALID.into()); }
    Ok(())
}


pub(super) fn install(
    reader: &mut Reader<'_>,
    nodes: &mut [Node],
    version: u8,
) -> crate::Result<()> {
    let Some((Node::Object(object), children)) = nodes.split_last_mut() else {
        return Err(INVALID.into());
    };
    let fields = &mut object.fields;
    let count = fields.len();
    if !(1..=MAX_DIRECT).contains(&count) {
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
    if version >= 4 { fields[0].flags |= NESTED; }
    // Unindexed objects have no sorted ordinal table for reordered_key.
    if flat && fields.iter().all(|f| !matches!(f.action,
        Action::Plain | Action::Escaped | Action::IndexedEscaped)) {
        for field in fields.iter_mut() {
            field.action = match children[field.child as usize] {
                Node::Number => Action::Number,
                Node::Text => Action::Text,
                Node::Bool => Action::Bool,
                Node::Primitive(_) => Action::Primitive,
                _ => unreachable!(),
            };
        }
        reader.storage += size_of::<Direct>();
        object.direct = Some(Box::new(Direct {
            shape_len: kept as u8,
            required_count: fields.iter().filter(|f| !f.optional()).count() as u8,
            key_bytes: u16::try_from(keys).map_err(|_| INVALID)?,
            ..Direct::default()
        }));
    }
    if kept == 0 || matches!(version, 3 | 5) {
        fields[0].flags |= NO_OBJECT;
        if flat {
            fields[0].flags |= SCALAR_ONLY;
        }
    }
    Ok(())
}

pub(super) fn flat_growth(object: &Object, input: usize) -> Option<usize> {
    // No registry entries can escape this parse. A returned string has at
    // most the input's UTF-8 size and is charged on assignment as usual.
    if object.fields[0].flags & SCALAR_ONLY != 0 {
        return Some(input.min(MAX_DECODED));
    }
    let plan = object.direct.as_ref()?;
    Some(crate::values::flat_json_charge(usize::from(plan.shape_len),
        usize::from(plan.key_bytes) + input.min(MAX_DECODED)))
}

impl Cursor<'_> {
    #[inline]
    fn skip_finite(&mut self) -> Option<()> {
        let start = self.pos;
        let exponent = self.scan_number().ok()?;
        // Every plain decimal of at most 308 bytes is below 10^308.
        // An exponent or a longer token needs the ordinary range check.
        if exponent || self.pos - start > 308 {
            numeric(&self.text[start..self.pos], &Node::Number, start).ok()?;
        }
        Some(())
    }

    // Even unobserved schema strings consume decoded length budget. Check
    // escape validity, including surrogate pairs, without creating a String.
    fn discard_text(&mut self, limit: usize) -> Decoded<usize> {
        let at = self.pos;
        self.pos += 1;
        let mut start = self.pos;
        let mut len = 0;
        loop {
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
    fn discard(&mut self, node: &'s Node, depth: usize) -> Decoded<()> {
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
            (Node::Number | Node::Primitive(_), Some(b'-' | b'0'..=b'9')) => {
                self.values -= 1;
                self.number_leaf(node)?;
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

    fn discard_array(&mut self, node: &'s Node, depth: usize) -> Decoded<()> {
        let mut count = 0;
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
    fn projected_flat(&mut self, fields: &[Field], plan: &Direct) -> Option<Decoded<Value>> {
        let mut cursor = self.cursor;
        let mut bytes = self.bytes;
        let mut scalar = Value::Undefined;
        let mut indices = [0u8; MAX_DIRECT];
        let mut order: Option<KeyOrder> = None;
        let single = fields[0].flags & NO_OBJECT != 0;
        let mut slots = if single {
            Vec::new()
        } else {
            self.registry.json_slots(usize::from(plan.shape_len))
        };
        let mut charge = 0;
        let mut count = 0;
        let mut required = usize::from(plan.required_count);
        cursor.space();
        while count < fields.len() && cursor.peek() != Some(b'}') {
            if count != 0 && !cursor.eat(b',') { return None; }
            cursor.space();
            let at = cursor.pos;
            let (field, index) = if order.is_none() && cursor.flat_key(&fields[count]).is_some() {
                (&fields[count], count)
            } else {
                cursor.pos = at;
                let f = cursor.reordered_key(fields, count, plan, &mut order)?;
                (f, usize::from(order.as_ref()?.indices[count]))
            };
            required -= usize::from(!field.optional());
            count += 1;
            let keep = field.flags & DISCARD == 0;
            let value = match field.action {
                Action::Number if !keep => {
                    // Validate decimal syntax without converting ignored
                    // telemetry into software binary64 values on the MCU.
                    cursor.skip_finite()?;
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
                    Value::Primitive(cursor.primitive_number(*kind)?)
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
        }
        if !cursor.eat(b'}') || required != 0 || count > self.values {
            return None;
        }
        let result = if single {
            Ok(scalar)
        } else {
            // The canonical cache is valid only for a complete retained
            // shape in declaration order. Omissions cannot install it.
            let scratch = Default::default();
            let cache = if order.is_none() && slots.len() == usize::from(plan.shape_len) {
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
        if retain {
            if let Some(plan) = &object.direct {
                if let Some(value) = self.projected_flat(fields, plan) {
                    return value;
                }
            }
        }
        let mut result = if retain && fields[0].flags & NO_OBJECT == 0 {
            self.registry.new_object(None, self.other)?
        } else {
            Value::Undefined
        };
        let mut seen = [0u64; MAX_ITEMS / 64];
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
                self.cursor.pos = at;
                let key = self.cursor.quoted(Some(MAX_KEY))?;
                self.cursor.space();
                self.cursor.need(b':').map_err(|e| e.field(&key))?;
                let Some(i) = Field::lookup(fields, &key) else {
                    if self.schema.bytes[1] != 0 {
                        return Err(error("kind", at).field(&key));
                    }
                    self.cursor.skip(depth).map_err(|e| e.field(&key))?;
                    continue;
                };
                i
            };
            next = i + 1;
            let field = &fields[i];
            let bit = 1u64 << (i % 64);
            if seen[i / 64] & bit != 0 {
                return Err(error("duplicate", at).field(&field.key));
            }
            seen[i / 64] |= bit;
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
        for (i, field) in fields.iter().enumerate() {
            if !field.optional() && seen[i / 64] & (1 << (i % 64)) == 0 {
                return Err(error("missing", self.cursor.pos - 1).field(&field.key));
            }
        }
        Ok(result)
    }
}
