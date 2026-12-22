// SilicTS insertion-ordered numeric table storage. Project license not selected.
use super::{canonical_key, growth::reserve, key_index, project, same_value_zero, slot, Entry, Result, Value};
use crate::primitives::Bits;

// The insertion identity survives delete/reinsert, clear and widening.
// One tag per column is sufficient while both columns stay homogeneous.
// Rows promise only word alignment. On ESP-IDF that keeps growth on the
// heap's in-place realloc instead of a new aligned block and a copy.
#[derive(Clone, Copy, Debug)]
#[repr(C, packed(4))]
pub(super) struct Row<T> {
    pub(super) sequence: u64,
    pub(super) key: T,
    pub(super) value: T,
}

pub(super) type Words = Row<u32>;
pub(super) type WideWords = Row<u64>;
const _: () = {
    assert!(std::mem::align_of::<Words>() == 4 && std::mem::align_of::<WideWords>() == 4);
    assert!(std::mem::size_of::<Words>() == 16);
    assert!(std::mem::offset_of!(Words, value) == std::mem::offset_of!(Words, key) + 4);
    assert!(std::mem::size_of::<WideWords>() == 24);
    assert!(std::mem::offset_of!(WideWords, value) == std::mem::offset_of!(WideWords, key) + 8);
};

// A consecutive i32/u32 prefix is implicit. Keep two naturally aligned
// words of deletion bits inside the existing Entries payload. Appending
// only advances len, with no 64-bit read/modify/write on 32-bit targets.
// After a deletion any new insertion promotes, so every remaining key
// is still its original insertion sequence.
#[derive(Debug)]
pub(super) struct SmallSet {
    pub(super) removed: [u32; 2],
    pub(super) len: u8,
    pub(super) keys: u8,
    pub(super) capacity: u8,
}

impl SmallSet {
    pub(super) const LIMIT: usize = u64::BITS as usize;
    const STRIDE: usize = std::mem::size_of::<Words>() / std::mem::size_of::<u32>();

    // Only promotion needs the full mask. Counting tombstones recovers
    // the original prefix, including deleted tails.
    pub(super) fn live(&self) -> u64 {
        if self.len == 0 { return 0; }
        let removed = u64::from(self.removed[0]) | (u64::from(self.removed[1]) << 32);
        let end = u32::from(self.len) + removed.count_ones();
        !removed & (u64::MAX >> (u64::BITS - end))
    }

    #[inline]
    pub(super) fn dense(&self) -> bool {
        if self.removed == [0; 2] { return true; }
        // Exactly len keys remain. Tail deletions leave a dense prefix
        // iff none of its low len bits were removed. Avoid popcount and
        // wide shifts on 32-bit targets, including at word boundaries.
        match self.len {
            0 => true,
            n @ 1..=32 => self.removed[0] << (32 - n) == 0,
            n => self.removed[0] == 0 && self.removed[1] << (64 - n) == 0,
        }
    }

    #[inline]
    pub(super) fn key(&self, position: usize) -> u32 {
        debug_assert!(position < self.len as usize);
        if self.removed == [0; 2] { return position as u32; }
        // A checked position never reaches the unused tail. Select its
        // word first so even the last key needs at most 31 narrow clears.
        let low = (!self.removed[0]).count_ones() as usize;
        let (base, mut live, rank) = if position < low {
            (0, !self.removed[0], position)
        } else {
            (32, !self.removed[1], position - low)
        };
        if live == u32::MAX { return base + rank as u32; }
        for _ in 0..rank { live &= live - 1; }
        base + live.trailing_zeros()
    }

    fn before(&self, sequence: u64) -> usize {
        if sequence >= Self::LIMIT as u64 { return self.len as usize; }
        // Count only holes below the requested sequence. Positions past
        // the original prefix clamp to len without rebuilding its mask.
        let index = sequence as usize;
        let below = (1u32 << (index % 32)) - 1;
        let holes = if index < 32 {
            (self.removed[0] & below).count_ones()
        } else {
            self.removed[0].count_ones() + (self.removed[1] & below).count_ones()
        };
        (self.len as usize).min(index - holes as usize)
    }

    // A private numeric reduction reads keys with the existing 16-byte
    // stride. Share a single immutable sequence instead of allocating and
    // filling a separate vector for each dense Set.
    pub(super) fn window(&self, first: usize) -> *const u32 {
        const STRIDE: usize = SmallSet::STRIDE;
        static KEYS: [u32; SmallSet::LIMIT * STRIDE] = {
            let mut keys = [0; SmallSet::LIMIT * STRIDE];
            let mut i = 0;
            while i < SmallSet::LIMIT {
                keys[i * STRIDE] = i as u32;
                i += 1;
            }
            keys
        };
        debug_assert!(first <= usize::from(self.len));
        KEYS.as_ptr().wrapping_add(first * STRIDE)
    }
}

#[derive(Debug)]
pub(super) enum Entries {
    SmallSet(SmallSet),
    General(Vec<Entry>),
    Compact { rows: Vec<Words>, keys: u8, values: u8 },
    Wide { rows: Vec<WideWords>, keys: u8, values: u8 },
}

impl Default for Entries {
    fn default() -> Self { Self::General(Vec::new()) }
}

#[inline]
fn word(value: &Value) -> Option<(u8, u64)> {
    match value {
        Value::Primitive(tag @ (1..=6 | 9), bits) if bits.0 <= u32::MAX as u64 =>
            Some((*tag, bits.0)),
        Value::Primitive(tag @ (7 | 8), bits) => Some((*tag, bits.0)),
        Value::Number(n) => Some((10, n.to_bits())),
        // Set rows have no value. Never confound undefined with a numeric zero.
        Value::Undefined => Some((0, 0)),
        _ => None,
    }
}

#[inline]
fn small(kind: u8) -> bool { matches!(kind, 0..=6 | 9) }

#[inline]
fn scalar(tag: u8, bits: impl Into<u64>) -> Value {
    match tag {
        0 => Value::Undefined,
        10 => Value::Number(f64::from_bits(bits.into())),
        _ => Value::Primitive(tag, Bits(bits.into())),
    }
}

#[inline]
fn matches_word(tag: u8, bits: u64, key: &Value) -> bool {
    if let Value::Primitive(kind, other) = key {
        if tag == *kind && tag <= 8 { return bits == other.0; }
    }
    // Mixed numeric tags, signed zero and NaNs still use SameValueZero.
    same_value_zero(&scalar(tag, bits), key)
}

// Never normalize payload values, including negative zero and NaN bits.
#[inline]
fn key_bits(tag: u8, bits: u64) -> u64 {
    match (tag, bits) {
        (9, 0x8000_0000) | (10, 0x8000_0000_0000_0000) => 0,
        _ => bits,
    }
}

impl Entries {
    #[inline]
    pub(super) fn len(&self) -> usize {
        match self {
            Self::SmallSet(set) => set.len as usize,
            Self::General(rows) => rows.len(),
            Self::Compact { rows, .. } => rows.len(),
            Self::Wide { rows, .. } => rows.len(),
        }
    }

    #[inline]
    pub(super) fn capacity(&self) -> usize {
        match self {
            Self::SmallSet(set) => set.capacity as usize,
            Self::General(rows) => rows.capacity(),
            Self::Compact { rows, .. } => rows.capacity(),
            Self::Wide { rows, .. } => rows.capacity(),
        }
    }

    pub(super) fn clear(&mut self) {
        match self {
            Self::SmallSet(set) => { set.removed = [0; 2]; set.len = 0; }
            Self::General(rows) => rows.clear(),
            Self::Compact { rows, .. } => rows.clear(),
            Self::Wide { rows, .. } => rows.clear(),
        }
    }

    pub(super) fn remove(&mut self, i: usize) -> usize {
        match self {
            Self::SmallSet(set) => {
                let key = set.key(i) as usize;
                set.removed[key / 32] |= 1 << (key % 32);
                set.len -= 1;
                0
            }
            Self::General(rows) => {
                let row = rows.remove(i);
                row.key.string_bytes() + row.value.string_bytes()
            }
            Self::Compact { rows, .. } => { rows.remove(i); 0 }
            Self::Wide { rows, .. } => { rows.remove(i); 0 }
        }
    }

    #[inline]
    pub(super) fn sequence(&self, i: usize) -> u64 {
        match self {
            Self::SmallSet(set) => u64::from(set.key(i)),
            Self::General(rows) => rows[i].sequence,
            Self::Compact { rows, .. } => rows[i].sequence,
            Self::Wide { rows, .. } => rows[i].sequence,
        }
    }

    pub(super) fn position(&self, index: usize, next_sequence: u64) -> usize {
        // New entries are always appended. Removing consumed rows can
        // only move the boundary left, so ignore any later insertions.
        // Test the predecessor first, including the common case of a
        // single deletion just before next(). Search only the remainder.
        #[inline]
        fn boundary<T>(rows: &[T], index: usize, before: impl Fn(&T) -> bool) -> usize {
            let prefix = &rows[..index.min(rows.len())];
            let Some((last, rest)) = prefix.split_last() else { return 0 };
            if before(last) { return prefix.len(); }
            let Some((previous, rest)) = rest.split_last() else { return 0 };
            if before(previous) { return rest.len() + 1; }
            rest.partition_point(before)
        }
        match self {
            Self::SmallSet(set) => set.before(next_sequence),
            Self::General(rows) => boundary(rows, index, |row| row.sequence < next_sequence),
            Self::Compact { rows, .. } => boundary(rows, index, |row| row.sequence < next_sequence),
            Self::Wide { rows, .. } => boundary(rows, index, |row| row.sequence < next_sequence),
        }
    }

    #[inline]
    pub(super) fn slot(&self, i: usize, mask: usize) -> usize {
        match self {
            Self::SmallSet(set) => slot(&scalar(set.keys, set.key(i)), mask),
            Self::General(rows) => slot(&rows[i].key, mask),
            Self::Compact { rows, keys, .. } => slot(&scalar(*keys, rows[i].key), mask),
            Self::Wide { rows, keys, .. } => slot(&scalar(*keys, rows[i].key), mask),
        }
    }

    #[inline]
    pub(super) fn matches(&self, i: usize, key: &Value) -> bool {
        match self {
            Self::SmallSet(set) => matches_word(set.keys, u64::from(set.key(i)), key),
            Self::General(rows) => same_value_zero(&rows[i].key, key),
            Self::Compact { rows, keys, .. } => matches_word(*keys, u64::from(rows[i].key), key),
            Self::Wide { rows, keys, .. } => matches_word(*keys, rows[i].key, key),
        }
    }

    pub(super) fn find_sorted(&self, index: usize) -> Option<usize> {
        match self {
            Self::SmallSet(set) => {
                if index >= SmallSet::LIMIT || set.removed[index / 32] & (1 << (index % 32)) != 0 {
                    return None;
                }
                let position = set.before(index as u64);
                (position < usize::from(set.len)).then_some(position)
            }
            Self::General(rows) => rows.binary_search_by_key(&index, |e| key_index(&e.key).unwrap()).ok(),
            Self::Compact { rows, keys, .. } =>
                rows.binary_search_by_key(&index, |e| key_index(&scalar(*keys, e.key)).unwrap()).ok(),
            Self::Wide { rows, keys, .. } =>
                rows.binary_search_by_key(&index, |e| key_index(&scalar(*keys, e.key)).unwrap()).ok(),
        }
    }

    #[inline]
    pub(super) fn payload(&self, i: usize, key: bool) -> usize {
        match self {
            Self::SmallSet(_) => 0,
            Self::General(rows) => (if key { &rows[i].key } else { &rows[i].value }).string_bytes(),
            Self::Compact { .. } | Self::Wide { .. } => 0,
        }
    }

    /// The kind of a machine number in one column, or zero.
    #[inline]
    pub(super) fn lane(&self, i: usize, key: bool) -> u8 {
        match self {
            Self::SmallSet(set) => if key { set.keys } else { 0 },
            Self::General(rows) => match if key { &rows[i].key } else { &rows[i].value } {
                Value::Number(_) => 10,
                Value::Primitive(kind, _) => *kind,
                _ => 0,
            },
            Self::Compact { keys, values, .. } | Self::Wide { keys, values, .. } => if key { *keys } else { *values },
        }
    }

    #[inline]
    pub(super) fn undefined_value(&self, i: usize) -> bool {
        match self {
            Self::SmallSet(_) => true,
            Self::General(rows) => matches!(rows[i].value, Value::Undefined),
            Self::Compact { values, .. } | Self::Wide { values, .. } => *values == 0,
        }
    }

    #[inline]
    pub(super) fn read(&self, i: usize, key: bool) -> Value {
        match self {
            Self::SmallSet(set) => if key { scalar(set.keys, set.key(i)) } else { Value::Undefined },
            Self::General(rows) => project(if key { &rows[i].key } else { &rows[i].value }),
            Self::Compact { rows, keys, values } => if key {
                scalar(*keys, rows[i].key)
            } else {
                scalar(*values, rows[i].value)
            },
            Self::Wide { rows, keys, values } => if key {
                scalar(*keys, rows[i].key)
            } else {
                scalar(*values, rows[i].value)
            },
        }
    }

    // A mismatching write may require a new allocation. Build it completely
    // before replacing the old storage; any failure leaves all cursors valid.
    #[cold]
    fn widen(&mut self, capacity: usize, minimum: usize) -> Result<()> {
        let mut expanded = Vec::new();
        reserve(&mut expanded, capacity, minimum, 0)?;
        for i in 0..self.len() {
            expanded.push(Entry {
                sequence: self.sequence(i),
                key: self.read(i, true),
                value: self.read(i, false),
            });
        }
        *self = Self::General(expanded);
        Ok(())
    }

    pub(super) fn replace(&mut self, i: usize, value: &Value, capacity: usize) -> Result<()> {
        match self {
            Self::SmallSet(_) => {}
            Self::General(rows) => { rows[i].value = project(value); return Ok(()); }
            Self::Compact { rows, values, .. } => {
                if let Some((tag, bits)) = word(value) {
                    if tag == *values { rows[i].value = bits as u32; return Ok(()); }
                }
            }
            Self::Wide { rows, values, .. } => {
                if let Some((tag, bits)) = word(value) {
                    if tag == *values { rows[i].value = bits; return Ok(()); }
                }
            }
        }
        self.widen(capacity, capacity)?;
        let Self::General(rows) = self else { unreachable!() };
        rows[i].value = project(value);
        Ok(())
    }

    pub(super) fn append(&mut self, capacity: usize, minimum: usize, sequence: u64, key: &Value, value: &Value, hint: usize) -> Result<()> {
        let payload = word(key).zip(word(value));
        if matches!(self, Self::General(rows) if rows.capacity() == 0) {
            if let Some(((keys, _), (values, _))) = payload {
                *self = if small(keys) && small(values) {
                    Self::Compact { rows: Vec::new(), keys, values }
                } else {
                    Self::Wide { rows: Vec::new(), keys, values }
                };
            }
        }
        match self {
            Self::SmallSet(set) => {
                if let Some(((kt, k), (0, _))) = payload {
                    if kt == set.keys {
                        // Promotion is transactional. A rejected reinsert must
                        // leave every cursor and existing bit unchanged.
                        let mut rows = Vec::new();
                        reserve(&mut rows, capacity, minimum, 0)?;
                        let mut live = set.live();
                        while live != 0 {
                            let key = live.trailing_zeros();
                            live &= live - 1;
                            rows.push(Row { sequence: u64::from(key), key, value: 0 });
                        }
                        rows.push(Row { sequence, key: k as u32, value: 0 });
                        *self = Self::Compact { rows, keys: kt, values: 0 };
                        return Ok(());
                    }
                }
                self.widen(capacity, minimum)?;
            }
            Self::Compact { rows, keys, values } => {
                if let Some(((kt, k), (vt, v))) = payload {
                    if *keys == kt && *values == vt || rows.is_empty() && small(kt) && small(vt) {
                        reserve(rows, capacity, minimum, hint)?;
                        *keys = kt;
                        *values = vt;
                        rows.push(Row { sequence, key: key_bits(kt, k) as u32, value: v as u32 });
                        return Ok(());
                    }
                }
                self.widen(capacity, minimum)?;
            }
            Self::Wide { rows, keys, values } => {
                if let Some(((kt, k), (vt, v))) = payload {
                    if *keys == kt && *values == vt || rows.is_empty() {
                        reserve(rows, capacity, minimum, hint)?;
                        *keys = kt;
                        *values = vt;
                        rows.push(Row { sequence, key: key_bits(kt, k), value: v });
                        return Ok(());
                    }
                }
                self.widen(capacity, minimum)?;
            }
            Self::General(rows) => reserve(rows, capacity, minimum, 0)?,
        }
        let Self::General(rows) = self else { unreachable!() };
        rows.push(Entry { sequence, key: canonical_key(key), value: project(value) });
        Ok(())
    }
}
