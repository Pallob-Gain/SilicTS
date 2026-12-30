// SilicTS packed scalar record layouts. Project license not yet selected.
use super::{primitives::{Bits, Primitive}, Result, Value};
use std::rc::Rc;

pub(crate) const MAX_FIELDS: usize = crate::MAX_RECORD_FIELDS;
const MAX_KEY_BYTES: usize = 4096;

use super::aot::FixedField as Field;
use std::borrow::Cow;

// Keep fixed descriptors and owner-created layouts at the same size as
// Cow<[Field]>. Only the fixed, JSON-using image can point to an encoder.
// Values, field offsets and logical accounting are independent of this choice.
#[derive(Debug)]
enum Fields {
    Owner(Box<[Field]>),
    Static(&'static [Field]),
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    Encoded(&'static super::aot::FixedEncoder),
}
const _: () = assert!(std::mem::size_of::<Fields>() == std::mem::size_of::<Cow<'static, [Field]>>());
impl std::ops::Deref for Fields {
    type Target = [Field];
    #[inline]
    fn deref(&self) -> &[Field] {
        match self {
            Self::Owner(items) => items,
            Self::Static(items) => items,
            #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
            Self::Encoded(plan) => plan.fields,
        }
    }
}

/// Immutable, checked metadata shared by every record created from one hint.
/// Wire metadata stores names, kinds and an optional ID. Offsets are always derived.
#[derive(Debug)]
pub(crate) struct Layout {
    fields: Fields,
    byte_len: u16,
    roots: u8,
    // Part of the generated output plan. Fits the existing alignment gap.
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    pub(crate) json_ordered: bool,
    // Zero describes an ordinary record. A closed class shares its ID
    // across all scalar or mixed instances of this layout.
    pub(crate) class_id: u16,
    // Constant logical charge for a complete body, excluding managed values.
    body_charge: u16,
}
const _: () = assert!(Layout::body_charge(MAX_FIELDS, MAX_KEY_BYTES) <= u16::MAX as usize);
/// Owner-created schemas use reference counting. A descriptor embedded in
/// a fixed image has program lifetime and never needs a refcount or a copy.
#[derive(Clone, Debug)]
pub(crate) enum LayoutRef {
    Local(Rc<Layout>),
    Fixed(&'static Layout),
}
impl LayoutRef {
    pub(crate) fn new(layout: Layout) -> Self {
        Self::Local(Rc::new(layout))
    }
    pub(crate) fn same(&self, other: &Self) -> bool {
        std::ptr::eq(&**self, &**other)
    }
}
impl std::ops::Deref for LayoutRef {
    type Target = Layout;
    fn deref(&self) -> &Layout {
        match self {
            Self::Local(layout) => layout,
            Self::Fixed(layout) => layout,
        }
    }
}
impl Layout {
    pub fn new(fields: Vec<(String, u8)>) -> Result<Self> {
        Self::checked(fields, 0)
    }
    pub(crate) fn checked(fields: Vec<(String, u8)>, class_id: u16) -> Result<Self> {
        if fields.is_empty() || fields.len() > MAX_FIELDS {
            return Err("packed record layout requires 1 through 64 fields".into());
        }
        let mut output: Vec<Field> = Vec::with_capacity(fields.len());
        let (mut bytes, mut roots) = (0usize, 0u8);
        let mut keys = 0usize;
        for (key, kind) in fields {
            let (offset, next, count) = Field::place(kind, bytes, roots)
                .ok_or("invalid packed record field kind")?;
            keys = keys.saturating_add(key.len());
            if key.is_empty() || keys > MAX_KEY_BYTES {
                return Err(
                    "packed record keys must be nonempty and total at most 4096 bytes".into(),
                );
            }
            if output.iter().any(|field| &*field.key == key) {
                return Err("duplicate packed record field".into());
            }
            output.push(Field { key: Cow::Owned(key), kind, offset });
            bytes = next;
            roots = count;
        }
        let byte_len = (bytes + 7) & !7;
        if byte_len > 512 {
            return Err("packed record storage exceeds 512 bytes".into());
        }
        // Root-only layouts have no numeric prefix. They always use the
        // traced owner and cannot be reserved as sealed scalar storage.
        #[cfg(all(target_os = "espidf", not(feature = "wide-records")))]
        if Field::wide(bytes, roots) {
            return Err("wide record support is not linked".into());
        }
        let body_charge = Self::body_charge(output.len(), keys);
        Ok(Self {
            #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
            json_ordered: Self::json_ordered(&output),
            fields: Fields::Owner(output.into_boxed_slice()),
            byte_len: byte_len as u16,
            roots,
            class_id,
            body_charge: body_charge as u16,
        })
    }
    // For a fixed descriptor rustc proves the output order and escaping
    // once at build time. Numeric-looking keys keep the ordinary JS sort.
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    const fn json_ordered(fields: &[Field]) -> bool {
        let mut i = 0;
        while i < fields.len() {
            let key = match &fields[i].key {
                Cow::Borrowed(key) => key.as_bytes(),
                Cow::Owned(key) => key.as_bytes(),
            };
            if !key.is_empty() && key[0].is_ascii_digit() { return false; }
            let mut j = 0;
            while j < key.len() {
                if matches!(key[j], 0..=31 | b'"' | b'\\') { return false; }
                j += 1;
            }
            i += 1;
        }
        true
    }
    const fn body_charge(count: usize, keys: usize) -> usize {
        count * 3 * std::mem::size_of::<Value>() + keys
    }
    pub(crate) const fn linked(
        fields: &'static [Field], byte_len: u16, roots: u8, class_id: u16,
        _encoder: Option<&'static super::aot::FixedEncoder>,
    ) -> Self {
        // Generated descriptors compute this once at Rust compile time.
        let mut keys = 0;
        let mut i = 0;
        while i < fields.len() {
            // Firmware uses borrowed literals. The host linker readback
            // also builds fixed tables from verified, owned package keys.
            keys += match &fields[i].key {
                Cow::Borrowed(key) => key.len(),
                Cow::Owned(key) => key.len(),
            };
            i += 1;
        }
        assert!(keys <= MAX_KEY_BYTES);
        Self { fields: match _encoder {
                #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
                Some(plan) => Fields::Encoded(plan),
                _ => Fields::Static(fields),
            }, byte_len, roots, class_id,
            #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
            json_ordered: Self::json_ordered(fields),
            body_charge: Self::body_charge(fields.len(), keys) as u16 }
    }
    /// Logical charge of a complete body without its managed values.
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    pub(crate) fn fixed_charge(&self) -> usize { usize::from(self.body_charge) }
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    pub(crate) fn json_capacity(&self) -> usize {
        // Key bytes, punctuation and a small decimal per field, without
        // walking the keys. Longer values grow the output normally.
        let keys = usize::from(self.body_charge) - Self::body_charge(self.len(), 0);
        keys + 9 * self.len() + 2
    }
    #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
    pub(crate) fn encoder(&self) -> Option<&'static super::aot::FixedEncoder> {
        match self.fields {
            Fields::Encoded(plan) => Some(plan),
            _ => None,
        }
    }
    pub fn fields(&self) -> &[Field] {
        &self.fields
    }
    /// Offsets depend only on the kinds of the preceding fields. Another
    /// layout with the same leading fields therefore has them in place too.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(crate) fn starts_like(&self, expected: &Self, fields: usize) -> bool {
        if std::ptr::eq(self, expected) { return true; }
        let (Some(own), Some(other)) = (self.fields.get(..fields), expected.fields.get(..fields)) else { return false };
        own.iter().zip(other).all(|(a, b)| a.kind == b.kind && a.offset == b.offset && a.key == b.key)
    }
    pub fn len(&self) -> usize {
        self.fields.len()
    }
    pub fn byte_len(&self) -> usize {
        self.byte_len as usize
    }
    pub fn wide(&self) -> bool {
        Field::wide(self.byte_len(), self.roots)
    }
    pub fn mixed(&self) -> bool {
        self.roots != 0
    }
    pub fn storage_bytes(&self) -> usize {
        if !matches!(self.fields, Fields::Owner(_)) { return 0; }
        self.owned_storage_bytes()
    }
    pub(crate) const fn owned_storage_bytes(&self) -> usize {
        let count = match &self.fields {
            Fields::Static(fields) => fields.len(),
            Fields::Owner(fields) => fields.len(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
            Fields::Encoded(plan) => plan.fields.len(),
        };
        let keys = self.body_charge as usize - Self::body_charge(count, 0);
        std::mem::size_of::<Self>() + count * std::mem::size_of::<Field>() + keys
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
        Value::Primitive(k, bits) if *k == kind => Some(bits.0),
        Value::Number(value) if kind == 11 => Some(value.to_bits()),
        Value::Bool(value) if kind == 12 => Some(u64::from(*value)),
        _ => None,
    }
}

// A single borrow of the complete body, including the reference table.
// The descriptor and its backing words can only originate from the same
// record. The writer supplies a kind, never a byte offset or a root index.
#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
pub(crate) struct JsonFields<'a> {
    fields: &'a [Field],
    words: &'a [Bits],
    roots: &'a [Value],
}

#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
pub(crate) enum JsonSlot<'a> { Bits(u64), Root(&'a Value) }

#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
impl<'a> JsonFields<'a> {
    pub(crate) fn packed(data: &'a Packed) -> Self {
        Self { fields: &data.layout.fields()[..data.len()], words: &data.words, roots: &[] }
    }
    pub(crate) fn mixed(data: &'a Mixed) -> Self {
        let (words, roots) = data.data.parts();
        Self { fields: data.layout.fields(), words, roots }
    }
    #[inline]
    pub(crate) fn len(&self) -> usize { self.fields.len() }

    // Whether a value can recurse, and the bytes held by the strings.
    #[inline]
    pub(crate) fn roots(&self) -> (bool, usize) {
        let mut recursive = false;
        let mut text = 0;
        for value in self.roots {
            match value {
                Value::String(value) => text += value.byte_len(),
                Value::Object(_) | Value::Array(_) => recursive = true,
                _ => {}
            }
        }
        (recursive, text)
    }

    #[inline]
    pub(crate) fn next<const KIND: u8>(&mut self) -> Option<(&'a Field, JsonSlot<'a>)> {
        let (field, tail) = self.fields.split_first()?;
        if KIND != 0 && KIND != field.kind { return None; }
        let slot = if field.kind == 13 {
            JsonSlot::Root(self.roots.get(usize::from(field.offset))?)
        } else {
            JsonSlot::Bits(Packed::read_field(self.words, field))
        };
        self.fields = tail;
        Some((field, slot))
    }
}

/// No managed references or tagged Value slots. Natural alignment guarantees
/// each field fits in one word; checked offsets allow aligned native loads.
#[derive(Debug)]
pub(crate) struct Packed {
    pub layout: LayoutRef,
    words: Box<[Bits]>,
    initialized: u16,
    key_bytes: u16,
}
impl Packed {
    pub fn new(layout: LayoutRef) -> Self {
        assert!(!layout.mixed(), "raw scalar body cannot contain references");
        let words = vec![Bits(0); layout.byte_len() / 8].into_boxed_slice();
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
    fn read_field(words: &[Bits], field: &Field) -> u64 {
        // SAFETY: Layout derives natural alignment and bounds every field in
        // this owned word-aligned allocation. All bytes start initialized, and
        // each integer type accepts every bit pattern. No pointer escapes; no
        // application callback or mutation overlaps this shared borrow.
        unsafe {
            let pointer = words.as_ptr().cast::<u8>().add(usize::from(field.offset));
            match field.kind {
                1 | 2 | 12 => u64::from(pointer.read()),
                3 | 4 => u64::from(pointer.cast::<u16>().read()),
                5 | 6 | 9 => u64::from(pointer.cast::<u32>().read()),
                _ => pointer.cast::<Bits>().read().0,
            }
        }
    }
    #[inline(always)]
    fn write_field(words: &mut [Bits], field: &Field, bits: u64) {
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
                _ => pointer.cast::<Bits>().write(Bits(bits)),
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
            _ => Value::primitive(Primitive { kind, bits }),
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
    // A generated JSON reader already matched this field's exact name.
    // Retain the layout checks before performing the native-width store.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    #[inline]
    pub(crate) fn push_json(&mut self, kind: u8, bits: u64) -> Option<()> {
        let field = self.layout.fields.get(self.len())?;
        if field.kind != kind || !canonical_bits(kind, bits) { return None; }
        Self::write_field(&mut self.words, field, bits);
        self.initialized += 1;
        self.key_bytes += field.key.len() as u16;
        Some(())
    }
    // The layout proves alignment and bounds. A lease may only write the
    // exact field width; adjacent fields can occupy the rest of the word.
    pub(crate) fn scalar_slot(&mut self, index: usize, kind: u8) -> Option<*mut u8> {
        if !self.scalar_kind_at(index, kind) { return None; }
        let offset = usize::from(self.layout.fields[index].offset);
        Some(self.words.as_mut_ptr().cast::<u8>().wrapping_add(offset))
    }
    /// Give a complete body the fields of a new record. False changes nothing.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(crate) fn renew(&mut self, layout: &LayoutRef, fields: &[Option<Value>]) -> bool {
        let own = &self.layout;
        let bits = |field: &Field, value: &Option<Value>| value.as_ref().and_then(|value| value_bits(value, field.kind));
        if !own.same(layout) || self.len() != own.fields.len() || fields.len() != self.len()
            || own.fields.iter().zip(fields).any(|(field, value)| bits(field, value).is_none())
        {
            return false;
        }
        for (field, value) in own.fields.iter().zip(fields) {
            if let Some(bits) = bits(field, value) { Self::write_field(&mut self.words, field, bits); }
        }
        true
    }
    /// The words of a complete body with this layout. Its fields can become
    /// those of a new record.
    #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
    pub(crate) fn renewable(&mut self, layout: &LayoutRef) -> Option<*mut u8> {
        (self.layout.same(layout) && self.len() == self.layout.fields.len()).then(|| self.words.as_mut_ptr().cast())
    }
    /// The scalar words, if the leading fields are initialized and in place.
    pub(crate) fn view(&mut self, expected: &Layout, fields: usize) -> Option<*mut u8> {
        (fields <= self.len() && self.layout.starts_like(expected, fields)).then(|| self.words.as_mut_ptr().cast())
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

// One compact representation for every non-inline body. The native words
// occupy the aligned prefix (possibly empty), followed by the exact number
// of traced slots. Field access never dispatches on a payload size class.
#[derive(Debug)]
enum Payload {
    // Spend the omitted private-slot Vec on a traced field and one word.
    // Its Value discriminant provides the niche for the allocated variant.
    #[cfg(any(test, all(target_os = "espidf", feature = "rooted-fields",
        feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint")))))]
    Inline(Single),
    // The lengths fit beside the discriminant, including on 32-bit targets.
    Allocated {
        base: std::ptr::NonNull<std::mem::MaybeUninit<u64>>,
        words: u8,
        roots: u8,
    },
}

// The reference follows the word, as in an allocation. Native code finds it
// at the same distance from a view of either form.
#[cfg(any(test, all(target_os = "espidf", feature = "rooted-fields",
    feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint")))))]
#[derive(Debug)]
#[repr(C)]
struct Single {
    words: [Bits; 1],
    roots: [Value; 1],
}

impl Payload {
    fn units(words: u8, roots: u8) -> usize {
        usize::from(words) + (usize::from(roots) * std::mem::size_of::<Value>()).div_ceil(8)
    }

    fn allocate(layout: &Layout) -> Self {
        const _: () = assert!(std::mem::align_of::<Value>() <= std::mem::align_of::<u64>());
        // Layout::new and FixedLayout::new bound both counts by 64.
        let words = (layout.byte_len() / 8) as u8;
        let roots = layout.roots;
        let mut storage = Box::<[u64]>::new_uninit_slice(Self::units(words, roots));
        for word in &mut storage[..usize::from(words)] {
            word.write(0);
        }
        let base = std::ptr::NonNull::from(Box::leak(storage)).cast::<std::mem::MaybeUninit<u64>>();
        // SAFETY: The numeric prefix ends on a Value-aligned boundary.
        // units() reserves space for every root and any final padding. Write
        // each root once before publishing, with no intervening fallible work.
        unsafe {
            let first = base.as_ptr().add(usize::from(words)).cast::<Value>();
            for i in 0..usize::from(roots) {
                first.add(i).write(Value::Undefined);
            }
        }
        Self::Allocated { base, words, roots }
    }
}

impl Drop for Payload {
    fn drop(&mut self) {
        let (base, words, roots) = match self {
            #[cfg(any(test, all(target_os = "espidf", feature = "rooted-fields",
                feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint")))))]
            Self::Inline(_) => return,
            Self::Allocated { base, words, roots } => (base, words, roots),
        };
        // SAFETY: This is the sole owner of the allocation leaked by
        // allocate(). Drop the initialized Values once, then recover the
        // original allocation with its exact length and alignment.
        unsafe {
            let first = base.as_ptr().add(usize::from(*words)).cast::<Value>();
            std::ptr::drop_in_place(std::ptr::slice_from_raw_parts_mut(first, usize::from(*roots)));
            let storage = std::ptr::slice_from_raw_parts_mut(base.as_ptr(), Self::units(*words, *roots));
            drop(Box::from_raw(storage));
        }
    }
}

impl Payload {
    #[inline]
    fn parts(&self) -> (&[Bits], &[Value]) {
        match self {
            #[cfg(any(test, all(target_os = "espidf", feature = "rooted-fields",
                feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint")))))]
            Self::Inline(Single { words, roots }) => (words, roots),
            Self::Allocated { base, words, roots } => {
                // SAFETY: allocate() initialized both disjoint regions. Their
                // slices borrow only the lifetime of this shared owner.
                unsafe {
                    let start = base.as_ptr().cast::<Bits>();
                    let n = usize::from(*words);
                    (std::slice::from_raw_parts(start, n),
                     std::slice::from_raw_parts(start.add(n).cast(), usize::from(*roots)))
                }
            }
        }
    }
    #[inline]
    fn parts_mut(&mut self) -> (&mut [Bits], &mut [Value]) {
        match self {
            #[cfg(any(test, all(target_os = "espidf", feature = "rooted-fields",
                feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint")))))]
            Self::Inline(Single { words, roots }) => (words, roots),
            Self::Allocated { base, words, roots } => {
                // SAFETY: Same disjoint regions as parts(), with exclusive
                // access to the owner for both returned lifetimes.
                unsafe {
                    let start = base.as_ptr().cast::<Bits>();
                    let n = usize::from(*words);
                    (std::slice::from_raw_parts_mut(start, n),
                     std::slice::from_raw_parts_mut(start.add(n).cast(), usize::from(*roots)))
                }
            }
        }
    }
}

impl Payload {
    /// The place `bytes` before the first reference, where the scalar words
    /// of a layout with that many bytes start.
    #[inline]
    fn address(&mut self, bytes: usize) -> *mut u8 {
        match self {
            #[cfg(any(test, all(target_os = "espidf", feature = "rooted-fields",
                feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint")))))]
            Self::Inline(single) => std::ptr::from_mut(single).cast::<u8>()
                .wrapping_add(std::mem::offset_of!(Single, roots) - bytes),
            Self::Allocated { base, words, .. } => {
                debug_assert_eq!(usize::from(*words) * 8, bytes);
                base.as_ptr().cast()
            }
        }
    }
}

#[derive(Debug)]
pub(crate) struct Mixed {
    pub layout: LayoutRef,
    data: Payload,
}
#[cfg(not(any(test, all(target_os = "espidf", feature = "rooted-fields",
    feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint"))))))]
const _: () = {
    assert!(std::mem::size_of::<Payload>() == 2 * std::mem::size_of::<usize>());
    assert!(std::mem::size_of::<Mixed>() <= std::mem::size_of::<Packed>());
};
impl Mixed {
    pub fn new(layout: LayoutRef) -> Self {
        assert!(layout.mixed());
        #[cfg(any(test, all(target_os = "espidf", feature = "rooted-fields",
            feature = "fixed-no-private-slots", not(any(feature = "threading", feature = "bigint")))))]
        if layout.roots == 1 && layout.byte_len() <= 8 {
            return Self { layout, data: Payload::Inline(Single { words: [Bits(0)], roots: [Value::Undefined] }) };
        }
        Self { data: Payload::allocate(&layout), layout }
    }
    // Initialize from the already evaluated STRUCT_NEW window in one pass.
    // Only unbranded records may fall back to ordinary properties.
    pub fn initialize(&mut self, fields: &[Option<Value>]) -> Result<Option<usize>> {
        debug_assert_eq!(fields.len(), self.layout.len());
        let mut charge = usize::from(self.layout.body_charge);
        let (words, roots) = self.data.parts_mut();
        for (field, slot) in self.layout.fields().iter().zip(fields) {
            let value = slot.as_ref().ok_or_else(|| {
                if self.layout.class_id != 0 { super::typed::panic::typed_violation() }
                else { crate::typed::panic::UNASSIGNED_REGISTER.into() }
            })?;
            if field.kind == 13 {
                charge += value.string_bytes();
                roots[usize::from(field.offset)] = value.clone();
            } else if !Self::store_scalar(words, field, value) {
                if self.layout.class_id != 0 { return Err(super::typed::panic::typed_violation()); }
                return Ok(None);
            }
        }
        debug_assert_eq!(charge, self.storage_bytes());
        Ok(Some(charge))
    }
    #[inline]
    fn store_scalar(words: &mut [Bits], field: &Field, value: &Value) -> bool {
        let Some(bits) = value_bits(value, field.kind) else { return false };
        if !canonical_bits(field.kind, bits) { return false; }
        Packed::write_field(words, field, bits);
        true
    }
    pub fn storage_bytes(&self) -> usize {
        usize::from(self.layout.body_charge) + self.data.parts().1.iter().map(Value::string_bytes).sum::<usize>()
    }
    #[cfg(any(feature = "rooted-fields", not(all(target_os = "espidf", feature = "fixed-no-cycle-collector"))))]
    #[inline]
    pub(super) fn traced_roots(&self) -> &[Value] {
        self.data.parts().1
    }
    // FIELD_GET/SET carry a checked kind and may carry a one-based
    // position. Recheck the key even on a cache hit. A stale hint must
    // resolve against this layout, never a sibling's numeric offsets.
    #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
    #[inline]
    pub(super) fn root_index(&self, key: &str, position: usize) -> Option<usize> {
        let fields = self.layout.fields();
        let field = fields.get(position.wrapping_sub(1)).filter(|f| &*f.key == key)
            .or_else(|| fields.iter().find(|f| &*f.key == key))?;
        (field.kind == 13).then_some(usize::from(field.offset))
    }
    pub(super) fn hand_over(&mut self, release: &mut crate::release::Release) {
        for root in self.data.parts_mut().1 { release.slot(root); }
    }
    #[cfg(any(not(target_os = "espidf"), feature = "rooted-fields"))]
    #[inline]
    pub(super) fn root_mut(&mut self, index: usize) -> Option<&mut Value> {
        self.data.parts_mut().1.get_mut(index)
    }
    pub fn get(&self, index: usize) -> crate::object_shapes::PropertyValue<'_> {
        use crate::object_shapes::PropertyValue;
        let field = &self.layout.fields[index];
        let (words, roots) = self.data.parts();
        if field.kind == 13 {
            return PropertyValue::Borrowed(&roots[field.offset as usize]);
        }
        let bits = Packed::read_field(words, field);
        PropertyValue::Owned(match field.kind {
            11 => Value::Number(f64::from_bits(bits)),
            12 => Value::Bool(bits != 0),
            kind => Value::primitive(Primitive { kind, bits }),
        })
    }
    // Preflight generic writes with the same rules as set(), before a
    // bulk operation or cached replacement can mutate any visible field.
    #[cfg(not(all(target_os = "espidf", feature = "fixed-no-class-id", feature = "fixed-no-property-set")))]
    pub(super) fn accepts(&self, index: usize, value: &Value) -> bool {
        let kind = self.layout.fields[index].kind;
        kind == 13 || value_bits(value, kind).is_some_and(|bits| canonical_bits(kind, bits))
    }
    pub fn set(&mut self, index: usize, value: &Value) -> bool {
        let field = &self.layout.fields[index];
        if field.kind == 13 {
            let root = field.offset as usize;
            self.data.parts_mut().1[root] = value.clone();
            return true;
        }
        Self::store_scalar(self.data.parts_mut().0, field, value)
    }
    pub fn scalar_kind_at(&self, index: usize, kind: u8) -> bool {
        kind != 13 && self.layout.fields.get(index).is_some_and(|f| f.kind == kind)
    }
    pub fn native_scalar_at(&self, index: usize, kind: u8) -> Option<u64> {
        self.scalar_kind_at(index, kind)
            .then(|| Packed::read_field(self.data.parts().0, &self.layout.fields[index]))
    }
    pub fn set_native_scalar_at(&mut self, index: usize, kind: u8, bits: u64) -> bool {
        if !canonical_bits(kind, bits) || !self.scalar_kind_at(index, kind) { return false; }
        let field = &self.layout.fields[index];
        Packed::write_field(self.data.parts_mut().0, field, bits);
        true
    }
    /// The scalar words, if the leading fields are in place. A constructed
    /// body has every field.
    pub(crate) fn view(&mut self, expected: &Layout, fields: usize) -> Option<*mut u8> {
        self.layout.starts_like(expected, fields).then(|| self.data.address(self.layout.byte_len()))
    }
    /// Every field of `expected` has its place at a fixed distance from the view.
    pub(crate) fn has_places(&self, expected: &Layout) -> bool {
        self.layout.byte_len() == expected.byte_len() && self.layout.starts_like(expected, expected.len())
    }
    pub(crate) fn scalar_slot(&mut self, index: usize, kind: u8) -> Option<*mut u8> {
        if !self.scalar_kind_at(index, kind) { return None; }
        let offset = self.layout.fields[index].offset as usize;
        Some(self.data.parts_mut().0.as_mut_ptr().cast::<u8>().wrapping_add(offset))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_view_needs_initialized_leading_fields_in_place() {
        let layout = |fields: &[(&str, u8)]| {
            LayoutRef::new(Layout::new(fields.iter().map(|&(k, kind)| (k.into(), kind)).collect()).unwrap())
        };
        let own = layout(&[("a", 1), ("b", 6)]);
        let mut body = Packed::new(own.clone());
        assert!(body.push("a", &Value::primitive(Primitive { kind: 1, bits: 7 })));
        assert_eq!(body.view(&own, 2), None);
        assert_eq!(body.view(&own, 1), body.scalar_slot(0, 1));
        assert!(body.push("b", &Value::primitive(Primitive { kind: 6, bits: 9 })));
        assert_eq!(body.view(&own, 2).map(|base| base.wrapping_add(4)), body.scalar_slot(1, 6));
        assert_eq!(body.view(&layout(&[("a", 1), ("c", 6)]), 2), None);

        // Inline and allocated bodies. A reference has no scalar offset.
        for fields in [vec![("a", 6), ("r", 13)], vec![("a", 6), ("r", 13), ("s", 13), ("b", 11)]] {
            let own = layout(&fields);
            let mut body = Mixed::new(own.clone());
            assert_eq!(body.view(&own, fields.len()), body.scalar_slot(0, 6));
            assert_eq!(body.view(&layout(&[("a", 6), ("r", 11)]), 2), None);
            assert_eq!(body.view(&layout(&[("a", 6), ("r", 13)]), 2), body.scalar_slot(0, 6));
        }
    }

    #[test]
    fn references_have_a_fixed_distance_from_a_view() {
        assert_eq!(std::mem::size_of::<Payload>(), std::mem::size_of::<Single>());
        let stride = std::mem::size_of::<Value>() as u16;
        let forms: [&[u8]; 6] = [&[13], &[6, 13], &[13, 11], &[13, 13], &[1, 13, 11, 13, 12], &[13, 11, 11]];
        for kinds in forms {
            let fields: Vec<_> = kinds.iter().enumerate().map(|(i, &kind)| (i.to_string(), kind)).collect();
            let own = LayoutRef::new(Layout::new(fields.clone()).unwrap());
            let mut body = Mixed::new(own.clone());
            let view = body.view(&own, fields.len()).unwrap();
            for (at, &offset) in own.fields().iter().zip(&crate::aot::FixedLayout::places(&fields, stride).unwrap()) {
                let address = view.wrapping_add(usize::from(offset));
                match at.kind {
                    13 => assert_eq!(address, std::ptr::from_ref(&body.traced_roots()[usize::from(at.offset)]).cast::<u8>().cast_mut()),
                    kind => assert_eq!(Some(address), body.scalar_slot(at.key.parse().unwrap(), kind)),
                }
            }
            // More scalar words move the references, and a shorter record has less.
            assert!(body.has_places(&own));
            let longer: Vec<_> = fields.iter().cloned().chain([("x".into(), 11), ("y".into(), 11)]).collect();
            assert!(!body.has_places(&Layout::new(longer.clone()).unwrap()));
            assert!(!Mixed::new(LayoutRef::new(Layout::new(longer).unwrap())).has_places(&own));
        }
    }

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
        let layout = LayoutRef::new(Layout::new(fields).unwrap());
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
            Value::primitive(Primitive::new(1, 255).unwrap()),
            Value::Bool(true),
            Value::primitive(Primitive::new(7, u64::MAX).unwrap()),
            Value::primitive(Primitive::new(9, 0x8000_0000).unwrap()),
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
            let layout = LayoutRef::new(Layout::new(vec![("value".into(), kind)]).unwrap());
            let mut data = Packed::new(layout);
            assert!(!data.scalar_kind_at(0, kind));
            assert!(!data.set_native_scalar_at(0, kind, 0));
            let initial = match kind {
                11 => Value::Number(0.0),
                12 => Value::Bool(false),
                _ => Value::primitive(Primitive::new(kind, 0).unwrap()),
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
    fn mixed_layout_separates_reference_ordinals_from_verified_byte_offsets() {
        use crate::aot::FixedLayout;
        static FIELDS: &[Field] = &[
            Field::new("a", 1, 0), Field::new("b", 13, 0), Field::new("c", 7, 8),
            Field::new("d", 13, 1), Field::new("e", 9, 16),
        ];
        static FIXED: FixedLayout = FixedLayout::new(FIELDS);
        let fields = vec![("a".into(), 1), ("b".into(), 13), ("c".into(), 7), ("d".into(), 13), ("e".into(), 9)];
        assert_eq!(FixedLayout::offsets(&fields).unwrap(), [0, 0, 8, 1, 16]);
        for layout in [LayoutRef::new(Layout::new(fields).unwrap()), LayoutRef::Fixed(&FIXED.layout)] {
            assert!(layout.mixed());
            assert_eq!(layout.byte_len(), 24);
            let mut mixed = Mixed::new(layout);
            assert!(mixed.set(1, &Value::String("one".into())));
            assert!(mixed.set(3, &Value::String("two".into())));
            assert!(mixed.set_native_scalar_at(0, 1, 255));
            assert!(!mixed.set_native_scalar_at(0, 1, 256));
            assert!(mixed.set_native_scalar_at(2, 7, u64::MAX));
            assert!(mixed.set_native_scalar_at(4, 9, 0x8000_0000));
            assert!(mixed.scalar_slot(1, 13).is_none());
            assert!(mixed.scalar_slot(1, 7).is_none());
            assert!(mixed.scalar_slot(3, 13).is_none());
            assert!(mixed.scalar_slot(2, 7).is_some());
            assert_eq!(mixed.native_scalar_at(0, 1), Some(255));
            assert_eq!(mixed.native_scalar_at(2, 7), Some(u64::MAX));
            assert_eq!(mixed.native_scalar_at(4, 9), Some(0x8000_0000));
            assert_eq!(*mixed.get(1), Value::String("one".into()));
            assert_eq!(*mixed.get(3), Value::String("two".into()));
        }
    }
    #[test]
    fn mixed_reference_only_local_and_linked_roots_have_no_scalar_addresses() {
        use crate::aot::FixedLayout;
        use std::{cell::RefCell, rc::Rc};
        static FIELDS: &[Field] = &[Field::new("a", 13, 0), Field::new("b", 13, 1)];
        static FIXED: FixedLayout = FixedLayout::new(FIELDS);
        let local = LayoutRef::new(Layout::new(vec![("a".into(), 13), ("b".into(), 13)]).unwrap());
        for layout in [local, LayoutRef::Fixed(&FIXED.layout)] {
            assert!(layout.mixed());
            assert_eq!(layout.byte_len(), 0);
            let owner = Rc::new(RefCell::new(crate::values::Object::default()));
            let mut body = Mixed::new(layout);
            assert!(body.initialize(&[Some(Value::Null), Some(Value::Object(owner.clone()))]).unwrap().is_some());
            assert_eq!(Rc::strong_count(&owner), 2);
            assert_eq!(body.root_index("b", 2), Some(1));
            assert_eq!(body.root_index("a", 2), Some(0)); // stale hint
            assert_eq!(body.root_index("missing", 2), None);
            assert!(body.scalar_slot(0, 1).is_none() && body.scalar_slot(0, 13).is_none());
            assert_eq!(body.traced_roots().len(), 2);
            *body.root_mut(0).unwrap() = Value::Object(owner.clone());
            assert_eq!(Rc::strong_count(&owner), 3);
            assert!(body.set(1, &Value::Undefined));
            assert_eq!(Rc::strong_count(&owner), 2);
            drop(body);
            assert_eq!(Rc::strong_count(&owner), 1);
        }
    }
    #[test]
    fn wide_mixed_record_matches_checked_and_linked_storage() {
        use crate::aot::FixedLayout;
        static FIELDS: &[Field] = &[
            Field::new("first", 13, 0), Field::new("byte", 1, 0),
            Field::new("word", 7, 8), Field::new("second", 13, 1),
            Field::new("flag", 12, 16), Field::new("f", 9, 20),
            Field::new("n", 11, 24), Field::new("last", 13, 2),
            Field::new("tail", 11, 32),
        ];
        static FIXED: FixedLayout = FixedLayout::new(FIELDS);
        let fields: Vec<_> = FIELDS.iter().map(|f| (f.key.to_string(), f.kind)).collect();
        let probe = FixedLayout::leak_for_probe(&[crate::aot::Constant::RecordLayout(fields.clone(), 0)]).unwrap();
        assert_eq!(probe[0].layout.body_charge, FIXED.layout.body_charge);
        for layout in [LayoutRef::new(Layout::new(fields).unwrap()), LayoutRef::Fixed(&FIXED.layout),
            LayoutRef::Fixed(&probe[0].layout)] {
            assert!(layout.wide());
            assert_eq!(layout.byte_len(), 40);
            let mut mixed = Mixed::new(layout);
            assert!(matches!(&mixed.data, Payload::Allocated { .. }));
            let empty = mixed.storage_bytes();
            for (index, value) in [(0, "one"), (3, "two"), (7, "three")] {
                assert_eq!(*mixed.get(index), Value::Undefined);
                assert!(mixed.set(index, &Value::String(value.into())));
                assert!(mixed.scalar_slot(index, 13).is_none());
                assert!(mixed.scalar_slot(index, 11).is_none());
            }
            assert_eq!(mixed.storage_bytes(), empty + 11);
            for (index, kind, bits) in [
                (1, 1, 255), (2, 7, u64::MAX), (4, 12, 1),
                (5, 9, 0xffc0_1234), (6, 11, (-0.0f64).to_bits()), (8, 11, 42f64.to_bits()),
            ] {
                assert!(mixed.set_native_scalar_at(index, kind, bits));
                assert_eq!(mixed.native_scalar_at(index, kind), Some(bits));
                let address = mixed.scalar_slot(index, kind).unwrap() as usize;
                assert_eq!(address % Field::width(kind).unwrap(), 0);
            }
            assert!(!mixed.set_native_scalar_at(1, 1, 256));
            assert!(!mixed.set_native_scalar_at(4, 12, 2));
            assert!(!mixed.set_native_scalar_at(7, 11, 0));
            assert_eq!(*mixed.get(0), Value::String("one".into()));
            assert_eq!(*mixed.get(3), Value::String("two".into()));
            assert_eq!(*mixed.get(7), Value::String("three".into()));
            assert!(mixed.set(7, &Value::Null));
            assert_eq!(mixed.storage_bytes(), empty + 6);
        }
    }
    #[test]
    fn wide_mixed_record_preserves_small_allocations_and_allows_boundaries() {
        for (scalars, roots) in [(1, 1), (2, 1), (1, 2), (3, 1), (4, 2), (5, 1), (1, 3), (30, 1), (1, 30), (63, 1), (1, 63)] {
            let fields = (0..scalars + roots)
                .map(|i| (i.to_string(), if i < scalars { 11 } else { 13 }))
                .collect();
            let layout = LayoutRef::new(Layout::new(fields).unwrap());
            assert_eq!(layout.wide(), scalars > 4 || roots > 2);
            let mut mixed = Mixed::new(layout);
            match &mixed.data {
                Payload::Inline(_) => assert_eq!((scalars, roots), (1, 1)),
                Payload::Allocated { words, roots: count, .. } => {
                    assert_eq!(usize::from(*words), scalars);
                    assert_eq!(usize::from(*count), roots);
                }
            }
            for i in 0..scalars {
                assert!(mixed.set(i, &Value::Number(i as f64)));
            }
            for i in scalars..scalars + roots {
                assert!(mixed.set(i, &Value::String(i.to_string().into())));
            }
            assert_eq!(*mixed.get(scalars - 1), Value::Number((scalars - 1) as f64));
            let last = scalars + roots - 1;
            assert_eq!(*mixed.get(last), Value::String(last.to_string().into()));
        }
    }
    #[test]
    fn wide_mixed_record_feature_follows_only_verified_payload_needs() {
        for (scalars, roots, expected) in [(64, 0, false), (4, 2, false), (1, 3, true), (5, 1, true)] {
            let fields = (0..scalars + roots)
                .map(|i| (i.to_string(), if i < scalars { 11 } else { 13 }))
                .collect();
            let mut package = crate::tests_v3::serial_package();
            package.constants.push(Value::RecordLayout(LayoutRef::new(Layout::new(fields).unwrap())));
            let description = package.description_json();
            assert!(description.contains("\"packed-records\""));
            assert_eq!(description.contains("\"wide-records\""), expected);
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
