// SilicTS closed, scalar-only object bodies. Project license not selected.
//!
//! The single allocation per instance is an Rc header and naturally aligned
//! scalar words. The owner-local descriptor carries the shared layout and
//! quota counter. No pointer to application data is part of a scalar body.
//! Releasing the last reference immediately returns the logical quota.
use crate::aot::FixedField as Field;
use crate::record_layout::{Layout, LayoutRef};
use crate::{aot, primitives::Primitive, Result, Value};
use std::cell::Cell;
use std::rc::Rc;

#[derive(Debug, Default)]
struct Totals {
    bytes: Cell<usize>,
    live: Cell<usize>,
    // Blocks contain scalar bits only and cannot form ownership cycles.
    #[cfg(feature = "reuse-scalar-block")]
    spare: std::cell::RefCell<super::reuse::Blocks<Rc<[Cell<u64>]>>>,
}

#[derive(Debug)]
struct Descriptor {
    layout: LayoutRef,
    totals: Rc<Totals>,
}

// Cache repeated layouts outside Totals to avoid an Rc cycle. The speed
// profile keeps a second descriptor for alternating known classes.
#[derive(Default)]
pub(crate) struct Heap(
    Option<Rc<Descriptor>>,
    #[cfg(feature = "reuse-scalar-block")] Option<Rc<Descriptor>>,
);

#[derive(Clone, Debug)]
pub(crate) struct ObjRef {
    words: Rc<[Cell<u64>]>,
    descriptor: Rc<Descriptor>,
}

pub(crate) fn charge(layout: &Layout) -> usize {
    // Logical quotas are independent of host pointer size. An ESP32-S3 Rc
    // stores two 32-bit counters immediately before the payload.
    8 + layout.byte_len()
}

impl Heap {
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
            let value = value.as_ref().ok_or("uninitialized register")?;
            let bits = aot::scalar_bits(value, field.kind.into())
                .ok_or_else(super::panic::typed_violation)?;
            record.write(field, bits);
        }
        Ok(record)
    }

    // The fixed emitter writes every field before the next service boundary.
    pub(crate) fn reserve(&mut self, layout: &LayoutRef) -> ObjRef {
        if self.0.as_ref().is_none_or(|d| !d.layout.same(layout)) {
            #[cfg(feature = "reuse-scalar-block")]
            std::mem::swap(&mut self.0, &mut self.1);
            if self.0.as_ref().is_none_or(|d| !d.layout.same(layout)) {
                #[cfg(feature = "reuse-scalar-block")]
                let previous = &self.1;
                #[cfg(not(feature = "reuse-scalar-block"))]
                let previous = &self.0;
                let totals = previous.as_ref().map(|d| d.totals.clone()).unwrap_or_default();
                self.0 = Some(Rc::new(Descriptor { layout: layout.clone(), totals }));
            }
        }
        let descriptor = self.0.as_ref().unwrap().clone();
        let totals = &descriptor.totals;
        let count = layout.byte_len() / 8;
        let fresh = || (0..count).map(|_| Cell::new(0)).collect();
        #[cfg(feature = "reuse-scalar-block")]
        let words = totals.spare.borrow_mut().take(count + 1).unwrap_or_else(fresh);
        #[cfg(not(feature = "reuse-scalar-block"))]
        let words = fresh();
        // All observable fields are initialized below, even after a layout
        // change. Padding is never copied to a caller or used for equality.
        totals.bytes.set(totals.bytes.get() + charge(layout));
        totals.live.set(totals.live.get() + 1);
        ObjRef { words, descriptor }
    }
}

impl Drop for ObjRef {
    fn drop(&mut self) {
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
                .set(totals.bytes.get() - charge(&self.descriptor.layout));
        }
    }
}

impl ObjRef {
    pub(crate) fn init_address(&self) -> *mut u8 {
        self.words.as_ptr().cast_mut().cast::<u8>()
    }

    pub(crate) fn same(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.words, &other.words)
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
        self.words[offset / 8]
            .as_ptr()
            .cast::<u8>()
            .wrapping_add(offset % 8)
    }
    // AOT can keep this pointer only for an effect-free region with a live,
    // invariant receiver. A field cannot change its offset, width or kind.
    pub(crate) fn slot(&self, key: &str, descriptor: usize) -> Option<*mut u8> {
        self.find(key, descriptor).map(|field| self.address(field))
    }
    fn write(&self, field: &Field, bits: u64) {
        let ptr = self.address(field);
        // SAFETY: Layout computes alignment and bounds, and fields never
        // cross a word. The owner-local Cell permits interior mutation.
        unsafe {
            match field.kind {
                1 | 2 | 12 => ptr.write(bits as u8),
                3 | 4 => ptr.cast::<u16>().write(bits as u16),
                5 | 6 | 9 => ptr.cast::<u32>().write(bits as u32),
                _ => ptr.cast::<u64>().write(bits),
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
                _ => ptr.cast::<u64>().read(),
            }
        };
        Ok(match kind {
            11 => Value::Number(f64::from_bits(bits)),
            12 => Value::Bool(bits != 0),
            _ => Value::Primitive(Primitive { kind, bits }),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn aliases_share_a_single_body_and_release_the_exact_charge() {
        let mut heap = Heap::default();
        let layout = LayoutRef::new(
            Layout::new(vec![("a".into(), 1), ("flag".into(), 12), ("n".into(), 7)]).unwrap(),
        );
        let inputs = [
            Some(Value::Primitive(Primitive::new(1, 7).unwrap())),
            Some(Value::Bool(true)),
            Some(Value::Primitive(Primitive::new(7, u64::MAX).unwrap())),
        ];
        let a = heap.allocate(&layout, &inputs).unwrap();
        let alias = a.clone();
        assert!(a.same(&alias));
        assert_eq!(heap.bytes(), 24);
        assert_eq!(heap.live(), 1);
        alias.access("a", 1, Some(255)).unwrap();
        assert_eq!(
            a.access("a", 1, None).unwrap(),
            Value::Primitive(Primitive::new(1, 255).unwrap())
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
