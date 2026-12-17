// SilicTS insertion-ordered numeric table storage. Project license not selected.
use super::{canonical_key, key_index, project, same_value_zero, slot, Entry, Result, Value};
use crate::primitives::Bits;

// The insertion identity must survive delete/reinsert, clear and widening.
// One tag per column is sufficient while both columns stay homogeneous.
#[derive(Debug)]
#[repr(C)]
pub(super) struct Words {
    sequence: u64,
    pub(super) key: u32,
    pub(super) value: u32,
}

const _: () = assert!(std::mem::size_of::<Words>() == 16);
const _: () = assert!(std::mem::offset_of!(Words, value) == std::mem::offset_of!(Words, key) + 4);

#[derive(Debug)]
pub(super) enum Entries {
    General(Vec<Entry>),
    // During preallocation, charge stores the ordinary checked capacity.
    // Zero means the backing vector has caught up with that charge. A hint
    // reserves at most 256 rows so only steps 1..255 need explicit storage.
    Compact { rows: Vec<Words>, keys: u8, values: u8, charge: u8 },
}

impl Default for Entries {
    fn default() -> Self { Self::General(Vec::new()) }
}

#[inline]
fn word(value: &Value) -> Option<(u8, u32)> {
    match value {
        Value::Primitive(tag @ (1..=6 | 9), bits) if bits.0 <= u32::MAX as u64 =>
            Some((*tag, bits.0 as u32)),
        // Set rows have no value. Never confound undefined with a numeric zero.
        Value::Undefined => Some((0, 0)),
        _ => None,
    }
}

#[inline]
fn scalar(tag: u8, bits: u32) -> Value {
    if tag == 0 { Value::Undefined } else { Value::Primitive(tag, Bits(bits as u64)) }
}

fn reserve<T>(rows: &mut Vec<T>, capacity: usize, minimum: usize) -> Result<()> {
    if capacity > rows.capacity() && rows.try_reserve_exact(capacity - rows.len()).is_err() {
        rows.try_reserve_exact(minimum - rows.len()).map_err(|_| "Map/Set entry allocation failed")?;
    }
    Ok(())
}

impl Entries {
    #[inline]
    pub(super) fn len(&self) -> usize {
        match self {
            Self::General(rows) => rows.len(),
            Self::Compact { rows, .. } => rows.len(),
        }
    }

    #[inline]
    pub(super) fn capacity(&self) -> usize {
        match self {
            Self::General(rows) => rows.capacity(),
            Self::Compact { rows, charge, .. } =>
                if *charge == 0 { rows.capacity() } else { usize::from(*charge) },
        }
    }

    pub(super) fn clear(&mut self) {
        match self {
            Self::General(rows) => rows.clear(),
            Self::Compact { rows, .. } => rows.clear(),
        }
    }

    pub(super) fn remove(&mut self, i: usize) -> usize {
        match self {
            Self::General(rows) => {
                let row = rows.remove(i);
                row.key.string_bytes() + row.value.string_bytes()
            }
            Self::Compact { rows, .. } => {
                rows.remove(i);
                0
            }
        }
    }

    #[inline]
    pub(super) fn sequence(&self, i: usize) -> u64 {
        match self {
            Self::General(rows) => rows[i].sequence,
            Self::Compact { rows, .. } => rows[i].sequence,
        }
    }

    pub(super) fn position(&self, next_sequence: u64) -> usize {
        match self {
            Self::General(rows) => rows.partition_point(|row| row.sequence < next_sequence),
            Self::Compact { rows, .. } => rows.partition_point(|row| row.sequence < next_sequence),
        }
    }

    #[inline]
    pub(super) fn slot(&self, i: usize, mask: usize) -> usize {
        match self {
            Self::General(rows) => slot(&rows[i].key, mask),
            Self::Compact { rows, keys, .. } => slot(&scalar(*keys, rows[i].key), mask),
        }
    }

    #[inline]
    pub(super) fn matches(&self, i: usize, key: &Value) -> bool {
        match self {
            Self::General(rows) => same_value_zero(&rows[i].key, key),
            Self::Compact { rows, keys, .. } => {
                let bits = rows[i].key;
                if let Value::Primitive(kind, other) = key {
                    if keys == kind && *kind != 9 { return u64::from(bits) == other.0; }
                }
                // Mixed numeric tags, signed zero and NaNs still use SameValueZero.
                same_value_zero(&scalar(*keys, bits), key)
            }
        }
    }

    pub(super) fn find_sorted(&self, index: usize) -> Option<usize> {
        match self {
            Self::General(rows) => rows.binary_search_by_key(&index, |e| key_index(&e.key).unwrap()).ok(),
            Self::Compact { rows, keys, .. } =>
                rows.binary_search_by_key(&index, |e| key_index(&scalar(*keys, e.key)).unwrap()).ok(),
        }
    }

    #[inline]
    pub(super) fn payload(&self, i: usize, key: bool) -> usize {
        match self {
            Self::General(rows) => (if key { &rows[i].key } else { &rows[i].value }).string_bytes(),
            Self::Compact { .. } => 0,
        }
    }

    #[inline]
    pub(super) fn undefined_value(&self, i: usize) -> bool {
        match self {
            Self::General(rows) => matches!(rows[i].value, Value::Undefined),
            Self::Compact { values, .. } => *values == 0,
        }
    }

    #[inline]
    pub(super) fn read(&self, i: usize, key: bool) -> Value {
        match self {
            Self::General(rows) => project(if key { &rows[i].key } else { &rows[i].value }),
            Self::Compact { rows, keys, values, .. } => if key {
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
        if let Self::Compact { rows, keys, values, .. } = self {
            let mut expanded = Vec::new();
            reserve(&mut expanded, capacity, minimum)?;
            for row in rows {
                expanded.push(Entry {
                    sequence: row.sequence,
                    key: scalar(*keys, row.key),
                    value: scalar(*values, row.value),
                });
            }
            *self = Self::General(expanded);
        }
        Ok(())
    }

    pub(super) fn replace(&mut self, i: usize, value: &Value) -> Result<()> {
        if let Self::Compact { rows, values, .. } = self {
            if let Some((tag, bits)) = word(value) {
                if tag == *values {
                    rows[i].value = bits;
                    return Ok(());
                }
            }
            let capacity = self.capacity();
            self.widen(capacity, capacity)?;
        }
        let Self::General(rows) = self else { unreachable!() };
        rows[i].value = project(value);
        Ok(())
    }

    pub(super) fn append(&mut self, capacity: usize, sequence: u64, key: &Value, value: &Value, hint: usize) -> Result<()> {
        let minimum = self.len() + 1;
        if matches!(self, Self::General(rows) if rows.capacity() == 0) {
            if let (Some((keys, _)), Some((values, _))) = (word(key), word(value)) {
                let mut rows = Vec::new();
                // Optional physical reservation only. On pressure the original
                // one-entry allocation and failure order remain available.
                if sequence == 0 && hint > capacity {
                    let _ = rows.try_reserve_exact(hint.min(256));
                }
                *self = Self::Compact { rows, keys, values, charge: 0 };
            }
        }
        if let Self::Compact { rows, keys, values, charge } = self {
            if let (Some((kt, k)), Some((vt, v))) = (word(key), word(value)) {
                if rows.is_empty() || (kt == *keys && vt == *values) {
                    reserve(rows, capacity, minimum)?;
                    *charge = if capacity < rows.capacity() && capacity < 256 { capacity as u8 } else { 0 };
                    *keys = kt;
                    *values = vt;
                    // Canonicalize the key only. A value of -0 must round-trip.
                    let k = if kt == 9 && k == (-0.0f32).to_bits() { 0 } else { k };
                    rows.push(Words { sequence, key: k, value: v });
                    return Ok(());
                }
            }
            let required = minimum.max(self.capacity());
            self.widen(capacity, required)?;
        }
        let Self::General(rows) = self else { unreachable!() };
        reserve(rows, capacity, minimum)?;
        rows.push(Entry { sequence, key: canonical_key(key), value: project(value) });
        Ok(())
    }
}
