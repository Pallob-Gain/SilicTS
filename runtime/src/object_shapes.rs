// SilicTS bounded shared layouts for ordinary data records. No license selected.
#[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
use super::record_layout::{Layout, Packed};
use super::{values::Property, Value};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::rc::{Rc, Weak};

const MAX_FIELDS: usize = 64;
const MAX_SHAPES: usize = 512;
const MAX_SHAPE_BYTES: usize = 64 * 1024;
const EMPTY_HASH: u64 = 0xcbf29ce484222325;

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
#[derive(Debug)]
pub(crate) enum Properties {
    Shaped {
        shape: Rc<Shape>,
        slots: Vec<Value>,
    },
    Dictionary(Vec<Property>),
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    Packed(Packed),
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
    pub fn to_owned(self) -> Property {
        Property {
            key: self.key.into(),
            value: self.value.into_owned(),
            getter: self.getter.clone(),
            setter: self.setter.clone(),
            accessor: self.accessor,
            writable: self.writable,
            enumerable: self.enumerable,
            configurable: self.configurable,
        }
    }
    pub fn bytes(self) -> usize {
        self.key.len()
            + 3 * std::mem::size_of::<Value>()
            + self.value.string_bytes()
            + self.getter.string_bytes()
            + self.setter.string_bytes()
    }
}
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
    pub fn len(&self) -> usize {
        match self {
            Self::Shaped { slots, .. } => slots.len(),
            Self::Dictionary(v) => v.len(),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(v) => v.len(),
        }
    }
    /// Legacy logical accounting remains representation independent. Packed
    /// scalars have no transitive storage, so do not reconstruct them to count.
    pub fn storage_bytes(&self) -> usize {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.storage_bytes();
        }
        self.iter().map(|property| property.bytes()).sum()
    }
    pub fn find(&self, key: &str) -> Option<usize> {
        match self {
            Self::Dictionary(properties) => {
                properties.iter().position(|property| property.key == key)
            }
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
    pub fn packed(layout: Rc<Layout>) -> Self {
        Self::Packed(Packed::new(layout))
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
            Self::Dictionary(properties) => properties[index].value = value,
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(_) => unreachable!(),
        }
    }
    pub fn scalar_kind_at(&self, index: usize, kind: u8) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.scalar_kind_at(index, kind);
        }
        let _ = (index, kind);
        false
    }
    pub fn native_scalar_at(&self, index: usize, kind: u8) -> Option<u64> {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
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
        let _ = (index, kind, bits);
        false
    }
    fn cache_identity(&self) -> Option<(u32, usize)> {
        match self {
            Self::Shaped { shape, .. } => Some((shape.id, 0)),
            #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
            Self::Packed(data) => Some((0, Rc::as_ptr(&data.layout) as usize)),
            _ => None,
        }
    }
    fn slot_matches(&self, slot: usize, key: &str) -> bool {
        match self {
            Self::Shaped { shape, slots } => {
                slot < slots.len() && shape.keys.get(slot).is_some_and(|name| &**name == key)
            }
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
    pub fn native_scalar(&self, key: &str, kind: u8) -> Option<u64> {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.native_scalar(key, kind);
        }
        let _ = (key, kind);
        None
    }
    pub fn set_native_scalar(&mut self, key: &str, kind: u8, bits: u64) -> bool {
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        if let Self::Packed(data) = self {
            return data.set_native_scalar(key, kind, bits);
        }
        let _ = (key, kind, bits);
        false
    }
    pub fn dictionary(&mut self) -> &mut Vec<Property> {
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
                Self::Packed(data) => (0..data.len())
                    .map(|index| {
                        Property::data(
                            data.layout.fields()[index].key.to_string(),
                            data.value(index),
                        )
                    })
                    .collect(),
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
            Self::Packed(data) => data.layout.fields()[..data.len()]
                .iter()
                .position(|field| &*field.key == key),
            _ => None,
        }
    }
    pub fn guarded_slot(&self, shape_id: u32, slot: usize, key: &str) -> Option<&Value> {
        match self {
            Self::Shaped { shape, slots }
                if shape.id == shape_id && shape.keys.get(slot).is_some_and(|v| &**v == key) =>
            {
                slots.get(slot)
            }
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
    entries: HashMap<u64, Vec<Weak<Shape>>>,
    // Bounded hot metadata keeps repeated record-construction prefixes alive.
    // Shapes contain no Values and therefore retain no application object.
    recent: VecDeque<Rc<Shape>>,
    count: usize,
    bytes: usize,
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
    fn remember(&mut self, shape: Rc<Shape>) -> Rc<Shape> {
        if self.recent.len() == 64 {
            self.recent.pop_front();
        }
        self.recent.push_back(shape.clone());
        shape
    }
    fn append(&mut self, previous: &Shape, key: &str) -> Option<Rc<Shape>> {
        if previous.keys.len() >= MAX_FIELDS {
            return None;
        }
        let cached = previous.next.borrow().as_ref().and_then(Weak::upgrade);
        if let Some(shape) =
            cached.filter(|shape| shape.keys.last().is_some_and(|last| &**last == key))
        {
            return Some(self.remember(shape));
        }
        let mut hash = previous.hash;
        for byte in (key.len() as u64)
            .to_le_bytes()
            .into_iter()
            .chain(key.bytes())
        {
            hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
        }
        let existing = self.entries.get(&hash).and_then(|bucket| {
            bucket.iter().filter_map(Weak::upgrade).find(|shape| {
                shape.keys.len() == previous.keys.len() + 1
                    && &*shape.keys[previous.keys.len()] == key
                    && shape.keys[..previous.keys.len()] == previous.keys[..]
            })
        });
        if let Some(shape) = existing {
            *previous.next.borrow_mut() = Some(Rc::downgrade(&shape));
            return Some(self.remember(shape));
        }
        let bytes = std::mem::size_of::<Shape>()
            + (previous.keys.len() + 1) * std::mem::size_of::<Rc<str>>()
            + previous.keys.iter().map(|key| key.len()).sum::<usize>()
            + key.len();
        if self.count >= MAX_SHAPES || self.bytes.saturating_add(bytes) > MAX_SHAPE_BYTES {
            self.prune();
        }
        if self.count >= MAX_SHAPES || self.bytes.saturating_add(bytes) > MAX_SHAPE_BYTES {
            return None;
        }
        let id = self.fresh_id()?;
        let mut keys = previous.keys.to_vec();
        keys.push(Rc::from(key));
        let shape = Rc::new(Shape {
            id,
            hash,
            keys: keys.into_boxed_slice(),
            bytes,
            next: RefCell::new(None),
        });
        self.entries
            .entry(hash)
            .or_default()
            .push(Rc::downgrade(&shape));
        self.count += 1;
        self.bytes += bytes;
        *previous.next.borrow_mut() = Some(Rc::downgrade(&shape));
        Some(self.remember(shape))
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
    fn packed_fields_deopt_only_when_the_actual_operation_requires_it() {
        let layout = Rc::new(Layout::new(vec![("a".into(), 7), ("b".into(), 11)]).unwrap());
        let mut fields = Properties::packed(layout.clone());
        let mut shapes = Shapes::default();
        shapes.push(
            &mut fields,
            Property::data(
                "a".into(),
                Value::Primitive(super::super::primitives::Primitive::new(7, u64::MAX).unwrap()),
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
            &Value::Primitive(super::super::primitives::Primitive::new(7, u64::MAX).unwrap())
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
