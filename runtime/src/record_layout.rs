// SilicTS packed scalar record layouts. Project license not yet selected.
use super::{primitives::Primitive, Result, Value};
use std::rc::Rc;

pub(crate) const MAX_FIELDS: usize = 64;
const MAX_KEY_BYTES: usize = 4096;

use super::aot::FixedField as Field;
use std::borrow::Cow;

/// Immutable, checked metadata shared by every record created from one hint.
/// The wire format contains names and kinds only; offsets are always derived.
#[derive(Debug)]
pub(crate) struct Layout {
    fields: Cow<'static, [Field]>,
    byte_len: usize,
    storage_bytes: usize,
}
impl Layout {
    pub fn new(fields: Vec<(String, u8)>) -> Result<Self> {
        if fields.is_empty() || fields.len() > MAX_FIELDS {
            return Err("packed record layout requires 1 through 64 fields".into());
        }
        let mut output: Vec<Field> = Vec::with_capacity(fields.len());
        let mut bytes = 0usize;
        let mut keys = 0usize;
        for (key, kind) in fields {
            let width = Field::width(kind).ok_or("invalid packed record field kind")?;
            keys = keys.saturating_add(key.len());
            if key.is_empty() || keys > MAX_KEY_BYTES {
                return Err(
                    "packed record keys must be nonempty and total at most 4096 bytes".into(),
                );
            }
            if output.iter().any(|field| &*field.key == key) {
                return Err("duplicate packed record field".into());
            }
            bytes = (bytes + width - 1) & !(width - 1);
            output.push(Field {
                key: Cow::Owned(key),
                kind,
                offset: bytes as u16,
            });
            bytes += width;
        }
        let byte_len = (bytes + 7) & !7;
        if byte_len > 512 {
            return Err("packed record storage exceeds 512 bytes".into());
        }
        let storage_bytes = std::mem::size_of::<Self>()
            + output.len() * std::mem::size_of::<Field>()
            + keys;
        Ok(Self {
            fields: Cow::Owned(output),
            byte_len,
            storage_bytes,
        })
    }
    pub(crate) fn linked(layout: &super::aot::FixedLayout) -> Self {
        Self {
            fields: Cow::Borrowed(layout.fields),
            byte_len: layout.byte_len,
            storage_bytes: std::mem::size_of::<Self>(),
        }
    }
    pub fn fields(&self) -> &[Field] {
        &self.fields
    }
    pub fn len(&self) -> usize {
        self.fields.len()
    }
    pub fn byte_len(&self) -> usize {
        self.byte_len
    }
    pub fn storage_bytes(&self) -> usize {
        self.storage_bytes
    }
}


// Constant comparisons avoid a variable 64-bit shift on 32-bit MCUs. Float
// fields accept every bit pattern, including signed zero and NaN payloads.
#[inline(always)]
fn canonical_bits(kind: u8, bits: u64) -> bool {
    match kind {
        1 | 2 => bits <= u8::MAX as u64,
        3 | 4 => bits <= u16::MAX as u64,
        5 | 6 | 9 => bits <= u32::MAX as u64,
        7 | 8 | 10 | 11 => true,
        12 => bits <= 1,
        _ => false,
    }
}
fn value_bits(value: &Value, kind: u8) -> Option<u64> {
    match value {
        Value::Primitive(value) if value.kind == kind => Some(value.bits),
        Value::Number(value) if kind == 11 => Some(value.to_bits()),
        Value::Bool(value) if kind == 12 => Some(u64::from(*value)),
        _ => None,
    }
}

/// No managed references or tagged Value slots. Natural alignment guarantees
/// each field fits in one word; checked offsets allow aligned native loads.
#[derive(Debug)]
pub(crate) struct Packed {
    pub layout: Rc<Layout>,
    words: Box<[u64]>,
    initialized: u16,
    key_bytes: u16,
}
impl Packed {
    pub fn new(layout: Rc<Layout>) -> Self {
        let words = vec![0; layout.byte_len() / 8].into_boxed_slice();
        Self {
            layout,
            words,
            initialized: 0,
            key_bytes: 0,
        }
    }
    pub fn len(&self) -> usize {
        usize::from(self.initialized)
    }
    /// Numeric fields have no transitive allocations. Track initialized key
    /// bytes incrementally so quota scans never visit/materialize every field.
    pub fn storage_bytes(&self) -> usize {
        usize::from(self.key_bytes) + self.len() * 3 * std::mem::size_of::<Value>()
    }
    #[inline(always)]
    fn read_field(words: &[u64], field: &Field) -> u64 {
        // SAFETY: Layout derives natural alignment and bounds every field in
        // this owned u64-aligned allocation. All bytes start initialized, and
        // each integer type accepts every bit pattern. No pointer escapes; no
        // application callback or mutation overlaps this shared borrow.
        unsafe {
            let pointer = words.as_ptr().cast::<u8>().add(usize::from(field.offset));
            match field.kind {
                1 | 2 | 12 => u64::from(pointer.read()),
                3 | 4 => u64::from(pointer.cast::<u16>().read()),
                5 | 6 | 9 => u64::from(pointer.cast::<u32>().read()),
                _ => pointer.cast::<u64>().read(),
            }
        }
    }
    #[inline(always)]
    fn write_field(words: &mut [u64], field: &Field, bits: u64) {
        // SAFETY: The same checked alignment/bounds invariant as read_field(), with
        // an exclusive owner borrow. Runtime kind/canonical-bit guards precede
        // this method, so narrowing never changes an accepted numeric value.
        unsafe {
            let pointer = words
                .as_mut_ptr()
                .cast::<u8>()
                .add(usize::from(field.offset));
            match field.kind {
                1 | 2 | 12 => pointer.write(bits as u8),
                3 | 4 => pointer.cast::<u16>().write(bits as u16),
                5 | 6 | 9 => pointer.cast::<u32>().write(bits as u32),
                _ => pointer.cast::<u64>().write(bits),
            }
        }
    }
    pub fn value(&self, index: usize) -> Value {
        assert!(index < self.len());
        let kind = self.layout.fields[index].kind;
        let bits = Self::read_field(&self.words, &self.layout.fields[index]);
        match kind {
            11 => Value::Number(f64::from_bits(bits)),
            12 => Value::Bool(bits != 0),
            _ => Value::Primitive(Primitive { kind, bits }),
        }
    }
    pub fn set(&mut self, index: usize, value: &Value) -> bool {
        if index >= self.len() {
            return false;
        }
        let Some(bits) = value_bits(value, self.layout.fields[index].kind) else {
            return false;
        };
        Self::write_field(&mut self.words, &self.layout.fields[index], bits);
        true
    }
    pub fn push(&mut self, key: &str, value: &Value) -> bool {
        let index = self.len();
        let Some(field) = self.layout.fields.get(index) else {
            return false;
        };
        if &*field.key != key {
            return false;
        }
        let Some(bits) = value_bits(value, field.kind) else {
            return false;
        };
        Self::write_field(&mut self.words, &self.layout.fields[index], bits);
        self.initialized += 1;
        self.key_bytes += key.len() as u16;
        true
    }
    // The layout proves alignment and bounds. A lease may only write the
    // exact field width; adjacent fields can occupy the rest of the word.
    pub(crate) fn scalar_slot(&mut self, index: usize, kind: u8) -> Option<*mut u8> {
        if !self.scalar_kind_at(index, kind) { return None; }
        let offset = usize::from(self.layout.fields[index].offset);
        Some(self.words.as_mut_ptr().cast::<u8>().wrapping_add(offset))
    }
    pub fn scalar_kind_at(&self, index: usize, kind: u8) -> bool {
        index < self.len() && self.layout.fields[index].kind == kind
    }
    pub fn native_scalar_at(&self, index: usize, kind: u8) -> Option<u64> {
        if index >= self.len() {
            return None;
        }
        let field = &self.layout.fields[index];
        if field.kind != kind {
            return None;
        }
        Some(Self::read_field(&self.words, field))
    }
    pub fn set_native_scalar_at(&mut self, index: usize, kind: u8, bits: u64) -> bool {
        if index >= self.len() || !canonical_bits(kind, bits) {
            return false;
        }
        let field = &self.layout.fields[index];
        if field.kind != kind {
            return false;
        }
        Self::write_field(&mut self.words, field, bits);
        true
    }
    #[cfg(test)]
    pub fn native_scalar(&self, key: &str, kind: u8) -> Option<u64> {
        let index = self.layout.fields[..self.len()]
            .iter()
            .position(|field| &*field.key == key)?;
        self.native_scalar_at(index, kind)
    }
    #[cfg(test)]
    pub fn set_native_scalar(&mut self, key: &str, kind: u8, bits: u64) -> bool {
        let Some(index) = self.layout.fields[..self.len()]
            .iter()
            .position(|field| &*field.key == key)
        else {
            return false;
        };
        self.set_native_scalar_at(index, kind, bits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aligned_layout_preserves_exact_scalar_bits() {
        let fields = [
            ("byte", 1),
            ("flag", 12),
            ("wide", 7),
            ("small", 9),
            ("number", 11),
        ]
        .into_iter()
        .map(|(key, kind)| (key.into(), kind))
        .collect();
        let layout = Rc::new(Layout::new(fields).unwrap());
        assert_eq!(
            layout
                .fields()
                .iter()
                .map(|field| field.offset)
                .collect::<Vec<_>>(),
            [0, 1, 8, 16, 24]
        );
        assert_eq!(layout.byte_len(), 32);
        let mut data = Packed::new(layout);
        let values = [
            Value::Primitive(Primitive::new(1, 255).unwrap()),
            Value::Bool(true),
            Value::Primitive(Primitive::new(7, u64::MAX).unwrap()),
            Value::Primitive(Primitive::new(9, 0x8000_0000).unwrap()),
            Value::Number(-0.0),
        ];
        for (index, value) in values.iter().enumerate() {
            let key = data.layout.fields[index].key.clone();
            assert!(data.push(&key, value));
        }
        assert_eq!(data.native_scalar("wide", 7), Some(u64::MAX));
        assert_eq!(data.native_scalar("small", 9), Some(0x8000_0000));
        assert_eq!(data.native_scalar("number", 11), Some((-0.0f64).to_bits()));
        assert!(!data.set_native_scalar("flag", 12, 2));
        assert!(!data.set(2, &Value::Number(1.0)));
        assert!(data.set_native_scalar("byte", 1, 1));
        assert_eq!(data.native_scalar("flag", 12), Some(1));
        assert_eq!(data.native_scalar("wide", 7), Some(u64::MAX));
    }
    #[test]
    fn native_store_checks_width_without_reading_or_changing_other_fields() {
        for kind in 1..=12 {
            let layout = Rc::new(Layout::new(vec![("value".into(), kind)]).unwrap());
            let mut data = Packed::new(layout);
            assert!(!data.scalar_kind_at(0, kind));
            assert!(!data.set_native_scalar_at(0, kind, 0));
            let initial = match kind {
                11 => Value::Number(0.0),
                12 => Value::Bool(false),
                _ => Value::Primitive(Primitive::new(kind, 0).unwrap()),
            };
            assert!(data.push("value", &initial));
            assert!(data.scalar_kind_at(0, kind));
            assert!(!data.scalar_kind_at(1, kind));
            assert!(!data.scalar_kind_at(0, 0));
            let maximum = match kind {
                1 | 2 => u8::MAX as u64,
                3 | 4 => u16::MAX as u64,
                5 | 6 | 9 => u32::MAX as u64,
                12 => 1,
                _ => u64::MAX,
            };
            assert!(data.set_native_scalar_at(0, kind, maximum));
            assert_eq!(data.native_scalar_at(0, kind), Some(maximum));
            if maximum != u64::MAX {
                assert!(!data.set_native_scalar_at(0, kind, maximum + 1));
                assert_eq!(data.native_scalar_at(0, kind), Some(maximum));
            }
            assert!(!data.set_native_scalar_at(0, 0, 0));
            for bits in match kind {
                9 => vec![0x8000_0000, 0x7fc0_1234, 0xffc0_4321],
                10 | 11 => vec![
                    0x8000_0000_0000_0000,
                    0x7ff8_0000_0000_1234,
                    0xfff8_0000_0000_4321,
                ],
                7 | 8 => vec![9_007_199_254_740_993, u64::MAX],
                _ => vec![0],
            } {
                assert!(data.set_native_scalar_at(0, kind, bits));
                assert_eq!(data.native_scalar_at(0, kind), Some(bits));
            }
        }
    }
    #[test]
    fn layout_rejects_unbounded_or_ambiguous_metadata() {
        assert!(Layout::new(vec![]).is_err());
        assert!(Layout::new(vec![("x".into(), 0)]).is_err());
        assert!(Layout::new(vec![("x".into(), 1), ("x".into(), 2)]).is_err());
        assert!(Layout::new(vec![("x".repeat(4097), 1)]).is_err());
        assert!(Layout::new((0..65).map(|i| (i.to_string(), 1)).collect()).is_err());
        assert_eq!(
            Layout::new((0..64).map(|i| (i.to_string(), 11)).collect())
                .unwrap()
                .byte_len(),
            512
        );
    }
}
