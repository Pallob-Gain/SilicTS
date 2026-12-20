// SilicTS linked, immutable fixed-AOT constants. Project license not selected.
use super::{aot::{FixedLayout, FixedString}, primitives::Primitive, text::Str, Value};

/// Compile-time materialization of a pool containing only immutable scalars,
/// well-known symbols, linked strings, record layouts, pattern programs and
/// schema handles. Its fields are deliberately private.
pub struct FixedConstants<const N: usize> {
    values: [Value; N],
    schemas: &'static [super::aot::FixedJsonSchema],
    prefix: Prefix,
}

// The stripped image has no code between function headers. Rust can form
// these two fixed-stride tables at compile time without copying any rows.
// Their byte alignment also covers a prefix ending at an odd address.
pub(super) struct Prefix {
    pub bytes: usize,
    pub string_bytes: usize,
    pub states: &'static [[u8; 4]],
    pub functions: &'static [[u8; 8]],
    pub ui: Option<WidgetRows>,
    pub links: Option<super::fixed_metadata::WidgetLinks>,
    pub metadata: Option<super::fixed_metadata::Linked>,
}

pub(super) struct WidgetRows {
    pub styles: &'static [u8],
    pub data: &'static [u8],
    pub text: &'static [[u8; 4]],
    pub events: &'static [[u8; 4]],
}

impl WidgetRows {
    pub fn pair([a, b, c, d]: [u8; 4]) -> (usize, usize) {
        (u16::from_le_bytes([a, b]) as usize, u16::from_le_bytes([c, d]) as usize)
    }
    pub fn next(data: &mut &'static [u8], size: u8) -> (u8, usize, usize, &'static [u8]) {
        let (row, tail) = (*data).split_at(5 + size as usize);
        *data = tail;
        (row[0], u16::from_le_bytes([row[1], row[2]]) as usize,
            u16::from_le_bytes([row[3], row[4]]) as usize, &row[5..])
    }
}

// SAFETY: the only constructor below creates scalars or Str::fixed over
// shared immutable FixedString records, ProgramRef::Fixed over immutable
// pattern programs (never Instance or lastIndex), or LayoutRef::Fixed over immutable
// FixedLayout tables. LinkedSchema stores only an immutable plan and
// a slot index. Mutable decoder caches are allocated by attach() per owner.
// BigInt is either Small(i64) or a shared immutable slice of image bytes.
// The constructor never creates an Rc, RefCell
// or any other owner-local value. No API can mutate or replace a slot. The
// normal Value type, including strings allocated by the owner, stays !Sync.
unsafe impl<const N: usize> Sync for FixedConstants<N> {}

// Only fixed pools implement this trait. A worker can obtain its own
// immutable slice without making &Value or the general Package Send.
// Dynamic dispatch is limited to starting a worker.
#[cfg(feature = "threading")]
pub(super) trait WorkerPool: Sync {
    fn worker_pool(&'static self) -> LinkedConstants;
}

#[cfg(feature = "threading")]
impl<const N: usize> WorkerPool for FixedConstants<N> {
    fn worker_pool(&'static self) -> LinkedConstants { self.linked() }
}

#[derive(Clone, Copy)]
pub(super) struct LinkedConstants {
    #[cfg(feature = "threading")]
    shared: &'static dyn WorkerPool,
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    schemas: &'static [super::aot::FixedJsonSchema],
    pub values: &'static [Value],
    pub prefix: &'static Prefix,
}

impl LinkedConstants {
    pub(super) fn attach(self, _assets: &mut super::Assets) {
        #[cfg(feature = "threading")]
        { _assets.worker_pool = Some(self.shared); }
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
        { _assets.schemas = self.schemas.iter().map(|plan| plan.instantiate()).collect(); }
    }
}

impl<const N: usize> FixedConstants<N> {
    /// Evaluated by rustc on a host-verified image. A mismatched descriptor
    /// fails when compiling the registration. This consumes no startup stack.
    pub const fn from_image(bytes: &'static [u8], strings: &'static [FixedString]) -> Self {
        Self::from_tables(bytes, strings, &[])
    }

    pub const fn from_tables(
        bytes: &'static [u8],
        strings: &'static [FixedString],
        layouts: &'static [FixedLayout],
    ) -> Self {
        Self::from_descriptors(bytes, strings, layouts, &[])
    }

    pub const fn from_descriptors(
        bytes: &'static [u8],
        strings: &'static [FixedString],
        layouts: &'static [FixedLayout],
        patterns: &'static [super::aot::FixedRegExp],
    ) -> Self {
        Self::from_plans(bytes, strings, layouts, patterns, &[])
    }

    pub const fn from_plans(
        bytes: &'static [u8],
        strings: &'static [FixedString],
        layouts: &'static [FixedLayout],
        patterns: &'static [super::aot::FixedRegExp],
        schemas: &'static [super::aot::FixedJsonSchema],
    ) -> Self {
        Self::with_bigints(bytes, strings, layouts, patterns, schemas, &[])
    }

    /// Only BigInts outside i64 need a slice descriptor in the registration.
    /// Each slice starts at the sign byte in the original immutable image.
    pub const fn with_bigints(
        bytes: &'static [u8],
        strings: &'static [FixedString],
        layouts: &'static [FixedLayout],
        patterns: &'static [super::aot::FixedRegExp],
        schemas: &'static [super::aot::FixedJsonSchema],
        bigints: &'static [&'static [u8]],
    ) -> Self {
        const fn read(bytes: &[u8], at: &mut usize, width: usize) -> u64 {
            let mut bits = 0;
            let mut shift = 0;
            while shift < width * 8 {
                bits |= (bytes[*at] as u64) << shift;
                *at += 1;
                shift += 8;
            }
            bits
        }
        let mut at = 16;
        assert!(N > 0 && read(bytes, &mut at, 2) as usize == N);
        let mut values = [const { Value::Null }; N];
        let mut string_bytes = 0;
        let mut next_string = 0;
        #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
        let mut next_bigint = 0;
        #[cfg(all(target_os = "espidf", not(feature = "bigint")))]
        let next_bigint = 0;
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
        let mut next_schema = 0;
        #[cfg(all(target_os = "espidf", not(feature = "json-decode")))]
        let next_schema = 0;
        #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
        let mut next_pattern = 0;
        #[cfg(all(target_os = "espidf", not(feature = "regexp")))]
        let next_pattern = 0;
        #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
        let mut next_layout = 0;
        #[cfg(all(target_os = "espidf", not(feature = "packed-records")))]
        let next_layout = 0;
        let mut i = 0;
        while i < N {
            let value = match read(bytes, &mut at, 1) {
                0 => Value::Null,
                1 => Value::Number(f64::from_bits(read(bytes, &mut at, 8))),
                2 => Value::Bool(read(bytes, &mut at, 1) != 0),
                3 => {
                    let text = &strings[next_string];
                    // The generated const literal has validated the header.
                    at = at.next_multiple_of(4) + 8;
                    let len = read(bytes, &mut at, 4) as usize;
                    at += 8;
                    assert!(len == text.utf8_len() && len <= bytes.len() - at);
                    string_bytes += len;
                    at += len;
                    next_string += 1;
                    Value::String(Str::fixed(text))
                }
                4 => Value::Undefined,
                5 => Value::primitive(Primitive {
                    kind: read(bytes, &mut at, 1) as u8,
                    bits: read(bytes, &mut at, 8),
                }),
                #[cfg(any(not(target_os = "espidf"), feature = "bigint"))]
                6 => {
                    use super::bigint::BigInt;
                    let start = at;
                    at += 1;
                    let len = read(bytes, &mut at, 2) as usize;
                    let wire = bytes.split_at(start).1.split_at(3 + len).0;
                    at += len;
                    let value = BigInt::linked(wire, bigints, &mut next_bigint);
                    if let BigInt::Fixed(v) = &value {
                        string_bytes += v.storage_bytes();
                    }
                    Value::BigInt(value)
                }
                #[cfg(any(not(target_os = "espidf"), feature = "regexp"))]
                7 => {
                    let program = &patterns[next_pattern].0;
                    string_bytes += program.storage_bytes();
                    next_pattern += 1;
                    Value::RegExpProgram(super::regexp::ProgramRef::Fixed(program))
                }
                #[cfg(any(not(target_os = "espidf"), feature = "packed-records"))]
                8 => {
                    // The builder stripped field bytes after validation. Only
                    // the tag remains at the original constant index.
                    let layout = &layouts[next_layout].layout;
                    next_layout += 1;
                    Value::RecordLayout(super::record_layout::LayoutRef::Fixed(layout))
                }
                #[cfg(any(not(target_os = "espidf"), feature = "iterator-protocols"))]
                9 => Value::Symbol(read(bytes, &mut at, 1) as u8),
                #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
                10 => {
                    let schema = &schemas[next_schema];
                    let len = read(bytes, &mut at, 4) as usize;
                    assert!(schema.offset == at && len == schema.wire.len() && len <= bytes.len() - at);
                    at += len;
                    string_bytes += schema.storage;
                    let slot = next_schema as u16; // N is itself a verified u16.
                    next_schema += 1;
                    Value::LinkedSchema(slot, schema)
                }
                _ => panic!("owner-local constant in linked scalar pool"),
            };
            // const evaluation cannot call Drop. Every replaced value is Null.
            std::mem::forget(std::mem::replace(&mut values[i], value));
            i += 1;
        }
        assert!(next_string == strings.len() && next_layout == layouts.len() && next_pattern == patterns.len());
        assert!(next_schema == schemas.len());
        assert!(next_bigint == bigints.len());
        // Resolve both counts while compiling the static. At mount the
        // bounded seek skips the pool and both tables together.
        let state_count = read(bytes, &mut at, 2) as usize;
        assert!(state_count <= 1024);
        let states = bytes.split_at(at).1.split_at(4 * state_count).0.as_chunks::<4>().0;
        at += 4 * state_count;
        let function_count = read(bytes, &mut at, 2) as usize;
        assert!(function_count <= 4096);
        let functions = bytes.split_at(at).1.split_at(8 * function_count).0.as_chunks::<8>().0;
        at += 8 * function_count;
        Self { values, schemas, prefix: Prefix { bytes: at - 16, string_bytes, states, functions, ui: None, links: None, metadata: None } }
    }

    pub const fn with_widget_links<const W: usize, const B: usize>(
        mut self, table: &'static super::aot::FixedWidgetLinks<W, B>,
    ) -> Self {
        let Some(rows) = self.prefix.ui.as_ref() else { panic!("missing widget rows") };
        let links = table.links();
        assert!(W == rows.styles.len() && links.text == rows.text.len()
            && links.event_count == rows.events.len());
        self.prefix.links = Some(links);
        self
    }

    pub const fn with_metadata<const I: usize, const R: usize>(
        mut self, table: &'static super::aot::FixedMetadata<I, R>,
    ) -> Self {
        self.prefix.metadata = Some(table.linked());
        self
    }

    /// Linked styles remain in the image until an individual property is
    /// changed. Both event lists have fixed stride and need no offset array.
    pub const fn with_widget_rows(mut self, image: &'static [u8], styles: &'static [u8]) -> Self {
        const fn u16_at(b: &[u8], i: usize) -> usize {
            u16::from_le_bytes([b[i], b[i + 1]]) as usize
        }
        let mut at = self.prefix.bytes + 16;
        assert!(styles.len() <= 4096 && styles.len() == u16_at(image, at));
        at += 2;
        let start = at;
        let mut i = 0;
        while i < styles.len() {
            let len = styles[i] as usize;
            assert!(len > 0 && len <= super::widget_records::MAX_STYLE_BYTES);
            at += 5 + len;
            i += 1;
        }
        let data = image.split_at(start).1.split_at(at - start).0;
        let bindings = u16_at(image, at);
        assert!(bindings <= styles.len());
        at += 2;
        let text = image.split_at(at).1.split_at(bindings * 4).0.as_chunks::<4>().0;
        at += 4 * bindings;
        let count = u16_at(image, at);
        assert!(count <= styles.len());
        at += 2;
        let events = image.split_at(at).1.split_at(count * 4).0.as_chunks::<4>().0;
        at += 4 * count;
        self.prefix.bytes = at - 16;
        self.prefix.ui = Some(WidgetRows { data, styles, text, events });
        self
    }

    pub(super) fn linked(&'static self) -> LinkedConstants {
        LinkedConstants {
            #[cfg(feature = "threading")]
            shared: self,
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
            schemas: self.schemas,
            values: &self.values,
            prefix: &self.prefix,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linked_widget_styles_copy_only_when_the_value_changes() {
        static IMAGE: &[u8] = &[
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            1, 0, 0, 0, 0, 0, 0, // one null constant, no states or functions
            2, 0, 0, 255, 255, 0, 0, 0, // root
            1, 0, 0, 0, 0, 1, 1, 8, 0, // child: width 8
            1, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 0,
        ];
        static POOL: FixedConstants<1> =
            FixedConstants::from_image(IMAGE, &[]).with_widget_rows(IMAGE, &[1, 4]);
        assert_eq!(FixedString::widget_style_lengths(IMAGE).unwrap(), [1, 4]);
        assert!(FixedString::widget_style_lengths(&IMAGE[..IMAGE.len() - 13]).is_err());
        let linked = POOL.linked();
        assert_eq!(linked.prefix.bytes, IMAGE.len() - 16);
        let rows = linked.prefix.ui.as_ref().unwrap();
        assert_eq!(rows.text, &[[1, 0, 0, 0]]);
        assert_eq!(rows.events, &[[1, 0, 0, 0]]);
        let mut data = rows.data;
        let (_, parent, _, _) = WidgetRows::next(&mut data, rows.styles[0]);
        assert_eq!(parent, 65535);
        let (_, _, _, bytes) = WidgetRows::next(&mut data, rows.styles[1]);
        assert!(data.is_empty());
        let mut style = crate::widget_records::StyleRecord::linked(bytes);
        assert!(!style.set(&[1, 8, 0]));
        assert_eq!(style.bytes().as_ptr(), bytes.as_ptr());
        assert!(style.set(&[1, 9, 0]));
        assert_eq!(style.bytes(), &[1, 1, 9, 0]);
        assert_eq!(bytes, &[1, 1, 8, 0]);
    }

    #[test]
    fn linked_bigints_are_exact_small_values_and_keep_following_offsets() {
        static IMAGE: &[u8] = &[
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            5, 0,
            6, 0, 0, 0,
            6, 1, 1, 0, 1,
            6, 0, 8, 0, 255, 255, 255, 255, 255, 255, 255, 127,
            6, 1, 8, 0, 0, 0, 0, 0, 0, 0, 0, 128,
            3, 0, 0, 0, 128, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 39, 30, 12, 221, b'X',
            1, 0, 4, 0, 3, 0,
            1, 0, 4, 0, 0, 1, 0, 0, 1, 0,
            42,
        ];
        static STRINGS: &[FixedString] = &[FixedString::from_record(&crate::text::FixedText::<1>::from_image(IMAGE, IMAGE.len() - 18))];
        static POOL: FixedConstants<5> = FixedConstants::from_image(IMAGE, STRINGS);
        let linked = POOL.linked();
        assert_eq!(linked.prefix.bytes, IMAGE.len() - 17);
        assert_eq!(linked.prefix.string_bytes, 1);
        assert_eq!(linked.prefix.states, &[[4, 0, 3, 0]]);
        assert_eq!(linked.prefix.functions, &[[4, 0, 0, 1, 0, 0, 1, 0]]);
        assert_eq!(linked.prefix.states[0].as_ptr(), IMAGE[IMAGE.len() - 15..].as_ptr());
        assert_eq!(linked.prefix.functions[0].as_ptr(), IMAGE[IMAGE.len() - 9..].as_ptr());
        for (i, expected) in [0, -1, i64::MAX, i64::MIN].into_iter().enumerate() {
            assert!(matches!(&linked.values[i],
                Value::BigInt(crate::bigint::BigInt::Small(actual)) if *actual == expected));
        }
        assert!(matches!(&linked.values[4], Value::String(text) if text.as_str() == "X"));
    }

    #[test]
    fn linked_wide_bigints_match_checked_values_and_keep_logical_charges() {
        use crate::bigint::BigInt;
        static IMAGE: &[u8] = &[
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            5, 0,
            6, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 128,
            6, 1, 8, 0, 1, 0, 0, 0, 0, 0, 0, 128,
            6, 0, 9, 0, 255, 2, 1, 0, 0, 0, 0, 0, 1,
            6, 1, 1, 0, 7,
            2, 1, 0, 0, 0, 0, 42,
        ];
        static WIDE: &[&[u8]] = &[
            IMAGE.split_at(19).1.split_at(11).0,
            IMAGE.split_at(31).1.split_at(11).0,
            IMAGE.split_at(43).1.split_at(12).0,
        ];
        static POOL: FixedConstants<5> =
            FixedConstants::with_bigints(IMAGE, &[], &[], &[], &[], WIDE);
        let linked = POOL.linked();
        let mut charge = 0;
        let expected = [1i128 << 63, -(1i128 << 63) - 1, (1i128 << 64) + 0x102ff, -7];
        for (i, n) in expected.into_iter().enumerate() {
            let Value::BigInt(value) = &linked.values[i] else { panic!() };
            let owned = BigInt::from_i128(n);
            assert_eq!(matches!(value, BigInt::Fixed(_)), i < 3);
            assert_eq!(value, &owned);
            assert_eq!(owned.hash_word(), value.hash_word());
            assert_eq!(owned.owned_bytes(), value.owned_bytes());
            assert_eq!(owned.storage_bytes(), value.storage_bytes());
            assert_eq!(owned.to_number(), value.to_number());
            assert_eq!(value.display(), n.to_string());
            charge += owned.storage_bytes();
            for (j, m) in expected.into_iter().enumerate() {
                let Value::BigInt(other) = &linked.values[j] else { panic!() };
                assert_eq!(value.compare(other), n.cmp(&m));
                assert_eq!(owned.compare(other), n.cmp(&m));
                assert_eq!(value.add(other).unwrap(), BigInt::from_i128(n + m));
            }
        }
        assert_eq!(linked.prefix.bytes, IMAGE.len() - 17);
        assert_eq!(linked.prefix.string_bytes, charge);
        assert_eq!(linked.values[4], Value::Bool(true));
        static WRONG: &[&[u8]] = &[WIDE[1], WIDE[0], WIDE[2]];
        assert!(std::panic::catch_unwind(|| {
            FixedConstants::<5>::with_bigints(IMAGE, &[], &[], &[], &[], WRONG)
        }).is_err());
    }

    #[test]
    fn linked_bigints_reject_missing_descriptors_and_noncanonical_images() {
        macro_rules! reject {
            ($($wire:expr),+) => {{
                static IMAGE: &[u8] = &[
                    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                    1, 0, 6, $($wire),+
                ];
                assert!(std::panic::catch_unwind(|| FixedConstants::<1>::from_image(IMAGE, &[])).is_err());
            }};
        }
        reject!(0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 128); // i64::MAX + 1
        reject!(1, 8, 0, 1, 0, 0, 0, 0, 0, 0, 128); // i64::MIN - 1
        reject!(0, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1);
        reject!(2, 1, 0, 1); // invalid sign
        reject!(1, 0, 0); // negative zero
        reject!(0, 2, 0, 1, 0); // redundant high zero byte
    }

    #[test]
    fn linked_headers_reject_excess_counts_and_truncated_rows() {
        for tail in [&[1, 4][..], &[0, 0, 1, 16], &[1, 0, 0, 0, 0], &[0, 0, 1, 0, 0]] {
            let mut bytes = vec![0; 16];
            bytes.extend([1, 0, 0]);
            bytes.extend_from_slice(tail);
            let image = Box::leak(bytes.into_boxed_slice());
            assert!(std::panic::catch_unwind(|| FixedConstants::<1>::from_image(image, &[])).is_err());
        }
    }

    #[test]
    fn pool_preserves_primitive_bits_embedded_nuls_and_utf16_metrics() {
        static IMAGE: &[u8] = &[
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            7, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 128, 2, 1,
            3, 0, 0, 0, 0, 128, 1, 0, 0, 0, 5, 0, 0, 0, 3, 0, 0, 0, 78, 175, 128, 24, 0, 240, 159, 152, 128,
            4, 5, 7, 255, 255, 255, 255, 255, 255, 255, 255, 9, 1, 0, 0, 0, 0, 42,
        ];
        static STRINGS: &[FixedString] = &[FixedString::from_record(&crate::text::FixedText::<5>::from_image(IMAGE, 52))];
        static POOL: FixedConstants<7> = FixedConstants::from_image(IMAGE, STRINGS);
        let linked = POOL.linked();
        assert_eq!(linked.prefix.bytes, IMAGE.len() - 17);
        assert_eq!(linked.prefix.string_bytes, 5);
        assert!(matches!(linked.values[0], Value::Null));
        assert!(matches!(linked.values[1], Value::Number(n) if n.to_bits() == (-0f64).to_bits()));
        assert!(matches!(linked.values[2], Value::Bool(true)));
        assert!(matches!(&linked.values[3], Value::String(s) if s.utf16_len() == 3));
        assert!(matches!(linked.values[4], Value::Undefined));
        assert!(matches!(linked.values[5], Value::Primitive(7, crate::primitives::Bits(u64::MAX))));
        assert!(matches!(linked.values[6], Value::Symbol(1)));
    }
}
