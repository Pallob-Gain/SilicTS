// SilicTS closed numeric lists. Project license not selected.
//! A list is accepted only for allocations whose observable operations are
//! all known. It has no outgoing application references and cannot form cycles.
//! The owner keeps counters, never a weak reference per list or per element.
use crate::{typed::panic, Result, Value};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

// Logical ESP32 layout: RC header, borrow flag, Vec and owner pointer.
const HEADER: usize = 8 + 4 + 12 + 4;
// Native payloads must never pass through a float or a tagged value in
// storage. Only the Number owner exposes the legacy f64 window.
type Word = Cell<u64>;
const WIDTH: usize = std::mem::size_of::<Word>();
const _: () = {
    assert!(WIDTH == 8);
    assert!(std::mem::align_of::<Word>() >= std::mem::align_of::<f64>());
};

// Cache empty backing vectors only, never a List or a managed value.
#[cfg(feature = "reuse-list-block")]
const MAX_SPARE: usize = super::reuse::MAX_WORDS;

pub(crate) fn cost(len: usize) -> usize {
    HEADER + WIDTH * len
}

#[derive(Debug, Default)]
struct Counter {
    bytes: Cell<usize>,
    live: Cell<usize>,
    #[cfg(feature = "reuse-list-block")]
    spare: RefCell<super::reuse::Blocks<Vec<Word>>>,
    #[cfg(feature = "reuse-list-block")]
    draining: Cell<bool>,
}

#[derive(Default)]
pub(crate) struct Lists(Option<Rc<Counter>>);

impl Lists {
    // Keep the accounting counter alive, never the application storage.
    #[cfg(not(target_os = "espidf"))]
    pub(crate) fn disposal_probe(&self) -> impl Fn() -> (usize, usize) + 'static {
        let owner = self.0.clone();
        move || owner.as_ref().map_or((0, 0), |c| (c.live.get(), c.bytes.get()))
    }

    pub(crate) fn live(&self) -> usize {
        self.0.as_ref().map_or(0, |c| c.live.get())
    }
    pub(crate) fn bytes(&self) -> usize {
        self.0.as_ref().map_or(0, |c| c.bytes.get())
    }
    #[cfg(feature = "reuse-list-block")]
    pub(crate) fn clear_spare(&mut self) {
        if let Some(owner) = &self.0 {
            owner.spare.take();
            // An alias may outlive reset, e.g. in a suspended frame. Keep its
            // charge until actual drop, but never cache its former storage.
            owner.draining.set(owner.live.get() != 0);
        }
    }

    pub(crate) fn new_list(&mut self, len: usize) -> Result<Rc<List>> {
        // The registry checked the complete charge. Only publish a list
        // after all slots are initialized, even for hand-written packages.
        #[cfg(feature = "reuse-list-block")]
        let mut data = self
            .0
            .as_ref()
            .map(|owner| {
                let mut spare = owner.spare.borrow_mut();
                // Map results require an exact length. Only a new empty
                // list with no live siblings may borrow surplus capacity.
                if len == 0 && owner.live.get() == 0 {
                    spare.take_any()
                } else {
                    spare.take(len)
                }.unwrap_or_default()
            })
            .unwrap_or_default();
        #[cfg(not(feature = "reuse-list-block"))]
        let mut data = Vec::new();
        data.try_reserve_exact(len)
            .map_err(|_| "number list allocation failed")?;
        data.resize_with(len, Cell::default);
        let owner = self.0.get_or_insert_with(Default::default).clone();
        owner.live.set(owner.live.get() + 1);
        owner.bytes.set(owner.bytes.get() + cost(len));
        Ok(Rc::new(List {
            data: RefCell::new(data),
            owner,
        }))
    }
}

#[derive(Debug)]
pub(crate) struct List {
    data: RefCell<Vec<Word>>,
    owner: Rc<Counter>,
}

impl Drop for List {
    fn drop(&mut self) {
        let data = self.data.get_mut();
        let live = self.owner.live.get() - 1;
        self.owner.live.set(live);
        self.owner
            .bytes
            .set(self.owner.bytes.get() - cost(data.len()));
        #[cfg(feature = "reuse-list-block")]
        if self.owner.draining.get() {
            self.owner.draining.set(live != 0);
        } else if (1..=MAX_SPARE).contains(&data.capacity()) {
            // The last Rc is gone. No live alias or active AOT window can
            // still use the backing. new_list initializes every slot again.
            data.clear();
            self.owner.spare.borrow_mut().put(std::mem::take(data));
        }
    }
}

// Copy a proven homogeneous list under one borrow. Only raw words leave the
// list, so a packed destination never constructs or dispatches on Value per item.
pub(crate) fn copy_numeric_words<T>(
    source: &Value,
    slots: impl ExactSizeIterator<Item = T>,
    mut store: impl FnMut(T, crate::primitives::Primitive),
) -> Result<()> {
    let (kind, list) = match source {
        Value::List(list) => (10, list),
        Value::PrimitiveList(list) => (list.kind, &list.words),
        _ => return Err(panic::typed_violation()),
    };
    let words = list.data.try_borrow().map_err(|_| "numeric list is in use")?;
    if slots.len() != words.len() {
        return Err(panic::typed_violation());
    }
    for (slot, bits) in slots.zip(words.iter()) {
        store(slot, crate::primitives::Primitive { kind, bits: bits.get() });
    }
    Ok(())
}

impl List {
    fn release(&self, count: usize) {
        self.owner.bytes.set(self.owner.bytes.get() - count * WIDTH);
    }
    pub(crate) fn len(&self) -> usize {
        self.data.borrow().len()
    }
    pub(crate) fn get(&self, index: usize) -> Option<Value> {
        self.data
            .borrow()
            .get(index)
            .map(|n| Value::Number(f64::from_bits(n.get())))
    }
    pub(crate) fn search(
        &self,
        range: std::ops::Range<usize>,
        reverse: bool,
        needle: &Value,
        includes: bool,
    ) -> Option<usize> {
        let key = crate::values::sequence::search_key(0, needle, includes)?;
        self.find_word(range, reverse, key)
    }

    // Hold one backing borrow during the scan. No reboxing per element,
    // and no primitive payload is ever accessed via the f64 AOT window.
    fn find_word(
        &self,
        range: std::ops::Range<usize>,
        reverse: bool,
        key: crate::values::sequence::SearchKey,
    ) -> Option<usize> {
        let data = self.data.borrow();
        let start = range.start;
        let mut words = data.get(range)?.iter();
        let test = |word: &Word| key.matches(word.get());
        let offset = if reverse { words.rposition(test) } else { words.position(test) };
        offset.map(|i| start + i)
    }

    // No reference escapes this call. The AOT proof excludes changes to
    // length, backing storage or ownership until the last native access.
    pub(crate) fn window(&self) -> (*mut f64, u32) {
        let values = self.data.borrow();
        (
            values.as_ptr().cast::<f64>().cast_mut(),
            values.len() as u32,
        )
    }
    pub(crate) fn truncate(&self, len: usize) {
        let old = self.len();
        self.data.borrow_mut().truncate(len);
        self.release(old - len);
    }
    fn pop_bits(&self) -> Option<u64> {
        let last = self.data.borrow_mut().pop()?;
        self.release(1);
        Some(last.get())
    }

    pub(crate) fn pop(&self) -> Value {
        self.pop_bits().map_or(Value::Undefined, |bits| Value::Number(f64::from_bits(bits)))
    }
    pub(crate) fn store(
        &self,
        index: usize,
        value: &Value,
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<()> {
        let Value::Number(n) = value else {
            return Err(panic::typed_violation());
        };
        self.store_bits(index, n.to_bits(), registry, other)
    }

    fn store_bits(
        &self,
        index: usize,
        bits: u64,
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<()> {
        if index == self.len() {
            return self.push_bits(bits, registry, other).map(|_| ());
        }
        self.data
            .borrow()
            .get(index)
            .ok_or_else(panic::typed_violation)?
            .set(bits);
        Ok(())
    }
    // A register-to-register push avoids an argument slice, dynamic
    // iteration and a second borrow. Check the logical limit before growing
    // storage, including when the Vec already has room.
    #[inline]
    fn push_bits(
        &self,
        bits: u64,
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<usize> {
        let mut data = self.data.borrow_mut();
        if data.len() >= crate::values::MAX_ITEMS {
            return Err("ordinary array exceeds 65536 elements".into());
        }
        // Accounting reads the owner's byte counter, never the borrowed Vec.
        registry.check_growth(WIDTH, other)?;
        data.try_reserve(1).map_err(|_| "number list allocation failed")?;
        data.push(Cell::new(bits));
        self.owner.bytes.set(self.owner.bytes.get() + WIDTH);
        Ok(data.len())
    }
    pub(crate) fn push(
        &self,
        items: &[&Value],
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<Value> {
        self.extend(items, registry, other, |v| match v {
            Value::Number(n) => Some(n.to_bits()),
            _ => None,
        })
    }

    fn extend(
        &self,
        items: &[&Value],
        registry: &crate::values::Registry,
        other: usize,
        encode: impl Fn(&Value) -> Option<u64>,
    ) -> Result<Value> {
        let count = self.len() + items.len();
        if count > crate::values::MAX_ITEMS {
            return Err("ordinary array exceeds 65536 elements".into());
        }
        if items.iter().any(|v| encode(v).is_none()) {
            return Err(panic::typed_violation());
        }
        let bytes = WIDTH * items.len();
        registry.check_growth(bytes, other)?;
        let mut data = self.data.borrow_mut();
        data.try_reserve(items.len())
            .map_err(|_| "number list allocation failed")?;
        data.extend(items.iter().map(|v| Cell::new(encode(v).unwrap())));
        self.owner.bytes.set(self.owner.bytes.get() + bytes);
        Ok(Value::Number(count as f64))
    }
}

// Verify the source before observing the external storage budget. Preparing
// a push does not borrow the backing Vec or mutate the receiver.
pub(crate) struct PendingPush<'a>(&'a List, u64);

impl<'a> PendingPush<'a> {
    #[inline]
    pub(crate) fn prepare(receiver: &'a Value, value: &Value) -> Result<Self> {
        match (receiver, value) {
            (Value::List(list), Value::Number(n)) => Ok(Self(list, n.to_bits())),
            (Value::PrimitiveList(list), item) => {
                let bits = list.encode(item).ok_or_else(panic::typed_violation)?;
                Ok(Self(&list.words, bits))
            }
            _ => Err(panic::typed_violation()),
        }
    }

    #[inline]
    pub(crate) fn commit(self, registry: &crate::values::Registry, other: usize) -> Result<usize> {
        self.0.push_bits(self.1, registry, other)
    }
}

// Keep the storage kind in the owning slot, outside the shared backing.
// The two owner types have disjoint APIs. In particular a primitive list
// cannot be borrowed by a Number-only AOT window, even for forged input.
#[derive(Clone, Debug)]
pub(crate) struct PrimitiveList {
    kind: u8,
    words: Rc<List>,
}

impl PrimitiveList {
    pub(crate) fn new(lists: &mut Lists, exemplar: &Value, len: usize) -> Result<Self> {
        let Value::Primitive(kind @ 1..=9, bits) = exemplar else {
            return Err(panic::typed_violation());
        };
        if bits.0 != 0 {
            return Err(panic::typed_violation());
        }
        Ok(Self { kind: *kind, words: lists.new_list(len)? })
    }

    // A checked kind pins the interpretation of every word. Do not expose
    // this backing through the writable Number (f64) window.
    pub(crate) fn read_window(&self, kind: u32) -> Option<(*const u64, u32)> {
        if u32::from(self.kind) != kind { return None; }
        let data = self.words.data.borrow();
        Some((data.as_ptr().cast::<u64>(), data.len() as u32))
    }

    #[inline]
    fn encode(&self, value: &Value) -> Option<u64> {
        match value {
            Value::Primitive(k, bits) if *k == self.kind => Some(bits.0),
            _ => None,
        }
    }

    pub(crate) fn search(
        &self,
        range: std::ops::Range<usize>,
        reverse: bool,
        needle: &Value,
        includes: bool,
    ) -> Option<usize> {
        let key = crate::values::sequence::search_key(self.kind, needle, includes)?;
        self.words.find_word(range, reverse, key)
    }

    fn decode(&self, bits: u64) -> Value {
        Value::Primitive(self.kind, crate::primitives::Bits(bits))
    }

    pub(crate) fn same(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.words, &other.words)
    }

    pub(crate) fn identity(&self) -> usize {
        Rc::as_ptr(&self.words) as usize
    }

    pub(crate) fn len(&self) -> usize {
        self.words.len()
    }

    pub(crate) fn truncate(&self, len: usize) {
        self.words.truncate(len);
    }

    pub(crate) fn get(&self, index: usize) -> Option<Value> {
        self.words.data.borrow().get(index).map(|n| self.decode(n.get()))
    }

    pub(crate) fn pop(&self) -> Value {
        self.words.pop_bits().map_or(Value::Undefined, |bits| self.decode(bits))
    }

    pub(crate) fn pop_or(&self, fallback: &Value) -> Result<Value> {
        // Validate before popping, including for a malformed empty list call.
        let bits = self.encode(fallback).ok_or_else(panic::typed_violation)?;
        Ok(self.decode(self.words.pop_bits().unwrap_or(bits)))
    }

    pub(crate) fn store(
        &self,
        index: usize,
        value: &Value,
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<()> {
        let bits = self.encode(value).ok_or_else(panic::typed_violation)?;
        self.words.store_bits(index, bits, registry, other)
    }

    pub(crate) fn push(
        &self,
        items: &[&Value],
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<Value> {
        self.words.extend(items, registry, other, |v| self.encode(v))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_pop_rejects_wrong_fallback_before_mutating() {
        let mut lists = Lists::default();
        let list = PrimitiveList::new(&mut lists, &Value::from(0u64), 1).unwrap();
        let value = Value::from((1u64 << 53) + 1);
        list.store(0, &value, &crate::values::Registry::default(), 0).unwrap();
        assert!(list.pop_or(&Value::from(0i64)).is_err());
        assert_eq!(list.len(), 1);
        assert_eq!(list.pop_or(&Value::from(0u64)).unwrap(), value);
        assert!(list.pop_or(&Value::Number(0.)).is_err());
        assert_eq!(list.pop_or(&value).unwrap(), value);
    }

    #[cfg(feature = "reuse-list-block")]
    #[test]
    fn reuse_preserves_live_aliases_preflight_and_zero_initialization() {
        let mut registry = crate::values::Registry::default();
        let allocate = |registry: &mut crate::values::Registry| {
            let Value::List(list) = registry.operation(212, &[&Value::Number(16.0)], 0).unwrap()
            else {
                panic!("expected numeric list");
            };
            list
        };
        let list = allocate(&mut registry);
        let owner = list.owner.clone();
        let address = list.window().0;
        let alias = list.clone();
        list.store(2, &Value::Number(7.0), &registry, 0).unwrap();
        drop(list);
        assert_eq!(owner.spare.borrow().retained(), 0);
        let other = allocate(&mut registry);
        assert_ne!(other.window().0, address);
        assert_eq!(alias.get(2), Some(Value::Number(7.0)));
        drop(other);
        drop(alias);
        assert_eq!(
            owner.spare.borrow().recent().as_ptr().cast::<f64>(),
            address.cast_const()
        );
        let baseline = registry.storage_bytes();
        assert!(registry
            .operation(212, &[&Value::Number(16.0)], usize::MAX)
            .is_err());
        assert_eq!(owner.spare.borrow().retained(), 16);
        for _ in 0..64 {
            let current = allocate(&mut registry);
            assert_eq!(current.window().0, address);
            assert_eq!(owner.spare.borrow().retained(), 0);
            assert_eq!(registry.storage_bytes(), baseline + cost(16));
            for index in 0..16 {
                assert!(matches!(current.get(index), Some(Value::Number(n)) if n.to_bits() == 0));
                current
                    .store(index, &Value::Number(-0.0), &registry, 0)
                    .unwrap();
            }
            current.truncate(7);
            assert_eq!(owner.bytes.get(), cost(7));
            drop(current);
            assert_eq!(registry.storage_bytes(), baseline);
            assert_eq!(owner.live.get(), 0);
        }
    }

    #[cfg(feature = "reuse-list-block")]
    #[test]
    fn reuse_bounds_capacity_even_after_truncation_and_during_push_loops() {
        let registry = crate::values::Registry::default();
        let mut lists = Lists::default();
        let large = lists.new_list(MAX_SPARE + 1).unwrap();
        let owner = large.owner.clone();
        large.truncate(1);
        drop(large);
        assert_eq!(owner.spare.borrow().retained(), 0);

        let full = lists.new_list(MAX_SPARE).unwrap();
        let address = full.window().0;
        drop(full);
        let empty = lists.new_list(0).unwrap();
        assert_eq!(empty.window(), (address, 0));
        assert!(empty.get(0).is_none());
        assert!(empty
            .push(&[&Value::Number(1.0)], &registry, usize::MAX)
            .is_err());
        assert_eq!(lists.bytes(), cost(0));
        for i in 0..MAX_SPARE {
            empty
                .push(&[&Value::Number(i as f64)], &registry, 0)
                .unwrap();
        }
        assert_eq!(empty.window(), (address, MAX_SPARE as u32));
        drop(lists.new_list(MAX_SPARE).unwrap());
        assert_eq!(owner.spare.borrow().retained(), MAX_SPARE);
        let sibling = lists.new_list(0).unwrap();
        assert_eq!(sibling.data.borrow().capacity(), 0);
        drop((empty, sibling));
        assert_eq!(lists.bytes(), 0);
        assert_eq!(owner.spare.borrow().retained(), MAX_SPARE);
        let smaller = lists.new_list(2).unwrap();
        assert_eq!(smaller.data.borrow().capacity(), 2);
        assert_eq!(owner.spare.borrow().retained(), 0);
    }

    #[cfg(feature = "reuse-list-block")]
    #[test]
    fn registry_reset_releases_spare_and_prevents_late_alias_reinsertion() {
        let mut registry = crate::values::Registry::default();
        let make = |registry: &mut crate::values::Registry| {
            registry.operation(212, &[&Value::Number(8.0)], 0).unwrap()
        };
        let Value::List(old) = make(&mut registry) else {
            panic!("expected list")
        };
        let owner = old.owner.clone();
        drop(make(&mut registry));
        assert_eq!(owner.spare.borrow().retained(), 8);
        registry.clear();
        assert_eq!(owner.spare.borrow().retained(), 0);
        assert_eq!(owner.bytes.get(), cost(8));
        let fresh = make(&mut registry);
        drop(old);
        assert_eq!(owner.spare.borrow().retained(), 0);
        assert_eq!(owner.bytes.get(), cost(8));
        drop(fresh);
        assert_eq!(owner.bytes.get(), 0);
        assert_eq!(owner.spare.borrow().retained(), 0);
        drop(make(&mut registry));
        assert_eq!(owner.spare.borrow().retained(), 8);
        registry.clear();
        assert_eq!(owner.spare.borrow().retained(), 0);
    }

    #[cfg(feature = "reuse-list-block")]
    #[test]
    fn alternating_list_lengths_reuse_two_sizes_under_the_same_byte_cap() {
        let mut lists = Lists::default();
        let first = lists.new_list(4).unwrap();
        let owner = first.owner.clone();
        let a = first.window().0;
        drop(first);
        let b = lists.new_list(16).unwrap().window().0;
        for _ in 0..16 {
            assert_eq!(lists.new_list(4).unwrap().window().0, a);
            assert_eq!(lists.new_list(16).unwrap().window().0, b);
            assert_eq!(owner.spare.borrow().retained(), 20);
            assert_eq!(lists.bytes(), 0);
        }
        drop(lists.new_list(MAX_SPARE).unwrap());
        assert_eq!(owner.spare.borrow().retained(), MAX_SPARE);
        lists.clear_spare();
        assert_eq!(owner.spare.borrow().retained(), 0);
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn machine_list_words_are_exact_and_accounted_once_across_aliases() {
        use crate::values::sequence;
        let p = |k, b| Value::primitive(crate::primitives::Primitive::new(k, b).unwrap());
        let mut registry = crate::values::Registry::default();
        let baseline = registry.storage_bytes();
        for (kind, raw) in [
            (1, 255), (2, 128), (3, 65535), (4, 32768), (5, 0xffff_ffff),
            (6, 0x8000_0000), (7, u64::MAX), (8, 0x8000_0000_0000_0001),
            (9, 0xffa0_0001), (9, 0x8000_0000),
        ] {
            let check = |value| {
                let Value::Primitive(tag, bits) = value else { panic!("expected primitive") };
                assert_eq!((tag, bits.0), (kind, raw));
            };
            let zero = p(kind, 0);
            let list = registry.operation(219, &[&zero, &p(6, 2)], 0).unwrap();
            let alias = list.clone();
            assert_eq!(registry.storage_bytes(), baseline + HEADER + 16);
            let at = p(6, 0);
            assert_eq!(sequence::read(&list, &at, false).unwrap(), zero);
            let item = p(kind, raw);
            registry.sequence_set(&list, &at, &item, 0).unwrap();
            check(sequence::read(&alias, &at, false).unwrap());
            if let Value::PrimitiveList(data) = &alias {
                assert_eq!(data.read_window(u32::from(kind) + 256), None);
                assert_eq!(data.read_window(u32::from(kind) ^ 1), None);
                let (ptr, length) = data.read_window(u32::from(kind)).unwrap();
                assert_eq!(length, 2);
                // The alias stays alive and unchanged through both reads.
                unsafe { assert_eq!((*ptr, *ptr.add(1)), (raw, 0)); }
            } else { panic!("expected primitive list"); }
            let push = PendingPush::prepare(&alias, &item).unwrap();
            assert_eq!(push.commit(&registry, 0).unwrap(), 3);
            drop(list);
            check(registry.operation(7, &[&alias], 0).unwrap());
            let wrong = p(if kind == 1 { 2 } else { 1 }, 0);
            assert!(PendingPush::prepare(&alias, &wrong).is_err());
            assert!(registry.operation(6, &[&alias, &item, &wrong], 0).is_err());
            assert!(registry.sequence_set(&alias, &at, &wrong, 0).is_err());
            assert!(matches!(&alias, Value::PrimitiveList(data) if data.len() == 2));
            assert_eq!(sequence::read(&alias, &p(6, 2), true).unwrap(), Value::Undefined);
            check(sequence::read(&alias, &at, false).unwrap());
            drop(alias);
            assert_eq!(registry.storage_bytes(), baseline);
        }
        for bad in [p(1, 1), p(10, 0), Value::Number(0.0)] {
            assert!(registry.operation(219, &[&bad], 0).is_err());
        }
        let zero = p(1, 0);
        assert!(registry.operation(219, &[&zero, &p(6, u32::MAX as u64)], 0).is_err());
        assert!(registry.operation(219, &[&zero, &p(6, 2)], usize::MAX).is_err());
        assert_eq!(registry.storage_bytes(), baseline);
    }

    #[test]
    fn dense_map_allocation_checks_length_and_quota_before_publishing() {
        let mut registry = crate::values::Registry::default();
        let n = Value::Number;
        assert!(!crate::valid_value_operation(212, 2));
        for invalid in [
            n(-1.0),
            n(0.5),
            n(f64::NAN),
            n(f64::INFINITY),
            n(crate::values::MAX_ITEMS as f64 + 1.0),
            Value::Null,
        ] {
            assert!(registry.operation(212, &[&invalid], 0).is_err());
        }
        assert!(registry.operation(212, &[&n(3.0)], usize::MAX).is_err());
        let before = registry.storage_bytes();
        let Value::List(data) = registry.operation(212, &[&n(3.0)], 0).unwrap() else {
            panic!("expected numeric list")
        };
        assert_eq!(data.len(), 3);
        assert_eq!(data.get(2), Some(n(0.0)));
        assert_eq!(registry.storage_bytes(), before + cost(3));
        data.store(2, &n(5.0), &registry, 0).unwrap();
        assert_eq!(data.get(2), Some(n(5.0)));
        drop(data);
        assert_eq!(registry.storage_bytes(), before);
    }

    #[test]
    fn dense_cost_tracks_length_and_last_owner_without_a_gc_entry() {
        let registry = crate::values::Registry::default();
        let mut lists = Lists::default();
        let data = lists.new_list(0).unwrap();
        let alias = data.clone();
        assert_eq!(lists.live(), 1);
        data.push(&[&Value::Number(-0.0), &Value::Number(4.0)], &registry, 0)
            .unwrap();
        assert_eq!(lists.bytes(), HEADER + 16);
        assert!(matches!(alias.get(0), Some(Value::Number(n)) if n.is_sign_negative()));
        assert!(alias
            .push(&[&Value::Number(5.0), &Value::Null], &registry, 0)
            .is_err());
        assert_eq!(data.len(), 2);
        assert!(data
            .push(&[&Value::Number(3.0)], &registry, usize::MAX)
            .is_err());
        let (address, length) = data.window();
        assert_eq!(length, 2);
        // SAFETY: the owner is live and its storage is unchanged.
        unsafe { address.add(1).write(12.0) };
        assert_eq!(alias.pop(), Value::Number(12.0));
        assert_eq!(lists.bytes(), HEADER + 8);
        alias.truncate(0);
        assert_eq!(data.pop(), Value::Undefined);
        drop(alias);
        assert_eq!(lists.bytes(), HEADER);
        drop(data);
        assert_eq!(lists.bytes(), 0);
        assert_eq!(lists.live(), 0);
    }
}
