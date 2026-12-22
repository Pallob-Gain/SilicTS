// SilicTS closed, scalar-only object bodies. Project license not selected.
//!
//! Each body has an identity and naturally aligned scalar words. Native
//! array construction can group several bodies in one allocation. The owner-local descriptor carries the shared layout and
//! quota counter. No pointer to application data is part of a scalar body.
//! Releasing the last reference immediately returns the logical quota.
use crate::aot::FixedField as Field;
use crate::record_layout::{Layout, LayoutRef};
use crate::{aot, primitives::{Bits, Primitive}, Result, Value};
use std::cell::Cell;
use std::rc::Rc;

// Generated loads and stores of a body promise at most four bytes too.
const _: () = assert!(std::mem::size_of::<Cell<Bits>>() == 8 && std::mem::align_of::<Cell<Bits>>() == 4);

#[derive(Debug, Default)]
struct Totals {
    bytes: Cell<usize>,
    #[cfg(feature = "scalar-pages")]
    unused: Cell<usize>,
    #[cfg(feature = "scalar-pages")]
    reserved_slack: Cell<usize>,
    live: Cell<usize>,
    // Blocks contain scalar bits only and cannot form ownership cycles.
    #[cfg(feature = "reuse-scalar-block")]
    spare: std::cell::RefCell<super::reuse::Blocks<Rc<[Cell<Bits>]>>>,
}

impl Totals {
    #[inline]
    fn words<const PAGE: bool>(&self, count: usize) -> Rc<[Cell<Bits>]> {
        #[cfg(feature = "reuse-scalar-block")]
        if let Some(block) = self.spare.borrow_mut().take(count + 1) {
            // Reused standalone fields can hold arbitrary bits at the
            // page header offsets. Clear them once before publication.
            // A fresh allocation already initializes every word to zero.
            if PAGE {
                for word in &block[..HEADER_WORDS] { word.set(Bits(0)); }
            }
            return block;
        }
        (0..count).map(|_| Cell::new(Bits(0))).collect()
    }
}

#[derive(Debug)]
struct Descriptor {
    layout: LayoutRef,
    totals: Rc<Totals>,
    #[cfg(feature = "scalar-pages")]
    base: u8,
    #[cfg(feature = "scalar-pages")]
    slot: u8,
    // Reuse the descriptor's existing four bytes for the immutable
    // body length too. Final release need not dereference LayoutRef.
    #[cfg(feature = "scalar-pages")]
    bytes: u16,
}

// For dense stores, amortize a system heap allocation across eight bodies.
// Single stores warm up at four live records. A proven eight-slot run
// already establishes dense demand, even if the old slots all alias.
// Descriptors are shared across pages. ObjRef stays three machine words and
// the weak cursor cannot extend a record's lifetime.
#[cfg(feature = "scalar-pages")]
pub(crate) use crate::aot::SCALAR_RUN_LENGTH as GROUP;
#[cfg(feature = "scalar-pages")]
const MAX_BATCH_WORDS: usize = 6;
#[cfg(feature = "scalar-pages")]
const WARM_LIVE: usize = 4;

// The first live reference to each published slot is implicit. Header
// counters track only additional aliases. A released slot is never
// published again while any other identity on the page survives. The payload
// starts on a whole word even on 32-bit targets. Charge the same logical
// quota per identity as for independently allocated records.
#[cfg(feature = "scalar-pages")]
const HEADER_WORDS: usize = GROUP * std::mem::size_of::<usize>() / 8;
#[cfg(feature = "scalar-pages")]
const _: () = {
    assert!(std::mem::size_of::<[usize; GROUP]>() == HEADER_WORDS * 8);
    // The Rc's own counters precede the payload and align it for usize.
    assert!(HEADER_WORDS + GROUP * MAX_BATCH_WORDS <= u8::MAX as usize);
};

#[cfg(feature = "scalar-pages")]
impl Descriptor {
    #[inline]
    fn extra_aliases<'a>(&self, words: &'a [Cell<Bits>]) -> &'a Cell<usize> {
        const PER_WORD: usize = 8 / std::mem::size_of::<usize>();
        let slot = usize::from(self.slot);
        debug_assert!(usize::from(self.base) >= HEADER_WORDS && slot < GROUP);
        let word = &words[slot / PER_WORD];
        // SAFETY: This aligned header word is exactly PER_WORD usize cells.
        // Only these disjoint counters access it while the page is live.
        // Each is initialized before its first read. Each alias owns a page
        // Rc, so no per-slot count can exceed the Rc's usize count.
        let counts = unsafe { &*word.as_ptr().cast::<[Cell<usize>; PER_WORD]>() };
        &counts[slot % PER_WORD]
    }
}

// Worst case after a dense array is pruned to one survivor per page.
// This is a limit on potential waste, never an up-front allocation.
#[cfg(feature = "scalar-pages")]
const MAX_SLACK: usize = 8 * 1024;

#[cfg(feature = "scalar-pages")]
struct Batch {
    slots: [Rc<Descriptor>; GROUP],
    current: std::rc::Weak<[Cell<Bits>]>,
    next: usize,
}

#[cfg(feature = "scalar-pages")]
impl Batch {
    fn new(d: &Rc<Descriptor>) -> Self {
        let stride = usize::from(d.bytes) / 8;
        debug_assert!(stride <= MAX_BATCH_WORDS);
        Self {
            slots: std::array::from_fn(|index| Rc::new(Descriptor {
                layout: d.layout.clone(), totals: d.totals.clone(),
                base: (HEADER_WORDS + index * stride) as u8, slot: index as u8, bytes: d.bytes,
            })),
            current: std::rc::Weak::<[Cell<Bits>; 0]>::new(),
            next: GROUP,
        }
    }

    // Check both limits before allocating any descriptors for a new layout.
    fn page(totals: &Totals, size: usize, partial: bool) -> Option<Rc<[Cell<Bits>]>> {
        let slack = (GROUP - 1) * size;
        if totals.unused.get() + slack > 1024
            || totals.reserved_slack.get() + slack > MAX_SLACK
        {
            return None;
        }
        let words = totals.words::<true>(HEADER_WORDS + GROUP * (size / 8 - 1));
        totals.reserved_slack.set(totals.reserved_slack.get() + slack);
        if partial { totals.unused.set(totals.unused.get() + GROUP * size); }
        Some(words)
    }

    fn take(&mut self, size: usize) -> Option<ObjRef> {
        if self.next < GROUP {
            if let Some(page) = self.current.upgrade() {
                return Some(self.publish(size, page));
            }
        }
        let page = Self::page(&self.slots[0].totals, size, true)?;
        Some(self.start(size, page))
    }

    fn start(&mut self, size: usize, page: Rc<[Cell<Bits>]>) -> ObjRef {
        self.current = Rc::downgrade(&page);
        self.next = 0;
        self.publish(size, page)
    }

    fn publish(&mut self, size: usize, words: Rc<[Cell<Bits>]>) -> ObjRef {
        let totals = &self.slots[0].totals;
        let descriptor = self.slots[self.next].clone();
        self.next += 1;
        if self.next == GROUP {
            self.current = std::rc::Weak::<[Cell<Bits>; 0]>::new();
        }
        debug_assert_eq!(descriptor.extra_aliases(&words).get(), 0);
        totals.unused.set(totals.unused.get() - size);
        totals.live.set(totals.live.get() + 1);
        totals.bytes.set(totals.bytes.get() + size);
        ObjRef { words, descriptor }
    }
}

// Cache repeated layouts outside Totals to avoid an Rc cycle. The speed
// profile keeps a second descriptor for alternating known classes.
#[derive(Default)]
pub(crate) struct Heap(
    Option<Rc<Descriptor>>,
    #[cfg(feature = "scalar-pages")] Option<Rc<Descriptor>>,
    #[cfg(feature = "scalar-pages")] Option<Box<Batch>>,
);

#[derive(Debug)]
pub(crate) struct ObjRef {
    words: Rc<[Cell<Bits>]>,
    descriptor: Rc<Descriptor>,
}

pub(crate) fn charge(layout: &Layout) -> usize {
    // Logical quotas are independent of host pointer size. An ESP32-S3 Rc
    // stores two 32-bit counters immediately before the payload.
    charge_bytes(layout.byte_len())
}

#[inline]
fn charge_bytes(bytes: usize) -> usize { 8 + bytes }

impl Descriptor {
    #[inline]
    fn byte_len(&self) -> usize {
        #[cfg(feature = "scalar-pages")]
        { usize::from(self.bytes) }
        #[cfg(not(feature = "scalar-pages"))]
        { self.layout.byte_len() }
    }

    #[inline]
    fn charge(&self) -> usize { charge_bytes(self.byte_len()) }
}

impl Heap {
    // Keep the accounting counter alive, never the application storage.
    #[cfg(not(target_os = "espidf"))]
    pub(crate) fn disposal_probe(&self) -> impl Fn() -> (usize, usize) + 'static {
        let owner = self.0.as_ref().map(|d| d.totals.clone());
        move || owner.as_ref().map_or((0, 0), |c| (c.live.get(), c.bytes.get()))
    }

    pub(crate) fn bytes(&self) -> usize {
        self.0.as_ref().map_or(0, |d| d.totals.bytes.get())
    }
    pub(crate) fn live(&self) -> usize {
        self.0.as_ref().map_or(0, |d| d.totals.live.get())
    }

    // The registry reserves a container and charge(layout) bytes first.
    pub(crate) fn allocate(
        &mut self,
        layout: &LayoutRef,
        fields: &[Option<Value>],
    ) -> Result<ObjRef> {
        if fields.len() != layout.len() {
            return Err(super::panic::typed_violation());
        }
        let record = self.reserve(layout);
        for (field, value) in layout.fields().iter().zip(fields) {
            let value = value.as_ref().ok_or(crate::typed::panic::UNASSIGNED_REGISTER)?;
            let bits = aot::scalar_bits(value, field.kind.into())
                .ok_or_else(super::panic::typed_violation)?;
            record.write(field, bits);
        }
        Ok(record)
    }

    // The fixed emitter writes every field before the next service boundary.
    pub(crate) fn reserve(&mut self, layout: &LayoutRef) -> ObjRef {
        self.reserve_for(layout, false)
    }

    // A full page has no unpublished slots and needs no weak cursor. Reuse
    // the warmed descriptors without consuming or replacing a partial page.
    #[cfg(feature = "scalar-pages")]
    pub(crate) fn try_emplace_run(
        &mut self, layout: &LayoutRef, stride: usize, entries: &mut [Option<Value>; GROUP],
    ) -> Option<*mut u8> {
        // The first full run can start directly from a single descriptor.
        // In the speed build, reserve_for also handles layout changes on
        // the single-store fallback. The baseline has no partial pages
        // and must switch its full-page descriptors here.
        let seed = self.0.as_ref()?;
        let current = self.2.as_ref();
        #[cfg(not(feature = "reuse-scalar-block"))]
        let current = current.filter(|batch| batch.slots[0].layout.same(layout));
        let first = current.map_or(seed, |batch| &batch.slots[0]);
        if !first.layout.same(layout) || layout.mixed() || stride == 0
            || stride != first.byte_len() || stride > MAX_BATCH_WORDS * 8
        {
            return None;
        }
        // Borrow every old body before reserving. Keep the discriminant
        // and drop only ObjRef on replacement, including aliased bodies.
        use Value::Heap as Body;
        let [Some(Body(a)), Some(Body(b)), Some(Body(c)), Some(Body(d)),
             Some(Body(e)), Some(Body(f)), Some(Body(g)), Some(Body(h))] = entries
        else { return None };
        let size = first.charge();
        let page = Batch::page(&first.totals, size, false)?;
        let batch = match current {
            Some(batch) => batch,
            None => self.2.insert(Box::new(Batch::new(seed))),
        };
        let totals = &batch.slots[0].totals;
        totals.live.set(totals.live.get() + GROUP);
        totals.bytes.set(totals.bytes.get() + GROUP * size);
        for (body, descriptor) in [a, b, c, d, e, f, g, h].into_iter().zip(&batch.slots) {
            debug_assert_eq!(descriptor.extra_aliases(&page).get(), 0);
            *body = ObjRef { words: page.clone(), descriptor: descriptor.clone() };
        }
        Some(page.as_ptr().wrapping_add(HEADER_WORDS).cast_mut().cast())
    }

    pub(crate) fn reserve_for(&mut self, layout: &LayoutRef, _batch: bool) -> ObjRef {
        // A grouped page owns its descriptors. Take the common path before
        // touching the independent two-layout cache or cloning a single-slot
        // descriptor. An interleaved layout must not evict a live partial page.
        #[cfg(feature = "scalar-pages")]
        let start_batch = cfg!(feature = "reuse-scalar-block") && _batch && match self.2.as_mut() {
            Some(batch) if batch.slots[0].layout.same(layout) => {
                if batch.slots[0].totals.live.get() >= WARM_LIVE {
                    if let Some(value) = batch.take(batch.slots[0].charge()) {
                        return value;
                    }
                }
                false
            }
            Some(batch) => batch.next == GROUP || batch.current.strong_count() == 0,
            None => true,
        };
        if self.0.as_ref().is_none_or(|d| !d.layout.same(layout)) {
            #[cfg(feature = "scalar-pages")]
            std::mem::swap(&mut self.0, &mut self.1);
            if self.0.as_ref().is_none_or(|d| !d.layout.same(layout)) {
                #[cfg(feature = "scalar-pages")]
                let previous = &self.1;
                #[cfg(not(feature = "scalar-pages"))]
                let previous = &self.0;
                let totals = previous.as_ref().map(|d| d.totals.clone()).unwrap_or_default();
                self.0 = Some(Rc::new(Descriptor {
                    layout: layout.clone(), totals,
                    #[cfg(feature = "scalar-pages")]
                    base: 0,
                    #[cfg(feature = "scalar-pages")]
                    slot: 0,
                    #[cfg(feature = "scalar-pages")]
                    bytes: layout.byte_len() as u16,
                }));
            }
        }
        let descriptor = self.0.as_ref().unwrap();
        let totals = &descriptor.totals;
        let size = descriptor.charge();
        let count = descriptor.byte_len() / 8;
        #[cfg(feature = "scalar-pages")]
        if start_batch && count <= MAX_BATCH_WORDS && totals.live.get() >= WARM_LIVE {
            if let Some(page) = Batch::page(totals, size, true) {
                let batch = self.2.insert(Box::new(Batch::new(descriptor)));
                return batch.start(size, page);
            }
        }
        let words = totals.words::<false>(count);
        // All observable fields are initialized below, even after a layout
        // change. Padding is never copied to a caller or used for equality.
        totals.bytes.set(totals.bytes.get() + size);
        totals.live.set(totals.live.get() + 1);
        ObjRef { words, descriptor: descriptor.clone() }
    }
}

impl Clone for ObjRef {
    #[inline]
    fn clone(&self) -> Self {
        let copy = Self { words: self.words.clone(), descriptor: self.descriptor.clone() };
        #[cfg(feature = "scalar-pages")]
        if self.descriptor.base != 0 {
            let count = self.descriptor.extra_aliases(&self.words);
            count.set(count.get() + 1);
        }
        copy
    }
}

impl Drop for ObjRef {
    fn drop(&mut self) {
        #[cfg(feature = "scalar-pages")]
        if self.descriptor.base != 0 {
            let count = self.descriptor.extra_aliases(&self.words);
            if count.get() != 0 {
                count.set(count.get() - 1);
            } else {
                let totals = &self.descriptor.totals;
                let size = self.descriptor.charge();
                totals.bytes.set(totals.bytes.get() - size);
                totals.live.set(totals.live.get() - 1);
                let unused = totals.unused.get() + size;
                if Rc::strong_count(&self.words) == 1 {
                    totals.unused.set(unused - GROUP * size);
                    totals.reserved_slack.set(totals.reserved_slack.get() - (GROUP - 1) * size);
                    // A partial page still has a weak allocation cursor. A
                    // cached strong reference would let it publish another
                    // slot in a block now owned by an unrelated record.
                    #[cfg(feature = "reuse-scalar-block")]
                    if Rc::weak_count(&self.words) == 0 && self.words.len() < super::reuse::MAX_WORDS {
                        totals.spare.borrow_mut().put_clone(&self.words);
                    }
                } else {
                    totals.unused.set(unused);
                }
            }
            return;
        }
        if Rc::strong_count(&self.words) == 1 {
            let totals = &self.descriptor.totals;
            totals.live.set(totals.live.get() - 1);
            // No owner can see the old address after the last reference
            // drops. The 256-byte combined cap includes the Rc counters.
            #[cfg(feature = "reuse-scalar-block")]
            if self.words.len() < super::reuse::MAX_WORDS {
                totals.spare.borrow_mut().put_clone(&self.words);
            }
            totals
                .bytes
                .set(totals.bytes.get() - self.descriptor.charge());
        }
    }
}

impl ObjRef {
    #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
    pub(crate) fn shadow_refcount(&self) -> (usize, usize) {
        // Two allocations on the same page can have unrelated lifetimes.
        // Check the actual record's identity and aliases, not its backing Rc.
        #[cfg(feature = "scalar-pages")]
        if self.descriptor.base != 0 {
            return (self.init_address() as usize, self.descriptor.extra_aliases(&self.words).get() + 1);
        }
        (self.words.as_ptr() as usize, Rc::strong_count(&self.words))
    }

    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id")))]
    #[inline]
    pub(crate) fn class_id(&self) -> u16 {
        self.descriptor.layout.class_id
    }

    pub(crate) fn init_address(&self) -> *mut u8 {
        self.words.as_ptr().wrapping_add(self.base()).cast_mut().cast::<u8>()
    }

    #[inline]
    pub(crate) fn same(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.words, &other.words) && self.base() == other.base()
    }

    #[inline]
    fn base(&self) -> usize {
        #[cfg(feature = "scalar-pages")]
        { usize::from(self.descriptor.base) }
        #[cfg(not(feature = "scalar-pages"))]
        { 0 }
    }
    fn find(&self, key: &str, descriptor: usize) -> Option<&Field> {
        let fields = self.descriptor.layout.fields();
        let matches = |f: &&Field| f.kind == descriptor as u8 && &*f.key == key;
        // A native ordinal identifies a candidate descriptor, never a
        // byte offset supplied by the program. Verify the candidate even
        // for hand-edited IR. The interpreter uses the zero-ordinal path.
        match descriptor >> 8 {
            0 => fields.iter().find(matches),
            position => fields.get(position - 1).filter(matches),
        }
    }
    fn address(&self, field: &Field) -> *mut u8 {
        let offset = usize::from(field.offset);
        self.words[self.base() + offset / 8]
            .as_ptr()
            .cast::<u8>()
            .wrapping_add(offset % 8)
    }
    // Offsets depend only on the kinds of the preceding fields. Another
    // layout with the same leading fields therefore has them in place too.
    pub(crate) fn view(&self, expected: &LayoutRef, fields: usize) -> Option<*mut u8> {
        let layout = &self.descriptor.layout;
        if !layout.same(expected) {
            let (own, other) = (layout.fields().get(..fields)?, expected.fields().get(..fields)?);
            if !own.iter().zip(other).all(|(a, b)| a.kind == b.kind && a.offset == b.offset && a.key == b.key) {
                return None;
            }
        }
        Some(self.init_address())
    }
    // AOT can keep this pointer only for an effect-free region with a live,
    // invariant receiver. A field cannot change its offset, width or kind.
    pub(crate) fn slot(&self, key: &str, descriptor: usize) -> Option<*mut u8> {
        self.find(key, descriptor).map(|field| self.address(field))
    }
    fn write(&self, field: &Field, bits: u64) {
        let ptr = self.address(field);
        // SAFETY: Layout computes alignment and bounds, and fields never
        // cross a word. A body is only aligned to four bytes, so wide fields
        // use the packed type. The owner-local Cell permits mutation.
        unsafe {
            match field.kind {
                1 | 2 | 12 => ptr.write(bits as u8),
                3 | 4 => ptr.cast::<u16>().write(bits as u16),
                5 | 6 | 9 => ptr.cast::<u32>().write(bits as u32),
                _ => ptr.cast::<Bits>().write(Bits(bits)),
            }
        }
    }
    pub(crate) fn access(&self, key: &str, descriptor: usize, incoming: Option<u64>) -> Result<Value> {
        let kind = descriptor as u8;
        let field = self
            .find(key, descriptor)
            .ok_or_else(super::panic::typed_violation)?;
        if let Some(bits) = incoming {
            self.write(field, bits);
            return Ok(Value::Undefined);
        }
        let ptr = self.address(field);
        // SAFETY: same bounds as write(). Construction initializes all words.
        let bits = unsafe {
            match kind {
                1 | 2 | 12 => u64::from(ptr.read()),
                3 | 4 => u64::from(ptr.cast::<u16>().read()),
                5 | 6 | 9 => u64::from(ptr.cast::<u32>().read()),
                _ => ptr.cast::<Bits>().read().0,
            }
        };
        Ok(match kind {
            11 => Value::Number(f64::from_bits(bits)),
            12 => Value::Bool(bits != 0),
            _ => Value::primitive(Primitive { kind, bits }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_view_needs_every_requested_leading_field_in_place() {
        let layout = |fields: &[(&str, u8)]| {
            LayoutRef::new(Layout::new(fields.iter().map(|&(k, kind)| (k.into(), kind)).collect()).unwrap())
        };
        let mut heap = Heap::default();
        let own = layout(&[("a", 1), ("b", 6), ("c", 11)]);
        let record = heap.reserve(&own);
        let base = Some(record.init_address());
        assert_eq!(record.view(&own, 3), base);
        // Another class with the same prefix, up to the requested field.
        let longer = layout(&[("a", 1), ("b", 6), ("d", 11)]);
        assert_eq!(record.view(&longer, 2), base);
        assert_eq!(record.view(&longer, 3), None);
        for other in [
            layout(&[("a", 2), ("b", 6)]),              // same width, another kind
            layout(&[("b", 6), ("a", 1)]),              // another order
            layout(&[("x", 1), ("b", 6)]),              // another name
            layout(&[("a", 1)]),                        // too few fields
        ] {
            assert_eq!(record.view(&other, 2), None);
        }
        let shorter = heap.reserve(&layout(&[("a", 1)]));
        assert_eq!(shorter.view(&own, 2), None);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn reuse_is_bounded_excludes_live_aliases_and_reinitializes_every_field() {
        let mut heap = Heap::default();
        let l = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let values = [Some(Value::Number(12.5))];
        let a = heap.allocate(&l, &values).unwrap();
        let old = a.slot("x", 11).unwrap();
        let alias = a.clone();
        drop(a);
        let b = heap.allocate(&l, &values).unwrap();
        assert_ne!(b.slot("x", 11).unwrap(), old);
        drop(alias);
        assert_eq!(heap.live(), 1);
        let other = LayoutRef::new(Layout::new(vec![("a".into(), 12), ("b".into(), 12)]).unwrap());
        let c = heap.allocate(&other, &[Some(Value::Bool(true)), Some(Value::Bool(false))]).unwrap();
        assert_eq!(c.slot("a", 12).unwrap(), old);
        assert_eq!(c.access("a", 12, None).unwrap(), Value::Bool(true));
        assert_eq!(c.access("b", 12, None).unwrap(), Value::Bool(false));
        assert_eq!(b.access("x", 11, None).unwrap(), Value::Number(12.5));
        drop((b, c));
        assert_eq!(heap.live(), 0);
        assert_eq!(heap.bytes(), 0);
        let wide = LayoutRef::new(Layout::new(vec![("l".into(), 11), ("r".into(), 11)]).unwrap());
        let d = heap.allocate(&wide, &[values[0].clone(), values[0].clone()]).unwrap();
        assert_eq!(d.words.len(), 2);
        assert_eq!(heap.bytes(), 24);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn paired_bodies_reuse_both_blocks_without_evicting_them_on_bulk_release() {
        let mut heap = Heap::default();
        let shape = |n| LayoutRef::new(Layout::new((0..n).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let point = shape(3);
        let a = heap.reserve(&point);
        let b = heap.reserve(&point);
        let c = heap.reserve(&point);
        let old = [a.init_address(), b.init_address()];
        let owner = a.descriptor.totals.clone();
        drop((a, b, c));
        assert_eq!(owner.spare.borrow().retained(), 8);
        for _ in 0..16 {
            let first = heap.reserve(&point);
            let second = heap.reserve(&point);
            assert!(old.contains(&first.init_address()));
            assert!(old.contains(&second.init_address()));
            assert!(!first.same(&second));
            assert_eq!(owner.spare.borrow().retained(), 0);
            assert_eq!(heap.bytes(), 64);
        }
        let wide = shape(16);
        let pair = (heap.reserve(&wide), heap.reserve(&wide));
        drop(pair);
        // One 17-word block fits together with the remaining small block.
        assert_eq!(owner.spare.borrow().retained(), 17 + 4);
        assert_eq!(heap.live(), 0);
        assert_eq!(heap.bytes(), 0);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn alternating_layouts_reuse_descriptors_and_blocks_within_one_budget() {
        let mut heap = Heap::default();
        let shape = |n| LayoutRef::new(Layout::new((0..n).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let small = shape(1);
        let wide = shape(5);
        let mut allocate = |layout: &LayoutRef| {
            let a = heap.reserve(layout);
            let pair = (Rc::as_ptr(&a.descriptor), a.words.as_ptr());
            let owner = a.descriptor.totals.clone();
            drop(a);
            assert_eq!(owner.live.get(), 0);
            assert!(owner.spare.borrow().retained() <= super::super::reuse::MAX_WORDS);
            pair
        };
        let first = allocate(&small);
        let second = allocate(&wide);
        for _ in 0..16 {
            assert_eq!(allocate(&small), first);
            assert_eq!(allocate(&wide), second);
        }
        allocate(&shape(31));
        allocate(&shape(16));
        assert_eq!(heap.bytes(), 0);
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn grouped_records_release_per_identity_and_bound_fragmentation() {
        let mut heap = Heap::default();
        let shape = |n| LayoutRef::new(Layout::new((0..n).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let point = shape(3);
        let initial: Vec<_> = (0..GROUP).map(|_| heap.reserve(&point)).collect();
        let a = heap.reserve_for(&point, true);
        let b = heap.reserve_for(&point, true);
        assert!(Rc::ptr_eq(&a.words, &b.words));
        assert!(!a.same(&b));
        let alias = a.clone();
        let owner = a.descriptor.totals.clone();
        #[cfg(all(not(target_os = "espidf"), feature = "ownership-audit"))]
        {
            assert_eq!(a.shadow_refcount(), alias.shadow_refcount());
            assert_eq!(a.shadow_refcount(), (a.init_address() as usize, 2));
            assert_eq!(b.shadow_refcount(), (b.init_address() as usize, 1));
            assert_ne!(a.shadow_refcount().0, b.shadow_refcount().0);
        }
        a.access("2", 11, Some(3.5f64.to_bits())).unwrap();
        b.access("0", 11, Some(8.0f64.to_bits())).unwrap();
        drop(a);
        assert_eq!(heap.live(), GROUP + 2);
        assert_eq!(alias.access("2", 11, None).unwrap(), Value::Number(3.5));
        assert_eq!(b.access("0", 11, None).unwrap(), Value::Number(8.0));
        drop(b);
        assert_eq!(heap.bytes(), (GROUP + 1) * 32);
        let wide = shape(6);
        let mut pinned = Vec::new();
        for i in 0..80 {
            let l = if i % 2 == 0 { &wide } else { &point };
            pinned.push(heap.reserve_for(l, true));
            assert!(owner.unused.get() <= 1024);
        }
        assert_eq!(pinned[0].base(), 0);
        assert!(Rc::ptr_eq(&pinned[1].words, &alias.words));
        assert!(pinned.iter().any(|v| v.base() > 1));
        drop((pinned, initial, alias));
        assert_eq!((heap.live(), heap.bytes(), owner.unused.get()), (0, 0, 0));
        assert_eq!(owner.reserved_slack.get(), 0);

        let mut all: Vec<_> = (0..512).map(|_| heap.reserve_for(&point, true)).collect();
        assert!(owner.reserved_slack.get() <= MAX_SLACK);
        assert_eq!(all.last().unwrap().base(), 0);
        // A different layout cannot start another page under pressure.
        // Keep the existing descriptors so they can be reused after release.
        let slots = heap.2.as_ref().unwrap().slots[0].clone();
        let standalone = heap.reserve_for(&wide, true);
        assert_eq!(standalone.base(), 0);
        assert!(Rc::ptr_eq(&heap.2.as_ref().unwrap().slots[0], &slots));
        drop(standalone);
        all.retain(|v| v.base() == HEADER_WORDS);
        assert!(owner.unused.get() <= MAX_SLACK);
        assert_eq!(owner.unused.get(), all.len() * (GROUP - 1) * 32);
        drop(all);
        assert_eq!((owner.reserved_slack.get(), owner.unused.get()), (0, 0));
    }

    #[cfg(all(feature = "scalar-pages", not(feature = "reuse-scalar-block")))]
    #[test]
    fn emplace_run_switches_completed_layouts_without_changing_survivors() {
        let layout = |class| LayoutRef::new(Layout::checked(vec![("x".into(), 6)], class).unwrap());
        let (a, b) = (layout(17), layout(18));
        let mut heap = Heap::default();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(heap.reserve(&a))));
        heap.try_emplace_run(&a, 8, &mut entries).unwrap();
        let survivor = entries[0].clone();
        let seed = heap.reserve(&b);
        assert!(heap.try_emplace_run(&b, 16, &mut entries).is_none());
        assert_eq!(heap.2.as_ref().unwrap().slots[0].layout.class_id, 17);
        heap.try_emplace_run(&b, 8, &mut entries).unwrap();
        let Some(Value::Heap(old)) = &survivor else { unreachable!() };
        assert_eq!(old.class_id(), 17);
        assert!(entries.iter().all(|entry| matches!(entry, Some(Value::Heap(record)) if record.class_id() == 18)));
        drop((survivor, entries, seed));
        assert_eq!((heap.bytes(), heap.live()), (0, 0));
    }

    #[cfg(feature = "scalar-pages")]
    #[test]
    fn emplace_run_can_start_from_a_single_aliased_identity() {
        let layout = LayoutRef::new(Layout::checked(vec![("x".into(), 6)], 17).unwrap());
        let size = charge(&layout);
        let mut heap = Heap::default();
        let seed = heap.reserve(&layout);
        let totals = seed.descriptor.totals.clone();
        seed.access("x", 6, Some(73)).unwrap();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(seed.clone())));
        assert!(heap.try_emplace_run(&layout, 16, &mut entries).is_none());
        entries[GROUP - 1] = Some(Value::Null);
        assert!(heap.try_emplace_run(&layout, 8, &mut entries).is_none());
        assert!(heap.2.is_none());
        assert_eq!((heap.live(), heap.bytes(), totals.reserved_slack.get()), (1, size, 0));
        entries[GROUP - 1] = Some(Value::Heap(seed.clone()));
        let base = heap.try_emplace_run(&layout, 8, &mut entries).unwrap();
        for (i, slot) in entries.iter().enumerate() {
            let Some(Value::Heap(obj)) = slot else { panic!("missing record") };
            assert_eq!(obj.init_address(), base.wrapping_add(i * 8));
            obj.access("x", 6, Some(i as u64)).unwrap();
        }
        assert_eq!(seed.access("x", 6, None).unwrap(), Value::primitive(Primitive::new(6, 73).unwrap()));
        assert_eq!((heap.live(), heap.bytes(), totals.unused.get()), (GROUP + 1, (GROUP + 1) * size, 0));
        drop((entries, seed));
        assert_eq!((heap.live(), heap.bytes(), totals.reserved_slack.get()), (0, 0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn emplace_run_returns_adjacent_bodies_and_retains_old_and_new_aliases() {
        fn body(slot: &Option<Value>) -> &ObjRef {
            let Some(Value::Heap(body)) = slot else { panic!("missing scalar record") };
            body
        }
        let layout = LayoutRef::new(Layout::checked(vec![
            ("x".into(), 6), ("y".into(), 6), ("z".into(), 6),
        ], 17).unwrap());
        let size = charge(&layout);
        let mut heap = Heap::default();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(heap.reserve(&layout))));
        let partial = heap.reserve_for(&layout, true);
        let totals = partial.descriptor.totals.clone();
        let old = body(&entries[3]).clone();
        old.access("x", 6, Some(77)).unwrap();
        let pointer = heap.try_emplace_run(&layout, 16, &mut entries).unwrap();
        for (i, entry) in entries.iter().enumerate() {
            let obj = body(entry);
            assert_eq!(obj.init_address(), pointer.wrapping_add(16 * i));
            assert!(!obj.same(&old));
            assert!(!obj.same(body(&entries[(i + 1) % GROUP])));
            assert_eq!(obj.class_id(), 17);
            obj.access("x", 6, Some(i as u64)).unwrap();
        }
        assert_eq!(old.access("x", 6, None).unwrap(), Value::primitive(Primitive::new(6, 77).unwrap()));
        assert_eq!((heap.live(), heap.bytes()), (GROUP + 2, (GROUP + 2) * size));
        let next = heap.reserve_for(&layout, true);
        assert!(Rc::ptr_eq(&partial.words, &next.words));
        assert!(!partial.same(&next));
        let retained = body(&entries[3]).clone();
        drop((entries, old, partial, next));
        assert_eq!((heap.live(), heap.bytes()), (1, size));
        assert_eq!(totals.unused.get(), (GROUP - 1) * size);
        assert_eq!(retained.access("x", 6, None).unwrap(), Value::primitive(Primitive::new(6, 3).unwrap()));
        drop(retained);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
        assert_eq!((totals.unused.get(), totals.reserved_slack.get()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn emplace_run_declines_without_partial_publication_or_excess_page_slack() {
        let shape = || LayoutRef::new(Layout::new((0..6).map(|i| (i.to_string(), 11)).collect()).unwrap());
        let layout = shape();
        let mut heap = Heap::default();
        let mut entries = std::array::from_fn(|_| Some(Value::Heap(heap.reserve(&layout))));
        let partial = heap.reserve_for(&layout, true);
        let totals = partial.descriptor.totals.clone();
        let old = entries.clone();
        assert!(heap.try_emplace_run(&shape(), 48, &mut entries).is_none());
        assert!(heap.try_emplace_run(&layout, 40, &mut entries).is_none());
        for invalid in [None, Some(Value::Null)] {
            entries[GROUP - 1] = invalid;
            assert!(heap.try_emplace_run(&layout, 48, &mut entries).is_none());
        }
        entries[GROUP - 1] = old[GROUP - 1].clone();
        assert_eq!(entries, old);
        assert_eq!(heap.live(), GROUP + 1);
        assert_eq!(totals.reserved_slack.get(), (GROUP - 1) * charge(&layout));
        heap.try_emplace_run(&layout, 48, &mut entries).unwrap();
        let survivor = entries[2].clone();
        heap.try_emplace_run(&layout, 48, &mut entries).unwrap();
        let snapshot = entries.clone();
        let before = (heap.live(), heap.bytes(), totals.unused.get(), totals.reserved_slack.get());
        assert!(heap.try_emplace_run(&layout, 48, &mut entries).is_none());
        assert_eq!(entries, snapshot);
        assert_eq!((heap.live(), heap.bytes(), totals.unused.get(), totals.reserved_slack.get()), before);
        drop((survivor, snapshot, entries, partial, old));
        assert_eq!((heap.live(), totals.unused.get(), totals.reserved_slack.get()), (0, 0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn dense_i32_points_use_32_pages_for_256_distinct_identities() {
        let mut heap = Heap::default();
        let shape = LayoutRef::new(Layout::checked(vec![
            ("x".into(), 6), ("y".into(), 6), ("z".into(), 6),
        ], 17).unwrap());
        let warm: Vec<_> = (0..WARM_LIVE).map(|_| heap.reserve(&shape)).collect();
        let mut pages = std::collections::HashSet::new();
        let mut points = Vec::new();
        let mut aliases = Vec::new();
        for i in 0..256 {
            let point = heap.reserve_for(&shape, true);
            pages.insert(point.words.as_ptr());
            assert_eq!(point.words.len(), HEADER_WORDS + 2 * GROUP);
            assert_eq!(point.init_address() as usize % 8, 0);
            point.access("x", 6, Some(i)).unwrap();
            point.access("y", 6, Some(1)).unwrap();
            point.access("z", 6, Some(2)).unwrap();
            for _ in 0..i % 5 {
                aliases.push(point.clone());
            }
            points.push(point);
        }
        assert_eq!(pages.len(), 32);
        drop((warm, aliases));
        assert_eq!(heap.live(), 256);
        assert_eq!(heap.bytes(), 256 * 24);
        for (i, p) in points.iter().enumerate() {
            assert_eq!(p.class_id(), 17);
            assert_eq!(p.access("x", 6, None).unwrap(),
                Value::primitive(Primitive::new(6, i as u64).unwrap()));
            assert!(!p.same(&points[(i + 1) % points.len()]));
        }
        drop(points);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn grouped_pages_share_the_exact_size_pool_after_the_last_alias_drops() {
        let mut heap = Heap::default();
        let point = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&point)).collect();
        let owner = warm[0].descriptor.totals.clone();
        let count = HEADER_WORDS + GROUP * point.byte_len() / 8;
        let wide = LayoutRef::new(
            Layout::new((0..count).map(|i| (i.to_string(), 11)).collect()).unwrap(),
        );
        let values = vec![Some(Value::Number(-1.0)); count];
        let mut ptr = None;
        for _ in 0..64 {
            let page: Vec<_> = (0..GROUP).map(|_| heap.reserve_for(&point, true)).collect();
            let address = page[0].words.as_ptr();
            assert_eq!(*ptr.get_or_insert(address), address);
            assert_eq!(owner.spare.borrow().retained(), 0);
            for (i, slot) in page.iter().enumerate() {
                assert_eq!(slot.base(), HEADER_WORDS + i);
                slot.access("x", 11, Some((i as f64).to_bits())).unwrap();
            }
            let alias = page[1].clone();
            drop(page);
            assert_eq!(owner.spare.borrow().retained(), 0);
            assert_eq!(alias.access("x", 11, None).unwrap(), Value::Number(1.0));
            assert_eq!(heap.live(), GROUP + 1);
            drop(alias);
            assert_eq!(owner.spare.borrow().retained(), count + 1);
            assert_eq!((owner.unused.get(), owner.reserved_slack.get()), (0, 0));

            // Every slot count in the next page starts out as nonzero
            // number bits. The page must clear its header before use.
            let body = heap.allocate(&wide, &values).unwrap();
            assert_eq!(body.words.as_ptr(), address);
            assert!(body.words.iter().all(|w| w.get().0 == (-1.0f64).to_bits()));
            assert_eq!(heap.bytes(), GROUP * charge(&point) + charge(&wide));
            drop(body);
            assert_eq!(owner.spare.borrow().retained(), count + 1);
        }
        drop(warm);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(all(not(target_os = "espidf"), feature = "reuse-scalar-block"))]
    #[test]
    fn grouped_aliases_outlive_heap_and_retire_only_their_own_charge() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(Layout::new(vec![("id".into(), 11)]).unwrap());
        let charge = charge(&layout);
        let warm: Vec<_> = (0..WARM_LIVE).map(|_| heap.reserve(&layout)).collect();
        let probe = heap.disposal_probe();
        let mut groups = Vec::new();
        for slot in 0..GROUP {
            let value = heap.reserve_for(&layout, true);
            assert_eq!(value.base(), HEADER_WORDS + slot);
            value.access("id", 11, Some((slot as f64).to_bits())).unwrap();
            let aliases = vec![value.clone(); slot + 1];
            drop(value);
            groups.push(aliases);
        }
        drop((warm, layout, heap));
        while let Some(mut copies) = groups.pop() {
            let remaining = groups.len();
            while let Some(value) = copies.pop() {
                assert_eq!(probe(), (remaining + 1, charge * (remaining + 1)));
                assert_eq!(value.access("id", 11, None).unwrap(), Value::Number(remaining as f64));
                assert_eq!(value.descriptor.extra_aliases(&value.words).get(), copies.len());
                #[cfg(feature = "ownership-audit")]
                assert_eq!(value.shadow_refcount(), (value.init_address() as usize, copies.len() + 1));
            }
            assert_eq!(probe(), (remaining, charge * remaining));
        }
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn partial_pages_cannot_be_revived_by_the_spare_pool() {
        let mut heap = Heap::default();
        let point = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&point)).collect();
        let owner = warm[0].descriptor.totals.clone();
        let partial = heap.reserve_for(&point, true);
        assert_eq!(partial.base(), HEADER_WORDS);
        drop(partial);
        assert_eq!(owner.spare.borrow().retained(), 0);
        assert!(heap.2.as_ref().unwrap().current.upgrade().is_none());
        assert_eq!((owner.unused.get(), owner.reserved_slack.get()), (0, 0));
        let next = heap.reserve_for(&point, true);
        assert_eq!(next.base(), HEADER_WORDS);
        drop((next, warm));
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn grouped_hits_preserve_both_interleaved_layout_descriptors() {
        let mut heap = Heap::default();
        let shape = |name: &str| LayoutRef::new(Layout::new(vec![(name.into(), 11)]).unwrap());
        let (a, b, c) = (shape("a"), shape("b"), shape("c"));
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&a)).collect();
        let first = heap.reserve_for(&a, true);
        let other = [heap.reserve_for(&b, true), heap.reserve_for(&c, true)];
        let next = heap.reserve_for(&a, true);
        assert!(Rc::ptr_eq(&first.words, &next.words));
        assert!(Rc::ptr_eq(heap.0.as_ref().unwrap(), &other[1].descriptor));
        assert!(Rc::ptr_eq(heap.1.as_ref().unwrap(), &other[0].descriptor));
        drop((warm, first, next, other));
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[cfg(feature = "reuse-scalar-block")]
    #[test]
    fn sparse_drops_preserve_grouped_slot_addresses_and_values() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(
            Layout::new(vec![("flag".into(), 12), ("tick".into(), 7), ("x".into(), 11)]).unwrap(),
        );
        let warm: Vec<_> = (0..GROUP).map(|_| heap.reserve(&layout)).collect();
        let mut addresses = std::collections::HashSet::new();
        let mut survivors = Vec::new();
        let mut dense = Vec::new();
        for i in 0..GROUP * 8 {
            let item = heap.reserve_for(&layout, true);
            let base = item.init_address();
            assert!(item.base() > 0 && addresses.insert(base));
            assert_eq!(item.slot("tick", 2 << 8 | 7), Some(base.wrapping_add(8)));
            assert_eq!(item.slot("x", 3 << 8 | 11), Some(base.wrapping_add(16)));
            item.access("flag", 12, Some((i % 2) as u64)).unwrap();
            item.access("tick", 7, Some(u64::MAX - i as u64)).unwrap();
            item.access("x", 11, Some((i as f64).to_bits())).unwrap();
            // Leave one alias in a different slot on each successive page.
            if i % GROUP == (i / GROUP) % GROUP {
                survivors.push((i, base, item.clone()));
            }
            dense.push(item);
        }
        let owner = warm[0].descriptor.totals.clone();
        drop((dense, warm));
        assert!(owner.unused.get() > 0);
        assert_eq!(heap.live(), survivors.len());
        assert_eq!(heap.bytes(), survivors.len() * charge(&layout));

        // Replacing the weak page cursor must leave retained slot identities intact.
        let other = LayoutRef::new(Layout::new(vec![("different".into(), 11)]).unwrap());
        drop(heap.reserve_for(&other, true));
        while let Some((i, base, item)) = survivors.pop() {
            assert_eq!(item.init_address(), base);
            assert_eq!(item.access("flag", 12, None).unwrap(), Value::Bool(i % 2 == 1));
            assert_eq!(
                item.access("tick", 7, None).unwrap(),
                Value::primitive(Primitive::new(7, u64::MAX - i as u64).unwrap())
            );
            assert_eq!(item.access("x", 11, None).unwrap(), Value::Number(i as f64));
            drop(item);
            assert_eq!(heap.live(), survivors.len());
            assert_eq!(heap.bytes(), survivors.len() * charge(&layout));
        }
        assert_eq!(owner.unused.get(), 0);
    }

    #[test]
    fn full_record_window_accounts_for_the_final_field_and_does_not_widen_calls() {
        let count = crate::MAX_RECORD_FIELDS;
        let window = (count + 1) << 16 | 191;
        assert_eq!(crate::struct_inputs(window, 256), Some(191..256));
        assert!(crate::arguments(window, 256).is_none());
        assert!(crate::struct_inputs(window, 255).is_none());
        assert!(crate::struct_inputs((count + 2) << 16, 256).is_none());
        assert!(crate::struct_inputs(1 << 16, 256).is_none());
        let mut heap = Heap::default();
        let layout = LayoutRef::new(Layout::new((0..count)
            .map(|i| (i.to_string(), 11)).collect()).unwrap());
        let mut fields = vec![Some(Value::Number(1.0)); count];
        fields[count - 1] = Some(Value::Number(63.5));
        let record = heap.allocate(&layout, &fields).unwrap();
        assert_eq!(record.access("63", count << 8 | 11, None).unwrap(), Value::Number(63.5));
        assert_eq!(record.slot("63", count << 8 | 11), Some(record.init_address().wrapping_add(504)));
        assert!(record.slot("62", count << 8 | 11).is_none());
        fields[count - 1] = None;
        assert!(heap.allocate(&layout, &fields).is_err());
        assert_eq!((heap.live(), heap.bytes()), (1, 520));
        drop(record);
        assert_eq!((heap.live(), heap.bytes()), (0, 0));
    }

    #[test]
    fn aliases_share_a_single_body_and_release_the_exact_charge() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(
            Layout::new(vec![("a".into(), 1), ("flag".into(), 12), ("n".into(), 7)]).unwrap(),
        );
        let inputs = [
            Some(Value::primitive(Primitive::new(1, 7).unwrap())),
            Some(Value::Bool(true)),
            Some(Value::primitive(Primitive::new(7, u64::MAX).unwrap())),
        ];
        let a = heap.allocate(&layout, &inputs).unwrap();
        let alias = a.clone();
        assert!(a.same(&alias));
        assert_eq!(heap.bytes(), 24);
        assert_eq!(heap.live(), 1);
        alias.access("a", 1, Some(255)).unwrap();
        assert_eq!(
            a.access("a", 1, None).unwrap(),
            Value::primitive(Primitive::new(1, 255).unwrap())
        );
        assert_eq!(a.access("flag", 12, None).unwrap(), Value::Bool(true));
        assert_eq!(a.access("n", 7, None).unwrap(), inputs[2].clone().unwrap());
        assert!(a.slot("n", 11).is_none());
        assert_eq!(a.slot("n", 3 << 8 | 7), a.slot("n", 7));
        assert!(a.slot("n", 2 << 8 | 7).is_none());
        assert!(a.slot("n", 4 << 8 | 7).is_none());
        assert!(a.access("a", 2 << 8 | 1, Some(0)).is_err());
        assert!(a.access("a", 12, Some(0)).is_err());
        let other = LayoutRef::new(Layout::new(vec![("x".into(), 11)]).unwrap());
        assert!(heap.allocate(&other, &inputs[..1]).is_err());
        assert_eq!(heap.live(), 1);
        let b = heap.allocate(&other, &[Some(Value::Number(-0.0))]).unwrap();
        assert_eq!(heap.bytes(), 40);
        drop(a);
        assert_eq!(heap.live(), 2);
        drop(alias);
        assert_eq!(heap.bytes(), 16);
        drop(b);
        assert_eq!(heap.bytes(), 0);
        assert_eq!(heap.live(), 0);
    }
}
