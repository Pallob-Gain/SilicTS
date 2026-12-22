// SilicTS bounded Map, Set, and built-in iteration. No project license selected.
use super::{buffers, values, Result, Str, Value};
use std::cell::RefCell;
use std::collections::BTreeSet;
use std::rc::Rc;

mod entries;
mod growth;
use entries::Entries;

const MAX_ENTRIES: usize = 65536;
const MAX_PROTOTYPES: usize = 64;
const SEEN_ENTRY_BYTES: usize = std::mem::size_of::<String>() + 6 * std::mem::size_of::<usize>();

#[derive(Debug)]
struct Entry {
    sequence: u64,
    key: Value,
    value: Value,
}

#[cfg(test)]
pub(super) const ROW_CHARGE: usize = std::mem::size_of::<Entry>();

// Probe directly into dense, insertion-ordered storage. Slot 0 means "try
// the first entry, then miss", so even the 65,536th index fits in a u16.
// Dense keys serve as their own index. Other tables start indexing at
// eight entries when the budget allows.
const INDEX_AT: usize = 8;
const _: () = assert!(MAX_ENTRIES - 1 <= u16::MAX as usize);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum KeyOrder {
    #[default]
    Dense,  // Exact numeric keys 0, 1, ... in insertion order.
    Sorted, // A deletion punched a hole. Preserve order without allocating.
    Other,
}

#[derive(Debug, Default)]
pub(super) struct Table {
    entries: Entries,
    next_sequence: u64,
    // The index always has an exact power-of-two length. Use its spare
    // capacity word for the row representation and the two column tags.
    slots: Box<[u16]>,
    // Total payload cannot exceed the combined 4 MiB storage quota. Keep
    // the two conservative classifications inside the existing allocation.
    payload: u32,
    order: KeyOrder,
    mixed_values: bool,
    // Physical rows beyond the quota-visible capacity. Even the largest
    // table can have at most 65,535 spares. Fits in existing padding.
    spare: u16,
}

const _: () = {
    #[allow(dead_code)]
    struct PreviousTable { entries: Vec<Entry>, sequence: u64, slots: Vec<u16>, payload: usize }
    assert!(std::mem::size_of::<Table>() == std::mem::size_of::<PreviousTable>());
    assert!(super::MAX_STRING_STORAGE_BYTES < u32::MAX as usize);
};

#[inline]
fn index_key(key: &Value, position: usize) -> bool {
    key_index(key) == Some(position)
}

// A Set uses the undefined tag; numeric payloads keep every bit, even -0
// and NaN. Reject anything that would truncate or normalize on insertion.
#[inline]
fn compact_payload(value: &Value) -> Option<(u8, u32)> {
    match value {
        Value::Undefined => Some((0, 0)),
        Value::Primitive(tag @ (1..=6 | 9), word) if word.0 <= u32::MAX as u64 =>
            Some((*tag, word.0 as u32)),
        _ => None,
    }
}

// Eligibility, preflight and lookup must agree even for mixed numeric tags.
// Never truncate a negative, fractional or oversized key into a valid index.
#[inline]
fn key_index(key: &Value) -> Option<usize> {
    match key {
        Value::Number(n) => dense_index(n.to_bits()),
        Value::Primitive(kind, bits) => match kind {
            9 => {
                let n = f32::from_bits(bits.0 as u32);
                let i = n as u32;
                (i < MAX_ENTRIES as u32 && i as f32 == n).then_some(i as usize)
            }
            10 => dense_index(bits.0),
            _ => bits.unpack(*kind).integer_index().filter(|i| *i < MAX_ENTRIES),
        },
        _ => None,
    }
}

// A dense index is 0..=65535, so all significand bits are in the upper
// word. Check the exact key without invoking a software floating conversion.
#[inline]
fn dense_index(bits: u64) -> Option<usize> {
    if bits as u32 != 0 { return None; }
    let high = (bits >> 32) as u32;
    if high & 0x7fff_ffff == 0 { return Some(0); }
    // Keeping the sign bit rejects negatives too. Compare the returned
    // index with its exact significand to reject fractional keys.
    let exponent = (high >> 20).wrapping_sub(1023);
    if exponent > 15 { return None; }
    let significand = (high & 0xfffff) | (1 << 20);
    let shift = 20 - exponent;
    let index = significand >> shift;
    (index << shift == significand).then_some(index as usize)
}

// SameValueZero spans numeric representations. A rounded float is only a
// routing hint for wide integers. Every hit still checks exact equality.
const MAGNITUDE: u64 = 0x7fff_ffff_ffff_ffff;

/// Equal keys of different kinds need one hash. An integer that fits i32 or
/// u32 hashes as its own 32-bit word, in every kind. The word kinds, which
/// typed programs use for almost all numeric keys, then need no conversion.
fn number_hash(bits: u64) -> u32 {
    let magnitude = bits & MAGNITUDE;
    if magnitude == 0 || magnitude > f64::INFINITY.to_bits() {
        return 0;
    }
    word_value(bits).unwrap_or_else(|| fold(bits))
}

#[inline]
fn fold(bits: u64) -> u32 { bits as u32 ^ (bits >> 32) as u32 }

/// The word of an integral binary64 value from -2^31 up to 2^32 - 1. Uses the
/// two halves only: the target has no 64-bit shift.
#[inline]
fn word_value(bits: u64) -> Option<u32> {
    let (high, low) = ((bits >> 32) as u32, bits as u32);
    let exponent = ((high >> 20) & 0x7ff).wrapping_sub(1023);
    if exponent > 31 { return None; }
    let significand = (high & 0xf_ffff) | (1 << 20);
    let magnitude = if exponent <= 20 {
        let shift = 20 - exponent;
        let whole = significand >> shift;
        if low != 0 || whole << shift != significand { return None; }
        whole
    } else {
        let shift = exponent - 20;
        if low << shift != 0 { return None; }
        significand << shift | low >> (32 - shift)
    };
    if high >> 31 == 0 { return Some(magnitude); }
    (magnitude <= 1 << 31).then(|| magnitude.wrapping_neg())
}

#[inline]
fn bucket(word: u32, mask: usize) -> usize {
    // Mix aligned pointers, strided integers and the high mantissa bits of
    // fractions into the low bits. One round keeps the regular structure of
    // integer keys such as y * width + x, which then fill one long run.
    let once = (word ^ (word >> 15)).wrapping_mul(0x85eb_ca6b);
    let twice = (once ^ (once >> 13)).wrapping_mul(0x85eb_ca6b);
    ((twice ^ (twice >> 16)) as usize) & mask
}

// Route integer keys without software floating-point conversion. If an
// integer is exactly representable as f64 its hash MUST match number_hash.
// The low 11 normalized bits can only be nonzero on nonrepresentable wide
// integers. Mix those too, so adjacent u64 keys do not form one probe chain.
#[inline]
fn integer_hash(kind: u8, bits: u64) -> u32 {
    let (sign, magnitude) = match kind {
        1 | 3 | 5 | 6 => return bits as u32,
        2 => return bits as i8 as i32 as u32,
        4 => return bits as i16 as i32 as u32,
        7 => (0, bits),
        _ => {
            let n = bits as i64;
            ((n as u64) & !MAGNITUDE, n.unsigned_abs())
        }
    };
    if magnitude >> 32 == 0 && (sign == 0 || magnitude <= 1 << 31) { return bits as u32; }
    let zeros = magnitude.leading_zeros();
    let normalized = magnitude << zeros;
    let exponent = (1023 + 63 - zeros) as u64;
    let word = sign | (exponent << 52) | ((normalized << 1) >> 12);
    fold(word) ^ ((normalized as u32 & 0x7ff) << 11)
}

fn slot(key: &Value, mask: usize) -> usize {
    let word = match key {
        Value::String(s) => s.fingerprint(),
        Value::Number(value) => number_hash(value.to_bits()),
        Value::Primitive(k @ 1..=8, bits) => integer_hash(*k, bits.0),
        Value::Primitive(k, bits) => number_hash(bits.unpack(*k).float().to_bits()),
        Value::Object(o) => Rc::as_ptr(o) as usize as u32,
        Value::Array(a) => Rc::as_ptr(a) as usize as u32,
        Value::Buffer(data) => data.as_ptr() as usize as u32,
        Value::Date(d) => Rc::as_ptr(d) as usize as u32,
        Value::Promise(p) => Rc::as_ptr(p) as usize as u32,
        Value::Error(e) => Rc::as_ptr(e) as usize as u32,
        Value::Iterator(i) => Rc::as_ptr(i) as usize as u32,
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        Value::Heap(o) => o.init_address() as usize as u32,
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::List(list) => Rc::as_ptr(list) as usize as u32,
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        Value::PrimitiveList(list) => list.identity() as u32,
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        Value::RegExp(r) => Rc::as_ptr(r) as usize as u32,
        #[cfg(any(not(target_os = "espidf"), feature = "generators"))]
        Value::Generator(g) => Rc::as_ptr(g) as usize as u32,
        Value::Map(t) | Value::Set(t) => Rc::as_ptr(t) as usize as u32,
        Value::ByteView(v) => Rc::as_ptr(v) as usize as u32,
        Value::ArrayBuffer(b) => Rc::as_ptr(b) as usize as u32,
        Value::Callable(c) => Rc::as_ptr(c) as usize as u32,
        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
        Value::BigInt(value) => value.hash_word(),
        // Rare key kinds share a probe chain. Never hash mutable contents.
        _ => 0,
    };
    bucket(word, mask)
}
// Only the first four slots need special handling. General bit counting
// for next_power_of_two costs dozens of instructions on Xtensa.
#[inline]
fn entry_capacity(len: usize) -> usize {
    match len {
        0 | 1 => 1,
        2 => 2,
        3 | 4 => 4,
        _ => (len + 7) & !7,
    }
}

// entry_capacity(old + 1) for a full table, which may hold a single exact
// row beyond the usual schedule after a quota or allocation retry.
#[inline]
fn next_capacity(old: usize) -> usize {
    match old {
        0 | 1 => old + 1,
        2 | 3 => 4,
        _ => (old + 8) & !7,
    }
}

impl Table {
    #[inline]
    fn charged_capacity(&self) -> usize {
        self.entries.capacity() - usize::from(self.spare)
    }

    #[inline]
    fn set_charge(&mut self, charged: usize) {
        // Physical allocation may have retried with the exact minimum.
        self.spare = self.entries.capacity().saturating_sub(charged) as u16;
    }

    #[inline]
    pub(super) fn fresh(&self) -> bool { self.next_sequence == 0 }
    // Only the general representation can store an owning edge. This
    // classification is local to one collection, since aliases can widen it.
    pub(super) fn scalar_storage(&self) -> bool {
        !matches!(self.entries, Entries::General(_))
    }

    pub(super) fn visit_values<E>(
        &self,
        visitor: &mut impl FnMut(&Value) -> std::result::Result<(), E>,
    ) -> std::result::Result<(), E> {
        // Inline words have no outgoing GC edges.
        if let Entries::General(rows) = &self.entries {
            for entry in rows {
                visitor(&entry.key)?;
                visitor(&entry.value)?;
            }
        }
        Ok(())
    }
    #[cfg(test)]
    pub(super) fn rows(&self) -> impl std::iter::Iterator<Item = (Value, Value)> + '_ {
        (0..self.entries.len()).map(|i| (self.entries.read(i, true), self.entries.read(i, false)))
    }
    pub fn storage_bytes(&self) -> usize {
        // Charge full logical rows even when the physical rows are smaller.
        // Widening in place must never introduce a new logical quota failure.
        std::mem::size_of::<Self>()
            + self.charged_capacity() * std::mem::size_of::<Entry>()
            + self.slots.len() * std::mem::size_of::<u16>()
            + self.payload as usize
    }
    pub fn clear_storage(&mut self) {
        self.entries = Entries::default();
        self.spare = 0;
        self.slots = Box::default();
        self.payload = 0;
        self.order = KeyOrder::Dense;
        self.mixed_values = false;
    }
    fn find(&self, key: &Value) -> Option<usize> {
        match key {
            Value::Number(number) => return self.find_number(*number),
            Value::Primitive(kind @ (5 | 6), bits) => return self.find_word(*kind, bits.0 as u32),
            Value::String(text) => return self.find_text(text),
            _ => {}
        }
        if self.order != KeyOrder::Other {
            return self.find_index(key_index(key)?);
        }
        self.probe(|mask| slot(key, mask), |index| self.entries.matches(index, key))
    }
    #[inline]
    fn find_index(&self, index: usize) -> Option<usize> {
        if self.order == KeyOrder::Dense {
            return (index < self.entries.len()).then_some(index);
        }
        // Only deletion can leave an ordered hole, so every remaining key
        // is still an exact index even when its storage kind differs.
        self.entries.find_sorted(index)
    }
    /// An i32 or u32 key. An ordered table holds exact indices, so a negative
    /// or oversized word is past its end like any other missing index.
    #[inline]
    fn find_word(&self, kind: u8, bits: u32) -> Option<usize> {
        if self.order != KeyOrder::Other { return self.find_index(bits as usize); }
        let home = |mask| bucket(bits, mask);
        match &self.entries {
            Entries::Compact { rows, keys, .. } if *keys == kind => self.probe(home, |i| rows[i].key == bits),
            // Another numeric kind can still hold an equal key.
            entries => {
                let key = Value::Primitive(kind, super::primitives::Bits(bits.into()));
                self.probe(home, |i| match entries {
                    Entries::General(rows) => match &rows[i].key {
                        Value::Primitive(k, word) if *k == kind => word.0 == u64::from(bits),
                        stored => same_value_zero(stored, &key),
                    },
                    _ => entries.matches(i, &key),
                })
            }
        }
    }
    /// Text only ever equals text, which no numeric layout or order can hold.
    #[inline]
    fn find_text(&self, key: &Str) -> Option<usize> {
        let Entries::General(rows) = &self.entries else { return None };
        if self.order != KeyOrder::Other { return None; }
        self.probe(|mask| bucket(key.fingerprint(), mask),
            |i| matches!(&rows[i].key, Value::String(stored) if stored == key))
    }
    fn find_number(&self, key: f64) -> Option<usize> {
        let bits = key.to_bits();
        if self.order != KeyOrder::Other {
            let index = dense_index(bits)?;
            return self.find_index(index);
        }
        let Entries::General(rows) = &self.entries else {
            return self.probe(|mask| bucket(number_hash(bits), mask),
                |index| self.entries.matches(index, &Value::Number(key)));
        };
        self.probe(
            |mask| bucket(number_hash(bits), mask),
            |index| match &rows[index].key {
                Value::Number(n) => same_number(n.to_bits(), bits),
                // A primitive key may compare equal across representations.
                // In particular a rounded 64-bit integer hash is not proof.
                stored @ Value::Primitive(..) => same_value_zero(stored, &Value::Number(key)),
                _ => false,
            },
        )
    }
    #[inline]
    fn probe(
        &self, home: impl FnOnce(usize) -> usize, matches: impl Fn(usize) -> bool,
    ) -> Option<usize> {
        if self.slots.is_empty() || self.entries.len() == 0 {
            return (0..self.entries.len()).find(|i| matches(*i));
        }
        let mask = self.slots.len() - 1;
        let mut at = home(mask);
        loop {
            let index = self.slots[at] as usize;
            if matches(index) {
                return Some(index);
            }
            if index == 0 {
                return None;
            }
            at = (at + 1) & mask;
        }
    }
    fn index_entry(&mut self, index: usize) {
        let mask = self.slots.len() - 1;
        let mut at = self.entries.slot(index, mask);
        while self.slots[at] != 0 {
            at = (at + 1) & mask;
        }
        self.slots[at] = index as u16;
    }
    fn reindex(&mut self) {
        self.slots.fill(0);
        for index in 1..self.entries.len() {
            self.index_entry(index);
        }
    }
    fn remove(&mut self, index: usize) {
        if self.entries.len() <= INDEX_AT / 2 {
            self.slots = Box::default();
        } else if !self.slots.is_empty() {
            // Index zero is implicit. When deleting the first entry its
            // successor becomes implicit, so unlink position one instead.
            let erased = index.max(1);
            let mask = self.slots.len() - 1;
            let mut hole = self.entries.slot(erased, mask);
            while self.slots[hole] as usize != erased {
                hole = (hole + 1) & mask;
            }
            // Close the gap by moving just the keys whose probe paths
            // crossed it. Modular distances handle wraparound clusters.
            let mut next = (hole + 1) & mask;
            while self.slots[next] != 0 {
                let home = self.entries.slot(self.slots[next] as usize, mask);
                if (hole.wrapping_sub(home) & mask) < (next.wrapping_sub(home) & mask) {
                    self.slots[hole] = self.slots[next];
                    hole = next;
                }
                next = (next + 1) & mask;
            }
            self.slots[hole] = 0;
            if erased + 1 < self.entries.len() {
                for position in &mut self.slots {
                    *position -= u16::from(*position as usize > erased);
                }
            }
        }
        self.payload -= self.entries.remove(index) as u32;
        if self.entries.len() == 0 {
            self.order = KeyOrder::Dense;
            self.mixed_values = false;
        } else if self.order == KeyOrder::Dense && index != self.entries.len() {
            self.order = KeyOrder::Sorted;
        }
    }
    #[inline]
    fn dense_row(&self, key: &Value, value: &Value) -> Option<(entries::Words, usize, usize)> {
        let Entries::Compact { rows, keys, values } = &self.entries else { return None };
        let Value::Primitive(kind @ (5 | 6), bits) = key else { return None };
        let len = rows.len();
        if self.order != KeyOrder::Dense || !self.slots.is_empty() || self.next_sequence == u64::MAX
            || keys != kind || bits.0 != len as u64 || len >= MAX_ENTRIES
        {
            return None;
        }
        let (tag, value) = compact_payload(value)?;
        if *values != tag { return None; }
        let old = rows.capacity() - usize::from(self.spare);
        let capacity = if len < old { old } else { entry_capacity(len + 1) };
        Some((entries::Words { sequence: self.next_sequence, key: len as u32, value }, old, capacity))
    }

    // The repeated insertion of a counted run: the next dense key, already
    // reserved, or an existing one. Everything else takes `insert_i32`.
    #[inline(always)]
    pub(super) fn append_i32(
        &mut self, registry: &values::Registry, used: usize, key: u32, item: u32, is_set: bool,
    ) -> Option<usize> {
        if self.order != KeyOrder::Dense { return None; }
        // Only an insertion that leaves dense order builds an index.
        debug_assert!(self.slots.is_empty());
        let index = key as usize;
        match &mut self.entries {
            Entries::Compact { rows, keys: 6, values } if *values == if is_set { 0 } else { 6 } => {
                if let Some(row) = rows.get_mut(index) {
                    if !registry.charge_reserved_row(used, 0) { return None; }
                    if !is_set { row.value = item; }
                    return Some(0);
                }
                let sequence = self.next_sequence;
                if index != rows.len() || index == rows.capacity() || (sequence >> 32) as u32 == u32::MAX {
                    return None;
                }
                let growth = Self::charge_row(registry, used, index, rows.capacity(), &mut self.spare)?;
                rows.push(entries::Words { sequence, key, value: item });
                self.next_sequence = sequence + 1;
                self.mixed_values = true;
                Some(growth)
            }
            // The inline prefix holds at most 64 sequences. A tail deletion
            // leaves the next one ahead of the length for good.
            Entries::SmallSet(set) if is_set && set.keys == 6 => {
                let len = usize::from(set.len);
                if index < len { return registry.charge_reserved_row(used, 0).then_some(0); }
                let physical = usize::from(set.capacity);
                if index != len || len == physical || self.next_sequence as u32 != key { return None; }
                let growth = Self::charge_row(registry, used, len, physical, &mut self.spare)?;
                set.len = key as u8 + 1;
                self.next_sequence = u64::from(key + 1);
                Some(growth)
            }
            _ => None,
        }
    }

    // The logical charge keeps its own schedule inside a reservation.
    #[inline(always)]
    fn charge_row(
        registry: &values::Registry, used: usize, len: usize, physical: usize, spare: &mut u16,
    ) -> Option<usize> {
        let old = physical - usize::from(*spare);
        if len < old { return registry.charge_reserved_row(used, 0).then_some(0); }
        let charged = next_capacity(old);
        let growth = (charged - old) * std::mem::size_of::<Entry>();
        if !registry.charge_reserved_row(used, growth) { return None; }
        *spare = (physical - charged) as u16;
        Some(growth)
    }

    // Any other insertion of machine i32 words without building a Value.
    // Charge first, then reserve, then publish. None leaves every row and
    // sequence unchanged: the checked insertion repeats the preflight with
    // the exact minimum and reports the original error.
    #[inline]
    pub(super) fn insert_i32(
        &mut self, registry: &values::Registry, used: usize, key: u32, item: u32, is_set: bool,
        hint: usize,
    ) -> Option<usize> {
        if self.order != KeyOrder::Dense || !self.slots.is_empty() {
            return self.insert_probed_i32(registry, used, key, item, is_set);
        }
        let index = key as usize;
        let growth = match &mut self.entries {
            Entries::Compact { rows, keys: 6, values } if *values == if is_set { 0 } else { 6 } => {
                let len = rows.len();
                if index < len {
                    if !registry.charge_reserved_row(used, 0) { return None; }
                    if !is_set { rows[index].value = item; }
                    return Some(0);
                }
                // Any other key ends the implicit index. A longer table
                // needs its hash index at the same insertion.
                if index != len && len + 1 >= INDEX_AT { return None; }
                let row = entries::Words { sequence: self.next_sequence, key, value: item };
                let growth = Self::append_words(registry, used, rows, row, &mut self.spare)?;
                if index != len { self.order = KeyOrder::Other; }
                growth
            }
            Entries::SmallSet(set) if is_set && set.keys == 6 => {
                let len = usize::from(set.len);
                if index < len { return registry.charge_reserved_row(used, 0).then_some(0); }
                let physical = usize::from(set.capacity);
                if index != len || len == physical || self.next_sequence != len as u64 { return None; }
                let growth = Self::charge_row(registry, used, len, physical, &mut self.spare)?;
                set.len += 1;
                growth
            }
            Entries::General(_) if self.next_sequence == 0 => {
                let growth = std::mem::size_of::<Entry>();
                if !registry.charge_reserved_row(used, growth) { return None; }
                self.start(6, if is_set { 0 } else { 6 }, key, item, hint).ok()?;
                return Some(growth);
            }
            _ => return None,
        };
        self.mixed_values = true;
        self.next_sequence += 1;
        Some(growth)
    }

    // The same insertion for keys that need a scan or the hash index. A
    // missing index, a deletion hole and every other key kind stay with
    // the checked path.
    #[inline(never)]
    fn insert_probed_i32(
        &mut self, registry: &values::Registry, used: usize, key: u32, item: u32, is_set: bool,
    ) -> Option<usize> {
        if self.order != KeyOrder::Other { return None; }
        let Entries::Compact { rows, keys: 6, values } = &mut self.entries else { return None };
        if *values != if is_set { 0 } else { 6 } { return None; }
        let len = rows.len();
        let mut free = None;
        let found = if self.slots.is_empty() {
            rows.iter().position(|row| row.key == key)
        } else {
            let mask = self.slots.len() - 1;
            let mut at = bucket(key, mask);
            loop {
                let index = usize::from(self.slots[at]);
                // An emptied table may keep its index until the next append.
                if rows.get(index)?.key == key { break Some(index); }
                if index == 0 { free = Some(at); break None; }
                at = (at + 1) & mask;
            }
        };
        if let Some(index) = found {
            if !registry.charge_reserved_row(used, 0) { return None; }
            if !is_set { rows[index].value = item; }
            return Some(0);
        }
        // The checked path builds the index on its usual schedule, at a
        // load of 2/3 rounded up to the next power of two.
        let next = len + 1;
        if next >= INDEX_AT && next + next / 2 > self.slots.len() { return None; }
        let row = entries::Words { sequence: self.next_sequence, key, value: item };
        let growth = Self::append_words(registry, used, rows, row, &mut self.spare)?;
        if let Some(at) = free { self.slots[at] = len as u16; }
        self.mixed_values = true;
        self.next_sequence += 1;
        Some(growth)
    }

    // The logical charge keeps its own schedule. Physical growth may retry
    // with the exact minimum, which then becomes the quota-visible capacity.
    #[inline(always)]
    fn append_words(
        registry: &values::Registry, used: usize, rows: &mut Vec<entries::Words>, row: entries::Words,
        spare: &mut u16,
    ) -> Option<usize> {
        let len = rows.len();
        if row.sequence == u64::MAX || len >= MAX_ENTRIES { return None; }
        let old = rows.capacity() - usize::from(*spare);
        let charged = if len < old { old } else { next_capacity(old) };
        let growth = (charged - old) * std::mem::size_of::<Entry>();
        if !registry.charge_reserved_row(used, growth) { return None; }
        if len == rows.capacity() { growth::reserve(rows, charged, len + 1, 0).ok()?; }
        *spare = rows.capacity().saturating_sub(charged) as u16;
        rows.push(row);
        Some(growth)
    }

    // Publish the first row of a fresh table after its logical charge was
    // accepted. A run from zero is its own index and needs no Set rows.
    #[inline]
    fn start(&mut self, keys: u8, values: u8, key: u32, payload: u32, hint: usize) -> Result<()> {
        debug_assert!(self.fresh());
        // Without a count hint, the entire inline prefix is already
        // available. Keep explicit reservations for larger known loops.
        let inline = if hint == 0 { entries::SmallSet::LIMIT } else { hint };
        let (entries, capacity) = if key == 0 && values == 0 && inline <= entries::SmallSet::LIMIT {
            let capacity = entry_capacity(inline);
            (Entries::SmallSet(entries::SmallSet {
                removed: [0; 2], len: 1, keys, capacity: capacity as u8,
            }), capacity)
        } else {
            let mut rows = Vec::new();
            growth::reserve(&mut rows, 1, 1, hint)?;
            rows.push(entries::Words { sequence: 0, key, value: payload });
            let capacity = rows.capacity();
            (Entries::Compact { rows, keys, values }, capacity)
        };
        // Nothing was ever inserted, so the old storage owns no memory.
        // Forget it instead of linking a destructor into the first insertion.
        let empty = std::mem::replace(&mut self.entries, entries);
        debug_assert_eq!(empty.capacity(), 0);
        std::mem::forget(empty);
        self.spare = (capacity - 1) as u16;
        self.mixed_values = true;
        self.next_sequence = 1;
        if key != 0 { self.order = KeyOrder::Other; }
        Ok(())
    }

    // A private, non-observable counted run has made its first checked
    // insertion. Require the full physical reservation and a quiet budget
    // before changing anything else. Do not allocate or widen in this path.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collections")))]
    pub(super) fn fill_private_i32(
        &mut self, registry: &values::Registry, used: usize, count: usize, stride: u32, is_set: bool,
    ) -> Option<usize> {
        if !(2..=256).contains(&count) || count > MAX_ENTRIES || self.next_sequence != 1
            || self.order != KeyOrder::Dense || !self.slots.is_empty()
            || self.charged_capacity() != 1
        { return None; }
        let capacity = self.entries.capacity();
        let charged = entry_capacity(count);
        if charged > capacity { return None; }
        let growth = (charged - 1) * std::mem::size_of::<Entry>();
        // Preserve the logical steps 1 -> 2 -> 4 -> 8 -> 16 -> 24 ...
        let steps = match charged { 2 => 1, 4 => 2, n => 2 + (n / 8) as u16 };
        let charge = || registry.charge_reserved_rows(used, growth, steps).then_some(());
        match &mut self.entries {
            Entries::Compact { rows, keys: 6, values }
                if rows.len() == 1 && rows[0].key == 0 && *values == if is_set { 0 } else { 6 } =>
            {
                charge()?;
                let mut value = rows[0].value;
                // Give Vec the exact range length so it can check the
                // existing reservation once instead of on every push.
                rows.extend((1..count as u32).map(|key| {
                    value = value.wrapping_add(stride);
                    entries::Words { sequence: u64::from(key), key, value }
                }));
            }
            Entries::SmallSet(set) if is_set && set.keys == 6 && set.len == 1 => {
                charge()?;
                set.len = count as u8;
            }
            _ => return None,
        }
        self.spare = (capacity - charged) as u16;
        self.next_sequence = count as u64;
        Some(growth)
    }

    // At most one capacity step for a dense insertion. No key payload or
    // hash slots are needed. The registry still charges actual growth.
    pub(super) fn dense_growth(&self, key: &Value, value: &Value) -> Option<usize> {
        if self.order != KeyOrder::Dense { return None; }
        let len = self.entries.len();
        let index = key_index(key)?;
        if index > len { return None; }
        let extra = if index == len && len == self.charged_capacity() {
            entry_capacity(len + 1) - len
        } else { 0 };
        Some(extra * std::mem::size_of::<Entry>() + value.string_bytes())
    }

    fn position(&self, state: &Iterator) -> usize {
        // While no entry has been removed, sequence and position coincide.
        // A delete or clear leaves next_sequence ahead of len permanently.
        if state.index == 0 || self.next_sequence == self.entries.len() as u64 {
            return state.index;
        }
        self.entries.position(state.index, state.next_sequence)
    }
}

#[derive(Debug, Default)]
struct Enumeration {
    keys: Option<Vec<String>>,
    visited: BTreeSet<String>,
    depth: usize,
}

#[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
#[derive(Debug, Clone, Copy)]
#[repr(u8)]
enum IteratorKind {
    Array,
    Map,
    Set,
    String,
    Enumeration,
}

#[derive(Debug)]
pub(super) struct Iterator {
    source: Option<Value>,
    mode: u8,
    #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
    kind: IteratorKind,
    index: usize,
    next_sequence: u64,
    enumeration: Option<Enumeration>,
}
// Enforce the no-growth contract on every target, including 32-bit MCU builds.
const _: () = {
    #[allow(dead_code)]
    struct PreviousIterator {
        source: Option<Value>,
        mode: u8,
        index: usize,
        next_sequence: u64,
        enumeration: Option<Enumeration>,
    }
    assert!(std::mem::size_of::<Iterator>() == std::mem::size_of::<PreviousIterator>());
};
impl Iterator {
    // The source is released at exhaustion. Its tiny kind tag survives without
    // retaining that source or enlarging the iterator's existing padded layout.
    #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
    pub(super) fn to_string_tag(&self) -> &'static str {
        match self.kind {
            IteratorKind::Array => "[object Array Iterator]",
            IteratorKind::Map => "[object Map Iterator]",
            IteratorKind::Set => "[object Set Iterator]",
            IteratorKind::String => "[object String Iterator]",
            IteratorKind::Enumeration => "[object Iterator]",
        }
    }
    pub(super) fn source_value(&self) -> Option<&Value> {
        self.source.as_ref()
    }
    pub fn storage_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.source.as_ref().map_or(0, Value::string_bytes)
            + self.enumeration.as_ref().map_or(0, |state| {
                state.keys.as_ref().map_or(0, |keys| {
                    keys.capacity() * std::mem::size_of::<String>()
                        + keys.iter().map(String::len).sum::<usize>()
                }) + state.visited.len() * SEEN_ENTRY_BYTES
                    + state.visited.iter().map(String::len).sum::<usize>()
            })
    }
    pub fn finish(&mut self) {
        self.source = None;
        self.enumeration = None;
    }
}

pub(super) fn valid_operation(operation: usize, count: usize) -> bool {
    match operation {
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-create")))]
        160 | 167 => count == 0,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-lookup")))]
        161 | 163 | 169 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-insert")))]
        162 => count == 3,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-insert")))]
        168 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-delete")))]
        164 | 170 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-clear")))]
        165 | 171 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-size")))]
        166 | 172 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-iterator-create")))]
        173 => count == 2,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-iterator-result")))]
        174 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-checks")))]
        175..=179 => count == 1,
        #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-cursors")))]
        214..=217 => count == 1,
        _ => false,
    }
}

// Binary64 equality is bit equality except for signed zero and NaNs.
// Avoid software floating point compares on the ESP32-S3 probe path.
#[inline]
fn same_number(a: u64, b: u64) -> bool {
    a == b || ((a | b) & MAGNITUDE) == 0
        || ((a & MAGNITUDE) > f64::INFINITY.to_bits() && (b & MAGNITUDE) > f64::INFINITY.to_bits())
}

fn same_value_zero(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => same_number(a.to_bits(), b.to_bits()),
        (Value::Primitive(ka, a), Value::Primitive(kb, b)) if ka == kb => match *ka {
            9 => {
                let (x, y) = (a.0 as u32, b.0 as u32);
                x == y || (x | y) & 0x7fff_ffff == 0
                    || (x & 0x7fff_ffff > f32::INFINITY.to_bits() && y & 0x7fff_ffff > f32::INFINITY.to_bits())
            }
            10 => same_number(a.0, b.0),
            _ => a.0 == b.0,
        },
        (Value::Primitive(10, p), Value::Number(n)) | (Value::Number(n), Value::Primitive(10, p)) => {
            same_number(p.0, n.to_bits())
        }
        (Value::String(left), Value::String(right)) => left == right,
        (Value::Primitive(..), _) | (_, Value::Primitive(..)) => left == right
            || (super::primitives::is_nan(left) && super::primitives::is_nan(right)),
        _ => left == right,
    }
}
fn canonical_key(value: &Value) -> Value {
    match value {
        Value::Number(n) => Value::Number(if n.to_bits() == (-0.0f64).to_bits() { 0.0 } else { *n }),
        Value::Primitive(k, bits) => {
            let p = bits.unpack(*k);
            let mut key = p;
            if (p.kind == 9 && p.bits == (-0.0f32).to_bits() as u64)
                || (p.kind == 10 && p.bits == (-0.0f64).to_bits())
            {
                key.bits = 0;
            }
            Value::primitive(key)
        }
        value => value.clone(),
    }
}
fn map(value: &Value) -> Result<&Rc<RefCell<Table>>> {
    if let Value::Map(table) = value {
        Ok(table)
    } else {
        Err("Map operation requires a Map receiver".into())
    }
}
fn set(value: &Value) -> Result<&Rc<RefCell<Table>>> {
    if let Value::Set(table) = value {
        Ok(table)
    } else {
        Err("Set operation requires a Set receiver".into())
    }
}
fn iterator(value: &Value) -> Result<&Rc<RefCell<Iterator>>> {
    if let Value::Iterator(iterator) = value {
        Ok(iterator)
    } else {
        Err("next requires a built-in iterator receiver".into())
    }
}

// Typed fixed code selects the concrete entry point at build time. The
// checked interpreter calls the same routines after validating the selector.
#[inline]
pub(super) fn table_len(receiver: &Value, is_set: bool) -> Result<usize> {
    let table = if is_set { set(receiver)? } else { map(receiver)? };
    Ok(table.borrow().entries.len())
}

#[inline]
pub(super) fn lookup<const OP: usize>(receiver: &Value, key: &Value) -> Result<Value> {
    let owner = if OP == 169 { set(receiver)? } else { map(receiver)? };
    let table = owner.borrow();
    Ok(project_lookup::<OP>(&table, table.find(key)))
}

#[inline]
pub(super) fn lookup_number<const OP: usize>(receiver: &Value, key: f64) -> Result<Value> {
    let owner = if OP == 169 { set(receiver)? } else { map(receiver)? };
    let table = owner.borrow();
    Ok(project_lookup::<OP>(&table, table.find_number(key)))
}

/// A lookup whose outcome is a scalar or a missing row, as its tag in the
/// scalar ABI and its payload. Zero stands for a missing or undefined value.
/// Any other receiver or stored value declines, without an effect.
#[inline]
pub(super) fn scalar_lookup<const OP: usize>(
    receiver: &Value, find: impl FnOnce(&Table) -> Option<usize>,
) -> Option<(u8, u64)> {
    let owner = match (OP, receiver) {
        (161 | 163, Value::Map(owner)) | (169, Value::Set(owner)) => owner,
        _ => return None,
    };
    let table = owner.borrow();
    let found = find(&table);
    if OP != 161 { return Some((12, u64::from(found.is_some()))); }
    let Some(i) = found else { return Some((0, 0)) };
    match &table.entries {
        Entries::Compact { rows, values, .. } => Some((*values, rows[i].value.into())),
        Entries::Wide { rows, values, .. } => Some((if *values == 10 { 11 } else { *values }, rows[i].value)),
        Entries::General(rows) => match &rows[i].value {
            Value::Undefined => Some((0, 0)),
            value => Some(super::aot::scalar_parts(value)).filter(|part| part.0 != 0),
        },
        Entries::SmallSet(_) => Some((0, 0)),
    }
}

#[inline]
pub(super) fn find_word(table: &Table, kind: u8, bits: u32) -> Option<usize> { table.find_word(kind, bits) }
#[inline]
pub(super) fn find_number(table: &Table, key: f64) -> Option<usize> { table.find_number(key) }
#[inline]
pub(super) fn find_key(table: &Table, key: &Value) -> Option<usize> { table.find(key) }

/// Borrow only a dense table of consecutive numeric keys. A Map.get also
/// requires every value to match the requested lane. Never transmute Value or
/// assume a Rust field offset. Export the actual payload and target stride.
pub(super) fn dense_window(receiver: &Value, selector: usize) -> Option<(*const u8, u32, u32)> {
    let (selector, lane) = (selector & 0xffff, selector >> 16);
    let owner = match (selector, receiver) {
        (161 | 163, Value::Map(owner)) | (169, Value::Set(owner)) => owner,
        _ => return None,
    };
    let table = owner.borrow();
    if table.order != KeyOrder::Dense { return None; }
    let len = table.entries.len() as u32;
    if selector != 161 { return Some((std::ptr::null(), len, 0)); }
    if let Entries::Wide { rows, values, .. } = &table.entries {
        let expected = match lane { 0 => 10, 7 | 8 => lane as u8, _ => return None };
        if *values != expected || rows.is_empty() { return None; }
        let base = rows.as_ptr().cast::<u8>().wrapping_add(std::mem::offset_of!(entries::WideWords, value));
        return Some((base, len, std::mem::size_of::<entries::WideWords>() as u32));
    }
    if lane != 0 {
        let Entries::Compact { rows, values, .. } = &table.entries else { return None };
        if *values as usize != lane { return None; }
        let base = rows.as_ptr().cast::<u8>();
        let offset = std::ptr::from_ref(&rows.first()?.value).addr() - base.addr();
        return Some((base.wrapping_add(offset), len, std::mem::size_of::<entries::Words>() as u32));
    }
    if table.mixed_values { return None; }
    let Entries::General(rows) = &table.entries else { return None };
    let Value::Number(value) = &rows.first()?.value else { return None };
    let base = rows.as_ptr().cast::<u8>();
    let offset = std::ptr::from_ref(value).addr() - base.addr();
    Some((base.wrapping_add(offset), len, std::mem::size_of::<Entry>() as u32))
}

#[inline]
fn project_lookup<const OP: usize>(table: &Table, found: Option<usize>) -> Value {
    if OP == 161 {
        found.map_or(Value::Undefined, |i| table.entries.read(i, false))
    } else {
        Value::Bool(found.is_some())
    }
}

#[inline]
fn project(value: &Value) -> Value {
    match value {
        Value::Number(n) => Value::Number(*n),
        Value::Primitive(k, bits) => Value::Primitive(*k, *bits),
        Value::Undefined => Value::Undefined,
        _ => value.clone(),
    }
}

// List cursors own the list, never its backing pointer or a length snapshot.
// A push through another alias may relocate the words between any two steps.
#[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
#[inline]
fn list_item(source: &Value, index: usize, keys: bool) -> Option<Value> {
    match source {
        Value::List(list) if !keys => list.get(index),
        Value::PrimitiveList(list) if !keys => list.get(index),
        Value::List(list) if index < list.len() => Some(Value::from(index as i32)),
        Value::PrimitiveList(list) if index < list.len() => Some(Value::from(index as i32)),
        _ => None,
    }
}

// The caller must first prove that the current combined quota allows
// a zero-growth step. Only internal projections qualify. No observer can
// mutate the table between selecting a live entry and advancing the cursor.
// None requests the ordinary path and leaves the cursor entirely untouched.
#[inline]
pub(super) fn scalar_cursor<const OP: usize>(source: &Value) -> Option<Value> {
    let Value::Iterator(cursor) = source else { return None };
    let mut state = cursor.borrow_mut();
    let (table, key) = match (OP, &state.source, state.mode) {
        #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
        (214, Some(list @ (Value::List(_) | Value::PrimitiveList(_))), mode @ 0..=2) => {
            if let Some(item) = list_item(list, state.index, mode == 1) {
                state.index += 1;
                return Some(item);
            }
            state.finish();
            return Some(Value::Undefined);
        }
        (214, Some(Value::Map(t)), mode @ (1 | 2)) => (t, mode == 1),
        (214, Some(Value::Set(t)), 0..=2) => (t, true),
        (216, Some(Value::Map(t)), 0 | 3) | (216, Some(Value::Set(t)), 3) => (t, true),
        _ => return None,
    };
    let table = table.borrow();
    let i = table.position(&state);
    if i >= table.entries.len() {
        drop(table);
        state.finish();
        return Some(Value::Undefined);
    }
    if table.entries.payload(i, key) != 0 {
        return None;
    }
    let result = table.entries.read(i, key);
    let sequence = table.entries.sequence(i) + 1;
    drop(table);
    state.index = i + 1;
    state.next_sequence = sequence;
    Some(result)
}

// Resolve the live row for each public next() call. A mutation can
// remove it, change its bits or widen the table through another alias.
// Never borrow across steps or advance on a failed lane check. The caller
// has checked the combined zero-growth quota, as for scalar_cursor.
#[inline]
pub(super) fn cursor_word(source: &Value, lane: u8) -> Option<u64> {
    let Value::Iterator(cursor) = source else { return None };
    let mut state = cursor.borrow_mut();
    let (table, key) = match (&state.source, state.mode) {
        (Some(Value::Map(t)), mode @ (1 | 2)) => (t, mode == 1),
        (Some(Value::Set(t)), 0..=2) => (t, true),
        _ => return None, // entries() needs both columns
    };
    let table = table.borrow();
    let i = table.position(&state);
    let (bits, sequence) = match &table.entries {
        Entries::Compact { rows, keys, values } => {
            if (if key { *keys } else { *values }) != lane { return None; }
            let row = rows.get(i)?;
            (u64::from(if key { row.key } else { row.value }), row.sequence + 1)
        }
        Entries::Wide { rows, keys, values } => {
            if (if key { *keys } else { *values }) != lane { return None; }
            let row = rows.get(i)?;
            (if key { row.key } else { row.value }, row.sequence + 1)
        }
        Entries::SmallSet(set) => {
            if !key || set.keys != lane || i >= usize::from(set.len) { return None; }
            let word = u64::from(set.key(i));
            (word, word + 1)
        }
        Entries::General(_) => return None,
    };
    drop(table);
    state.index = i + 1;
    state.next_sequence = sequence;
    Some(bits)
}

/// Lend exactly the next `count` words in a compiler-proven, closed i32
/// loop. Allow aliases in this frame, but a terminal control trap must
/// never expose an advanced cursor to a different owner. On a miss leave
/// every cursor field untouched, including its exhaustion state.
#[cfg(test)]
fn cursor_window(registers: &[Option<Value>], source: usize, count: usize) -> Option<(*const u32, u32)> {
    cursor_window_with_alias(registers, source, count, source)
}

// Only an unexpected alias requires scanning the frame. Count the
// source slot just like any other slot, never an external Rc owner.
#[cold]
#[inline(never)]
fn cursor_owners_local(
    registers: &[Option<Value>], cursor: &Rc<RefCell<Iterator>>, owners: usize,
) -> bool {
    let mut local = 0;
    for slot in registers {
        if matches!(slot, Some(Value::Iterator(other)) if Rc::ptr_eq(other, cursor)) {
            local += 1;
            if local == owners { return true; }
        }
    }
    false
}

pub(super) fn cursor_window_with_alias(
    registers: &[Option<Value>], source: usize, count: usize, alias: usize,
) -> Option<(*const u32, u32)> {
    let Value::Iterator(cursor) = registers.get(source)?.as_ref()? else { return None };
    if count == 0 { return None; }
    let owners = Rc::strong_count(cursor);
    let pair = owners == 2 && source != alias
        && matches!(registers.get(alias), Some(Some(Value::Iterator(other))) if Rc::ptr_eq(cursor, other));
    if owners > 1 && !pair && !cursor_owners_local(registers, cursor, owners) {
        return None;
    }
    let mut state = cursor.borrow_mut();
    let (table, key) = match (&state.source, state.mode) {
        (Some(Value::Map(t)), mode @ (1 | 2)) => (t, mode == 1),
        (Some(Value::Set(t)), 0..=2) => (t, true),
        _ => return None,
    };
    let table = table.borrow();
    // An iterator at index zero always starts at the first live row,
    // even after deletions. Only a later window needs the sequence search.
    let first = if state.index == 0 { 0 } else { table.position(&state) };
    let end = first.checked_add(count)?;
    let (ptr, word, sequence) = match &table.entries {
        Entries::Compact { rows, keys, values } => {
            if (if key { *keys } else { *values }) != 6 { return None; }
            let span = rows.get(first..end)?;
            // A complete span consumes all current insertions. Use the
            // table's frontier instead of fetching the last backing row.
            // Even after a tail deletion, only a future append can follow.
            // For a partial span preserve gaps in insertion sequences.
            let sequence = if end == rows.len() {
                table.next_sequence
            } else {
                span.last()?.sequence.checked_add(1)?
            };
            let row = span.first()?;
            let (word, offset) = if key {
                (row.key, std::mem::offset_of!(entries::Words, key))
            } else {
                (row.value, std::mem::offset_of!(entries::Words, value))
            };
            let ptr = span.as_ptr().cast::<u8>().wrapping_add(offset);
            (ptr.cast(), word, sequence)
        }
        Entries::SmallSet(set) if key && set.keys == 6 && end <= usize::from(set.len) && set.dense() =>
            (set.window(first), first as u32, end as u64),
        _ => return None,
    };
    // Keep the source attached even when the window ends at today's
    // tail. An insertion before the next call must remain observable.
    drop(table);
    state.index = end;
    state.next_sequence = sequence;
    Some((ptr, word))
}

/// Rows of a table whose projected columns have exactly the requested lanes:
/// the first column's address, the row count and the row size. The second
/// column follows the first after half of the row without its sequence.
/// General entries keep their iterator, except in an empty table.
pub(super) fn table_rows(source: &Value, mode: &Value, flags: u16) -> Option<(*const u8, i32, i32)> {
    let Value::Number(mode) = mode else { return None };
    let pair = flags & 0x100 != 0;
    let (table, values_only) = match (source, mode.to_bits() >> 48, pair) {
        (Value::Map(table), 0 | 0x4008, true) | (Value::Map(table), 0x3ff0, false)
        | (Value::Set(table), 0 | 0x3ff0 | 0x4000, false) => (table, false),
        (Value::Map(table), 0x4000, false) => (table, true),
        _ => return None,
    };
    if mode.to_bits() << 16 != 0 { return None; }
    let table = table.borrow();
    let (base, count, stride, keys, values) = match &table.entries {
        Entries::SmallSet(set) if set.dense() =>
            (set.window(0).cast::<u8>(), usize::from(set.len), std::mem::size_of::<entries::Words>(), set.keys, 0),
        Entries::Compact { rows, keys, values } => (
            rows.as_ptr().cast::<u8>().wrapping_add(std::mem::offset_of!(entries::Words, key)),
            rows.len(), std::mem::size_of::<entries::Words>(), *keys, *values),
        Entries::Wide { rows, keys, values } => (
            rows.as_ptr().cast::<u8>().wrapping_add(std::mem::offset_of!(entries::WideWords, key)),
            rows.len(), std::mem::size_of::<entries::WideWords>(), *keys, *values),
        entries if entries.len() == 0 => return Some((std::ptr::null(), 0, 0)),
        _ => return None,
    };
    let (first, second) = (flags as u8 & 15, flags as u8 >> 4);
    if first != 0 && first != if values_only { values } else { keys } || second != 0 && second != values {
        return None;
    }
    let column = if values_only { (stride - std::mem::size_of::<u64>()) / 2 } else { 0 };
    Some((base.wrapping_add(column), count as i32, stride as i32))
}

// The second column and the row size follow from the size of the lane.
const _: () = {
    use entries::{WideWords, Words};
    assert!(std::mem::offset_of!(Words, value) - std::mem::offset_of!(Words, key) == (std::mem::size_of::<Words>() - 8) / 2);
    assert!(std::mem::offset_of!(WideWords, value) - std::mem::offset_of!(WideWords, key) == (std::mem::size_of::<WideWords>() - 8) / 2);
};

/// Preflight the exact projections before changing any cursor state. A miss
/// (including exhaustion) leaves the complete normal step to the caller.
#[inline]
pub(super) fn cursor_numbers(source: &Value, pair: bool) -> Option<(f64, f64)> {
    let Value::Iterator(cursor) = source else { return None };
    let mut state = cursor.borrow_mut();
    let (table, value_first, set) = match (&state.source, state.mode, pair) {
        (Some(Value::Map(t)), mode @ (1 | 2), false) => (t, mode == 2, false),
        (Some(Value::Set(t)), 0..=2, false) => (t, false, true),
        (Some(Value::Map(t)), 0 | 3, true) => (t, false, false),
        (Some(Value::Set(t)), 3, true) => (t, false, true),
        _ => return None,
    };
    let table = table.borrow();
    let i = table.position(&state);
    let (result, sequence) = match &table.entries {
        Entries::General(rows) => {
            let entry = rows.get(i)?;
            let Value::Number(first) = (if value_first { &entry.value } else { &entry.key }) else { return None };
            let second = if pair && !set {
                let Value::Number(v) = &entry.value else { return None };
                *v
            } else { *first };
            ((*first, second), entry.sequence + 1)
        }
        Entries::Wide { rows, keys, values } => {
            if !value_first && *keys != 10 || (value_first || pair && !set) && *values != 10 {
                return None;
            }
            let row = rows.get(i)?;
            let first = f64::from_bits(if value_first { row.value } else { row.key });
            let second = if pair && !set { f64::from_bits(row.value) } else { first };
            ((first, second), row.sequence + 1)
        }
        Entries::Compact { .. } | Entries::SmallSet(_) => return None,
    };
    drop(table);
    state.index = i + 1;
    state.next_sequence = sequence;
    Some(result)
}

/// Read the live row of a for-of step and advance the cursor. The low byte
/// of `flags` holds the lanes of the projected columns and bit 8 selects key
/// and value pairs, as for `table_rows`. Every refusal precedes the advance:
/// another lane, exhaustion, or an unread column with an owner. Only for the
/// last one the error is true and `cursor_entry` can still serve the row.
/// `KEPT_LANE` counts as unread, since a plain value changes no charge.
pub(super) fn cursor_row(source: &Value, flags: u16) -> std::result::Result<[u64; 2], bool> {
    let Value::Iterator(cursor) = source else { return Err(false) };
    let mut state = cursor.borrow_mut();
    let (table, values_only) = row_source(&state, flags).ok_or(false)?;
    let unread = |lane: u8| if lane == KEPT_LANE { 0 } else { lane };
    let (first, second) = (unread(flags as u8 & 15), unread(flags as u8 >> 4));
    let fits = |lane: u8, column: u8| lane == 0 || lane == column;
    let table = table.borrow();
    let i = table.position(&state);
    let (row, sequence) = match &table.entries {
        Entries::Compact { rows, keys, values } => {
            let row = rows.get(i).ok_or(false)?;
            if !fits(first, if values_only { *values } else { *keys }) || !fits(second, *values) { return Err(false); }
            ([u64::from(if values_only { row.value } else { row.key }), u64::from(row.value)], row.sequence)
        }
        Entries::Wide { rows, keys, values } => {
            let row = rows.get(i).ok_or(false)?;
            if !fits(first, if values_only { *values } else { *keys }) || !fits(second, *values) { return Err(false); }
            ([if values_only { row.value } else { row.key }, row.value], row.sequence)
        }
        Entries::SmallSet(set) => {
            if i >= usize::from(set.len) || !fits(first, set.keys) || second != 0 { return Err(false); }
            let word = u64::from(set.key(i));
            ([word, 0], word)
        }
        Entries::General(rows) => {
            let read = |lane: u8, value: &Value| match value {
                Value::Number(n) if lane == 10 => Ok(n.to_bits()),
                Value::Primitive(kind, bits) if lane == *kind => Ok(bits.0),
                Value::Undefined | Value::Null | Value::Bool(_) | Value::Number(_) | Value::Primitive(..) if lane == 0 => Ok(0),
                _ => Err(lane == 0),
            };
            let row = rows.get(i).ok_or(false)?;
            let value = if flags & 0x100 != 0 { read(second, &row.value)? } else { 0 };
            ([read(first, if values_only { &row.value } else { &row.key })?, value], row.sequence)
        }
    };
    drop(table);
    state.index = i + 1;
    state.next_sequence = sequence + 1;
    Ok(row)
}

/// The table of a for-of iterator and whether it projects only values.
#[inline]
fn row_source(state: &Iterator, flags: u16) -> Option<(&Rc<RefCell<Table>>, bool)> {
    match (&state.source, state.mode, flags & 0x100 != 0) {
        (Some(Value::Map(t)), 0 | 3, true) | (Some(Value::Map(t)), 1, false)
        | (Some(Value::Set(t)), 0..=2, false) => Some((t, false)),
        (Some(Value::Map(t)), 2, false) => Some((t, true)),
        _ => None,
    }
}

/// Lane of a column that the loop reads as an ordinary value.
pub(super) const ANY_LANE: u8 = 15;

/// Lane of a column that the loop does not read, although its slot keeps the
/// value until the next step. An owner there stays alive and charged.
pub(super) const KEPT_LANE: u8 = 14;

/// As `cursor_row`, for a row with a column that is not a machine number. The
/// text of the row must take less than `room`: the ordinary step charges it
/// and can request a collection. The caller then reads the columns of the
/// returned row with `cursor_column`.
pub(super) fn cursor_entry(source: &Value, flags: u16, room: usize) -> Option<usize> {
    let Value::Iterator(cursor) = source else { return None };
    let mut state = cursor.borrow_mut();
    let (table, values_only) = row_source(&state, flags)?;
    let table = table.borrow();
    let i = table.position(&state);
    if i >= table.entries.len() { return None; }
    let pair = flags & 0x100 != 0;
    let mut text = table.entries.payload(i, !values_only);
    if pair { text += table.entries.payload(i, false); }
    if text != 0 && text >= room { return None; }
    let fits = |lane: u8, key: bool| matches!(lane, 0 | KEPT_LANE | ANY_LANE) || table.entries.lane(i, key) == lane;
    if !fits(flags as u8 & 15, !values_only) || pair && !fits(flags as u8 >> 4, false) { return None; }
    let sequence = table.entries.sequence(i) + 1;
    drop(table);
    state.index = i + 1;
    state.next_sequence = sequence;
    Some(i)
}

/// One column of the row that `cursor_entry` has just passed.
pub(super) fn cursor_column(source: &Value, flags: u16, i: usize, second: bool) -> Value {
    let Value::Iterator(cursor) = source else { return Value::Undefined };
    let state = cursor.borrow();
    let Some((table, values_only)) = row_source(&state, flags) else { return Value::Undefined };
    let value = table.borrow().entries.read(i, !second && !values_only);
    value
}

// Repeated short-lived cursors normally release the last registration.
// Search only the last two slots: the previous iterator may still be live
// in the destination register until assignment. Removing a dead Weak
// neither revives its Rc nor reuses an application-visible identity.
#[inline]
fn remove_dead_registration<T>(entries: &mut Vec<std::rc::Weak<T>>) -> bool {
    let n = entries.len();
    if n != 0 && entries[n - 1].strong_count() == 0 {
        entries.pop();
    } else if n >= 2 && entries[n - 2].strong_count() == 0 {
        entries.swap_remove(n - 2);
    } else {
        return false;
    }
    true
}

impl values::Registry {
    pub(super) fn new_table(&mut self, is_set: bool, other: usize) -> Result<Value> {
        let charge = std::mem::size_of::<Table>();
        if remove_dead_registration(&mut self.tables) {
            self.room_without_new_slot(charge, other)?;
        } else {
            self.room(charge, other)?;
        }
        let table = Rc::new(RefCell::new(Table::default()));
        self.tables.push(Rc::downgrade(&table));
        self.allocations = self.allocations.saturating_add(1);
        Ok(if is_set {
            Value::Set(table)
        } else {
            Value::Map(table)
        })
    }
    pub(super) fn table_set(
        &mut self,
        table: &Rc<RefCell<Table>>,
        key: &Value,
        value: &Value,
        other: usize,
    ) -> Result<()> {
        self.table_set_hint(table, key, value, other, 0)
    }

    pub(super) fn table_set_hint(
        &mut self,
        table: &Rc<RefCell<Table>>,
        key: &Value,
        value: &Value,
        other: usize,
        hint: usize,
    ) -> Result<()> {
        self.table_set_budgeted(table, key, value, |_| Some(other), || hint)
    }

    // Charge the first logical row before resolving a physical reservation.
    // Publish only after allocation succeeds. Only a run from key zero can
    // use the count hint, since other keys may repeat.
    fn start_compact_table(
        &self, table: &RefCell<Table>, keys: u8, values: u8, key: u32, payload: u32,
        budget: impl FnOnce(Option<usize>) -> Option<usize>,
        reservation: impl FnOnce() -> usize,
    ) -> Result<()> {
        let growth = std::mem::size_of::<Entry>();
        self.check_growth(growth, budget(Some(growth)).unwrap_or(0))?;
        let hint = if key == 0 { reservation() } else { 0 };
        table.borrow_mut().start(keys, values, key, payload, hint)
    }

    // Physical storage may be inline or preallocated. Logical capacity
    // still grows on the original schedule and retries the exact minimum.
    #[inline]
    fn charge_dense(&self, old: usize, capacity: usize, minimum: usize,
        budget: impl FnOnce(Option<usize>) -> Option<usize>,
    ) -> Result<usize> {
        let growth = (capacity - old) * std::mem::size_of::<Entry>();
        let other = budget(Some(growth));
        if (growth == 0 && other.is_none()) || self.check_growth(growth, other.unwrap_or(0)).is_ok() {
            Ok(capacity)
        } else {
            self.check_growth((minimum - old) * std::mem::size_of::<Entry>(), other.unwrap_or(0))?;
            Ok(minimum)
        }
    }

    // The fixed caller can prove headroom using the current owner and
    // external queues. None means that proof succeeded. Interpreter and
    // near-limit writes always provide the exact non-registry charge.
    #[inline]
    pub(super) fn table_set_budgeted(
        &self, table: &Rc<RefCell<Table>>, key: &Value, value: &Value,
        budget: impl FnOnce(Option<usize>) -> Option<usize>,
        reservation: impl FnOnce() -> usize,
    ) -> Result<()> {
        let current = table.borrow();
        // A compiler reservation supplies memory, never quota. Resolve
        // the exact row and its growth once, while the borrow is shared.
        // A storage scan can safely revisit the table during preflight.
        if let Entries::SmallSet(set) = &current.entries {
            let index = usize::from(set.len);
            if index < usize::from(set.capacity) && current.next_sequence == index as u64
                && matches!(value, Value::Undefined)
                && matches!(key, Value::Primitive(k, bits) if *k == set.keys && bits.0 == index as u64)
            {
                let old = current.charged_capacity();
                let capacity = old.max(entry_capacity(index + 1));
                let charged = self.charge_dense(old, capacity, old.max(index + 1), budget)?;
                drop(current);
                let mut table = table.borrow_mut();
                let Entries::SmallSet(set) = &mut table.entries else { unreachable!() };
                set.len += 1;
                table.spare = (usize::from(set.capacity) - charged) as u16;
                table.next_sequence += 1;
                return Ok(());
            }
        }
        if let Some((row, old, capacity)) = current.dense_row(key, value) {
            let minimum = old.max(row.key as usize + 1);
            let charged = self.charge_dense(old, capacity, minimum, budget)?;
            drop(current);
            let mut table = table.borrow_mut();
            let Entries::Compact { rows, .. } = &mut table.entries else { unreachable!() };
            // A missing or exhausted hint changes only physical growth.
            // Keep the same compact path and the allocator's exact retry.
            growth::reserve(rows, charged, minimum, 0)?;
            rows.push(row);
            table.spare = rows.capacity().saturating_sub(charged) as u16;
            table.mixed_values = true; // primitive or undefined, never Value::Number
            table.next_sequence += 1;
            return Ok(());
        }
        // A fresh table has no prior identity, index or key to probe.
        // A first machine integer key and a scalar payload need one
        // logical row, independent of the physical reserve hint.
        if current.fresh() {
            if let (Value::Primitive(keys @ (5 | 6), bits), Some((values, payload))) =
                (key, compact_payload(value))
            {
                drop(current);
                return self.start_compact_table(table, *keys, values, bits.0 as u32, payload, budget, reservation);
            }
        }
        let growth = current.dense_growth(key, value);
        let hint = if current.fresh() && growth.is_some() { reservation() } else { 0 };
        let other = budget(growth).unwrap_or(0);
        self.table_set_general(table, current, key, value, other, hint)
    }

    fn table_set_general(
        &self, table: &Rc<RefCell<Table>>, current: std::cell::Ref<'_, Table>,
        key: &Value, value: &Value, other: usize, hint: usize,
    ) -> Result<()> {
        let appending = current.order == KeyOrder::Dense && index_key(key, current.entries.len());
        if let Some(index) = if appending { None } else { current.find(key) } {
            let previous = current.entries.payload(index, false);
            let bytes = value.string_bytes();
            self.check_growth(bytes.saturating_sub(previous), other)?;
            if matches!(value, Value::Undefined) && current.entries.undefined_value(index) {
                return Ok(()); // Set.add on an existing key
            }
            drop(current);
            let mut table = table.borrow_mut();
            let capacity = table.charged_capacity();
            table.entries.replace(index, value, capacity)?;
            table.set_charge(capacity);
            table.payload = table.payload - previous as u32 + bytes as u32;
            table.mixed_values |= !matches!(value, Value::Number(_));
            return Ok(());
        }
        let payload = key.string_bytes() + value.string_bytes();
        let index = current.entries.len();
        if index >= MAX_ENTRIES {
            return Err("Map/Set exceeds 65536 live entries".into());
        }
        if current.next_sequence == u64::MAX {
            return Err("Map/Set insertion identity limit exceeded".into());
        }
        let len = index + 1;
        let old_capacity = current.charged_capacity();
        // Logical charges retain their original schedule, even when the
        // physical vector grows geometrically or a loop provides a hint.
        let mut capacity = if len <= old_capacity {
            old_capacity
        } else {
            entry_capacity(len)
        };
        // Keep index load at most 2/3, leaving a terminating slot.
        let old_slots = current.slots.len();
        let mut slots = if !appending && len >= INDEX_AT && 3 * len > 2 * old_slots {
            (len + len / 2).next_power_of_two()
        } else {
            old_slots
        };
        drop(current);
        let growth = payload + (capacity - old_capacity) * std::mem::size_of::<Entry>()
            + (slots - old_slots) * std::mem::size_of::<u16>();
        // Do not make a previously affordable insertion fail just for
        // speculative spare capacity or an optional index. Near the limit
        // retry with one exact entry and continue linearly if necessary.
        if self.check_growth(growth, other).is_err() {
            capacity = old_capacity.max(len);
            let minimum = payload + (capacity - old_capacity) * std::mem::size_of::<Entry>();
            if slots > old_slots {
                slots = 0;
            }
            self.check_growth(minimum, other)?;
        }
        let mut table = table.borrow_mut();
        let sequence = table.next_sequence;
        table.entries.append(capacity, old_capacity.max(len), sequence, key, value, hint)?;
        table.set_charge(capacity);
        table.payload += payload as u32;
        if !appending { table.order = KeyOrder::Other; }
        table.mixed_values |= !matches!(value, Value::Number(_));
        table.next_sequence += 1;
        if slots > old_slots {
            let mut index = std::mem::take(&mut table.slots).into_vec();
            if index.try_reserve_exact(slots - old_slots).is_ok() {
                index.resize(slots, 0);
                table.slots = index.into_boxed_slice();
                table.reindex();
            }
        } else if slots == 0 && old_slots != 0 {
            table.slots = Box::default();
        } else if slots != 0 && index > 0 {
            table.index_entry(index);
        }
        Ok(())
    }
    pub(super) fn new_iterator(&mut self, value: &Value, mode: &Value, other: usize) -> Result<Value> {
        // Only five binary64 encodings are valid, plus negative zero.
        // Avoid software double arithmetic and float-to-int on the MCU.
        let mode = match mode {
            Value::Number(mode) => match mode.to_bits() {
                0 | 0x8000_0000_0000_0000 => 0,
                0x3ff0_0000_0000_0000 => 1,
                0x4000_0000_0000_0000 => 2,
                0x4008_0000_0000_0000 => 3,
                0x4010_0000_0000_0000 => 4,
                _ => return Err("iterator mode must be an integer from 0 through 4".into()),
            },
            _ => return Err("iterator mode must be an integer from 0 through 4".into()),
        };
        if matches!(value, Value::Iterator(_)) && matches!(mode, 0 | 2) {
            return Ok(value.clone());
        }
        if mode != 4 {
            match value {
                Value::Map(_) | Value::Set(_) | Value::Array(_) => {}
                #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
                Value::List(_) | Value::PrimitiveList(_) => {}
                #[cfg(feature = "threading")]
                Value::Frozen(frozen) if frozen.is_array() => {}
                Value::String(_) if matches!(mode, 0 | 2) => {}
                Value::ByteView(_) | Value::Buffer(_) => {
                    buffers::element_length(value)?;
                }
                _ => return Err("value is not a supported built-in iterable".into()),
            }
        }
        let charge = std::mem::size_of::<Iterator>() + value.string_bytes();
        if remove_dead_registration(&mut self.iterators) {
            self.room_without_new_slot(charge, other)?;
        } else {
            self.room(charge, other)?;
        }
        let result = Rc::new(RefCell::new(Iterator {
            source: Some(value.clone()),
            mode,
            #[cfg(any(not(target_os = "espidf"), feature = "loose-coercion"))]
            kind: if mode == 4 {
                IteratorKind::Enumeration
            } else {
                match value {
                    Value::Map(_) => IteratorKind::Map,
                    Value::Set(_) => IteratorKind::Set,
                    Value::String(_) => IteratorKind::String,
                    _ => IteratorKind::Array,
                }
            },
            index: 0,
            next_sequence: 0,
            enumeration: (mode == 4).then(Enumeration::default),
        }));
        self.iterators.push(Rc::downgrade(&result));
        self.allocations = self.allocations.saturating_add(1);
        Ok(Value::Iterator(result))
    }
    fn iterator_result(&mut self, value: Option<Value>, other: usize) -> Result<Value> {
        let result = self.new_object(None, other)?;
        let Value::Object(object) = &result else {
            unreachable!()
        };
        let done = value.is_none();
        self.put_data(object, "value", value.unwrap_or(Value::Undefined), other)?;
        self.put_data(object, "done", Value::Bool(done), other)?;
        Ok(result)
    }
    // An internal cursor has no publicly observable IteratorResult. Never
    // advance twice to obtain a key and value. The caller reads both before
    // running binding initializers, callbacks or the body of the loop.
    #[inline]
    pub(super) fn cursor<const OP: usize>(&mut self, source: &Value, other: usize) -> Result<Value> {
        let cursor = iterator(source)?;
        if OP == 215 {
            return Ok(Value::Bool(cursor.borrow().source.is_none()));
        }
        if OP == 217 {
            let state = cursor.borrow();
            let (table, is_set) = match &state.source {
                Some(Value::Map(t)) if matches!(state.mode, 0 | 3) => (t, false),
                Some(Value::Set(t)) if state.mode == 3 => (t, true),
                _ => return Err("expected an entry iterator".into()),
            };
            let table = table.borrow();
            let index = state.index.checked_sub(1)
                .filter(|&i| i < table.entries.len() && table.entries.sequence(i) + 1 == state.next_sequence)
                .ok_or("entry cursor has no current pair")?;
            return Ok(table.entries.read(index, is_set));
        }
        Ok(self.iterator_step(cursor, other, OP == 216)?.unwrap_or(Value::Undefined))
    }

    fn iterator_step(
        &mut self, iterator: &Rc<RefCell<Iterator>>, other: usize, project_key: bool,
    ) -> Result<Option<Value>> {
        let state = iterator.borrow();
        if project_key && !matches!((&state.source, state.mode),
            (Some(Value::Map(_)), 0 | 3) | (Some(Value::Set(_)), 3) | (None, _))
        {
            return Err("expected an entry iterator".into());
        }
        if state.mode == 4 {
            drop(state);
            return Ok(self.enumerate_next(iterator, other)?.map(|key| Value::String(key.into())));
        }
        let Some(source) = &state.source else {
            return Ok(None);
        };
        let mode = state.mode;
        let index = state.index;
        let (value, next_index, next_sequence) = match source {
            Value::Map(table) | Value::Set(table) => {
                let table = table.borrow();
                let next = table.position(&state);
                if next < table.entries.len() {
                    let is_set = matches!(source, Value::Set(_));
                    let pair = !project_key && (mode == 3 || (!is_set && mode == 0));
                    let key = pair || project_key || mode == 1 || is_set;
                    let growth = table.entries.payload(next, key)
                        + if pair { table.entries.payload(next, is_set) } else { 0 };
                    self.check_growth(growth, other)?;
                    let first = table.entries.read(next, key);
                    let value = if pair {
                        let second = table.entries.read(next, is_set);
                        self.new_array(vec![Some(first), Some(second)], other)?
                    } else { first };
                    (Some(value), next + 1, table.entries.sequence(next) + 1)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            #[cfg(any(not(target_os = "espidf"), feature = "number-lists"))]
            Value::List(_) | Value::PrimitiveList(_) => {
                match list_item(source, index, mode == 1) {
                    Some(item) => {
                        let value = if mode == 3 {
                            self.new_array(vec![Some(Value::from(index as i32)), Some(item)], other)?
                        } else { item };
                        (Some(value), index + 1, state.next_sequence)
                    }
                    None => (None, index, state.next_sequence),
                }
            }
            Value::Array(array) => {
                let array = array.borrow();
                if index < array.items.len() {
                    let value = array.items[index].as_ref().unwrap_or(&Value::Undefined);
                    self.check_growth(if mode == 1 { 0 } else { value.string_bytes() }, other)?;
                    let value = if mode == 1 {
                        Value::from(index as i32)
                    } else if mode == 3 {
                        self.new_array(
                            vec![Some(Value::from(index as i32)), Some(value.clone())],
                            other,
                        )?
                    } else {
                        value.clone()
                    };
                    (Some(value), index + 1, state.next_sequence)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            // Elements are read in place; nested containers stay shared.
            #[cfg(feature = "threading")]
            Value::Frozen(frozen) => {
                if index < frozen.len().unwrap_or(0) {
                    let value = if mode == 1 {
                        Value::from(index as i32)
                    } else {
                        let item = frozen.item(index);
                        self.check_growth(item.string_bytes(), other)?;
                        if mode == 3 {
                            self.new_array(vec![Some(Value::from(index as i32)), Some(item)], other)?
                        } else {
                            item
                        }
                    };
                    (Some(value), index + 1, state.next_sequence)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            Value::String(string) => {
                if let Some(character) = string[index..].chars().next() {
                    self.check_growth(character.len_utf8(), other)?;
                    let end = index + character.len_utf8();
                    let value = if index == 0 && end == string.len() {
                        source.clone()
                    } else {
                        Value::String(string[index..end].into())
                    };
                    (Some(value), end, state.next_sequence)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            Value::ByteView(_) | Value::Buffer(_) => {
                if index < buffers::element_length(source)? {
                    // Keys never read the backing. Values and entries must use
                    // the same numeric representation as an indexed load.
                    let value = if mode == 1 {
                        Value::from(index as i32)
                    } else {
                        let item = buffers::numeric_element(source, index)?;
                        if mode == 3 {
                            self.new_array(vec![Some(Value::from(index as i32)), Some(item)], other)?
                        } else {
                            item
                        }
                    };
                    (Some(value), index + 1, state.next_sequence)
                } else {
                    (None, index, state.next_sequence)
                }
            }
            _ => return Err("invalid built-in iterator source".into()),
        };
        drop(state);
        let mut state = iterator.borrow_mut();
        state.index = next_index;
        state.next_sequence = next_sequence;
        if value.is_none() {
            state.finish();
        }
        Ok(value)
    }
    fn enumeration_keys(&self, value: &Value, other: usize) -> Result<Vec<String>> {
        let size = match value {
            Value::Object(object) => {
                let object = object.borrow();
                object.properties.len()
                    * (std::mem::size_of::<String>() + std::mem::size_of::<usize>())
                    + object
                        .properties
                        .iter()
                        .map(|property| property.key.len())
                        .sum::<usize>()
            }
            Value::Array(array) => {
                (array
                    .borrow()
                    .items
                    .iter()
                    .filter(|item| item.is_some())
                    .count()
                    + 1)
                    * (std::mem::size_of::<String>() + 10)
            }
            Value::String(string) => {
                (string.utf16_len() + 1) * (std::mem::size_of::<String>() + 10)
            }
            Value::ByteView(_) | Value::Buffer(_) => {
                buffers::element_length(value).unwrap_or(0) * (std::mem::size_of::<String>() + 10)
            }
            #[cfg(feature = "threading")]
            Value::Frozen(frozen) => {
                frozen.key_count() * (std::mem::size_of::<String>() + std::mem::size_of::<usize>())
                    + frozen.bytes()
            }
            _ => 0,
        };
        self.check_growth(size, other)?;
        let keys = match value {
            Value::Object(object) => {
                let object = object.borrow();
                // Sort bounded indices without an uncharged stable-sort scratch
                // allocation, retaining insertion order for non-index names.
                let mut order: Vec<usize> = (0..object.properties.len()).collect();
                order.sort_unstable_by(|left, right| {
                    match (
                        numeric_key(object.properties.get(*left).unwrap().key),
                        numeric_key(object.properties.get(*right).unwrap().key),
                    ) {
                        (Some(left), Some(right)) => left.cmp(&right),
                        (Some(_), None) => std::cmp::Ordering::Less,
                        (None, Some(_)) => std::cmp::Ordering::Greater,
                        _ => left.cmp(right),
                    }
                });
                order
                    .iter()
                    .map(|index| object.properties.get(*index).unwrap().key.to_string())
                    .collect::<Vec<_>>()
            }
            Value::Array(array) => {
                let array = array.borrow();
                let mut keys = Vec::with_capacity(
                    array.items.iter().filter(|item| item.is_some()).count() + 1,
                );
                keys.extend(
                    array
                        .items
                        .iter()
                        .enumerate()
                        .filter(|(_, item)| item.is_some())
                        .map(|(index, _)| index.to_string()),
                );
                keys.push("length".into());
                keys
            }
            Value::String(string) => {
                let count = string.utf16_len();
                let mut keys = Vec::with_capacity(count + 1);
                keys.extend((0..count).map(|index| index.to_string()));
                keys.push("length".into());
                keys
            }
            Value::ByteView(_) | Value::Buffer(_) => (0..buffers::element_length(value)
                .unwrap_or(0))
                .map(|index| index.to_string())
                .collect(),
            #[cfg(feature = "threading")]
            Value::Frozen(frozen) => frozen.keys(),
            _ => Vec::new(),
        };
        Ok(keys)
    }
    fn enumerate_next(
        &mut self,
        iterator: &Rc<RefCell<Iterator>>,
        other: usize,
    ) -> Result<Option<String>> {
        loop {
            let state = iterator.borrow();
            let Some(source) = &state.source else {
                return Ok(None);
            };
            let enumeration = state
                .enumeration
                .as_ref()
                .ok_or("invalid enumeration state")?;
            let Some(keys) = &enumeration.keys else {
                let keys = self.enumeration_keys(source, other)?;
                drop(state);
                iterator.borrow_mut().enumeration.as_mut().unwrap().keys = Some(keys);
                continue;
            };
            if let Some(key) = keys.get(state.index) {
                if enumeration.visited.contains(key) {
                    drop(state);
                    iterator.borrow_mut().index += 1;
                    continue;
                }
                let enumerable = own_enumerable(source, key)?;
                if enumerable.is_none() {
                    drop(state);
                    iterator.borrow_mut().index += 1;
                    continue;
                }
                self.check_growth(key.len() * 2 + SEEN_ENTRY_BYTES, other)?;
                let key = key.clone();
                drop(state);
                let mut state = iterator.borrow_mut();
                state.index += 1;
                if enumerable.is_some() {
                    state
                        .enumeration
                        .as_mut()
                        .unwrap()
                        .visited
                        .insert(key.clone());
                }
                drop(state);
                if enumerable == Some(true) {
                    return Ok(Some(key));
                }
                continue;
            }
            let prototype = match source {
                Value::Object(object) => object
                    .borrow()
                    .prototype
                    .as_ref()
                    .map(|object| Value::Object(object.clone())),
                _ => None,
            };
            if prototype.is_some() && enumeration.depth + 1 >= MAX_PROTOTYPES {
                return Err("for...in prototype chain exceeds 64 levels".into());
            }
            drop(state);
            let mut state = iterator.borrow_mut();
            if prototype.is_none() {
                state.finish();
                return Ok(None);
            }
            state.source = prototype;
            state.index = 0;
            let enumeration = state.enumeration.as_mut().unwrap();
            enumeration.keys = None;
            enumeration.depth += 1;
        }
    }
    // One match for the interpreter and AOT. At fixed call sites the
    // selector and argument count are constants, so only its arm survives.
    #[inline(always)]
    pub(super) fn collection_operation(
        &mut self,
        operation: usize,
        args: &[&Value],
        other: usize,
    ) -> Result<Value> {
        match operation {
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-create")))]
            160 | 167 => self.new_table(operation == 167, other),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-lookup")))]
            161 => lookup::<161>(args[0], args[1]),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-insert")))]
            162 | 168 => {
                let table = if operation == 162 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                self.table_set(
                    table,
                    args[1],
                    if operation == 162 {
                        args[2]
                    } else {
                        &Value::Undefined
                    },
                    other,
                )?;
                Ok(args[0].clone())
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-lookup")))]
            163 => lookup::<163>(args[0], args[1]),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-lookup")))]
            169 => lookup::<169>(args[0], args[1]),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-delete")))]
            164 | 170 => {
                let table = if operation == 164 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                let index = table.borrow().find(args[1]);
                if let Some(index) = index {
                    table.borrow_mut().remove(index);
                }
                Ok(Value::Bool(index.is_some()))
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-clear")))]
            165 | 171 => {
                let table = if operation == 165 {
                    map(args[0])?
                } else {
                    set(args[0])?
                };
                let mut table = table.borrow_mut();
                table.entries.clear();
                table.slots = Box::default();
                table.payload = 0;
                table.order = KeyOrder::Dense;
                table.mixed_values = false;
                Ok(Value::Undefined)
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-table-size")))]
            166 | 172 => Ok(Value::Number(table_len(args[0], operation == 172)? as f64)),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-iterator-create")))]
            173 => self.new_iterator(args[0], args[1], other),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-iterator-result")))]
            174 => {
                let item = self.iterator_step(iterator(args[0])?, other, false)?;
                self.iterator_result(item, other)
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-cursors")))]
            214 => self.cursor::<214>(args[0], other),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-cursors")))]
            215 => self.cursor::<215>(args[0], other),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-cursors")))]
            216 => self.cursor::<216>(args[0], other),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-cursors")))]
            217 => self.cursor::<217>(args[0], other),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-checks")))]
            175 => Ok(Value::Bool(matches!(args[0], Value::Map(_)))),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-checks")))]
            176 => Ok(Value::Bool(matches!(args[0], Value::Set(_)))),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-checks")))]
            177 => Ok(Value::Bool(matches!(args[0], Value::Iterator(_)))),
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-checks")))]
            178 => {
                if matches!(args[0], Value::Object(_) | Value::Array(_)) {
                    Ok(args[0].clone())
                } else if cfg!(feature = "threading") && args[0].is_frozen() {
                    Ok(args[0].clone())
                } else {
                    Err("Map constructor entries must be ordinary objects or arrays".into())
                }
            }
            #[cfg(not(all(target_os = "espidf", feature = "fixed-no-collection-checks")))]
            179 => {
                if matches!(args[0], Value::Callable(_))
                    || matches!(args[0], Value::Object(object) if object.borrow().is_class())
                {
                    Ok(args[0].clone())
                } else {
                    Err("collection callback must be a function".into())
                }
            }
            _ => Err("unsupported collection operation".into()),
        }
    }
}

fn numeric_key(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|value| value.is_ascii_digit())
    {
        return None;
    }
    let index = key.parse::<u32>().ok()?;
    (index != u32::MAX).then_some(index)
}
fn own_enumerable(value: &Value, key: &str) -> Result<Option<bool>> {
    Ok(match value {
        Value::Object(object) => object
            .borrow()
            .properties
            .iter()
            .find(|property| property.key == key)
            .map(|property| property.enumerable),
        Value::Array(array) => {
            if key == "length" {
                Some(false)
            } else {
                numeric_key(key).and_then(|index| {
                    array
                        .borrow()
                        .items
                        .get(index as usize)
                        .filter(|item| item.is_some())
                        .map(|_| true)
                })
            }
        }
        Value::String(string) => {
            if key == "length" {
                Some(false)
            } else {
                numeric_key(key)
                    .filter(|index| (*index as usize) < string.utf16_len())
                    .map(|_| true)
            }
        }
        Value::ByteView(_) | Value::Buffer(_) => numeric_key(key)
            .filter(|index| (*index as usize) < buffers::element_length(value).unwrap_or(0))
            .map(|_| true),
        // Every stored key is an enumerable data property; length is not.
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) if frozen.is_array() && key == "length" => Some(false),
        #[cfg(feature = "threading")]
        Value::Frozen(frozen) => frozen.has(key).then_some(true),
        _ => None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::rc::Weak;
    fn number(value: f64) -> Value {
        Value::Number(value)
    }
    fn text(value: &str) -> Value {
        Value::String(value.into())
    }
    fn run(registry: &mut values::Registry, op: usize, args: &[Value]) -> Value {
        registry
            .operation(op, &args.iter().collect::<Vec<_>>(), 0)
            .unwrap()
    }
    fn next(registry: &mut values::Registry, iterator: &Value) -> (Value, bool) {
        let result = run(registry, 174, &[iterator.clone()]);
        let value = run(registry, 1, &[result.clone(), text("value")]);
        let done = run(registry, 1, &[result, text("done")]) == Value::Bool(true);
        (value, done)
    }

    #[test]
    fn public_word_cursor_checks_live_columns_and_set_modes_before_advancing() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let put = |registry: &mut values::Registry, key: i32, value: u64| {
            run(registry, 162, &[map.clone(), Value::from(key), Value::from(value)]);
        };
        put(&mut registry, -1, u64::MAX);
        put(&mut registry, 2, 3);
        let keys = run(&mut registry, 173, &[map.clone(), number(1.)]);
        let values = run(&mut registry, 173, &[map.clone(), number(2.)]);
        assert_eq!(cursor_word(&keys, 7), None);
        assert_eq!(cursor_word(&keys, 6), Some(u64::from(u32::MAX)));
        assert_eq!(cursor_word(&values, 8), None); // signedness matters
        assert_eq!(cursor_word(&values, 7), Some(u64::MAX));
        put(&mut registry, 2, (1u64 << 53) + 1);
        assert_eq!(cursor_word(&values.clone(), 7), Some((1u64 << 53) + 1));
        // A miss does not finish an iterator. The regular step decides
        // exhaustion, and a later insertion must stay visible until then.
        assert_eq!(cursor_word(&values, 7), None);
        put(&mut registry, 3, 44);
        assert_eq!(cursor_word(&values, 7), Some(44));
        run(&mut registry, 162, &[map.clone(), Value::from(4i32), text("wide")]);
        assert_eq!(cursor_word(&values, 7), None);
        assert_eq!(next(&mut registry, &values), (text("wide"), false));
        for mode in [0., 3.] {
            let entries = run(&mut registry, 173, &[map.clone(), number(mode)]);
            assert_eq!(cursor_word(&entries, 6), None);
            assert_eq!(scalar_cursor::<216>(&entries), Some(Value::from(-1i32)));
        }

        let set = run(&mut registry, 167, &[]);
        run(&mut registry, 168, &[set.clone(), Value::from(i64::MIN)]);
        for mode in [0., 1., 2.] {
            let it = run(&mut registry, 173, &[set.clone(), number(mode)]);
            assert_eq!(cursor_word(&it, 7), None);
            assert_eq!(cursor_word(&it, 8), Some(i64::MIN as u64));
            assert_eq!(next(&mut registry, &it), (Value::Undefined, true));
        }
        let entries = run(&mut registry, 173, &[set, number(3.)]);
        assert_eq!(cursor_word(&entries, 8), None);
        assert_eq!(scalar_cursor::<216>(&entries), Some(Value::from(i64::MIN)));
    }

    #[test]
    fn public_cursor_window_checks_owners_extent_and_live_position_before_advancing() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        for k in [-2i32, 3, 4, 5, 6] {
            run(&mut registry, 162, &[map.clone(), Value::from(k), Value::from(-k)]);
        }
        let cursor = run(&mut registry, 173, &[map.clone(), number(1.)]);
        let frame = [Some(cursor.clone()), Some(cursor.clone())];
        assert_eq!(cursor_word(&cursor, 6), Some(u64::from((-2i32) as u32)));
        assert!(cursor_window(&frame, 1, 2).is_none()); // alias outside the frame
        assert!(cursor_window(&frame, 0, 2).is_none()); // source first, same external owner
        assert!(cursor_window(&frame[..1], 0, 2).is_none());
        assert!(cursor_window_with_alias(&frame, 1, 2, 0).is_none());
        assert!(cursor_window_with_alias(&frame[..1], 0, 2, 0).is_none());
        drop(cursor);
        run(&mut registry, 164, &[map.clone(), Value::from(-2i32)]);
        run(&mut registry, 164, &[map.clone(), Value::from(4i32)]);
        assert!(cursor_window(&frame, 0, 0).is_none());
        assert!(cursor_window(&frame, 0, 4).is_none());
        let (ptr, word) = cursor_window_with_alias(&frame, 1, 2, 0).unwrap();
        assert_eq!(word, 3);
        // SAFETY: both compact rows stay live and unchanged for these reads.
        unsafe {
            assert_eq!(*ptr, 3);
            assert_eq!(*ptr.add(4), 5);
        }
        let alias = frame[0].as_ref().unwrap();
        assert_eq!(cursor_word(alias, 6), Some(6));
        run(&mut registry, 162, &[map.clone(), Value::from(7i32), Value::from(-7i32)]);
        assert!(cursor_window(&frame, 0, 1).is_some());
        run(&mut registry, 162, &[map, Value::from(8i32), Value::from(-8i32)]);
        assert_eq!(cursor_word(alias, 6), Some(8));
        assert_eq!(next(&mut registry, alias), (Value::Undefined, true));
    }

    #[test]
    fn public_cursor_window_counts_extra_local_owners_and_reads_value_column() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        for k in 0..4i32 {
            run(&mut registry, 162, &[map.clone(), Value::from(k), Value::from(-1 - k)]);
        }
        let cursor = run(&mut registry, 173, &[map.clone(), number(2.)]);
        let frame = [Some(cursor.clone()), None, Some(cursor.clone()), Some(cursor)];
        assert!(cursor_window_with_alias(&frame[..3], 2, 2, 0).is_none());
        let (ptr, word) = cursor_window_with_alias(&frame, 2, 2, 0).unwrap();
        assert_eq!(word, u32::MAX);
        // SAFETY: both rows remain live until the following deletion.
        unsafe { assert_eq!(*ptr.add(4), u32::MAX - 1); }
        run(&mut registry, 164, &[map, Value::from(0i32)]);
        assert_eq!(cursor_word(frame[3].as_ref().unwrap(), 6), Some(u64::from(u32::MAX - 2)));
    }

    #[test]
    fn complete_public_window_survives_deleted_tail_and_later_appends() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        for k in 0..6i32 {
            run(&mut registry, 162, &[map.clone(), Value::from(k), Value::from(-k)]);
        }
        let frame = [Some(run(&mut registry, 173, &[map.clone(), number(1.)]))];
        for k in [2i32, 5] {
            run(&mut registry, 164, &[map.clone(), Value::from(k)]);
        }
        assert!(cursor_window(&frame, 0, 5).is_none());
        let (ptr, first) = cursor_window(&frame, 0, 4).unwrap();
        assert_eq!(first, 0);
        // SAFETY: four compact rows remain unchanged for this read.
        assert_eq!(unsafe { *ptr.add(12) }, 4);
        let cursor = frame[0].as_ref().unwrap();
        assert_eq!(iterator(cursor).unwrap().borrow().next_sequence, 6);
        run(&mut registry, 162, &[map.clone(), Value::from(5i32), Value::from(9i32)]);
        assert_eq!(cursor_word(cursor, 6), Some(5));
        run(&mut registry, 165, &[map.clone()]);
        run(&mut registry, 162, &[map, Value::from(0i32), Value::from(9i32)]);
        assert_eq!(next(&mut registry, cursor), (Value::from(0i32), false));
        assert_eq!(next(&mut registry, cursor), (Value::Undefined, true));
    }

    #[test]
    fn public_cursor_relocates_within_consumed_prefix_after_delete_and_widen() {
        for removed in [0i32, 1, 2, 3, 6, 7, 8] {
            for payload in [Value::from(9i32), Value::from(i64::MAX), text("wide")] {
                let mut reg = values::Registry::default();
                let map = run(&mut reg, 160, &[]);
                for k in 0..8i32 {
                    run(&mut reg, 162, &[map.clone(), Value::from(k), Value::from(k)]);
                }
                let frame = [Some(run(&mut reg, 173, &[map.clone(), number(1.)]))];
                assert!(cursor_window(&frame, 0, 6).is_some());
                for k in 0..removed {
                    run(&mut reg, 164, &[map.clone(), Value::from(k)]);
                }
                // Later appends can grow the table and change its row layout.
                for k in 8..24i32 {
                    run(&mut reg, 162, &[map.clone(), Value::from(k), payload.clone()]);
                }
                let cursor = frame[0].as_ref().unwrap();
                for k in removed.max(6)..24 {
                    assert_eq!(next(&mut reg, cursor), (Value::from(k), false));
                }
                assert_eq!(next(&mut reg, cursor), (Value::Undefined, true));
            }
        }
    }

    #[test]
    fn lent_rows_require_the_mode_and_the_exact_lane_of_every_projected_column() {
        const PAIR: u16 = 0x100;
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        // An empty table has no lanes to check.
        assert_eq!(table_rows(&map, &number(0.), PAIR | 0x66).map(|rows| rows.1), Some(0));
        for (a, b) in [(-2i32, 10i32), (1, 3)] {
            run(&mut registry, 162, &[map.clone(), Value::from(a), Value::from(b)]);
        }
        for (mode, flags) in [
            (0., 6), (0., PAIR | 0x65), (0., PAIR | 0x56), (1., PAIR | 0x66), (1., 5), (2., 9),
            (3., 6), (4., 6), (0.5, PAIR | 0x66), (f64::NAN, PAIR | 0x66), (-1., PAIR | 0x66),
        ] {
            assert!(table_rows(&map, &number(mode), flags).is_none(), "{mode} {flags:x}");
        }
        assert!(table_rows(&map, &Value::from(0i32), PAIR | 0x66).is_none());
        for (mode, flags, words) in [
            (0., PAIR | 0x66, [-2i32, 10, 1, 3]), (3., PAIR, [-2, 10, 1, 3]), (1., 6, [-2, 10, 1, 3]),
            (2., 6, [10, 0, 3, 0]),
        ] {
            let (base, count, stride) = table_rows(&map, &number(mode), flags).unwrap();
            assert_eq!((count, stride), (2, 16));
            for row in 0..2 {
                // SAFETY: two unchanged compact rows with adjacent words.
                let word = |at: usize| unsafe { *base.add(row * 16 + at).cast::<i32>() };
                assert_eq!(word(0), words[row * 2]);
                if mode != 2. { assert_eq!(word(4), words[row * 2 + 1]); }
            }
        }
        // A 64-bit value widens both columns. The key keeps its own lane.
        let wide = run(&mut registry, 160, &[]);
        for i in 0..3i32 {
            run(&mut registry, 162, &[wide.clone(), Value::from(i - 1), number(f64::from(i) / 2.)]);
        }
        let (base, count, stride) = table_rows(&wide, &number(0.), PAIR | 0xa6).unwrap();
        assert_eq!((count, stride), (3, 24));
        // SAFETY: the last of three unchanged wide rows.
        unsafe {
            assert_eq!(*base.add(48).cast::<i32>(), 1);
            assert_eq!(base.add(56).cast::<f64>().read_unaligned(), 1.);
        }
        assert!(table_rows(&wide, &number(2.), 6).is_none());
        // Text, or a mixed column, needs the general entries.
        run(&mut registry, 162, &[wide.clone(), Value::from(9i32), Value::from(1i32)]);
        assert!(table_rows(&wide, &number(0.), PAIR | 0xa6).is_none());
        let iterator = run(&mut registry, 173, &[map, number(0.)]);
        assert!(table_rows(&iterator, &number(0.), PAIR | 0x66).is_none());
    }

    #[test]
    fn numeric_cursor_observes_alias_clear_and_does_not_consume_nonnumeric_values() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let alias = map.clone();
        run(&mut registry, 162, &[map.clone(), number(1.), number(3.)]);
        run(&mut registry, 162, &[map.clone(), number(2.), number(5.)]);
        let cursor = run(&mut registry, 173, &[map, number(2.)]);
        assert_eq!(cursor_numbers(&cursor, false).unwrap().0, 3.);
        run(&mut registry, 165, std::slice::from_ref(&alias));
        run(&mut registry, 162, &[alias.clone(), number(1.), Value::Undefined]);
        run(&mut registry, 162, &[alias, number(2.), number(-0.)]);
        assert_eq!(cursor_numbers(&cursor, false), None);
        assert_eq!(next(&mut registry, &cursor), (Value::Undefined, false));
        assert_eq!(cursor_numbers(&cursor, false).unwrap().0.to_bits(), (-0.0f64).to_bits());
        assert_eq!(next(&mut registry, &cursor), (Value::Undefined, true));
    }

    #[test]
    fn numeric_windows_require_exact_order_and_values() {
        for i in 0..MAX_ENTRIES {
            assert!(index_key(&number(i as f64), i));
            assert!(!index_key(&number(i as f64 + 0.25), i));
        }
        assert!(index_key(&number(-0.0), 0));
        assert!(!index_key(&number(f64::NAN), 0));
        for n in [-1., 1. + f64::EPSILON, 65536., f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(dense_index(n.to_bits()), None);
        }
        let mut registry = values::Registry::default();
        let m = run(&mut registry, 160, &[]);
        let sequence = [2.0, -0.0, f64::from_bits(0x7ff8_0000_0000_0001), -3.25];
        for (index, n) in sequence.iter().enumerate() {
            run(&mut registry, 162, &[m.clone(), number(index as f64), number(*n)]);
        }
        let (base, len, stride) = dense_window(&m, 161).unwrap();
        assert_eq!(len, sequence.len() as u32);
        for (index, n) in sequence.iter().enumerate() {
            // SAFETY: the owner is live and not mutated while reading this window.
            let bits = unsafe { base.add(index * stride as usize).cast::<f64>().read_unaligned() }.to_bits();
            assert_eq!(bits, n.to_bits());
        }
        assert!(dense_window(&m, 169).is_none());
        run(&mut registry, 162, &[m.clone(), number(2.0), Value::Undefined]);
        assert!(dense_window(&m, 161).is_none());
        assert_eq!(dense_window(&m, 163).unwrap().1, 4);
        run(&mut registry, 164, &[m.clone(), number(1.0)]);
        assert!(dense_window(&m, 163).is_none());
        run(&mut registry, 165, std::slice::from_ref(&m));
        run(&mut registry, 162, &[m.clone(), number(-0.0), number(-0.0)]);
        assert_eq!(dense_window(&m, 161).unwrap().1, 1);
        run(&mut registry, 162, &[m.clone(), number(1.5), number(2.0)]);
        assert!(dense_window(&m, 163).is_none());
    }

    #[test]
    fn native_numeric_probes_preserve_signed_zero_nan_payloads_and_wide_integers() {
        let samples = [
            0.0, -0.0, 1.0, -1.0, f64::INFINITY, f64::NEG_INFINITY, f64::MIN_POSITIVE,
            f64::from_bits(1), f64::from_bits(0x8000_0000_0000_0001),
            f64::from_bits(0x7ff0_0000_0000_0001), f64::from_bits(0xfff8_0000_0000_0042),
        ];
        let primitive = |kind, bits| Value::primitive(super::super::primitives::Primitive::new(kind, bits).unwrap());
        let single = |n: f64| primitive(9, (n as f32).to_bits() as u64);
        let double = |n: f64| primitive(10, n.to_bits());
        for a in samples {
            for b in samples {
                let equal = a == b || (a.is_nan() && b.is_nan());
                assert_eq!(same_value_zero(&number(a), &number(b)), equal);
                assert_eq!(same_value_zero(&double(a), &double(b)), equal);
                assert_eq!(same_value_zero(&double(a), &number(b)), equal);
                assert_eq!(same_value_zero(&single(a), &single(b)), a as f32 == b as f32 || (a.is_nan() && b.is_nan()));
                if equal {
                    assert_eq!(slot(&number(a), 255), slot(&double(b), 255));
                }
            }
        }

        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        let set = run(&mut registry, 167, &[]);
        let nan = f64::from_bits(0xfff8_0000_0000_0100);
        registry.table_set(table, &single(-0.0), &number(4.0), 0).unwrap();
        registry.table_set(table, &double(nan), &number(5.0), 0).unwrap();
        registry.table_set(table, &primitive(7, (1 << 53) + 1), &number(6.0), 0).unwrap();
        run(&mut registry, 168, &[set.clone(), number(nan)]);
        for n in 1..32 {
            let key = number(n as f64);
            registry.table_set(table, &key, &key, 0).unwrap();
            run(&mut registry, 168, &[set.clone(), key]);
            assert_eq!(lookup_number::<161>(&owner, 0.0).unwrap(), number(4.0));
            assert_eq!(lookup_number::<161>(&owner, f64::NAN).unwrap(), number(5.0));
            assert_eq!(lookup_number::<163>(&owner, (1u64 << 53) as f64).unwrap(), Value::Bool(false));
            assert_eq!(lookup_number::<169>(&set, f64::NAN).unwrap(), Value::Bool(true));
        }
        assert!(lookup_number::<169>(&owner, 1.0).is_err());
        assert!(lookup_number::<161>(&set, 1.0).is_err());
    }

    #[test]
    fn projected_cursor_tracks_mutations_and_declines_payload_growth_without_advancing() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        let obj = run(&mut registry, 0, &[Value::Null]);
        for key in 1..=8 {
            registry.table_set(table, &number(key as f64), &obj, 0).unwrap();
        }
        let it = run(&mut registry, 173, &[owner.clone(), number(0.0)]);
        let alias = it.clone();
        // A complete pair requires an array, never return just its key.
        assert_eq!(scalar_cursor::<214>(&it), None);
        assert_eq!(scalar_cursor::<216>(&it), Some(number(1.0)));
        assert_eq!(registry.cursor::<217>(&alias, 0).unwrap(), obj);
        run(&mut registry, 164, &[owner.clone(), number(1.0)]);
        assert!(registry.cursor::<217>(&alias, 0).is_err());
        assert_eq!(scalar_cursor::<216>(&alias), Some(number(2.0)));
        run(&mut registry, 165, &[owner.clone()]);
        registry.table_set(table, &text("key"), &obj, 0).unwrap();
        assert_eq!(scalar_cursor::<216>(&it), None);
        assert!(registry.cursor::<216>(&it, usize::MAX).is_err());
        assert_eq!(registry.cursor::<216>(&alias, 0).unwrap(), text("key"));
        registry.table_set(table, &number(8.0), &obj, 0).unwrap();
        assert_eq!(scalar_cursor::<216>(&it), Some(number(8.0)));
        assert_eq!(scalar_cursor::<216>(&it), Some(Value::Undefined));
        registry.table_set(table, &number(9.0), &obj, 0).unwrap();
        assert_eq!(registry.cursor::<215>(&alias, 0).unwrap(), Value::Bool(true));
        assert_eq!(registry.cursor::<216>(&it, 0).unwrap(), Value::Undefined);
        let values = run(&mut registry, 173, &[owner, number(2.)]);
        assert_eq!(scalar_cursor::<214>(&values), Some(obj));
        let set = run(&mut registry, 167, &[]);
        run(&mut registry, 168, &[set.clone(), Value::Undefined]);
        let keys = run(&mut registry, 173, &[set, number(0.)]);
        assert_eq!(scalar_cursor::<214>(&keys), Some(Value::Undefined));
        assert_eq!(registry.cursor::<215>(&keys, 0).unwrap(), Value::Bool(false));
        assert_eq!(scalar_cursor::<214>(&keys), Some(Value::Undefined));
        assert_eq!(registry.cursor::<215>(&keys, 0).unwrap(), Value::Bool(true));
    }
    #[test]
    fn indexed_bigint_keys_match_across_fixed_and_owner_local_storage() {
        use crate::bigint::{BigInt, MAX_BYTES};
        static WIRE: &[u8] = &{
            let mut bytes = [0xff; MAX_BYTES + 3];
            bytes[0] = 1;
            bytes[1] = 0;
            bytes[2] = 2;
            bytes
        };
        static WIDE: &[&[u8]] = &[WIRE];
        let fixed = BigInt::linked(WIRE, WIDE, &mut 0);
        let owned = BigInt::from_bytes(1, &WIRE[3..]).unwrap();
        assert_eq!(fixed.bits(), 4096);
        assert!(fixed.sub(&BigInt::from_i64(1)).is_err());
        let adjacent = Value::BigInt(owned.add(&BigInt::from_i64(1)).unwrap());
        let (fixed, owned) = (Value::BigInt(fixed), Value::BigInt(owned));
        let mut registry = values::Registry::default();
        let m = run(&mut registry, 160, &[]);
        let s = run(&mut registry, 167, &[]);
        for i in 0..32 {
            let key = number(i as f64);
            registry.table_set(map(&m).unwrap(), &key, &key, 0).unwrap();
            registry.table_set(set(&s).unwrap(), &key, &Value::Undefined, 0).unwrap();
        }
        let table = map(&m).unwrap();
        registry.table_set(table, &fixed, &number(1.), 0).unwrap();
        registry.table_set(set(&s).unwrap(), &owned, &Value::Undefined, 0).unwrap();
        assert!(!table.borrow().slots.is_empty() && !set(&s).unwrap().borrow().slots.is_empty());
        assert_eq!(lookup::<161>(&m, &owned).unwrap(), number(1.));
        assert_eq!(lookup::<169>(&s, &fixed).unwrap(), Value::Bool(true));
        assert_eq!(lookup::<161>(&m, &adjacent).unwrap(), Value::Undefined);
        assert_eq!(lookup::<169>(&s, &adjacent).unwrap(), Value::Bool(false));
        let charge = registry.storage_bytes();
        registry.table_set(table, &owned, &number(2.), 0).unwrap();
        assert_eq!(lookup::<161>(&m, &fixed).unwrap(), number(2.));
        assert_eq!(registry.storage_bytes(), charge);
    }

    #[test]
    fn fresh_cursor_registration_reuses_only_dead_slots_and_checks_exact_quota() {
        let mut reg = values::Registry::default();
        let owner = reg.new_table(false, 0).unwrap();
        let other = reg.new_table(true, 0).unwrap();
        let abandoned = Rc::downgrade(map(&owner).unwrap());
        drop(owner);
        let live = reg.new_table(false, 0).unwrap();
        assert_eq!(reg.tables.len(), 2);
        assert!(abandoned.upgrade().is_none());
        let a = reg.new_iterator(&live, &number(-0.0), 0).unwrap();
        let b = reg.new_iterator(&other, &number(1.0), 0).unwrap();
        let alias = b.clone();
        let abandoned = Rc::downgrade(iterator(&a).unwrap());
        drop((a, b));
        let c = reg.new_iterator(&live, &number(2.0), 0).unwrap();
        assert_eq!(reg.iterators.len(), 2);
        assert!(abandoned.upgrade().is_none());
        assert!(!Rc::ptr_eq(iterator(&alias).unwrap(), iterator(&c).unwrap()));
        assert_eq!(iterator(&alias).unwrap().borrow().mode, 1);
        drop(c);
        let room = crate::MAX_STRING_STORAGE_BYTES - reg.storage_bytes() - std::mem::size_of::<Iterator>();
        assert!(reg.new_iterator(&live, &number(3.0), room + 1).is_err());
        let c = reg.new_iterator(&live, &number(3.0), room).unwrap();
        assert_eq!(iterator(&c).unwrap().borrow().mode, 3);
        let mut old = c;
        for _ in 0..128 {
            old = reg.new_iterator(&live, &number(4.0), 0).unwrap();
            assert_eq!(iterator(&old).unwrap().borrow().mode, 4);
            assert!(reg.iterators.len() <= 3);
        }
        for mode in [number(f64::NAN), number(f64::NEG_INFINITY), number(2.5), number(5.0),
            number(f64::from_bits(1.0f64.to_bits() + 1)), Value::from(1i32)] {
            assert!(reg.new_iterator(&live, &mode, 0).is_err());
        }
        assert_eq!(iterator(&old).unwrap().borrow().mode, 4);
    }

    #[test]
    fn compact_reservations_charge_only_normal_growth_and_preserve_mutations() {
        let mut registry = values::Registry::default();
        let m = run(&mut registry, 160, &[]);
        let table = map(&m).unwrap();
        let initial = registry.storage_bytes();
        for n in 0..256i32 {
            registry.table_set_hint(table, &Value::from(n), &Value::from(n + 1), 0, 256).unwrap();
            let len = (n + 1) as usize;
            let charged = entry_capacity(len);
            assert_eq!(registry.storage_bytes(), initial + charged * std::mem::size_of::<Entry>());
            let state = table.borrow();
            let Entries::Compact { rows, .. } = &state.entries else { panic!("missing compact rows") };
            assert_eq!(rows.capacity(), 256);
            assert_eq!(state.charged_capacity(), charged);
        }

        let other = run(&mut registry, 160, &[]);
        let table = map(&other).unwrap();
        registry.table_set_hint(table, &Value::from(0i32), &Value::from(1i32), 0, 256).unwrap();
        let before = registry.storage_bytes();
        registry.table_set(table, &Value::from(0i32), &Value::Null, 0).unwrap();
        assert_eq!(registry.storage_bytes(), before);
        assert_eq!(table.borrow().entries.capacity(), 1);
        assert_eq!(lookup::<161>(&other, &Value::from(0i32)).unwrap(), Value::Null);
    }

    #[test]
    fn inline_set_holes_reinsertion_and_clear_preserve_cursor_identity() {
        let mut reg = values::Registry::default();
        let owner = reg.new_table(true, 0).unwrap();
        let table = set(&owner).unwrap();
        let base = reg.storage_bytes();
        for i in 0..32i32 {
            reg.table_set_hint(table, &Value::from(i), &Value::Undefined, 0, 32).unwrap();
            assert_eq!(reg.storage_bytes(), base + entry_capacity(i as usize + 1) * std::mem::size_of::<Entry>());
        }
        assert!(matches!(&table.borrow().entries, Entries::SmallSet(s) if s.live() == u64::from(u32::MAX)));
        assert!(table_rows(&owner, &number(0.), 5).is_none());
        let (words, count, stride) = table_rows(&owner, &number(0.), 6).unwrap();
        assert_eq!((count, stride), (32, 16));
        for i in 0..32 {
            // SAFETY: The lent window has 32 immutable keys with stride 16.
            assert_eq!(unsafe { *words.cast::<u32>().add(i * 4) }, i as u32);
        }
        let it = run(&mut reg, 173, &[owner.clone(), number(0.)]);
        assert_eq!(cursor_word(&it, 6), Some(0));
        for key in [0i32, 1, 17, 30] {
            assert_eq!(run(&mut reg, 170, &[owner.clone(), Value::from(key)]), Value::Bool(true));
        }
        let after_delete = run(&mut reg, 173, &[owner.clone(), number(0.)]);
        assert!(table_rows(&owner, &number(0.), 6).is_none());
        assert_eq!(cursor_word(&it, 6), Some(2));
        assert_eq!(cursor_word(&after_delete, 6), Some(2));
        assert_eq!(table.borrow().find(&Value::from(31u32)), Some(27));
        assert_eq!(table.borrow().find(&Value::from(17i32)), None);
        run(&mut reg, 168, &[owner.clone(), Value::from(1i32)]);
        assert!(matches!(table.borrow().entries, Entries::Compact { .. }));
        for key in (3..=31u64).filter(|i| *i != 17 && *i != 30).chain([1]) {
            assert_eq!(cursor_word(&it, 6), Some(key));
        }
        assert_eq!(next(&mut reg, &it), (Value::Undefined, true));
        run(&mut reg, 171, &[owner.clone()]);
        run(&mut reg, 168, &[owner, text("ok")]);
        assert_eq!(next(&mut reg, &after_delete), (text("ok"), false));
    }

    #[test]
    fn inline_set_density_distinguishes_tail_deletions_from_holes_across_both_words() {
        let mask = |n: u32| u64::MAX.checked_shr(64 - n).unwrap_or(0);
        for end in 0..=64 {
            for len in 0..=end {
                let removed = mask(end) ^ mask(len);
                let dense = |bits: u64| entries::SmallSet {
                    removed: [bits as u32, (bits >> 32) as u32],
                    len: len as u8, keys: 6, capacity: 64,
                }.dense();
                assert!(dense(removed));
                if len != 0 && len < end {
                    // Restore the first removed key and delete its predecessor.
                    assert!(!dense(removed ^ (1 << len) ^ (1 << (len - 1))));
                }
            }
        }
    }

    #[test]
    fn sparse_inline_set_lookup_and_iteration_match_live_keys_even_beyond_the_tail() {
        for end in 0..=64u32 {
            let prefix = u64::MAX.checked_shr(64 - end).unwrap_or(0);
            for pattern in [0, u64::MAX, 0xaaaa_aaaa_aaaa_aaaa, 0xf001_8000_0000_ffff,
                0x0000_0000_ffff_ffff, 0x7fff_ffff_ffff_ffff] {
                let holes = prefix & pattern;
                let live = prefix & !holes;
                let entries = Entries::SmallSet(entries::SmallSet {
                    removed: [holes as u32, (holes >> 32) as u32],
                    len: live.count_ones() as u8, keys: 6, capacity: 64,
                });
                let mut rank = 0;
                for key in 0..=64 {
                    assert_eq!(entries.position(usize::MAX, key as u64), rank);
                    if key < 64 && live & (1 << key) != 0 {
                        assert_eq!(entries.find_sorted(key), Some(rank));
                        assert_eq!(entries.sequence(rank), key as u64);
                        rank += 1;
                    } else {
                        assert_eq!(entries.find_sorted(key), None);
                    }
                }
            }
        }
    }

    #[test]
    fn full_inline_set_crosses_bit_words_and_retains_sequence_after_deleting_ends() {
        let mut reg = values::Registry::default();
        let owner = reg.new_table(true, 0).unwrap();
        let table = set(&owner).unwrap();
        let initial = reg.storage_bytes();
        for i in 0..64i32 {
            reg.table_set_hint(table, &Value::from(i), &Value::Undefined, 0, 64).unwrap();
        }
        assert!(matches!(&table.borrow().entries, Entries::SmallSet(s) if s.live() == u64::MAX));
        assert_eq!(reg.storage_bytes(), initial + 64 * std::mem::size_of::<Entry>());
        let frame = [Some(run(&mut reg, 173, &[owner.clone(), number(0.)]))];
        let cursor = frame[0].as_ref().unwrap();
        assert_eq!(cursor_window(&frame, 0, 31).unwrap().1, 0);
        assert!(cursor_window(&frame, 0, 34).is_none());
        let (words, first) = cursor_window(&frame, 0, 33).unwrap();
        assert_eq!(first, 31);
        // SAFETY: The immutable checked window includes 33 keys at stride 16.
        for i in 0..33 { assert_eq!(unsafe { *words.add(i * 4) }, 31 + i as u32); }
        for key in [63i32, 0, 31, 32, 33, 61] {
            assert_eq!(run(&mut reg, 170, &[owner.clone(), Value::from(key)]), Value::Bool(true));
            assert_eq!(table.borrow().find(&Value::from(key)), None);
        }
        let expected = (1..=62u32).filter(|i| !matches!(*i, 31..=33 | 61));
        for (i, key) in expected.clone().enumerate() {
            assert_eq!(table.borrow().find(&Value::from(key)), Some(i));
        }
        let sparse = [Some(run(&mut reg, 173, &[owner.clone(), number(0.)]))];
        assert!(cursor_window(&sparse, 0, 2).is_none());
        run(&mut reg, 168, &[owner, Value::from(32i32)]);
        assert_eq!(cursor_word(cursor, 6), Some(32));
        assert_eq!(cursor_word(cursor, 6), None);
        for key in expected.chain([32]) {
            assert_eq!(cursor_word(sparse[0].as_ref().unwrap(), 6), Some(u64::from(key)));
        }
    }

    #[test]
    fn unhinted_prefix_promotes_only_after_row_65_is_admitted() {
        let mut reg = values::Registry::default();
        let owner = reg.new_table(true, 0).unwrap();
        let table = set(&owner).unwrap();
        for key in 0..64u32 {
            reg.table_set(table, &Value::from(key), &Value::Undefined, 0).unwrap();
        }
        let initial = reg.storage_bytes();
        let row = std::mem::size_of::<Entry>();
        let room = crate::MAX_STRING_STORAGE_BYTES - initial - row;
        let key = Value::from(64u32);
        assert!(reg.table_set(table, &key, &Value::Undefined, room + 1).is_err());
        assert!(matches!(&table.borrow().entries, Entries::SmallSet(s) if s.live() == u64::MAX));
        assert_eq!(table.borrow().next_sequence, 64);
        assert_eq!(reg.storage_bytes(), initial);
        reg.table_set(table, &key, &Value::Undefined, room).unwrap();
        assert_eq!(reg.storage_bytes(), initial + row);
        let t = table.borrow();
        assert_eq!(t.next_sequence, 65);
        assert!(matches!(&t.entries, Entries::Compact { keys: 5, values: 0, .. }));
        for i in 0..65 {
            assert_eq!(t.entries.sequence(i), i as u64);
            assert_eq!(t.find(&Value::from(i as u32)), Some(i));
        }
    }

    #[test]
    fn inline_set_keeps_quota_and_handles_overruns_and_mixed_rows() {
        for clear in [true, false] {
            let mut reg = values::Registry::default();
            let owner = reg.new_table(true, 0).unwrap();
            let table = set(&owner).unwrap();
            let row = std::mem::size_of::<Entry>();
            let quota = crate::MAX_STRING_STORAGE_BYTES - reg.storage_bytes();
            for i in 0..8u32 {
                let key = Value::from(i);
                let other = quota - (i as usize + 1) * row;
                assert!(reg.table_set_hint(table, &key, &Value::Undefined, other + 1, 8).is_err());
                assert_eq!(table.borrow().next_sequence, u64::from(i));
                reg.table_set_hint(table, &key, &Value::Undefined, other, 8).unwrap();
                assert_eq!(table.borrow().charged_capacity(), i as usize + 1);
            }
            let it = run(&mut reg, 173, &[owner.clone(), number(2.)]);
            assert_eq!(cursor_word(&it, 5), Some(0));
            if clear {
                run(&mut reg, 171, &[owner.clone()]);
                run(&mut reg, 168, &[owner, text("new")]);
                assert_eq!(next(&mut reg, &it), (text("new"), false));
            } else {
                run(&mut reg, 168, &[owner.clone(), Value::from(8u32)]);
                for key in 1..=8 { assert_eq!(cursor_word(&it, 5), Some(key)); }
                run(&mut reg, 168, &[owner, text("last")]);
                assert_eq!(next(&mut reg, &it), (text("last"), false));
            }
        }
    }

    #[test]
    fn compact_first_and_later_inserts_bound_once_and_only_reserve_on_first_write() {
        let mut reg = values::Registry::default();
        for is_set in [false, true] {
            for count in [8, 64, 256] {
                let owner = reg.new_table(is_set, 0).unwrap();
                let table = if is_set { set(&owner) } else { map(&owner) }.unwrap();
                let initial = reg.storage_bytes();
                let mut used = initial;
                let mut checks = 0;
                let mut reserves = 0;
                for i in 0..count {
                    let key = Value::from(i as i32);
                    let value = if is_set { Value::Undefined } else { Value::from(i as i32 + 1) };
                    reg.table_set_budgeted(table, &key, &value, |growth| {
                        checks += 1;
                        used += growth.unwrap();
                        None
                    }, || { reserves += 1; count }).unwrap();
                    assert_eq!(used, initial + entry_capacity(i + 1) * std::mem::size_of::<Entry>());
                    assert_eq!(used, reg.storage_bytes());
                    assert_eq!(table.borrow().entries.capacity(), count);
                }
                assert_eq!((checks, reserves), (count, 1));
            }
        }
    }

    #[test]
    fn compact_first_row_and_growth_past_hint_preserve_payload_and_quota() {
        for is_set in [false, true] {
            let mut registry = values::Registry::default();
            let owner = registry.new_table(is_set, 0).unwrap();
            let table = if is_set { set(&owner) } else { map(&owner) }.unwrap();
            let initial = registry.storage_bytes();
            let quota = crate::MAX_STRING_STORAGE_BYTES - initial;
            let row = std::mem::size_of::<Entry>();
            let key = Value::from(0u32);
            let value = if is_set { Value::Undefined } else { Value::from(-0.0f32) };
            assert!(registry.table_set_budgeted(table, &key, &value, |_| Some(quota - row + 1),
                || panic!("reservation before the quota check")).is_err());
            assert!(table.borrow().fresh());
            assert_eq!(table.borrow().entries.capacity(), 0);
            for i in 0..8u32 {
                let item = if is_set || i == 0 { value.clone() } else { Value::from(f32::from_bits(0x7fc0_0000 + i)) };
                // Force a physical retry at row two, then an exact quota
                // charge for rows three, five, six and seven.
                registry.table_set_hint(table, &Value::from(i), &item, quota - (i as usize + 1) * row, 1).unwrap();
                let t = table.borrow();
                if is_set && i == 0 {
                    assert!(matches!(&t.entries, Entries::SmallSet(s) if s.keys == 5 && s.live() == 1));
                    assert_eq!(t.next_sequence, 1);
                    assert_eq!(t.charged_capacity(), 1);
                    continue;
                }
                let Entries::Compact { rows, keys: 5, values } = &t.entries else { panic!("expected compact u32 keys") };
                assert_eq!(*values, if is_set { 0 } else { 9 });
                assert_eq!(t.next_sequence, u64::from(i) + 1);
                assert_eq!(t.charged_capacity(), i as usize + 1);
                let entry = &rows[i as usize];
                assert_eq!((entry.sequence, entry.key), (u64::from(i), i));
                assert_eq!(entry.value, if is_set { 0 } else if i == 0 { (-0.0f32).to_bits() } else { 0x7fc0_0000 + i });
            }
            assert_eq!(registry.storage_bytes(), initial + 8 * row);
        }
    }

    #[test]
    fn private_i32_fill_keeps_reserved_storage_and_wraps_values() {
        for count in [8, 64, 256] {
            let mut registry = values::Registry::default();
            let owner = registry.new_table(false, 0).unwrap();
            let table = map(&owner).unwrap();
            registry.table_set_hint(table, &Value::from(0i32), &Value::from(1i32), 0, count).unwrap();
            let used = registry.storage_bytes();
            let mut t = table.borrow_mut();
            let Entries::Compact { rows, .. } = &t.entries else { panic!() };
            let base = rows.as_ptr();
            let growth = t.fill_private_i32(&registry, used, count, u32::MAX, false).unwrap();
            let Entries::Compact { rows, .. } = &t.entries else { panic!() };
            assert_eq!(rows.as_ptr(), base);
            assert_eq!(rows.len(), count);
            for (k, row) in rows.iter().enumerate() {
                assert_eq!((row.sequence, row.key, row.value), (k as u64, k as u32, 1u32.wrapping_sub(k as u32)));
            }
            drop(t);
            assert_eq!(registry.storage_bytes(), used + growth);
        }
    }

    #[test]
    fn words_added_to_an_emptied_table_still_mark_its_values_as_mixed() {
        let mut registry = values::Registry::default();
        let owner = registry.new_table(false, 0).unwrap();
        let table = map(&owner).unwrap();
        let used = registry.storage_bytes();
        let insert = |key: u32| {
            assert!(table.borrow_mut().insert_i32(&registry, used, key, key + 1, false, 0).is_some());
        };
        insert(0);
        table.borrow_mut().remove(0);
        insert(0);
        insert(1);
        // Widening keeps the second word. A window of binary64 payloads
        // must not reinterpret it, even though the first row qualifies.
        registry.table_set(table, &Value::from(0i32), &Value::Number(1.5), 0).unwrap();
        assert!(dense_window(&owner, 161).is_none());
        assert_eq!(lookup::<161>(&owner, &Value::from(1i32)).unwrap(), Value::from(2i32));
    }

    #[test]
    fn reserved_i32_rows_keep_charge_order_and_refuse_before_mutation() {
        for (is_set, hint) in [(false, 8), (true, 8), (true, 64)] {
            let mut registry = values::Registry::default();
            let owner = registry.new_table(is_set, 0).unwrap();
            let table = if is_set { set(&owner) } else { map(&owner) }.unwrap();
            let item = if is_set { Value::Undefined } else { Value::from(-1i32) };
            registry.table_set_hint(table, &Value::from(0i32), &item, 0, hint).unwrap();
            let mut used = registry.storage_bytes();
            let row = std::mem::size_of::<Entry>();
            let pressure = crate::MAX_STRING_STORAGE_BYTES * 3 / 4;
            for i in 1..hint {
                let delta = (entry_capacity(i + 1) - entry_capacity(i)) * row;
                let mut t = table.borrow_mut();
                assert_eq!(t.insert_i32(&registry, pressure - delta, i as u32, 0, is_set, 0), None);
                assert_eq!(t.next_sequence, i as u64);
                assert_eq!(t.entries.len(), i);
                let word = if is_set { 0 } else { (-(i as i32)) as u32 };
                assert_eq!(t.insert_i32(&registry, used, i as u32, word, is_set, 0), Some(delta));
                used += delta;
                drop(t);
                assert_eq!(registry.storage_bound(), used);
                assert_eq!(registry.storage_bytes(), used);
            }
            let mut t = table.borrow_mut();
            // Another key needs the index or a promotion, and a step past
            // the inline prefix or the reservation needs quota first.
            assert_eq!(t.insert_i32(&registry, used, u32::MAX, 0, is_set, 0), None);
            assert_eq!(t.insert_i32(&registry, pressure, hint as u32, 0, is_set, 0), None);
            // A full table may still be updated. Refuse an overwrite at
            // pressure without touching the old payload or sequence.
            assert_eq!(t.insert_i32(&registry, pressure, 1, 42, is_set, 0), None);
            if !is_set {
                let Entries::Compact { rows, .. } = &t.entries else { panic!() };
                assert_eq!(rows[1].value, u32::MAX);
            }
            assert_eq!(t.insert_i32(&registry, used, 1, 42, is_set, 0), Some(0));
            assert_eq!(t.next_sequence, hint as u64);
            assert_eq!(t.entries.len(), hint);
            drop(t);
            if !is_set {
                assert_eq!(lookup::<161>(&owner, &Value::from(1i32)).unwrap(), Value::from(42i32));
            }
            let mut t = table.borrow_mut();
            t.remove(1);
            assert_eq!(t.insert_i32(&registry, used, 1, 0, is_set, 0), None);
            assert_eq!(t.next_sequence, hint as u64);
        }
    }

    #[test]
    fn preallocated_dense_writes_keep_exact_charge_and_sequence_on_quota_failure() {
        let mut registry = values::Registry::default();
        let m = run(&mut registry, 160, &[]);
        let table = map(&m).unwrap();
        for i in 0..4i32 {
            registry.table_set_hint(table, &Value::from(i), &Value::from(i), 0, 32).unwrap();
        }
        let key = Value::from(4i32);
        let good = Value::from(-4i32);
        let bytes = registry.storage_bytes();
        let room = crate::MAX_STRING_STORAGE_BYTES - bytes;
        {
            let t = table.borrow();
            assert!(t.dense_row(&key, &good).is_some());
            assert!(t.dense_row(&Value::from(3i32), &good).is_none());
            assert!(t.dense_row(&key, &Value::Null).is_none());
            assert!(t.dense_row(&Value::from(4u32), &good).is_none());
        }
        assert!(registry.table_set(table, &key, &good, room).is_err());
        assert_eq!(table.borrow().next_sequence, 4);
        assert_eq!(registry.storage_bytes(), bytes);
        registry.table_set(table, &key, &good, room - std::mem::size_of::<Entry>()).unwrap();
        assert_eq!(table.borrow().next_sequence, 5);
        assert_eq!(table.borrow().charged_capacity(), 5);
        assert_eq!(lookup::<161>(&m, &key).unwrap(), good);
    }

    // Time only capacity changes on the host. The exact control keeps
    // the same logical charges and row contents. Neither run calls insert.
    // Allocation latency and whether realloc moves storage are host-specific.
    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn ng2_growth_only_tracks_compact_reservations_against_exact_charge() {
        for geometric in [false, true] {
            let mut rows = Vec::<entries::Words>::new();
            let mut capacities = Vec::new();
            let mut elapsed = std::time::Duration::ZERO;
            for n in 1..=8192 {
                let charged = entry_capacity(n);
                let old = rows.capacity();
                if charged > old {
                    let start = std::time::Instant::now();
                    if geometric {
                        growth::reserve(&mut rows, charged, n, 0).unwrap();
                    } else {
                        rows.try_reserve_exact(charged - rows.len()).unwrap();
                    }
                    elapsed += start.elapsed();
                    let cap = rows.capacity();
                    assert!(cap >= charged && (cap - old) * std::mem::size_of::<entries::Words>() <= 32 * 1024);
                    capacities.push(cap);
                }
                rows.push(entries::Words { sequence: n as u64, key: n as u32, value: 0 });
            }
            if geometric {
                assert_eq!(capacities, [1, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 3072, 4608, 6656, 8704]);
            } else {
                assert_eq!(capacities.len(), 1027);
            }
            assert!(rows.iter().enumerate().all(|(i, row)| row.sequence == (i + 1) as u64));
            eprintln!("host spare growth={geometric}, {} reservations in {elapsed:?}", capacities.len());
        }
    }

    #[cfg(not(target_os = "espidf"))]
    #[test]
    fn ng2_growth_after_deletion_reuses_charge_but_never_spends_spare_as_quota() {
        for is_set in [false, true] {
            let mut reg = values::Registry::default();
            let owner = reg.new_table(is_set, 0).unwrap();
            let table = if is_set { set(&owner) } else { map(&owner) }.unwrap();
            let value = if is_set { Value::Undefined } else { Value::from(7i32) };
            for key in 0..88i32 {
                reg.table_set(table, &Value::from(key), &value, 0).unwrap();
            }
            let physical = table.borrow().entries.capacity();
            assert!(physical > 88);
            let charged = reg.storage_bytes();
            let full = crate::MAX_STRING_STORAGE_BYTES - charged;
            // Remove a predecessor and the tail. No quota remains for a
            // hash index, but both previously charged rows are reusable.
            table.borrow_mut().remove(87);
            table.borrow_mut().remove(3);
            for key in [100i32, 101] {
                reg.table_set(table, &Value::from(key), &value, full).unwrap();
            }
            assert_eq!(reg.storage_bytes(), charged);
            let next = Value::from(102i32);
            let row = std::mem::size_of::<Entry>();
            assert!(reg.table_set(table, &next, &value, full - row + 1).is_err());
            assert_eq!(table.borrow().next_sequence, 90);
            assert_eq!(table.borrow().find(&next), None);
            reg.table_set(table, &next, &value, full - row).unwrap();
            assert_eq!(reg.storage_bytes(), charged + row);
            let t = table.borrow();
            assert_eq!((t.entries.capacity(), t.charged_capacity()), (physical, 89));
            assert_eq!(t.find(&next), Some(88));
            assert_eq!(t.entries.sequence(88), 90);
        }
    }

    #[test]
    fn large_hints_limit_physical_growth_and_keep_logical_quota() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        let initial = registry.storage_bytes();
        for i in 0..2050i32 {
            registry.table_set_hint(table, &Value::from(i), &Value::from(i), 0, 4096).unwrap();
            if i == 0 { assert_eq!(table.borrow().entries.capacity(), 2048); }
        }
        assert_eq!(table.borrow().entries.capacity(), 3072);
        assert_eq!(table.borrow().charged_capacity(), 2056);
        assert_eq!(registry.storage_bytes(), initial + 2056 * std::mem::size_of::<Entry>());
        registry.table_set(table, &Value::from(2i32), &Value::Null, 0).unwrap();
        assert_eq!(table.borrow().charged_capacity(), 2056);
        assert_eq!(lookup::<161>(&owner, &Value::from(2049i32)).unwrap(), Value::from(2049i32));
    }

    #[test]
    fn wide_windows_preserve_exact_words_and_decline_mismatches_without_advancing() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        let values = [u64::MAX, (1u64 << 53) + 1];
        for (i, v) in values.into_iter().enumerate() {
            registry.table_set(table, &Value::from(i as i32), &Value::from(v), 0).unwrap();
        }
        assert!(dense_window(&owner, 161 | (6 << 16)).is_none());
        let (first, count, stride) = dense_window(&owner, 161 | (7 << 16)).unwrap();
        assert_eq!((count, stride), (2, 24));
        // SAFETY: the table remains owned and unmodified for both reads.
        assert_eq!(unsafe { first.add(stride as usize).cast::<u64>().read_unaligned() }, values[1]);
        let it = run(&mut registry, 173, &[owner.clone(), number(2.)]);
        assert!(table_rows(&owner, &number(2.), 8).is_none());
        let (base, len, stride) = table_rows(&owner, &number(2.), 7).unwrap();
        assert_eq!((len, stride), (2, 24));
        // SAFETY: the first value of two unchanged wide rows.
        assert_eq!(unsafe { base.cast::<u64>().read_unaligned() }, values[0]);
        for value in values { assert_eq!(scalar_cursor::<214>(&it), Some(Value::from(value))); }
        // A cursor can still see an insertion before its exhaustion step.
        run(&mut registry, 165, &[owner.clone()]);
        registry.table_set(table, &Value::from(0i32), &Value::from(41u64), 0).unwrap();
        assert_eq!(scalar_cursor::<214>(&it), Some(Value::from(41u64)));
        assert_eq!(scalar_cursor::<214>(&it), Some(Value::Undefined));
    }

    #[test]
    fn compact_word_tables_preserve_quota_order_and_exact_widening() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        let initial = registry.storage_bytes();
        for n in 0..16i32 {
            registry.table_set(table, &Value::from(n), &Value::from(-n), 0).unwrap();
        }
        assert!(matches!(&table.borrow().entries, Entries::Compact { keys: 6, values: 6, .. }));
        assert_eq!(registry.storage_bytes(), initial + 16 * std::mem::size_of::<Entry>());
        assert!(dense_window(&owner, 161).is_none()); // Never expose i32 rows as doubles.
        assert!(dense_window(&owner, 161 | (5 << 16)).is_none());
        let (words, count, stride) = dense_window(&owner, 161 | (6 << 16)).unwrap();
        assert_eq!((count, stride), (16, 16));
        // The table remains owned, dense and unmodified for this read.
        assert_eq!(unsafe { words.add(3 * stride as usize).cast::<i32>().read() }, -3);
        let it = run(&mut registry, 173, &[owner.clone(), number(3.)]);
        assert_eq!(scalar_cursor::<216>(&it), Some(Value::from(0i32)));
        assert_eq!(registry.cursor::<217>(&it, 0).unwrap(), Value::from(0i32));
        assert_eq!(run(&mut registry, 164, &[owner.clone(), number(0.)]), Value::Bool(true));
        registry.table_set(table, &Value::from(0i32), &Value::from(42i32), 0).unwrap();
        assert!(!table.borrow().slots.is_empty());
        registry.table_set(table, &number(1.), &Value::from(-21i32), 0).unwrap();
        assert!(matches!(&table.borrow().entries, Entries::Compact { .. }));
        let quota = super::super::MAX_STRING_STORAGE_BYTES - registry.storage_bytes();
        assert!(registry.table_set(table, &number(2.), &text("a"), quota).is_err());
        assert!(matches!(&table.borrow().entries, Entries::Compact { .. }));
        assert!(matches!(lookup::<161>(&owner, &number(2.)).unwrap(),
            Value::Primitive(6, bits) if bits.0 == u64::from((-2i32) as u32)));
        let wide = Value::from((1u64 << 62) + 3);
        registry.table_set(table, &number(2.), &wide, 0).unwrap();
        assert!(matches!(&table.borrow().entries, Entries::General(_)));
        for n in (1..16i32).chain([0]) {
            let key = scalar_cursor::<216>(&it).unwrap();
            assert!(matches!(key, Value::Primitive(6, bits) if bits.0 == n as u64));
            let expected = match n { 0 => Value::from(42i32), 1 => Value::from(-21i32),
                2 => wide.clone(), _ => Value::from(-n) };
            assert_eq!(registry.cursor::<217>(&it, 0).unwrap(), expected);
            assert_eq!(lookup::<161>(&owner, &number(n as f64)).unwrap(), expected);
        }
        assert_eq!(scalar_cursor::<216>(&it), Some(Value::Undefined));
    }

    #[test]
    fn compact_word_keys_keep_nan_and_canonicalize_only_key_zero() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 167, &[]);
        let table = set(&owner).unwrap();
        for v in [-0.0f32, 0.0, f32::NAN, f32::from_bits(0x7fc0_1234), 1., 2., 3., 4., 5., 6., 7.] {
            registry.table_set(table, &Value::from(v), &Value::Undefined, 0).unwrap();
        }
        assert!(matches!(&table.borrow().entries, Entries::Compact { keys: 9, values: 0, .. }));
        assert_eq!(table_len(&owner, true).unwrap(), 9);
        assert_eq!(lookup::<169>(&owner, &number(f64::NAN)).unwrap(), Value::Bool(true));
        assert_eq!(lookup::<169>(&owner, &Value::from(4u8)).unwrap(), Value::Bool(true));
        let it = run(&mut registry, 173, &[owner.clone(), number(2.)]);
        assert!(matches!(scalar_cursor::<214>(&it), Some(Value::Primitive(9, bits)) if bits.0 == 0));
        registry.table_set(table, &Value::from(u64::MAX), &Value::Undefined, 0).unwrap();
        assert!(matches!(&table.borrow().entries, Entries::General(_)));
        assert_eq!(lookup::<169>(&owner, &Value::from(u64::MAX)).unwrap(), Value::Bool(true));
        assert!(matches!(scalar_cursor::<214>(&it),
            Some(Value::Primitive(9, bits)) if f32::from_bits(bits.0 as u32).is_nan()));
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        registry.table_set(table, &Value::from(-0f32), &Value::from(-0f32), 0).unwrap();
        assert!(matches!(lookup::<161>(&owner, &number(0.)).unwrap(),
            Value::Primitive(9, bits) if bits.0 == (-0f32).to_bits() as u64));
    }

    #[test]
    fn machine_numeric_tables_stay_dense_until_an_out_of_order_insertion() {
        let primitive = |kind, bits| Value::primitive(super::super::primitives::Primitive::new(kind, bits).unwrap());
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        for i in 0..64 {
            let key = match i % 4 {
                0 => primitive(6, i),
                1 => number(i as f64),
                2 => primitive(9, (i as f32).to_bits() as u64),
                _ => primitive(7, i),
            };
            let value = primitive(7, (1 << 60) + i);
            assert!(table.borrow().dense_growth(&key, &value).is_some());
            registry.table_set(table, &key, &value, 0).unwrap();
            assert_eq!(table.borrow().find_number(i as f64), Some(i as usize));
            assert_eq!(lookup::<161>(&owner, &primitive(1, i)).unwrap(), value);
        }
        assert!(table.borrow().slots.is_empty());
        assert!(dense_window(&owner, 163).is_some());
        assert!(dense_window(&owner, 161).is_none());
        let it = run(&mut registry, 173, &[owner.clone(), number(3.)]);
        assert_eq!(cursor_numbers(&it, true), None);
        assert!(matches!(scalar_cursor::<216>(&it), Some(Value::Primitive(6, _))));
        assert_eq!(registry.cursor::<217>(&it, 0).unwrap(), primitive(7, 1 << 60));
        assert_eq!(run(&mut registry, 164, &[owner.clone(), primitive(3, 5)]), Value::Bool(true));
        assert_eq!(table.borrow().order, KeyOrder::Sorted);
        assert_eq!(table.borrow().find_number(5.), None);
        assert_eq!(table.borrow().find_number(6.), Some(5));
        assert_eq!(table.borrow().find(&primitive(3, 7)), Some(6));
        assert_eq!(table.borrow().find(&primitive(9, (-0.0f32).to_bits() as u64)), Some(0));
        for key in [primitive(2, 255), primitive(7, u64::MAX), primitive(9, 1),
            primitive(9, 0.5f32.to_bits() as u64), primitive(9, f32::NAN.to_bits() as u64),
            primitive(10, f64::INFINITY.to_bits()), primitive(5, 65536)]
        {
            assert_eq!(key_index(&key), None);
            assert_eq!(table.borrow().find(&key), None);
        }
        registry.table_set(table, &primitive(1, 5), &Value::Null, 0).unwrap();
        assert_eq!(table.borrow().order, KeyOrder::Other);
        assert!(!table.borrow().slots.is_empty());
        assert_eq!(table.borrow().find_number(5.), Some(63));
        assert_eq!(table.borrow().find(&primitive(5, 6)), Some(5));
    }

    #[test]
    fn machine_integer_hashes_agree_across_widths_and_exact_float_keys() {
        for kind in 1..=8 {
            let width = super::super::primitives::width(kind).unwrap();
            let mask = u64::MAX >> (64 - width);
            for i in 0..width {
                for x in [1_u64 << i, (1_u64 << i) - 1, mask ^ ((1_u64 << i) - 1)] {
                    let p = super::super::primitives::Primitive::new(kind, x).unwrap();
                    if let Ok(n) = p.lossless_number() {
                        assert_eq!(integer_hash(kind, x), number_hash(n.to_bits()));
                    }
                }
            }
        }
        assert_ne!(integer_hash(7, u64::MAX), integer_hash(7, u64::MAX - 1));
    }

    #[test]
    fn a_binary64_key_reduces_to_a_word_exactly_when_it_is_one() {
        let limits = -2_147_483_648.0..4_294_967_296.0;
        let check = |x: f64| {
            let expected = (x != 0.0 && x.fract() == 0.0 && limits.contains(&x)).then_some(x as i64 as u32);
            assert_eq!(word_value(x.to_bits()), expected, "{x}");
        };
        for exponent in -40..70 {
            let power = 2f64.powi(exponent);
            for step in [-3.0, -1.0, -0.5, -2f64.powi(-20), 0.0, 2f64.powi(-20), 0.25, 1.0, 5.0] {
                for x in [power + step, power * (1.0 + 2f64.powi(-20)), power * 1.75, power * (2.0 - f64::EPSILON)] {
                    check(x);
                    check(-x);
                }
            }
        }
        for x in [0.0, -0.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY, f64::MIN_POSITIVE, f64::from_bits(1)] {
            check(x);
        }
        assert_eq!(number_hash((-0.0f64).to_bits()), integer_hash(6, 0));
        assert_eq!(integer_hash(8, i64::from(i32::MIN) as u64), integer_hash(6, u64::from(i32::MIN as u32)));
        assert_eq!(integer_hash(7, u64::from(u32::MAX)), integer_hash(5, u64::from(u32::MAX)));
    }

    // The direct word and text searches must agree with a plain scan by
    // SameValueZero, whatever other keys, layouts and orders a table has.
    #[test]
    fn every_key_search_finds_the_row_of_a_same_value_zero_scan() {
        let primitive = |kind, bits| Value::primitive(super::super::primitives::Primitive::new(kind, bits).unwrap());
        let i32_key = |n: i32| primitive(6, u64::from(n as u32));
        let long = "x".repeat(700);
        let probes: Vec<Value> = (-3..14).chain([i32::MIN, i32::MAX, 65535, 65536, 7919, -7919]).map(i32_key)
            .chain([0, 1, 5, 64, 65536, 7919, 1 << 31, u64::from(u32::MAX), u64::from(-7919i32 as u32)].map(|n| primitive(5, n)))
            .chain([0.0, -0.0, 5.0, 5.5, 7919.0, -7919.0, 4294967295.0, f64::NAN].map(number))
            .chain([5.0f32, -0.0, 7919.0, f32::NAN].map(|n| primitive(9, n.to_bits().into())))
            .chain([primitive(1, 5), primitive(7, 7919), primitive(7, 1 << 40), primitive(8, 5)])
            .chain(["", "5", "7919", "name", "name2", long.as_str()].map(text))
            .chain([Value::Undefined, Value::Null, Value::Bool(true)])
            .collect();
        let mut state = 0x2545_f491u32;
        let mut random = |n: usize| {
            state ^= state << 13; state ^= state >> 17; state ^= state << 5;
            state as usize % n
        };
        for case in 0..240 {
            let mut registry = values::Registry::default();
            let owner = run(&mut registry, 160, &[]);
            let table = map(&owner).unwrap();
            let words = case % 3 != 0;
            for step in 0..random(40) {
                let key = match case % 6 {
                    1 => i32_key(step as i32),
                    2 => i32_key(random(24) as i32 * 7919 - 7919 * 6),
                    4 => primitive(5, random(16) as u64),
                    _ => probes[random(probes.len())].clone(),
                };
                if random(5) == 0 {
                    run(&mut registry, 164, &[owner.clone(), key]);
                } else {
                    let value = if words { i32_key(step as i32) } else { probes[random(probes.len())].clone() };
                    registry.table_set(table, &key, &value, 0).unwrap();
                }
            }
            let table = table.borrow();
            let rows: Vec<_> = table.rows().collect();
            for key in &probes {
                let expected = rows.iter().position(|(stored, _)| same_value_zero(stored, key));
                assert_eq!(table.find(key), expected, "case {case}: {key:?} in {rows:?}");
                if let Value::Primitive(kind @ (5 | 6), bits) = key {
                    assert_eq!(table.find_word(*kind, bits.0 as u32), expected);
                }
                let direct = scalar_lookup::<161>(&owner, |table| table.find(key));
                match expected.map_or(Value::Undefined, |i| rows[i].1.clone()) {
                    Value::Undefined => assert_eq!(direct, Some((0, 0))),
                    value => {
                        let parts = super::super::aot::scalar_parts(&value);
                        assert_eq!(direct, (parts.0 != 0).then_some(parts));
                    }
                }
                assert_eq!(scalar_lookup::<163>(&owner, |table| table.find(key)), Some((12, u64::from(expected.is_some()))));
                assert_eq!(scalar_lookup::<169>(&owner, |table| table.find(key)), None);
            }
        }
    }

    #[test]
    fn indexed_keys_share_numeric_hashes_but_keep_exact_equality_and_identity() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        for i in 0..256 {
            registry.table_set(table, &number(i as f64), &number(i as f64), 0).unwrap();
        }
        assert!(table.borrow().slots.is_empty());
        let primitive = |kind, bits| Value::primitive(super::super::primitives::Primitive::new(kind, bits).unwrap());
        for i in 0..256 {
            assert_eq!(lookup::<161>(&owner, &primitive(1, i)).unwrap(), number(i as f64));
        }
        assert_eq!(lookup::<161>(&owner, &primitive(9, (-0.0f32).to_bits() as u64)).unwrap(), number(0.0));
        registry.table_set(table, &number(f64::NAN), &text("nan"), 0).unwrap();
        assert!(table.borrow().slots.len() >= 256);
        assert_eq!(lookup::<161>(&owner, &primitive(9, f32::NAN.to_bits() as u64)).unwrap(), text("nan"));
        let even = primitive(7, 1 << 53);
        let odd = primitive(7, (1 << 53) + 1);
        registry.table_set(table, &even, &text("even"), 0).unwrap();
        registry.table_set(table, &odd, &text("odd"), 0).unwrap();
        assert_eq!(lookup::<161>(&owner, &number((1_u64 << 53) as f64)).unwrap(), text("even"));
        assert_eq!(lookup::<161>(&owner, &odd).unwrap(), text("odd"));
        let obj = run(&mut registry, 0, &[Value::Null]);
        let other = run(&mut registry, 0, &[Value::Null]);
        registry.table_set(table, &obj, &text("original"), 0).unwrap();
        run(&mut registry, 2, &[obj.clone(), text("x"), number(2.0)]);
        assert_eq!(lookup::<161>(&owner, &obj).unwrap(), text("original"));
        assert_eq!(lookup::<161>(&owner, &other).unwrap(), Value::Undefined);
        let before = registry.storage_bytes();
        registry.table_set(table, &obj, &text("new"), 0).unwrap();
        assert_eq!(registry.storage_bytes(), before - 5);
        // Keep the key alive so this assertion isolates the table's payload charge.
        run(&mut registry, 164, &[owner.clone(), obj.clone()]);
        assert_eq!(registry.storage_bytes(), before - 8);
    }

    #[test]
    fn dense_index_survives_churn_and_cursor_advances_without_allocating() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        for n in 0..64 {
            registry.table_set(table, &text(&n.to_string()), &number(n as f64), 0).unwrap();
        }
        let it = run(&mut registry, 173, &[owner.clone(), number(3.)]);
        let allocations = registry.allocations;
        let step = |r: &mut values::Registry, n: usize| {
            assert_eq!(r.cursor::<216>(&it, 0).unwrap(), text(&n.to_string()));
            assert_eq!(r.cursor::<215>(&it, 0).unwrap(), Value::Bool(false));
            assert_eq!(r.cursor::<217>(&it, 0).unwrap(), number(n as f64));
        };
        step(&mut registry, 0);
        step(&mut registry, 1);
        for i in (0..64).step_by(2) {
            run(&mut registry, 164, &[owner.clone(), text(&i.to_string())]);
        }
        assert!(registry.cursor::<217>(&it, 0).is_err());
        for i in 0..64 {
            assert_eq!(lookup::<163>(&owner, &text(&i.to_string())).unwrap(), Value::Bool(i % 2 == 1));
        }
        for i in (3..64).step_by(2) {
            step(&mut registry, i);
        }
        run(&mut registry, 165, &[owner.clone()]);
        assert_eq!(lookup::<163>(&owner, &text("3")).unwrap(), Value::Bool(false));
        for i in 0..11 {
            registry.table_set(table, &text(&i.to_string()), &number(i as f64), 0).unwrap();
            step(&mut registry, i);
        }
        assert_eq!(registry.cursor::<216>(&it, 0).unwrap(), Value::Undefined);
        assert_eq!(registry.cursor::<215>(&it, 0).unwrap(), Value::Bool(true));
        assert_eq!(registry.allocations, allocations);
        registry.table_set(table, &text("11"), &number(11.), 0).unwrap();
        assert_eq!(registry.cursor::<215>(&it, 0).unwrap(), Value::Bool(true));
        assert!(registry.cursor::<217>(&it, 0).is_err());
    }

    #[test]
    fn consecutive_numeric_keys_do_not_form_long_probe_chains() {
        for size in [8, 64, 256, 1024] {
            let mut slots = vec![false; size * 2];
            let mask = slots.len() - 1;
            let mut probes = 0;
            for i in 1..size {
                let mut at = slot(&number(i as f64), mask);
                probes += 1;
                while slots[at] {
                    probes += 1;
                    at = (at + 1) & mask;
                }
                slots[at] = true;
            }
            assert!(probes < size * 2, "{probes} probes for {size} sequential keys");
        }
    }

    // Counts the slots that a lookup of every key reads, in an index of the
    // size that a growing table has.
    fn average_probes(keys: impl IntoIterator<Item = i32>) -> f64 {
        let keys: Vec<_> = keys.into_iter().collect();
        let mut size = 0usize;
        for len in 8..=keys.len() {
            if 3 * len > 2 * size { size = (len + len / 2).next_power_of_two(); }
        }
        let mut slots = vec![false; size];
        let mut probes = 0;
        for &key in &keys {
            let mut at = bucket(integer_hash(6, u64::from(key as u32)), size - 1);
            probes += 1;
            while slots[at] {
                probes += 1;
                at = (at + 1) & (size - 1);
            }
            slots[at] = true;
        }
        probes as f64 / keys.len() as f64
    }

    #[test]
    fn regular_integer_keys_do_not_form_long_probe_chains() {
        for width in [160, 240, 320, 480] {
            for columns in 4..=40 {
                for rows in 3..=30 {
                    let average = average_probes((0..rows).flat_map(|y| (0..columns).map(move |x| y * width + x)));
                    assert!(average < 4.0, "{average} probes for {columns} x {rows} cells of width {width}");
                }
            }
        }
        for step in (1..=5000).chain([4096, 65536, 1 << 20, -1, -320]) {
            for count in [20, 80, 300, 2730] {
                let average = average_probes((1..=count).map(|i: i32| i.wrapping_mul(step)));
                assert!(average < 6.0, "{average} probes for {count} multiples of {step}");
            }
        }
    }

    #[test]
    fn deleting_a_collision_cluster_across_wraparound_preserves_every_lookup() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        // Twelve keys share the final bucket in the 32-slot index.
        let keys: Vec<_> = (0..10000).map(|i| number(i as f64))
            .filter(|key| slot(key, 31) == 31).take(12).collect();
        assert_eq!(keys.len(), 12);
        for key in &keys {
            registry.table_set(table, key, key, 0).unwrap();
        }
        for &i in &[0, 4, 11, 1, 6, 3, 8, 9, 7, 2, 10, 5] {
            let index = table.borrow().find(&keys[i]).unwrap();
            table.borrow_mut().remove(index);
            let view = table.borrow();
            assert_eq!(view.find(&keys[i]), None);
            for id in 0..view.entries.len() {
                assert_eq!(view.find(&view.entries.read(id, true)), Some(id));
            }
        }
    }

    #[test]
    fn row_charge_matches_the_original_capacity_for_every_table_size() {
        for len in 0..=MAX_ENTRIES {
            let expected = if len <= 8 { len.next_power_of_two() } else { len.div_ceil(8) * 8 };
            assert_eq!(entry_capacity(len), expected, "length {len}");
        }
    }

    #[test]
    fn small_tables_grow_in_steps_and_retry_exact_capacity_under_pressure() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 167, &[]);
        let table = set(&owner).unwrap();
        for (i, capacity) in [1, 2, 4, 4, 8, 8, 8, 8].into_iter().enumerate() {
            let key = number(i as f64);
            registry.table_set(table, &key, &Value::Undefined, 0).unwrap();
            registry.table_set(table, &key, &Value::Undefined, 0).unwrap();
            assert_eq!(table.borrow().charged_capacity(), capacity);
            assert_eq!(table.borrow().entries.len(), i + 1);
        }
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        for i in 0..2 {
            registry.table_set(table, &number(i as f64), &Value::Undefined, 0).unwrap();
        }
        let before = registry.storage_bytes();
        let cost = std::mem::size_of::<Entry>() + 3;
        let room = super::super::MAX_STRING_STORAGE_BYTES - before - cost;
        assert!(registry.table_set(table, &number(2.), &text("abc"), room + 1).is_err());
        assert_eq!(registry.storage_bytes(), before);
        registry.table_set(table, &number(2.), &text("abc"), room).unwrap();
        assert_eq!(registry.storage_bytes(), before + cost);
        assert_eq!(table.borrow().charged_capacity(), 3);
        assert_eq!(lookup::<161>(&owner, &number(2.)).unwrap(), text("abc"));
    }

    #[test]
    fn dense_tables_need_no_slots_and_promote_safely_after_deletion() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 160, &[]);
        let table = map(&owner).unwrap();
        for _ in 0..2 {
            for i in 0..256 {
                registry.table_set(table, &number(i as f64), &number(i as f64), 0).unwrap();
            }
            assert!(table.borrow().slots.is_empty());
            let it = run(&mut registry, 173, &[owner.clone(), number(3.)]);
            assert_eq!(registry.cursor::<216>(&it, 0).unwrap(), number(0.));
            for i in [255, 1, 123, 254] {
                assert_eq!(run(&mut registry, 164, &[owner.clone(), number(i as f64)]), Value::Bool(true));
            }
            assert_eq!(table.borrow().order, KeyOrder::Sorted);
            assert!(table.borrow().slots.is_empty());
            assert_eq!(table.borrow().find_number(-0.), Some(0));
            assert_eq!(table.borrow().find_number(123.), None);
            assert_eq!(table.borrow().find_number(124.), Some(122));
            assert_eq!(table.borrow().find_number(124.5), None);
            assert_eq!(table.borrow().find(&text("2")), None);
            let key = Value::primitive(super::super::primitives::Primitive::new(1, 124).unwrap());
            registry.table_set(table, &key, &number(8.), 0).unwrap();
            assert_eq!(table.borrow().order, KeyOrder::Sorted);
            assert_eq!(lookup::<161>(&owner, &number(124.)).unwrap(), number(8.));
            registry.table_set(table, &number(1.), &number(9.), 0).unwrap();
            assert_eq!(table.borrow().order, KeyOrder::Other);
            assert!(!table.borrow().slots.is_empty());
            assert_eq!(table.borrow().find_number(1.), Some(252));
            assert_eq!(registry.cursor::<216>(&it, 0).unwrap(), number(2.));
            run(&mut registry, 165, &[owner.clone()]);
            assert!(table.borrow().slots.is_empty());
        }
    }

    #[test]
    fn optional_index_cannot_reject_an_exact_fit_and_quota_failure_does_not_mutate() {
        let mut registry = values::Registry::default();
        let owner = run(&mut registry, 167, &[]);
        let table = set(&owner).unwrap();
        for i in 0..INDEX_AT - 1 {
            registry.table_set(table, &number(i as f64), &Value::Undefined, 0).unwrap();
        }
        // Entry eight fits in the charged spare, but no room remains for an index.
        assert_eq!(table.borrow().entries.capacity(), INDEX_AT);
        let other = super::super::MAX_STRING_STORAGE_BYTES - registry.storage_bytes();
        registry.table_set(table, &number(9.), &Value::Undefined, other).unwrap();
        assert!(table.borrow().slots.is_empty());
        assert!(registry.table_set(table, &number(8.), &Value::Undefined, other).is_err());
        assert_eq!(table.borrow().entries.len(), INDEX_AT);
        registry.table_set(table, &number(8.), &Value::Undefined, 0).unwrap();
        assert!(!table.borrow().slots.is_empty());
        for i in (0..7).chain([9, 8]) {
            assert_eq!(lookup::<169>(&owner, &number(i as f64)).unwrap(), Value::Bool(true));
        }
    }

    #[test]
    fn map_keys_use_same_value_zero_and_identity_while_updates_keep_insertion_order() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let object = run(&mut registry, 0, &[Value::Null]);
        let different = run(&mut registry, 0, &[Value::Null]);
        run(
            &mut registry,
            162,
            &[map.clone(), number(f64::NAN), text("nan")],
        );
        run(
            &mut registry,
            162,
            &[map.clone(), number(-0.0), text("zero")],
        );
        run(
            &mut registry,
            162,
            &[map.clone(), object.clone(), text("object")],
        );
        run(
            &mut registry,
            162,
            &[map.clone(), number(f64::NAN), text("updated")],
        );
        assert_eq!(run(&mut registry, 166, &[map.clone()]), number(3.0));
        assert_eq!(
            run(&mut registry, 161, &[map.clone(), number(f64::NAN)]),
            text("updated")
        );
        assert_eq!(
            run(&mut registry, 161, &[map.clone(), number(0.0)]),
            text("zero")
        );
        assert_eq!(
            run(&mut registry, 161, &[map.clone(), different]),
            Value::Undefined
        );
        let keys = run(&mut registry, 173, &[map.clone(), number(1.0)]);
        assert!(matches!(next(&mut registry, &keys).0, Value::Number(value) if value.is_nan()));
        assert!(
            matches!(next(&mut registry, &keys).0, Value::Number(value) if value.to_bits() == 0)
        );
        assert_eq!(next(&mut registry, &keys), (object, false));
        assert_eq!(next(&mut registry, &keys), (Value::Undefined, true));
    }
    #[test]
    fn map_iteration_observes_deletions_reinsertions_clear_and_additions_until_exhausted() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        for key in [1.0, 2.0, 3.0] {
            run(
                &mut registry,
                162,
                &[map.clone(), number(key), number(key * 10.0)],
            );
        }
        let keys = run(&mut registry, 173, &[map.clone(), number(1.0)]);
        assert_eq!(next(&mut registry, &keys), (number(1.0), false));
        run(&mut registry, 164, &[map.clone(), number(2.0)]);
        run(&mut registry, 164, &[map.clone(), number(1.0)]);
        run(
            &mut registry,
            162,
            &[map.clone(), number(1.0), number(11.0)],
        );
        assert_eq!(next(&mut registry, &keys), (number(3.0), false));
        assert_eq!(next(&mut registry, &keys), (number(1.0), false));
        run(&mut registry, 165, &[map.clone()]);
        run(
            &mut registry,
            162,
            &[map.clone(), number(4.0), number(40.0)],
        );
        assert_eq!(next(&mut registry, &keys), (number(4.0), false));
        assert_eq!(next(&mut registry, &keys), (Value::Undefined, true));
        run(&mut registry, 162, &[map, number(5.0), number(50.0)]);
        assert_eq!(next(&mut registry, &keys), (Value::Undefined, true));
    }
    #[test]
    fn sets_keep_unique_values_and_entry_pairs_share_identity() {
        let mut registry = values::Registry::default();
        let set = run(&mut registry, 167, &[]);
        let object = run(&mut registry, 0, &[Value::Null]);
        run(&mut registry, 168, &[set.clone(), object.clone()]);
        run(&mut registry, 168, &[set.clone(), object.clone()]);
        run(&mut registry, 168, &[set.clone(), number(-0.0)]);
        run(&mut registry, 168, &[set.clone(), number(0.0)]);
        assert_eq!(run(&mut registry, 172, &[set.clone()]), number(2.0));
        let entries = run(&mut registry, 173, &[set.clone(), number(3.0)]);
        let pair = next(&mut registry, &entries).0;
        assert_eq!(run(&mut registry, 1, &[pair.clone(), number(0.0)]), object);
        assert_eq!(run(&mut registry, 1, &[pair, number(1.0)]), object);
        assert_eq!(
            run(&mut registry, 170, &[set.clone(), object.clone()]),
            Value::Bool(true)
        );
        assert_eq!(run(&mut registry, 170, &[set, object]), Value::Bool(false));
    }
    #[test]
    fn array_iterators_are_live_holes_are_undefined_and_string_iteration_uses_codepoints() {
        let mut registry = values::Registry::default();
        let array = run(&mut registry, 5, &[number(1.0)]);
        run(
            &mut registry,
            2,
            &[array.clone(), text("length"), number(3.0)],
        );
        let iterator = run(&mut registry, 173, &[array.clone(), number(0.0)]);
        assert_eq!(
            run(&mut registry, 173, &[iterator.clone(), number(0.0)]),
            iterator
        );
        assert_eq!(next(&mut registry, &iterator), (number(1.0), false));
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, false));
        run(&mut registry, 2, &[array.clone(), number(2.0), number(9.0)]);
        assert_eq!(next(&mut registry, &iterator), (number(9.0), false));
        run(&mut registry, 6, &[array.clone(), number(4.0)]);
        assert_eq!(next(&mut registry, &iterator), (number(4.0), false));
        run(
            &mut registry,
            2,
            &[array.clone(), text("length"), number(0.0)],
        );
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        run(&mut registry, 6, &[array, number(7.0)]);
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        let string = run(&mut registry, 173, &[text("A😀é"), number(0.0)]);
        for expected in ["A", "😀", "é"] {
            assert_eq!(next(&mut registry, &string), (text(expected), false));
        }
        assert_eq!(next(&mut registry, &string), (Value::Undefined, true));
    }
    #[test]
    fn buffer_iterators_read_current_values_and_reject_dataview_iteration() {
        let mut registry = values::Registry::default();
        let mut buffers = buffers::Registry::default();
        let view = buffers
            .operation(
                2,
                &[&number(1.0), &number(2.0), &Value::Null, &Value::Null],
                0,
            )
            .unwrap();
        let iterator = run(&mut registry, 173, &[view.clone(), number(0.0)]);
        buffers
            .operation(8, &[&view, &number(0.0), &number(7.0)], 0)
            .unwrap();
        assert!(matches!(next(&mut registry, &iterator),
            (Value::Primitive(1, bits), false) if bits.0 == 7));
        buffers
            .operation(8, &[&view, &number(1.0), &number(9.0)], 0)
            .unwrap();
        assert!(matches!(next(&mut registry, &iterator),
            (Value::Primitive(1, bits), false) if bits.0 == 9));
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        let bytes = Value::Buffer(Rc::from([2u8, 4]));
        let iterator = run(&mut registry, 173, &[bytes, number(1.0)]);
        assert!(matches!(next(&mut registry, &iterator),
            (Value::Primitive(6, bits), false) if bits.0 == 0));
        let backing = buffers.operation(0, &[&number(2.0)], 0).unwrap();
        let view = buffers
            .operation(2, &[&number(9.0), &backing, &Value::Null, &Value::Null], 0)
            .unwrap();
        assert!(registry.operation(173, &[&view, &number(0.0)], 0).is_err());
        let properties = run(&mut registry, 173, &[view, number(4.0)]);
        assert_eq!(next(&mut registry, &properties), (Value::Undefined, true));
        assert!(registry
            .operation(173, &[&Value::Null, &number(0.0)], 0)
            .is_err());
    }
    #[test]
    fn array_and_view_entries_preserve_machine_index_and_element_tags() {
        let mut registry = values::Registry::default();
        let mut buffers = buffers::Registry::default();
        let array = run(&mut registry, 5, &[text("first")]);
        let mut entry_value = |source: Value| {
            let iter = run(&mut registry, 173, &[source, number(3.0)]);
            let entry = registry.cursor::<214>(&iter, 0).unwrap();
            let key = run(&mut registry, 1, &[entry.clone(), number(0.0)]);
            assert!(matches!(key, Value::Primitive(6, bits) if bits.0 == 0));
            run(&mut registry, 1, &[entry, number(1.0)])
        };
        assert_eq!(entry_value(array), text("first"));
        let bytes = Value::Buffer(Rc::from([7u8]));
        assert!(matches!(entry_value(bytes), Value::Primitive(1, bits) if bits.0 == 7));
        let mut packed = |kind, item| {
            let view = buffers
                .operation(31, &[&number(kind), &number(1.0), &Value::Null, &Value::Null], 0)
                .unwrap();
            buffers::numeric_store(8, &[&view, &Value::from(0i32), &item]).unwrap();
            entry_value(view)
        };
        let wide = (1u64 << 53) + 1;
        assert!(matches!(packed(7.0, Value::from(wide)), Value::Primitive(7, bits) if bits.0 == wide));
        assert!(matches!(packed(10.0, number(-0.0)), Value::Number(n) if n.to_bits() == (-0.0f64).to_bits()));
    }
    #[test]
    fn numeric_list_cursors_follow_live_aliases_and_stay_done() {
        let mut registry = values::Registry::default();
        let wide = (1u64 << 53) + 1;
        let list = run(&mut registry, 219, &[Value::from(0u64)]);
        let alias = list.clone();
        let values = run(&mut registry, 173, &[list.clone(), number(2.0)]);
        let keys = run(&mut registry, 173, &[list.clone(), number(1.0)]);
        let entries = run(&mut registry, 173, &[list.clone(), number(3.0)]);
        for i in 0..32u64 {
            run(&mut registry, 6, &[alias.clone(), Value::from(wide + i)]);
            assert!(matches!(scalar_cursor::<214>(&values),
                Some(Value::Primitive(7, bits)) if bits.0 == wide + i));
            assert!(matches!(scalar_cursor::<214>(&keys),
                Some(Value::Primitive(6, bits)) if bits.0 == i));
        }
        assert!(scalar_cursor::<214>(&entries).is_none());
        let (pair, false) = next(&mut registry, &entries) else { panic!("missing entry") };
        assert!(matches!(run(&mut registry, 1, &[pair, number(1.0)]),
            Value::Primitive(7, bits) if bits.0 == wide));
        assert_eq!(scalar_cursor::<214>(&values), Some(Value::Undefined));
        run(&mut registry, 6, &[alias, Value::from(0u64)]);
        assert_eq!(next(&mut registry, &values), (Value::Undefined, true));
        assert_eq!(next(&mut registry, &keys), (Value::from(32i32), false));

        let floats = run(&mut registry, 212, &[Value::from(1i32)]);
        let it = run(&mut registry, 173, &[floats.clone(), number(0.0)]);
        run(&mut registry, 7, &[floats]);
        assert_eq!(next(&mut registry, &it), (Value::Undefined, true));
    }

    #[test]
    fn for_in_orders_keys_skips_deletions_and_masks_inherited_non_enumerable_shadows() {
        let mut registry = values::Registry::default();
        let prototype = run(&mut registry, 0, &[Value::Null]);
        run(
            &mut registry,
            2,
            &[prototype.clone(), text("hidden"), number(1.0)],
        );
        run(
            &mut registry,
            2,
            &[prototype.clone(), text("base"), number(2.0)],
        );
        let object = run(&mut registry, 0, &[prototype]);
        for key in ["z", "10", "2", "gone"] {
            run(&mut registry, 2, &[object.clone(), text(key), number(0.0)]);
        }
        run(
            &mut registry,
            24,
            &[
                object.clone(),
                text("hidden"),
                number(3.0),
                Value::Bool(true),
                Value::Bool(false),
                Value::Bool(true),
            ],
        );
        let iterator = run(&mut registry, 173, &[object.clone(), number(4.0)]);
        assert_eq!(next(&mut registry, &iterator), (text("2"), false));
        run(&mut registry, 25, &[object, text("gone")]);
        for expected in ["10", "z", "base"] {
            assert_eq!(next(&mut registry, &iterator), (text(expected), false));
        }
        assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
        let null = run(&mut registry, 173, &[Value::Null, number(4.0)]);
        assert_eq!(next(&mut registry, &null), (Value::Undefined, true));
    }
    #[test]
    fn collection_aliases_share_quota_and_teardown_breaks_cross_container_cycles() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let alias = map.clone();
        let bytes = registry.storage_bytes();
        assert_eq!(registry.storage_bytes(), bytes);
        let iterator = run(&mut registry, 173, &[map.clone(), number(0.0)]);
        let object = run(&mut registry, 0, &[Value::Null]);
        run(
            &mut registry,
            162,
            &[map.clone(), object.clone(), iterator.clone()],
        );
        run(
            &mut registry,
            2,
            &[object.clone(), text("map"), map.clone()],
        );
        let Value::Map(table) = &map else {
            unreachable!()
        };
        let weak: Weak<RefCell<Table>> = Rc::downgrade(table);
        drop(alias);
        drop(map);
        drop(object);
        drop(iterator);
        assert!(weak.upgrade().is_some());
        registry.clear();
        assert!(weak.upgrade().is_none());
        assert_eq!(registry.storage_bytes(), 0);
    }
    #[test]
    fn collection_type_checks_and_combined_limits_precede_mutation() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        assert!(registry.operation(168, &[&map, &number(1.0)], 0).is_err());
        assert!(registry.operation(173, &[&map, &number(9.0)], 0).is_err());
        assert!(registry.operation(178, &[&text("ab")], 0).is_err());
        assert!(registry
            .operation(
                162,
                &[&map, &text("key"), &text("value")],
                super::super::MAX_STRING_STORAGE_BYTES
            )
            .is_err());
        assert_eq!(run(&mut registry, 166, &[map.clone()]), number(0.0));
        let mut held = vec![map];
        for _ in 1..1024 {
            held.push(run(&mut registry, 167, &[]));
        }
        assert!(registry
            .operation(0, &[&Value::Null], 0)
            .unwrap_err()
            .contains("1024"));
        assert!(registry
            .operation(173, &[&held[0], &number(0.0)], 0)
            .unwrap_err()
            .contains("1024"));
    }

    #[test]
    fn key_iteration_does_not_reserve_a_copy_of_large_unread_values() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let payload = Value::String("x".repeat(65536).into());
        run(
            &mut registry,
            162,
            &[map.clone(), number(1.0), payload.clone()],
        );
        let array = run(&mut registry, 5, &[payload]);
        for source in [map, array] {
            let iterator = run(&mut registry, 173, &[source, number(1.0)]);
            let other = super::super::MAX_STRING_STORAGE_BYTES - registry.storage_bytes() - 1024;
            let result = registry.operation(174, &[&iterator], other).unwrap();
            assert_eq!(
                run(&mut registry, 1, &[result, text("done")]),
                Value::Bool(false)
            );
        }
    }

    #[test]
    fn iterator_results_are_independent_and_map_value_updates_are_observed_when_visited() {
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        run(&mut registry, 162, &[map.clone(), text("a"), number(1.0)]);
        run(&mut registry, 162, &[map.clone(), text("b"), number(2.0)]);
        let iterator = run(&mut registry, 173, &[map.clone(), number(0.0)]);
        let first = next(&mut registry, &iterator).0;
        run(&mut registry, 162, &[map.clone(), text("a"), number(10.0)]);
        run(&mut registry, 162, &[map, text("b"), number(20.0)]);
        let second = next(&mut registry, &iterator).0;
        assert_ne!(first, second);
        assert_eq!(run(&mut registry, 1, &[first, number(1.0)]), number(1.0));
        assert_eq!(run(&mut registry, 1, &[second, number(1.0)]), number(20.0));
    }

    #[test]
    fn callbacks_are_validated_before_empty_iteration_without_running_them() {
        let mut registry = values::Registry::default();
        for value in [Value::Null, Value::Undefined, number(1.0), text("function")] {
            assert!(registry
                .operation(179, &[&value], 0)
                .unwrap_err()
                .contains("callback"));
        }
        let callback = Value::Callable(Rc::new(super::super::async_state::Callable::Function {
            function: 0,
            captures: Vec::new(),
        }));
        assert_eq!(run(&mut registry, 179, &[callback.clone()]), callback);
        let prototype = run(&mut registry, 0, &[Value::Null]);
        let class = run(&mut registry, 26, &[callback, prototype, Value::Null]);
        // JavaScript validates class [[Call]] here; invoking it later throws.
        assert_eq!(run(&mut registry, 179, &[class.clone()]), class);
        assert!(registry.operation(179, &[], 0).is_err());
    }
    #[test]
    fn iterator_string_tags_survive_exhaustion_without_growing_storage() {
        #[allow(dead_code)]
        struct PreviousIterator {
            source: Option<Value>,
            mode: u8,
            index: usize,
            next_sequence: u64,
            enumeration: Option<Enumeration>,
        }
        assert_eq!(
            std::mem::size_of::<Iterator>(),
            std::mem::size_of::<PreviousIterator>()
        );
        let mut registry = values::Registry::default();
        let map = run(&mut registry, 160, &[]);
        let set = run(&mut registry, 167, &[]);
        let array = run(&mut registry, 5, &[]);
        let bytes = Value::Buffer(Rc::from([]));
        for (source, expected) in [
            (map, "[object Map Iterator]"),
            (set, "[object Set Iterator]"),
            (array, "[object Array Iterator]"),
            (bytes, "[object Array Iterator]"),
            (text(""), "[object String Iterator]"),
        ] {
            let iterator = run(&mut registry, 173, &[source, number(0.0)]);
            assert_eq!(run(&mut registry, 131, &[iterator.clone(), number(0.0)]), text(expected));
            assert_eq!(next(&mut registry, &iterator), (Value::Undefined, true));
            assert_eq!(run(&mut registry, 131, &[iterator.clone(), number(0.0)]), text(expected));
            let Value::Iterator(iterator) = iterator else { unreachable!() };
            assert!(iterator.borrow().source_value().is_none());
        }
    }

}
