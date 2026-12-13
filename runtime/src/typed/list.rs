// SilicTS UVM38 closed number lists. Project license not selected.
//! A list is accepted only for allocations whose observable operations are
//! all known. It has no outgoing application references and cannot form cycles.
//! The owner keeps counters, never a weak reference per list or per element.
use crate::{typed::panic, Result, Value};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

// Logical ESP32 layout: RC header, borrow flag, Vec and owner pointer.
const HEADER: usize = 8 + 4 + 12 + 4;
const WIDTH: usize = std::mem::size_of::<f64>();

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
    spare: RefCell<super::reuse::Blocks<Vec<Cell<f64>>>>,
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
    data: RefCell<Vec<Cell<f64>>>,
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
            .map(|n| Value::Number(n.get()))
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
    pub(crate) fn pop(&self) -> Value {
        if let Some(last) = self.data.borrow_mut().pop() {
            self.release(1);
            Value::Number(last.get())
        } else {
            Value::Undefined
        }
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
        if index == self.len() {
            return self.push(&[value], registry, other).map(|_| ());
        }
        self.data
            .borrow()
            .get(index)
            .ok_or_else(panic::typed_violation)?
            .set(*n);
        Ok(())
    }
    // A register-to-register push avoids an argument slice, dynamic
    // iteration and a second borrow. Check the logical limit before growing
    // storage, including when the Vec already has room.
    #[inline]
    pub(crate) fn push_number(
        &self,
        number: f64,
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<Value> {
        let mut data = self.data.borrow_mut();
        if data.len() >= crate::values::MAX_ITEMS {
            return Err("ordinary array exceeds 65536 elements".into());
        }
        // Accounting reads the owner's byte counter, never the borrowed Vec.
        registry.check_growth(WIDTH, other)?;
        data.try_reserve(1).map_err(|_| "number list allocation failed")?;
        data.push(Cell::new(number));
        self.owner.bytes.set(self.owner.bytes.get() + WIDTH);
        Ok(Value::Number(data.len() as f64))
    }
    pub(crate) fn push(
        &self,
        items: &[&Value],
        registry: &crate::values::Registry,
        other: usize,
    ) -> Result<Value> {
        let count = self.len() + items.len();
        if count > crate::values::MAX_ITEMS {
            return Err("ordinary array exceeds 65536 elements".into());
        }
        if items.iter().any(|v| !matches!(v, Value::Number(_))) {
            return Err(panic::typed_violation());
        }
        let bytes = WIDTH * items.len();
        registry.check_growth(bytes, other)?;
        let mut data = self.data.borrow_mut();
        data.try_reserve(items.len())
            .map_err(|_| "number list allocation failed")?;
        data.extend(items.iter().map(|v| match v {
            Value::Number(n) => Cell::new(*n),
            _ => unreachable!(),
        }));
        self.owner.bytes.set(self.owner.bytes.get() + bytes);
        Ok(Value::Number(count as f64))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
