// SilicTS bounded shared layouts for ordinary data records. No license selected.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
use super::record_layout::{LayoutRef, Mixed, Packed};
use super::{values::Property, Value};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::{Rc, Weak};

const MAX_FIELDS: usize = 64;
const MAX_SHAPES: usize = 512;
const MAX_SHAPE_BYTES: usize = 64 * 1024;
const EMPTY_HASH: u64 = 0xcbf29ce484222325;
/// Recent first-key transitions from the empty shape. Object literals, class
/// instances, JSON objects and iterator results all start there.
const ROOT_TRANSITIONS: usize = 8;
/// Failing appends at the shape cap between two prunes grow up to this many.
const MAX_PRUNE_BACKOFF: u16 = 1024;

/// A multiplicative hasher for owner-local keys: managed object addresses and
/// the FNV hashes shapes already computed. SipHash costs hundreds of cycles per
/// key on 32-bit microcontrollers. Both tables are bounded (4,096 graph nodes,
/// 512 shapes), so even keys crafted to collide cost only bounded probing.
#[derive(Clone, Copy, Default)]
pub(crate) struct LocalHasher(usize);
#[cfg(target_pointer_width = "64")]
const LOCAL_HASH_SEED: usize = 0x517c_c1b7_2722_0a95;
#[cfg(not(target_pointer_width = "64"))]
const LOCAL_HASH_SEED: usize = 0x9e37_79b9;
impl LocalHasher {
    #[inline]
    fn add(&mut self, value: usize) {
        self.0 = (self.0.rotate_left(5) ^ value).wrapping_mul(LOCAL_HASH_SEED);
    }
}
impl std::hash::Hasher for LocalHasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        for byte in bytes {
            self.add(usize::from(*byte));
        }
    }
    #[inline]
    fn write_u8(&mut self, value: u8) {
        self.add(usize::from(value));
    }
    #[inline]
    fn write_usize(&mut self, value: usize) {
        self.add(value);
    }
    #[inline]
    fn write_u64(&mut self, value: u64) {
        self.add((value ^ (value >> 32)) as usize);
    }
    #[inline]
    fn finish(&self) -> u64 {
        // Fold the well-mixed high product bits into the low bucket index.
        (self.0 ^ (self.0 >> (usize::BITS / 2))) as u64
    }
}
pub(crate) type LocalMap<K, V> = HashMap<K, V, std::hash::BuildHasherDefault<LocalHasher>>;

#[derive(Debug)]
pub(crate) struct Shape {
    pub id: u32,
    hash: u64,
    keys: Box<[Rc<str>]>,
    bytes: usize,
    // Last observed append transition; keys/slot order remain immutable.
    // Weak ownership prevents metadata cycles and is bounded to one per shape.
    next: RefCell<Option<Weak<Shape>>>,
}
#[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
#[derive(Debug, Default)]
pub(crate) struct SchemaShape {
    // Both references are weak. The same schema can cross resets, but a
    // shape belongs to one registry and its id must never enter another.
    cached: RefCell<Option<(Weak<Shape>, Weak<Shape>)>>,
}

#[cfg(any(not(target_os = "espidf"), feature = "json-parse", feature = "json-decode"))]
impl Shape {
    pub(super) fn keys(&self) -> &[Rc<str>] {
        &self.keys
    }
}

#[derive(Debug)]
pub(crate) enum Properties {
    Shaped {
        shape: Rc<Shape>,
        slots: Vec<Value>,
    },
    Dictionary(Vec<Property>),
    #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
    Record(crate::record_dict::Dict),
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    Packed(Packed),
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    Mixed(Mixed),
}
impl Default for Properties {
    fn default() -> Self {
        Self::Dictionary(Vec::new())
    }
}
impl From<Vec<Property>> for Properties {
    fn from(value: Vec<Property>) -> Self {
        Self::Dictionary(value)
    }
}
/// Keep the old pointer-sized borrowed descriptor when packed records are
/// excluded from firmware. The owned scalar alternative exists only with that
/// feature, and never allocates for a numeric read.
#[derive(Clone)]
pub(crate) enum PropertyValue<'a> {
    Borrowed(&'a Value),
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    Owned(Value),
}
impl<'a> PropertyValue<'a> {
    pub fn into_owned(self) -> Value {
        match self {
            Self::Borrowed(value) => value.clone(),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Owned(value) => value,
        }
    }
}
impl std::ops::Deref for PropertyValue<'_> {
    type Target = Value;
    fn deref(&self) -> &Value {
        match self {
            Self::Borrowed(value) => value,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Owned(value) => value,
        }
    }
}
impl AsRef<Value> for PropertyValue<'_> {
    fn as_ref(&self) -> &Value {
        self
    }
}
#[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
const _: () =
    assert!(std::mem::size_of::<PropertyValue<'static>>() == std::mem::size_of::<&Value>());

#[derive(Clone)]
pub(crate) struct PropertyRef<'a> {
    pub key: &'a str,
    pub value: PropertyValue<'a>,
    pub getter: &'a Value,
    pub setter: &'a Value,
    pub accessor: bool,
    pub writable: bool,
    pub enumerable: bool,
    pub configurable: bool,
}
impl PropertyRef<'_> {
    pub fn bytes(self) -> usize {
        self.key.len()
            + 3 * std::mem::size_of::<Value>()
            + self.value.string_bytes()
            + self.getter.string_bytes()
            + self.setter.string_bytes()
    }
}
#[derive(Clone)]
pub(crate) struct Iter<'a> {
    properties: &'a Properties,
    at: usize,
}
impl<'a> Iterator for Iter<'a> {
    type Item = PropertyRef<'a>;
    fn next(&mut self) -> Option<Self::Item> {
        let value = self.properties.get(self.at);
        self.at += 1;
        value
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        let n = self.properties.len().saturating_sub(self.at);
        (n, Some(n))
    }
}
impl ExactSizeIterator for Iter<'_> {}
impl<'a> IntoIterator for &'a Properties {
    type Item = PropertyRef<'a>;
    type IntoIter = Iter<'a>;
    fn into_iter(self) -> Self::IntoIter {
        self.iter()
    }
}
impl Properties {
    pub(super) fn hand_over(&mut self, release: &mut super::release::Release) {
        match self {
            Self::Shaped { slots, .. } => for value in slots { release.slot(value); },
            Self::Dictionary(properties) => for property in properties { property.hand_over(release); },
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            Self::Record(fields) => for value in fields.values_mut() { release.slot(value); },
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(_) => {}
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(fields) => fields.hand_over(release),
        }
    }
    pub fn len(&self) -> usize {
        match self {
            Self::Shaped { slots, .. } => slots.len(),
            Self::Dictionary(v) => v.len(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            Self::Record(fields) => fields.len(),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(v) => v.len(),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(v) => v.layout.len(),
        }
    }
    /// Legacy logical accounting remains representation independent. Packed
    /// scalars have no transitive storage, so do not reconstruct them to count.
    pub fn storage_bytes(&self) -> usize {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.storage_bytes();
        }
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Mixed(data) = self {
            return data.storage_bytes();
        }
        self.iter().map(|property| property.bytes()).sum()
    }
    pub fn find(&self, key: &str) -> Option<usize> {
        match self {
            Self::Dictionary(properties) => {
                properties.iter().position(|property| property.key == key)
            }
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            Self::Record(fields) => fields.find(key),
            _ => self.slot(key),
        }
    }
    pub fn iter(&self) -> Iter<'_> {
        Iter {
            properties: self,
            at: 0,
        }
    }
    pub fn get(&self, index: usize) -> Option<PropertyRef<'_>> {
        match self {
            Self::Shaped { shape, slots } => Some(PropertyRef {
                key: shape.keys.get(index)?,
                value: PropertyValue::Borrowed(slots.get(index)?),
                getter: &Value::Undefined,
                setter: &Value::Undefined,
                accessor: false,
                writable: true,
                enumerable: true,
                configurable: true,
            }),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(v) => {
                if index >= v.len() {
                    return None;
                }
                Some(PropertyRef {
                    key: &v.layout.fields()[index].key,
                    value: PropertyValue::Owned(v.value(index)),
                    getter: &Value::Undefined,
                    setter: &Value::Undefined,
                    accessor: false,
                    writable: true,
                    enumerable: true,
                    configurable: true,
                })
            }
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(v) => Some(PropertyRef {
                key: &v.layout.fields().get(index)?.key,
                value: v.get(index),
                getter: &Value::Undefined,
                setter: &Value::Undefined,
                accessor: false,
                writable: true,
                enumerable: true,
                configurable: true,
            }),
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            Self::Record(fields) => fields.get(index).map(|(key, value)| PropertyRef {
                key, value: PropertyValue::Borrowed(value),
                getter: &Value::Undefined,
                setter: &Value::Undefined,
                accessor: false,
                writable: true,
                enumerable: true,
                configurable: true,
            }),
            Self::Dictionary(v) => v.get(index).map(|p| PropertyRef {
                key: &p.key,
                value: PropertyValue::Borrowed(&p.value),
                getter: &p.getter,
                setter: &p.setter,
                accessor: p.accessor,
                writable: p.writable,
                enumerable: p.enumerable,
                configurable: p.configurable,
            }),
        }
    }
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub fn packed(layout: LayoutRef) -> Self {
        Self::Packed(Packed::new(layout))
    }
    // A closed mixed class keeps its only identity in this layout. Generic
    // data writes must never convert its body to a dictionary or add fields.
    // A verified image without class identity operations cannot observe a
    // class ID. Omit these generic write guards in that image.
    #[inline]
    pub(super) fn class_id(&self) -> u16 {
        #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", not(feature = "fixed-no-class-id"))))]
        if let Self::Mixed(body) = self {
            return body.layout.class_id;
        }
        0
    }
    #[inline]
    pub(super) fn permits_write(&self, slot: Option<usize>, value: &Value, definition: Option<&Property>) -> bool {
        #[cfg(any(not(target_os = "espidf"), all(feature = "packed-records", not(feature = "fixed-no-class-id"))))]
        if let Self::Mixed(body) = self {
            return body.layout.class_id == 0 || (definition.is_none_or(plain)
                && slot.is_some_and(|index| body.accepts(index, value)));
        }
        let _ = (slot, value, definition);
        true
    }
    /// Whether an own field can take this value without rebuilding its body.
    /// Only layouts without per-property descriptors qualify.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-property-set")))]
    #[inline]
    pub(super) fn keeps_layout(&self, slot: usize, value: &Value) -> bool {
        #[cfg(not(any(not(target_os = "espidf"), feature = "packed-records")))]
        let _ = (slot, value);
        match self {
            Self::Shaped { .. } => true,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(body) => body.accepts(slot, value),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(body) => match value {
                Value::Number(_) => body.scalar_kind_at(slot, 11),
                Value::Bool(_) => body.scalar_kind_at(slot, 12),
                Value::Primitive(kind, _) => body.scalar_kind_at(slot, *kind),
                _ => false,
            },
            _ => false,
        }
    }
    /// A fixed layout has plain data fields. Mixed fields can contain
    /// references, so only is_packed() establishes a scalar-only GC leaf.
    pub fn has_fixed_layout(&self) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if matches!(self, Self::Packed(_) | Self::Mixed(_)) {
            return true;
        }
        false
    }
    pub fn is_packed(&self) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if matches!(self, Self::Packed(_)) {
            return true;
        }
        false
    }
    /// Preserve compact storage for an actual same-kind value. A type hint is
    /// never permission to coerce: any different value falls back in place.
    pub fn set_value(&mut self, index: usize, value: Value) {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(packed) = self {
            if packed.set(index, &value) {
                return;
            }
            self.dictionary()[index].value = value;
            return;
        }
        match self {
            Self::Shaped { slots, .. } => slots[index] = value,
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            Self::Record(fields) => *fields.value_mut(index).unwrap() = value,
            Self::Dictionary(properties) => properties[index].value = value,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(_) => unreachable!(),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(data) => {
                if !data.set(index, &value) {
                    self.dictionary()[index].value = value;
                }
            }
        }
    }
    pub fn scalar_kind_at(&self, index: usize, kind: u8) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.scalar_kind_at(index, kind);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Mixed(data) = self {
            return data.scalar_kind_at(index, kind);
        }
        let _ = (index, kind);
        false
    }
    // An ordinary shape may also hold accessors. Only the packed layouts
    // guarantee that this slice covers every application reference.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-cycle-collector")))]
    pub(super) fn traced_roots(&self) -> Option<&[Value]> {
        match self {
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(_) => Some(&[]),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(data) => Some(data.traced_roots()),
            _ => None,
        }
    }
    pub fn native_scalar_at(&self, index: usize, kind: u8) -> Option<u64> {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.native_scalar_at(index, kind);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Mixed(data) = self {
            return data.native_scalar_at(index, kind);
        }
        let _ = (index, kind);
        None
    }
    pub fn set_native_scalar_at(&mut self, index: usize, kind: u8, bits: u64) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.set_native_scalar_at(index, kind, bits);
        }
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Mixed(data) = self {
            return data.set_native_scalar_at(index, kind, bits);
        }
        let _ = (index, kind, bits);
        false
    }
    fn cache_identity(&self) -> Option<(u32, usize)> {
        match self {
            Self::Shaped { shape, .. } => Some((shape.id, 0)),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(data) => Some((0, std::ptr::from_ref(&*data.layout) as usize)),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(data) => Some((0, std::ptr::from_ref(&*data.layout) as usize)),
            _ => None,
        }
    }
    // A typed native operand may identify a one-based field position.
    // Recheck the actual key and initialized length before using it. A
    // changed shape or a dictionary must still use ordinary lookup.
    #[inline]
    pub(super) fn field_position(&self, key: &str, position: usize) -> Option<usize> {
        position.checked_sub(1).filter(|&slot| self.slot_matches(slot, key))
    }
    fn slot_matches(&self, slot: usize, key: &str) -> bool {
        match self {
            Self::Shaped { shape, slots } => {
                slot < slots.len() && shape.keys.get(slot).is_some_and(|name| &**name == key)
            }
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(data) => data.layout.fields().get(slot).is_some_and(|field| &*field.key == key),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(data) => {
                slot < data.len()
                    && data
                        .layout
                        .fields()
                        .get(slot)
                        .is_some_and(|field| &*field.key == key)
            }
            _ => false,
        }
    }
    #[cfg(test)]
    pub fn native_scalar(&self, key: &str, kind: u8) -> Option<u64> {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.native_scalar(key, kind);
        }
        let _ = (key, kind);
        None
    }
    #[cfg(test)]
    pub fn set_native_scalar(&mut self, key: &str, kind: u8, bits: u64) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.set_native_scalar(key, kind, bits);
        }
        let _ = (key, kind, bits);
        false
    }
    pub fn dictionary(&mut self) -> &mut Vec<Property> {
        debug_assert_eq!(self.class_id(), 0, "a closed class cannot discard its layout");
        if !matches!(self, Self::Dictionary(_)) {
            let previous = std::mem::take(self);
            let fields = match previous {
                Self::Shaped { shape, slots } => shape
                    .keys
                    .iter()
                    .zip(slots)
                    .map(|(key, value)| Property::data(key.to_string(), value))
                    .collect(),
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                Self::Mixed(data) => data.layout.fields().iter().enumerate()
                    .map(|(i, field)| Property::data(field.key.to_string(), data.get(i).into_owned()))
                    .collect(),
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                Self::Packed(data) => (0..data.len())
                    .map(|index| {
                        Property::data(
                            data.layout.fields()[index].key.to_string(),
                            data.value(index),
                        )
                    })
                    .collect(),
                #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
                Self::Record(fields) => fields.descriptors(),
                Self::Dictionary(_) => unreachable!(),
            };
            *self = Self::Dictionary(fields);
        }
        match self {
            Self::Dictionary(v) => v,
            _ => unreachable!(),
        }
    }
    pub fn clear(&mut self) {
        *self = Self::default();
    }
    pub fn push(&mut self, property: Property) {
        if plain(&property) {
            #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
            if let Self::Record(fields) = self {
                if fields.has_room() {
                    fields.append(property.key.into_boxed_str(), property.value);
                    return;
                }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            if let Self::Packed(data) = self {
                if data.push(&property.key, &property.value) {
                    return;
                }
            }
        }
        self.dictionary().push(property);
    }
    #[cfg(test)]
    pub fn extend(&mut self, properties: impl IntoIterator<Item = Property>) {
        self.dictionary().extend(properties);
    }
    pub fn retain(&mut self, predicate: impl FnMut(&Property) -> bool) {
        self.dictionary().retain(predicate);
    }
    #[cfg(test)]
    pub fn shape_id(&self) -> Option<u32> {
        match self {
            Self::Shaped { shape, .. } => Some(shape.id),
            _ => None,
        }
    }
    pub fn slot(&self, key: &str) -> Option<usize> {
        match self {
            Self::Shaped { shape, .. } => shape.keys.iter().position(|v| &**v == key),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Mixed(data) => data.layout.fields().iter().position(|field| &*field.key == key),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(data) => data.layout.fields()[..data.len()]
                .iter()
                .position(|field| &*field.key == key),
            _ => None,
        }
    }
    pub fn replace(&mut self, index: usize, property: Property) {
        if plain(&property) && !matches!(self, Self::Dictionary(_)) {
            self.set_value(index, property.value);
        } else {
            self.dictionary()[index] = property;
        }
    }
    /// `replace` with a plain data property, allocating its key only for a
    /// dictionary, whose descriptor it resets.
    pub fn replace_data(&mut self, index: usize, key: &str, value: Value) {
        match self {
            Self::Dictionary(properties) => properties[index] = Property::data(key.into(), value),
            _ => self.set_value(index, value),
        }
    }
}
fn plain(p: &Property) -> bool {
    !p.accessor
        && p.writable
        && p.enumerable
        && p.configurable
        && matches!(p.getter, Value::Undefined)
        && matches!(p.setter, Value::Undefined)
}
#[derive(Clone, Copy, Default)]
struct CacheEntry {
    function: u32,
    pc: u32,
    shape: u32,
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    layout: usize,
    slot: u32,
}
#[derive(Default)]
pub(crate) struct Shapes {
    next_id: u32,
    cache: Option<Box<[CacheEntry; 16]>>,
    empty: Option<Rc<Shape>>,
    // The empty shape's single `next` slot would thrash between the first
    // keys of unrelated records; it keeps a few recent transitions instead.
    root_next: [Option<Weak<Shape>>; ROOT_TRANSITIONS],
    root_cursor: u8,
    entries: LocalMap<u64, Vec<Weak<Shape>>>,
    // Bounded hot metadata keeps repeated record-construction prefixes alive.
    // Shapes contain no Values and therefore retain no application object.
    recent: VecDeque<Rc<Shape>>,
    count: usize,
    bytes: usize,
    // At the cap, a prune that frees nothing makes the next appends fall back
    // directly, with exponentially fewer O(shapes) prunes while it stays full.
    prune_backoff: u16,
    prune_skip: u16,
    #[cfg(test)]
    prunes: usize,
}
impl Shapes {
    #[cfg(test)]
    pub fn disable(&mut self) {
        self.next_id = u32::MAX;
        self.empty = None;
    }
    fn fresh_id(&mut self) -> Option<u32> {
        self.next_id = self.next_id.checked_add(1)?;
        Some(self.next_id)
    }
    fn prune(&mut self) {
        #[cfg(test)]
        {
            self.prunes += 1;
        }
        self.count = 0;
        self.bytes = 0;
        self.entries.retain(|_, bucket| {
            bucket.retain(|weak| {
                if let Some(shape) = weak.upgrade() {
                    self.count += 1;
                    self.bytes += shape.bytes;
                    true
                } else {
                    false
                }
            });
            !bucket.is_empty()
        });
    }
    pub fn empty(&mut self) -> Properties {
        if self.empty.is_none() {
            let Some(id) = self.fresh_id() else {
                return Properties::default();
            };
            self.empty = Some(Rc::new(Shape {
                id,
                hash: EMPTY_HASH,
                keys: Box::new([]),
                bytes: std::mem::size_of::<Shape>(),
                next: RefCell::new(None),
            }));
        }
        Properties::Shaped {
            shape: self.empty.as_ref().unwrap().clone(),
            slots: Vec::new(),
        }
    }
    // Resolve a verified schema's complete key order once. Subsequent
    // parses install slots directly, without replaying every append.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(super) fn schema_shape<'a>(
        &mut self,
        plan: &SchemaShape,
        keys: impl ExactSizeIterator<Item = &'a str> + Clone,
    ) -> Option<Rc<Shape>> {
        if self.empty.is_none() {
            self.empty();
        }
        let root = self.empty.as_ref()?;
        if let Some((owner, shape)) = &*plan.cached.borrow() {
            if owner.as_ptr() == Rc::as_ptr(root) {
                if let Some(shape) = shape.upgrade() {
                    return Some(shape);
                }
            }
        }
        let owner = Rc::downgrade(root);
        let shape = self.flat_json_shape(keys)?;
        *plan.cached.borrow_mut() = Some((owner, Rc::downgrade(&shape)));
        Some(shape)
    }

    // Both the schema and the small raw row builder prove uniqueness.
    // Intern just the final key order. Building the entire prefix chain
    // would copy O(n²) references and key bytes.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    pub(super) fn flat_json_shape<'a>(
        &mut self, keys: impl ExactSizeIterator<Item = &'a str> + Clone,
    ) -> Option<Rc<Shape>> {
        if keys.len() == 0 || keys.len() > MAX_FIELDS {
            return None;
        }
        let mut hash = EMPTY_HASH;
        let mut bytes = std::mem::size_of::<Shape>() + keys.len() * std::mem::size_of::<Rc<str>>();
        for key in keys.clone() {
            hash = Self::hash_key(hash, key);
            bytes += key.len();
        }
        let existing = self.entries.get(&hash).and_then(|bucket| {
            bucket.iter().filter_map(Weak::upgrade).find(|shape| {
                shape.keys.len() == keys.len()
                    && shape.keys.iter().map(Rc::as_ref).eq(keys.clone())
            })
        });
        let shape = if let Some(shape) = existing {
            self.remember(shape)
        } else {
            let id = self.reserve_shape(bytes)?;
            let keys = keys.map(Rc::from).collect();
            self.insert_shape(id, hash, keys, bytes)
        };
        Some(shape)
    }

    fn remember(&mut self, shape: Rc<Shape>) -> Rc<Shape> {
        if self.recent.len() == 64 {
            self.recent.pop_front();
        }
        self.recent.push_back(shape.clone());
        shape
    }
    fn link_root(&mut self, shape: &Rc<Shape>) {
        let slot = self
            .root_next
            .iter()
            .position(|slot| slot.as_ref().is_none_or(|weak| weak.strong_count() == 0))
            .unwrap_or_else(|| {
                let slot = usize::from(self.root_cursor);
                self.root_cursor = ((slot + 1) % ROOT_TRANSITIONS) as u8;
                slot
            });
        self.root_next[slot] = Some(Rc::downgrade(shape));
    }
    fn link(&mut self, previous: &Shape, shape: &Rc<Shape>) {
        if previous.keys.is_empty() {
            self.link_root(shape);
        } else {
            *previous.next.borrow_mut() = Some(Rc::downgrade(shape));
        }
    }
    // A cached successor was created by appending exactly one absent key.
    // Reuse this fact for plain data insertion without searching every slot.
    pub(crate) fn cached_successor(&self, previous: &Shape, key: &str) -> Option<Rc<Shape>> {
        let matches = |shape: &Rc<Shape>| shape.keys.last().is_some_and(|last| &**last == key);
        if previous.keys.is_empty() {
            self.root_next
                .iter()
                .flatten()
                .filter_map(Weak::upgrade)
                .find(matches)
        } else {
            previous
                .next
                .borrow()
                .as_ref()
                .and_then(Weak::upgrade)
                .filter(matches)
        }
    }
    fn hash_key(mut hash: u64, key: &str) -> u64 {
        for byte in (key.len() as u64).to_le_bytes().into_iter().chain(key.bytes()) {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
        hash
    }
    fn append(&mut self, previous: &Shape, key: &str) -> Option<Rc<Shape>> {
        if previous.keys.len() >= MAX_FIELDS {
            return None;
        }
        if let Some(shape) = self.cached_successor(previous, key) {
            return Some(self.remember(shape));
        }
        let hash = Self::hash_key(previous.hash, key);
        let existing = self.entries.get(&hash).and_then(|bucket| {
            bucket.iter().filter_map(Weak::upgrade).find(|shape| {
                shape.keys.len() == previous.keys.len() + 1
                    && &*shape.keys[previous.keys.len()] == key
                    && shape.keys[..previous.keys.len()] == previous.keys[..]
            })
        });
        if let Some(shape) = existing {
            self.link(previous, &shape);
            return Some(self.remember(shape));
        }
        let bytes = std::mem::size_of::<Shape>()
            + (previous.keys.len() + 1) * std::mem::size_of::<Rc<str>>()
            + previous.keys.iter().map(|key| key.len()).sum::<usize>()
            + key.len();
        let id = self.reserve_shape(bytes)?;
        let mut keys = previous.keys.to_vec();
        keys.push(Rc::from(key));
        let shape = self.insert_shape(id, hash, keys.into_boxed_slice(), bytes);
        self.link(previous, &shape);
        Some(shape)
    }

    fn reserve_shape(&mut self, bytes: usize) -> Option<u32> {
        let full = |shapes: &Self| {
            shapes.count >= MAX_SHAPES || shapes.bytes.saturating_add(bytes) > MAX_SHAPE_BYTES
        };
        if full(self) {
            // Falling back keeps every property; only the layout is shared less.
            if self.prune_skip > 0 {
                self.prune_skip -= 1;
                return None;
            }
            self.prune();
            if full(self) {
                self.prune_backoff = self
                    .prune_backoff
                    .saturating_mul(2)
                    .clamp(1, MAX_PRUNE_BACKOFF);
                self.prune_skip = self.prune_backoff;
                return None;
            }
            self.prune_backoff = 0;
        }
        self.fresh_id()
    }

    fn insert_shape(&mut self, id: u32, hash: u64, keys: Box<[Rc<str>]>, bytes: usize) -> Rc<Shape> {
        let shape = Rc::new(Shape {
            id,
            hash,
            keys,
            bytes,
            next: RefCell::new(None),
        });
        self.entries
            .entry(hash)
            .or_default()
            .push(Rc::downgrade(&shape));
        self.count += 1;
        self.bytes += bytes;
        self.remember(shape)
    }
    pub fn push(&mut self, properties: &mut Properties, property: Property) {
        if plain(&property) {
            if let Properties::Shaped { shape, slots } = properties {
                if let Some(next) = self.append(shape, &property.key) {
                    *shape = next;
                    slots.push(property.value);
                    return;
                }
            }
        }
        properties.push(property);
    }
    /// `push` of a plain data property whose key is allocated only when the
    /// layout falls back to a dictionary (or a packed record keeps it).
    pub fn push_data(&mut self, properties: &mut Properties, key: &str, value: Value) {
        if let Properties::Shaped { shape, slots } = properties {
            if let Some(next) = self.append(shape, key) {
                *shape = next;
                slots.push(value);
                return;
            }
        }
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Properties::Packed(data) = properties {
            if data.push(key, &value) { return; }
        }
        #[cfg(any(not(target_os = "espidf"), feature = "json-record"))]
        if let Properties::Record(fields) = properties {
            if fields.has_room() {
                fields.append(key.into(), value);
                return;
            }
        }
        // The packed fast path borrows the schema key. Materialize a key
        // only when the resulting dictionary actually owns it.
        properties.dictionary().push(Property::data(key.into(), value));
    }
    pub fn cached_slot(
        &mut self,
        properties: &Properties,
        key: &str,
        function: u32,
        pc: u32,
    ) -> Option<usize> {
        let (shape, layout) = properties.cache_identity()?;
        let index = ((function.wrapping_mul(31) ^ pc) & 15) as usize;
        if let Some(cache) = &self.cache {
            let entry = cache[index];
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            let layout_matches = entry.layout == layout;
            #[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
            let layout_matches = {
                let _ = layout;
                true
            };
            if entry.function == function
                && entry.pc == pc
                && entry.shape == shape
                && layout_matches
                && properties.slot_matches(entry.slot as usize, key)
            {
                return Some(entry.slot as usize);
            }
        }
        let slot = properties.slot(key)?;
        let cache = self
            .cache
            .get_or_insert_with(|| Box::new([CacheEntry::default(); 16]));
        cache[index] = CacheEntry {
            function,
            pc,
            shape,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            layout,
            slot: slot as u32,
        };
        Some(slot)
    }
    pub fn clear(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn field(key: &str, value: f64) -> Property {
        Property::data(key.into(), Value::Number(value))
    }
    fn record(shapes: &mut Shapes, count: usize) -> Properties {
        let mut result = shapes.empty();
        for i in 0..count {
            shapes.push(&mut result, field(&format!("field{i}"), i as f64));
        }
        result
    }
    #[test]
    fn wide_json_layout_creates_one_shape_and_shares_ids_with_incremental_builders() {
        let mut shapes = Shapes::default();
        let keys: Vec<_> = (0..MAX_FIELDS).map(|i| format!("field{i:02}")).collect();
        let plan = SchemaShape::default();
        let shape = shapes.schema_shape(&plan, keys.iter().map(String::as_str)).unwrap();
        assert_eq!(shapes.count, 1);
        assert_eq!(shapes.bytes, std::mem::size_of::<Shape>()
            + MAX_FIELDS * (std::mem::size_of::<Rc<str>>() + 7));
        assert!(Rc::ptr_eq(&shape, &shapes.schema_shape(&plan, keys.iter().map(String::as_str)).unwrap()));
        let mut incremental = shapes.empty();
        for key in &keys {
            shapes.push_data(&mut incremental, key, Value::Null);
        }
        let Properties::Shaped { shape: also, .. } = incremental else { panic!() };
        assert!(Rc::ptr_eq(&shape, &also));
        shapes.clear();
        let reset = shapes.schema_shape(&plan, keys.iter().map(String::as_str)).unwrap();
        assert!(!Rc::ptr_eq(&shape, &reset));
        assert_eq!(shapes.count, 1);
    }

    #[test]
    fn field_positions_check_mixed_keys_and_ignore_changed_descriptors() {
        let layout = LayoutRef::new(crate::record_layout::Layout::new(
            vec![("name".into(), 13), ("tick".into(), 11)]).unwrap());
        let mut mixed = crate::record_layout::Mixed::new(layout);
        mixed.initialize(&[Some(Value::String("hi".into())), Some(Value::Number(3.0))])
            .unwrap().unwrap();
        let mut fields = Properties::Mixed(mixed);
        assert_eq!(fields.field_position("tick", 2), Some(1));
        for position in [0, 1, 3, 64, usize::MAX] {
            assert_eq!(fields.field_position("tick", position), None);
        }
        let mut changed = field("tick", 7.0);
        changed.writable = false;
        fields.replace(1, changed);
        assert_eq!(fields.field_position("tick", 2), None);
        assert_eq!(fields.find("tick"), Some(1));
        assert!(!fields.get(1).unwrap().writable);
    }

    #[test]
    fn packed_fields_deopt_only_when_the_actual_operation_requires_it() {
        let layout = LayoutRef::new(crate::record_layout::Layout::new(vec![("a".into(), 7), ("b".into(), 11)]).unwrap());
        let mut fields = Properties::packed(layout.clone());
        let mut shapes = Shapes::default();
        shapes.push(
            &mut fields,
            Property::data(
                "a".into(),
                Value::primitive(super::super::primitives::Primitive::new(7, u64::MAX).unwrap()),
            ),
        );
        shapes.push(&mut fields, field("b", 3.0));
        assert!(fields.is_packed());
        assert_eq!(fields.native_scalar("a", 7), Some(u64::MAX));
        assert!(fields.set_native_scalar("b", 11, (-0.0f64).to_bits()));
        assert_eq!(fields.native_scalar("b", 11), Some((-0.0f64).to_bits()));
        assert!(!fields.set_native_scalar("a", 11, 0));
        fields.set_value(1, Value::String("changed".into()));
        assert!(!fields.is_packed());
        assert_eq!(
            fields.get(0).unwrap().value.as_ref(),
            &Value::primitive(super::super::primitives::Primitive::new(7, u64::MAX).unwrap())
        );
        assert_eq!(
            fields.get(1).unwrap().value.as_ref(),
            &Value::String("changed".into())
        );
        fields.set_value(1, Value::Number(4.0));
        assert!(!fields.is_packed()); // No speculative repacking during mutation.

        let mut incomplete = Properties::packed(layout);
        incomplete.push(field("b", 1.0)); // Wrong insertion order preserves JS enumeration.
        assert!(!incomplete.is_packed());
        assert_eq!(incomplete.iter().map(|p| p.key).collect::<Vec<_>>(), ["b"]);
        assert_eq!(incomplete.len(), 1);
    }
    #[test]
    fn layouts_share_metadata_slots_preserve_dynamic_values_and_cache_guards() {
        let mut shapes = Shapes::default();
        let mut first = record(&mut shapes, 3);
        let second = record(&mut shapes, 3);
        assert_eq!(first.shape_id(), second.shape_id());
        assert!(shapes.cache.is_none());
        assert_eq!(shapes.cached_slot(&first, "field2", 8, 9), Some(2));
        assert!(shapes.cache.is_some());
        // Same computed-key site must not reuse another field's slot.
        assert_eq!(shapes.cached_slot(&first, "field0", 8, 9), Some(0));
        assert_eq!(shapes.cached_slot(&first, "missing", 8, 9), None);
        first.replace(
            0,
            Property::data("field0".into(), Value::String("new kind".into())),
        );
        assert_eq!(first.shape_id(), second.shape_id());
        assert_eq!(
            *first.get(0).unwrap().value,
            Value::String("new kind".into())
        );
        let mut read_only = field("field0", 6.);
        read_only.writable = false;
        first.replace(0, read_only);
        assert!(first.shape_id().is_none());
        assert_eq!(shapes.cached_slot(&first, "field0", 8, 9), None);
        assert_eq!(*second.get(0).unwrap().value, Value::Number(0.));
        assert!(!first.get(0).unwrap().writable);
    }
    #[test]
    fn shape_caps_and_id_exhaustion_fall_back_without_losing_properties() {
        let mut shapes = Shapes::default();
        let large = record(&mut shapes, MAX_FIELDS + 1);
        assert!(large.shape_id().is_none());
        assert_eq!(large.len(), MAX_FIELDS + 1);
        let mut roots = Vec::new();
        for i in 0..MAX_SHAPES + 1 {
            let mut value = shapes.empty();
            shapes.push(&mut value, field(&format!("unique{i}"), i as f64));
            roots.push(value);
        }
        assert!(roots.iter().any(|v| v.shape_id().is_none()));
        assert!(shapes.count <= MAX_SHAPES && shapes.bytes <= MAX_SHAPE_BYTES);
        let mut next = shapes.empty();
        shapes.next_id = u32::MAX;
        shapes.push(&mut next, field("never seen before", 7.));
        assert!(next.shape_id().is_none());
        assert_eq!(*next.get(0).unwrap().value, Value::Number(7.));
        shapes.clear();
        assert!(shapes.cache.is_none());
        assert_eq!(shapes.next_id, 0);
    }
    #[test]
    fn root_transitions_keep_recent_first_keys_without_lookups() {
        let mut shapes = Shapes::default();
        let firsts: Vec<String> = (0..ROOT_TRANSITIONS).map(|i| format!("first{i}")).collect();
        let mut live = Vec::new();
        for key in &firsts {
            let mut value = shapes.empty();
            shapes.push_data(&mut value, key, Value::Number(1.));
            shapes.push_data(&mut value, "second", Value::Number(2.));
            live.push(value);
        }
        let count = shapes.count;
        // Every first key is still a direct transition of the empty shape.
        for (key, previous) in firsts.iter().zip(&live) {
            let empty = shapes.empty.clone().unwrap();
            let Properties::Shaped {
                shape: expected, ..
            } = &previous
            else {
                unreachable!()
            };
            let found = shapes
                .root_next
                .iter()
                .flatten()
                .filter_map(Weak::upgrade)
                .find(|shape| &*shape.keys[0] == key.as_str())
                .unwrap();
            assert_eq!(found.keys.len(), 1);
            let mut again = shapes.empty();
            shapes.push_data(&mut again, key, Value::Number(3.));
            shapes.push_data(&mut again, "second", Value::Number(4.));
            assert_eq!(again.shape_id(), Some(expected.id));
            assert!(empty.next.borrow().is_none());
        }
        assert_eq!(shapes.count, count);
        // A ninth first key replaces one slot; its shape is still found
        // through the shape table and keeps the same identity.
        let mut ninth = shapes.empty();
        shapes.push_data(&mut ninth, "ninth", Value::Null);
        let mut ninth_again = shapes.empty();
        shapes.push_data(&mut ninth_again, "ninth", Value::Null);
        assert_eq!(ninth.shape_id(), ninth_again.shape_id());
        for (key, previous) in firsts.iter().zip(&live) {
            let mut again = shapes.empty();
            shapes.push_data(&mut again, key, Value::Number(5.));
            shapes.push_data(&mut again, "second", Value::Number(6.));
            assert_eq!(again.shape_id(), previous.shape_id());
        }
    }
    #[test]
    fn push_data_matches_push_of_a_data_property() {
        for shaped in [false, true] {
            let mut by_value = Shapes::default();
            let mut by_key = Shapes::default();
            if !shaped {
                by_value.disable();
                by_key.disable();
            }
            let mut first = by_value.empty();
            let mut second = by_key.empty();
            for i in 0..MAX_FIELDS + 3 {
                let key = format!("k{}", i % (MAX_FIELDS + 2));
                if first.find(&key).is_some() {
                    continue;
                }
                by_value.push(&mut first, field(&key, i as f64));
                by_key.push_data(&mut second, &key, Value::Number(i as f64));
                assert_eq!(first.shape_id().is_some(), second.shape_id().is_some());
                assert_eq!(first.storage_bytes(), second.storage_bytes());
            }
            let flatten = |properties: &Properties| {
                properties
                    .iter()
                    .map(|p| {
                        (
                            p.key.to_owned(),
                            p.value.into_owned(),
                            p.writable,
                            p.enumerable,
                            p.configurable,
                        )
                    })
                    .collect::<Vec<_>>()
            };
            assert_eq!(flatten(&first), flatten(&second));
            let mut accessor = Property::data("k1".into(), Value::Undefined);
            accessor.accessor = true;
            first.replace(1, accessor.clone());
            second.replace(1, accessor);
            first.replace(1, field("k1", 9.));
            second.replace_data(1, "k1", Value::Number(9.));
            assert_eq!(flatten(&first), flatten(&second));
            assert!(!second.get(1).unwrap().accessor);
        }
    }
    #[test]
    fn full_shape_tables_back_off_prunes_and_recover() {
        let mut shapes = Shapes::default();
        let mut live = Vec::new();
        while shapes.count < MAX_SHAPES {
            let mut value = shapes.empty();
            shapes.push_data(&mut value, &format!("live{}", live.len()), Value::Null);
            live.push(value);
        }
        let attempts = 20_000;
        for i in 0..attempts {
            let mut value = shapes.empty();
            shapes.push_data(&mut value, &format!("extra{i}"), Value::Number(i as f64));
            // Falling back keeps the property; only the layout differs.
            assert!(value.shape_id().is_none());
            assert_eq!(*value.get(0).unwrap().value, Value::Number(i as f64));
        }
        // Without the backoff every failing append would scan the table.
        assert!(shapes.prunes < 40, "{}", shapes.prunes);
        assert_eq!(shapes.prune_backoff, MAX_PRUNE_BACKOFF);
        // Released shapes are reused within one backoff period.
        live.clear();
        shapes.recent.clear();
        let mut recovered = None;
        for i in 0..=usize::from(MAX_PRUNE_BACKOFF) + 1 {
            let mut value = shapes.empty();
            shapes.push_data(&mut value, &format!("after{i}"), Value::Null);
            if value.shape_id().is_some() {
                recovered = Some(i);
                break;
            }
        }
        assert!(recovered.is_some());
        assert_eq!(shapes.prune_backoff, 0);
        assert!(shapes.count < MAX_SHAPES);
    }
    #[test]
    fn local_hasher_mixes_pointer_and_hash_keys_into_bucket_and_tag_bits() {
        use std::hash::{BuildHasher, BuildHasherDefault};
        let build = BuildHasherDefault::<LocalHasher>::default();
        // Aligned addresses differ only above their low bits; both the bucket
        // (low) and control-tag (top) bits must still vary.
        let mut low = std::collections::HashSet::new();
        let mut top = std::collections::HashSet::new();
        for i in 0..4096usize {
            for kind in 0..3u8 {
                let hash = build.hash_one((kind, 0x3fc8_0000 + i * 16));
                low.insert(hash & 1023);
                top.insert((hash as usize) >> (usize::BITS - 7));
            }
        }
        assert!(low.len() > 900, "{}", low.len());
        assert_eq!(top.len(), 128);
        let mut map: LocalMap<(u8, usize), usize> = LocalMap::default();
        for i in 0..10_000usize {
            map.insert(((i % 7) as u8, i * 8), i);
        }
        assert!((0..10_000usize).all(|i| map.get(&(((i % 7) as u8), i * 8)) == Some(&i)));
        assert_eq!(map.get(&(1, 0)), None);
    }
    #[test]
    fn shape_construction_and_access_benchmark() {
        let iterations = std::env::var("UVM_SHAPE_BENCH_ITERATIONS")
            .ok()
            .map(|n| n.parse::<usize>().unwrap())
            .unwrap_or(10)
            .clamp(1, 20000);
        for fields in [4, 14] {
            let names: Vec<String> = (0..fields).map(|i| format!("field{i}")).collect();
            let last_key = names.last().unwrap();
            let mut results = Vec::new();
            for shaped in [false, true] {
                let mut shapes = Shapes::default();
                if !shaped {
                    shapes.disable();
                }
                let mut live = Vec::new();
                let started = std::time::Instant::now();
                for _ in 0..iterations {
                    let mut value = shapes.empty();
                    for (i, key) in names.iter().enumerate() {
                        shapes.push(&mut value, field(key, i as f64));
                    }
                    if live.len() >= 320 {
                        live.remove(0);
                    }
                    live.push(value);
                }
                let construction = started.elapsed().as_nanos();
                let value = live.last().unwrap();
                let started = std::time::Instant::now();
                for _ in 0..iterations * 20 {
                    if shaped {
                        let slot = shapes.cached_slot(value, last_key, 1, 20).unwrap();
                        std::hint::black_box(value.get(slot).unwrap().value);
                    } else {
                        std::hint::black_box(
                            value.iter().find(|p| p.key == last_key).unwrap().value,
                        );
                    }
                }
                results.push((shaped, construction, started.elapsed().as_nanos()));
            }
            eprintln!("SHAPE_BENCH iterations={iterations} fields={fields} results(shaped,construct_ns,access_ns)={results:?} slot_bytes={} descriptor_bytes={}", std::mem::size_of::<Value>(), std::mem::size_of::<Property>());
        }
    }
}
