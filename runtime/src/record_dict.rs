// SilicTS open-key typed JSON records. Project license not selected.
use crate::{values::Property, Value};

// A Record has ordinary enumerable data properties. It needs neither
// per-field getter/setter slots nor a chain of shapes for unrelated keys.
// Keep the hash buckets in the entries themselves to avoid another vector.
// Entries stay in insertion order when the bucket count changes.
#[derive(Debug)]
struct Entry<K, V> {
    key: K,
    value: V,
    head: u16,
    next: u16,
}

// While validating an unobserved subtree the same bounded index can
// borrow keys from the input and omit value slots entirely.
#[derive(Debug)]
pub(crate) struct Dict<K = Box<str>, V = Value>(Vec<Entry<K, V>>);

impl<K, V> Default for Dict<K, V> {
    fn default() -> Self {
        Self(Vec::new())
    }
}

impl<K: AsRef<str>, V> Dict<K, V> {
    const FIRST_INDEX: usize = 8;

    pub(super) fn len(&self) -> usize {
        self.0.len()
    }

    // The parser accepts at most 256 keys. If an application later grows
    // past the one-based u16 index space, use full descriptors for that write.
    pub(super) fn has_room(&self) -> bool {
        self.len() < u16::MAX as usize
    }

    #[inline]
    fn bucket(key: &str, count: usize) -> usize {
        let hash = key.as_bytes().iter().fold(0x811c9dc5u32, |h, &b| {
            (h ^ u32::from(b)).wrapping_mul(0x01000193)
        });
        let width = 1usize << count.ilog2();
        (hash ^ (hash >> 16)) as usize & (width - 1)
    }

    pub(super) fn find(&self, key: &str) -> Option<usize> {
        if self.len() < Self::FIRST_INDEX {
            return self.0.iter().position(|e| e.key.as_ref() == key);
        }
        let mut slot = self.0[Self::bucket(key, self.len())].head;
        while slot != 0 {
            let i = usize::from(slot) - 1;
            if self.0[i].key.as_ref() == key {
                return Some(i);
            }
            slot = self.0[i].next;
        }
        None
    }

    fn link(&mut self, i: usize) {
        let bucket = Self::bucket(self.0[i].key.as_ref(), self.len());
        self.0[i].next = self.0[bucket].head;
        self.0[bucket].head = (i + 1) as u16;
    }

    // The caller checked uniqueness before decoding the value.
    pub(super) fn append(&mut self, key: K, value: V) {
        debug_assert!(self.has_room());
        self.0.push(Entry { key, value, head: 0, next: 0 });
        let count = self.len();
        if count < Self::FIRST_INDEX {
            return;
        }
        if count.is_power_of_two() {
            for entry in &mut self.0 {
                entry.head = 0;
            }
            for i in 0..count {
                self.link(i);
            }
        } else {
            self.link(count - 1);
        }
    }
}

impl Dict {
    pub(super) fn get(&self, slot: usize) -> Option<(&str, &Value)> {
        self.0.get(slot).map(|entry| (&*entry.key, &entry.value))
    }

    pub(crate) fn value_mut(&mut self, slot: usize) -> Option<&mut Value> {
        self.0.get_mut(slot).map(|entry| &mut entry.value)
    }

    pub(super) fn values_mut(&mut self) -> impl Iterator<Item = &mut Value> {
        self.0.iter_mut().map(|entry| &mut entry.value)
    }

    pub(super) fn descriptors(self) -> Vec<Property> {
        self.0.into_iter().map(|e| Property::data(e.key.into(), e.value)).collect()
    }
}
