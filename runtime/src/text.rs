// SilicTS immutable text values. Project license not selected.
use std::{
    borrow::Borrow,
    fmt,
    hash::{Hash, Hasher},
    ops::Deref,
    rc::Rc,
};

// Every builder-created literal borrows one linked Rust record. Its metrics
// are computed on the build host, including the second unit of astral text.
#[derive(Debug)]
pub struct FixedString {
    text: &'static str,
    units: u32,
    hash: u32,
}
impl FixedString {
    pub(crate) const fn utf8_len(&self) -> usize {
        self.text.len()
    }

    pub const fn new(text: &'static str) -> Self {
        let (units, hash) = metrics(text, 0, SEED);
        Self { text, units, hash }
    }

    /// The fixed image retains each UTF-8 literal once. Generated Rust uses
    /// only offsets, so the registration never prints application strings.
    pub const fn from_image(image: &'static [u8], start: usize, len: usize) -> Self {
        let (_, tail) = image.split_at(start);
        let (bytes, _) = tail.split_at(len);
        match std::str::from_utf8(bytes) {
            Ok(text) => Self::new(text),
            Err(_) => panic!("invalid linked UTF-8"),
        }
    }

    /// Walk the already verified constant prefix on the build host only.
    /// Record and pattern descriptors are linked separately, leaving a single tag.
    #[cfg(not(target_os = "espidf"))]
    pub fn spans(image: &[u8]) -> Result<Vec<(usize, usize)>, String> {
        Self::image_spans(image, 3)
    }

    #[cfg(not(target_os = "espidf"))]
    pub fn image_spans(image: &[u8], wanted: u8) -> Result<Vec<(usize, usize)>, String> {
        let mut spans = Vec::new();
        let mut bytes = image.get(16..).ok_or("truncated fixed header")?;
        fn take<'a>(bytes: &mut &'a [u8], len: usize) -> Result<&'a [u8], String> {
            let (chunk, tail) = bytes
                .split_at_checked(len)
                .ok_or("truncated fixed constant")?;
            *bytes = tail;
            Ok(chunk)
        }
        let count = u16::from_le_bytes(take(&mut bytes, 2)?.try_into().unwrap());
        for _ in 0..count {
            let tag = take(&mut bytes, 1)?[0];
            let len = match tag {
                0 | 4 | 7 | 8 => 0,
                1 => 8,
                2 | 9 => 1,
                5 => 9,
                6 => u16::from_le_bytes(take(&mut bytes, 3)?[1..].try_into().unwrap()) as usize,
                3 | 10 => u32::from_le_bytes(take(&mut bytes, 4)?.try_into().unwrap()) as usize,
                _ => return Err("invalid fixed constant tag".into()),
            };
            let start = image.len() - bytes.len();
            let payload = take(&mut bytes, len)?;
            if tag == 3 {
                std::str::from_utf8(payload).map_err(|_| "invalid fixed UTF-8")?;
            }
            if tag == wanted {
                spans.push((start, len));
            }
        }
        Ok(spans)
    }

    #[cfg(not(target_os = "espidf"))]
    pub fn leak_for_probe(image: &'static [u8]) -> Result<&'static [Self], String> {
        let records: Vec<_> = Self::spans(image)?
            .into_iter()
            .map(|(start, len)| Self::from_image(image, start, len))
            .collect();
        Ok(Box::leak(records.into_boxed_slice()))
    }
}

const SEED: u32 = 2166136261;
const fn hash_byte(hash: u32, byte: u8) -> u32 {
    (hash ^ byte as u32).wrapping_mul(16777619)
}
const fn metrics(text: &str, mut units: u32, mut hash: u32) -> (u32, u32) {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        units += ((byte & 0xc0) != 0x80) as u32 + (byte >= 0xf0) as u32;
        hash = hash_byte(hash, byte);
        i += 1;
    }
    (units, hash)
}
const HEADER: usize = 8;
// Long JSON payloads are often only read, compared or forwarded. Keep the
// immutable UTF-8 and its cached metadata in one allocation. Only the first
// eight bytes are ever mutated. The high bit of the unit count marks a
// pending hash; zero is a legitimate FNV fingerprint.
#[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
mod json_text {
    use super::{hash_byte, Rc, HEADER};
    use std::cell::Cell;

    pub(super) const PREFIX: usize = 16;

    // Xtensa decomposes an unaligned u32 into four byte loads and shifts.
    // Peel up to three bytes once. Stop before a whole word that might
    // contain a delimiter, escape, control byte or non-ASCII lead. The main
    // scanner handles that word at the original byte offset.
    #[inline(never)]
    pub(super) fn plain_run(bytes: &[u8]) -> usize {
        // SAFETY: only complete naturally aligned groups inside this
        // immutable byte slice are read. Every bit pattern is a valid u32.
        let (prefix, words, _) = unsafe { bytes.align_to::<u32>() };
        let mut len = 0;
        for &byte in prefix {
            if !(32..128).contains(&byte) || byte == b'"' || byte == b'\\' {
                return len;
            }
            len += 1;
        }
        // Combine two aligned checks before branching. On the first
        // suspect pair, restart with individual words to keep the byte
        // cursor and the UTF-16 count exact for either half.
        #[inline(always)]
        fn special(word: u32) -> u32 {
            word | word.wrapping_sub(0x2020_2020)
                | (word ^ 0x2222_2222).wrapping_sub(0x0101_0101)
                | (word ^ 0x5c5c_5c5c).wrapping_sub(0x0101_0101)
        }
        let mut remaining = words;
        while let [a, b, tail @ ..] = remaining {
            if (special(*a) | special(*b)) & 0x8080_8080 != 0 {
                break;
            }
            len += 8;
            remaining = tail;
        }
        if remaining.first().is_some_and(|&w| special(w) & 0x8080_8080 == 0) {
            len += 4;
        }
        len
    }

    #[derive(Clone)]
    pub(super) struct Text(Rc<[Cell<u8>]>);

    impl Text {
        pub(super) fn new(text: &str, units: u32, prefix_hash: u32) -> Self {
            debug_assert!(text.len() >= PREFIX && units < 1 << 31);
            let mut data = Rc::<[Cell<u8>]>::new_uninit_slice(HEADER + text.len());
            let (header, body) = Rc::get_mut(&mut data).unwrap().split_at_mut(HEADER);
            let metadata = (u64::from(prefix_hash) << 32) | u64::from(units) | (1 << 31);
            for (slot, byte) in header.iter_mut().zip(metadata.to_le_bytes()) {
                slot.write(Cell::new(byte));
            }
            // SAFETY: Cell<u8> is transparent. This fills all remaining
            // bytes in a fresh, unshared allocation from valid UTF-8.
            unsafe {
                std::ptr::copy_nonoverlapping(text.as_ptr(), body.as_mut_ptr().cast(), text.len());
                Self(data.assume_init())
            }
        }

        // Count simple escaped ASCII first, then fill one exact immutable
        // allocation. An escaped packet otherwise grows an intermediate
        // String and copies it again to attach the text metadata.
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
        #[inline(never)]
        pub(super) fn escaped_ascii(input: &[u8], limit: usize) -> Option<(Self, usize)> {
            let mut i = 0;
            let mut len = 0;
            loop {
                match *input.get(i)? {
                    b'"' => break,
                    b'\\' => {
                        i += 1;
                        match *input.get(i)? {
                            b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => (),
                            _ => return None,
                        }
                    }
                    32..=127 => (),
                    _ => return None,
                }
                i += 1;
                len += 1;
                if len > limit { return None; }
            }
            if len < PREFIX || i == len || len > crate::MAX_STRING_BYTES { return None; }
            let mut data = Rc::<[Cell<u8>]>::new_uninit_slice(HEADER + len);
            let (header, body) = Rc::get_mut(&mut data).unwrap().split_at_mut(HEADER);
            let mut hash = super::SEED;
            let mut bytes = input[..i].iter().copied();
            for (index, slot) in body.iter_mut().enumerate() {
                let byte = match bytes.next()? {
                    b'\\' => match bytes.next()? {
                        b'b' => 8,
                        b'f' => 12,
                        b'n' => b'\n',
                        b'r' => b'\r',
                        b't' => b'\t',
                        other => other,
                    },
                    byte => byte,
                };
                if index < PREFIX { hash = hash_byte(hash, byte); }
                slot.write(Cell::new(byte));
            }
            let metadata = (u64::from(hash) << 32) | len as u64 | (1 << 31);
            for (slot, byte) in header.iter_mut().zip(metadata.to_le_bytes()) {
                slot.write(Cell::new(byte));
            }
            // SAFETY: both loops initialize every cell. The validated input
            // and all decoded bytes are ASCII, so the immutable body is UTF-8.
            Some((Self(unsafe { data.assume_init() }), i + 1))
        }

        // A validated Unicode escape stream has an exact UTF-8 byte count.
        // Accept only char values here so callers cannot expose malformed UTF-8.
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
        pub(super) fn decoded(len: usize, chars: impl Iterator<Item = char>) -> Option<Self> {
            if !(1..=crate::MAX_STRING_BYTES).contains(&len) {
                return None;
            }
            let mut data = Rc::<[Cell<u8>]>::new_uninit_slice(HEADER + len);
            let (header, body) = Rc::get_mut(&mut data).unwrap().split_at_mut(HEADER);
            let mut used = 0;
            let mut units = 0;
            let mut hash = super::SEED;
            for ch in chars {
                let mut buffer = [0; 4];
                units += ch.len_utf16();
                for &byte in ch.encode_utf8(&mut buffer).as_bytes() {
                    body.get_mut(used)?.write(Cell::new(byte));
                    if used < PREFIX {
                        hash = hash_byte(hash, byte);
                    }
                    used += 1;
                }
            }
            if used != len {
                return None;
            }
            // Short values already have the full hash. A deferred suffix
            // is valid only when the allocation extends past PREFIX.
            let metadata = (u64::from(hash) << 32) | units as u64 | (u64::from(len > PREFIX) << 31);
            for (slot, byte) in header.iter_mut().zip(metadata.to_le_bytes()) {
                slot.write(Cell::new(byte));
            }
            // SAFETY: each body slot receives part of an encoded Unicode
            // scalar and used == len. The loop above fills all HEADER bytes.
            Some(Self(unsafe { data.assume_init() }))
        }

        pub(super) fn text(&self) -> &str {
            let bytes = &self.0[HEADER..];
            // SAFETY: all constructors ensure UTF-8. This type never
            // writes any payload byte or exposes a handle to its cells.
            // The hash cache occupies only the disjoint header.
            unsafe {
                let data = std::slice::from_raw_parts(bytes.as_ptr().cast(), bytes.len());
                std::str::from_utf8_unchecked(data)
            }
        }

        fn word(bytes: &[Cell<u8>]) -> u32 {
            u32::from_le_bytes(bytes.first_chunk::<4>().unwrap().each_ref().map(Cell::get))
        }

        pub(super) fn units(&self) -> usize {
            (Self::word(&self.0) & 0x7fff_ffff) as usize
        }

        pub(super) fn fingerprint(&self) -> u32 {
            let header = &self.0[..HEADER];
            if header[3].get() & 0x80 == 0 {
                return Self::word(&header[4..]);
            }
            // PREFIX is a byte offset, not necessarily a UTF-8 boundary.
            let initial = Self::word(&header[4..]);
            let hash = self.text().as_bytes()[PREFIX..].iter().copied().fold(initial, hash_byte);
            for (slot, byte) in header[4..].iter().zip(hash.to_le_bytes()) {
                slot.set(byte);
            }
            header[3].set(header[3].get() & 0x7f);
            hash
        }
    }
}

#[derive(Clone)]
enum Storage {
    Fixed(&'static FixedString),
    // One allocation with the Rc counters, UTF-16 length, hash and UTF-8.
    // Private so only build() can establish the immutable UTF-8 invariant.
    Shared(Rc<[u8]>),
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    Json(json_text::Text),
    // Six UTF-8 bytes, two lengths and the hash fit beside the discriminant
    // inside the existing three-word Str on a 32-bit target.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    Inline { bytes: [u8; 6], lengths: u8, hash: [u8; 4] },
}

#[derive(Clone)]
pub(crate) struct Str(Storage);
const _: () = assert!(std::mem::size_of::<Str>() <= 3 * std::mem::size_of::<usize>());
impl Str {
    pub(crate) const fn fixed(value: &'static FixedString) -> Self {
        Self(Storage::Fixed(value))
    }
    #[cfg(feature = "threading")]
    pub(crate) fn as_fixed(&self) -> Option<&'static FixedString> {
        match &self.0 {
            Storage::Fixed(literal) => Some(*literal),
            _ => None,
        }
    }
    fn build(left: &str, right: &str, units: u32, hash: u32) -> Self {
        static EMPTY: FixedString = FixedString::new("");
        if left.is_empty() && right.is_empty() {
            return Self::fixed(&EMPTY);
        }
        let mut data = Rc::<[u8]>::new_uninit_slice(HEADER + left.len() + right.len());
        let target = Rc::get_mut(&mut data).unwrap();
        let mut cursor = 0;
        for src in [
            &units.to_ne_bytes()[..],
            &hash.to_ne_bytes(),
            left.as_bytes(),
            right.as_bytes(),
        ] {
            let end = cursor + src.len();
            // SAFETY: the fresh, unaliased byte slice has exactly this space.
            // Each input is disjoint from the output and fully initialized.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    src.as_ptr(),
                    target[cursor..end].as_mut_ptr().cast(),
                    src.len(),
                );
            }
            cursor = end;
        }
        debug_assert_eq!(cursor, target.len());
        // SAFETY: the loop covers the entire allocation without gaps.
        Self(Storage::Shared(unsafe { data.assume_init() }))
    }
    // Scan plain JSON string payloads once. Delimiters are ASCII, so the
    // borrowed span is necessarily on UTF-8 boundaries. Escapes, bad input
    // and quota errors use the full decoder at the original source offset.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    pub(crate) fn json_string(text: &str, pos: &mut usize, limit: usize) -> Option<Self> {
        if text.as_bytes().get(*pos) != Some(&b'"') { return None; }
        let start = *pos + 1;
        let mut hash = SEED;
        let rest = &text.as_bytes()[start..];
        let length = rest.len().min(limit.saturating_add(1));
        let mut bytes = &rest[..length];
        // Input is valid UTF-8. JSON delimiters are always ASCII and a
        // multi-byte code point may straddle two groups. Count UTF-16 units
        // by leading bytes, independent of alignment, endian or boundaries.
        const HI: u32 = 0x8080_8080;
        let mut units = 0u32;
        while let Some(chunk) = bytes.first_chunk::<4>() {
            let word = u32::from_ne_bytes(*chunk);
            if (word.wrapping_sub(0x2020_2020)
                | (word ^ 0x2222_2222).wrapping_sub(0x0101_0101)
                | (word ^ 0x5c5c_5c5c).wrapping_sub(0x0101_0101))
                & !word & HI != 0
            {
                break;
            }
            units += if word & HI == 0 {
                4
            } else {
                // Each lane contributes 0 (10xxxxxx continuation), 1
                // (ASCII or BMP lead), or 2 (1111xxxx astral lead).
                let first = (!word | (word << 1)) & HI;
                let pair = word & (word << 1);
                let astral = pair & (pair << 2) & HI;
                let counts = (first >> 7) + (astral >> 7);
                counts.wrapping_mul(0x0101_0101) >> 24
            };
            // Hash short labels during the scan. Payloads longer than the
            // prefix resume hashing there only when actually used as keys.
            if length - bytes.len() < json_text::PREFIX {
                hash = hash_byte(hash_byte(hash, chunk[0]), chunk[1]);
                hash = hash_byte(hash_byte(hash, chunk[2]), chunk[3]);
                if length - bytes.len() + 4 == json_text::PREFIX && bytes.len() >= 20 {
                    let skipped = json_text::plain_run(&bytes[4..]);
                    units += skipped as u32;
                    bytes = &bytes[4 + skipped..];
                    continue;
                }
            }
            bytes = &bytes[4..];
        }
        let consumed = length - bytes.len();
        for (i, &b) in bytes.iter().enumerate() {
            match b {
                b'"' => {
                    let end = start + consumed + i;
                    *pos = end + 1;
                    if consumed >= json_text::PREFIX {
                        return Some(Self(Storage::Json(json_text::Text::new(&text[start..end], units, hash))));
                    }
                    if end - start <= 6 {
                        // The scan reached a real closing quote, so the entire
                        // payload is valid UTF-8. No substring of a code point.
                        let mut bytes = [0; 6];
                        let len = end - start;
                        bytes[..len].copy_from_slice(&text.as_bytes()[start..end]);
                        let lengths = len as u8 | ((units as u8) << 4);
                        return Some(Self(Storage::Inline { bytes, lengths, hash: hash.to_ne_bytes() }));
                    }
                    return Some(Self::build(&text[start..end], "", units, hash));
                }
                0..=31 | b'\\' => return None,
                _ => {
                    units += ((b & 0xc0) != 0x80) as u32 + (b >= 0xf0) as u32;
                    if consumed < json_text::PREFIX {
                        hash = hash_byte(hash, b);
                    }
                }
            }
        }
        None
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(crate) fn json_escaped_ascii(text: &str, pos: &mut usize, limit: usize) -> Option<Self> {
        let input = text.as_bytes().get(*pos..)?;
        // Two quotes and at least one escape in addition to the prefix.
        if input.len() < json_text::PREFIX + 3 || input[0] != b'"' { return None; }
        let (body, consumed) = json_text::Text::escaped_ascii(&input[1..], limit)?;
        *pos += consumed + 1;
        Some(Self(Storage::Json(body)))
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(crate) fn json_decoded(len: usize, chars: impl Iterator<Item = char>) -> Option<Self> {
        json_text::Text::decoded(len, chars).map(|text| Self(Storage::Json(text)))
    }

    pub(crate) fn append(&self, suffix: &str) -> Self {
        let (units, hash) = metrics(suffix, self.utf16_len() as u32, self.fingerprint());
        Self::build(self, suffix, units, hash)
    }
    pub(crate) fn concat(left: &str, right: &str) -> Self {
        let (units, hash) = metrics(left, 0, SEED);
        let (units, hash) = metrics(right, units, hash);
        Self::build(left, right, units, hash)
    }
    /// Function descriptors cross worker boundaries. Only linked text may be
    /// shared across owners, as the desktop text allocation uses a local Rc.
    pub(crate) fn into_name(self) -> std::borrow::Cow<'static, str> {
        match &self.0 {
            Storage::Fixed(value) => std::borrow::Cow::Borrowed(value.text),
            _ => std::borrow::Cow::Owned(self.to_string()),
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        match &self.0 {
            Storage::Fixed(s) => s.text,
            // SAFETY: only build() constructs Shared, by concatenating two
            // valid UTF-8 slices after the header. No mutable access escapes.
            Storage::Shared(s) => unsafe { std::str::from_utf8_unchecked(&s[HEADER..]) },
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Json(s) => s.text(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Inline { bytes, lengths, .. } => {
                // SAFETY: json_string copies a complete UTF-8 payload and
                // stores its byte length in the low nibble. Both are immutable.
                unsafe { std::str::from_utf8_unchecked(&bytes[..usize::from(lengths & 15)]) }
            },
        }
    }
    /// The shared allocation includes the metric header. Computing the
    /// charge never needs to construct a UTF-8 slice or visit the payload.
    #[inline]
    pub(crate) fn byte_len(&self) -> usize {
        match &self.0 {
            Storage::Fixed(s) => s.text.len(),
            Storage::Shared(s) => s.len() - HEADER,
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Json(s) => s.text().len(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Inline { lengths, .. } => usize::from(lengths & 15),
        }
    }
    pub(crate) fn utf16_len(&self) -> usize {
        match &self.0 {
            Storage::Fixed(s) => s.units as usize,
            Storage::Shared(s) => u32::from_ne_bytes(s[..4].try_into().unwrap()) as usize,
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Json(s) => s.units(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Inline { lengths, .. } => usize::from(lengths >> 4),
        }
    }
    pub(crate) fn fingerprint(&self) -> u32 {
        match &self.0 {
            Storage::Fixed(s) => s.hash,
            Storage::Shared(s) => u32::from_ne_bytes(s[4..HEADER].try_into().unwrap()),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Json(s) => s.fingerprint(),
            #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
            Storage::Inline { hash, .. } => u32::from_ne_bytes(*hash),
        }
    }
}
impl Deref for Str {
    type Target = str;
    fn deref(&self) -> &str {
        self.as_str()
    }
}
impl AsRef<str> for Str {
    fn as_ref(&self) -> &str {
        self
    }
}
impl Borrow<str> for Str {
    fn borrow(&self) -> &str {
        self
    }
}
impl From<&str> for Str {
    fn from(s: &str) -> Self {
        let (units, hash) = metrics(s, 0, SEED);
        Self::build(s, "", units, hash)
    }
}
impl From<String> for Str {
    fn from(s: String) -> Self {
        Self::from(s.as_str())
    }
}
impl From<&String> for Str {
    fn from(s: &String) -> Self {
        Self::from(s.as_str())
    }
}
impl fmt::Debug for Str {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self.as_str(), f)
    }
}
impl fmt::Display for Str {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}
impl PartialEq for Str {
    fn eq(&self, other: &Self) -> bool {
        if self.byte_len() != other.byte_len() { return false; }
        if self.as_ptr() == other.as_ptr() { return true; }
        #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
        if matches!(self.0, Storage::Json(_)) || matches!(other.0, Storage::Json(_)) {
            return self.as_str() == other.as_str();
        }
        self.fingerprint() == other.fingerprint() && self.as_str() == other.as_str()
    }
}
impl Eq for Str {}
impl Hash for Str {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.as_str().hash(state);
    }
}
macro_rules! text_eq {
    ($other:ty) => {
        impl PartialEq<$other> for Str {
            fn eq(&self, other: &$other) -> bool {
                self.as_str() == <$other as AsRef<str>>::as_ref(other)
            }
        }
        impl PartialEq<Str> for $other {
            fn eq(&self, other: &Str) -> bool {
                other == self
            }
        }
    };
}
text_eq!(str);
text_eq!(&str);
text_eq!(String);

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn escaped_ascii_starts_at_the_cached_hash_prefix() {
        for len in [15, 16, 17, 32] {
            let prefix = "a".repeat(len - 1);
            let input = format!(r#""{prefix}\/""#);
            let mut pos = 0;
            let text = Str::json_escaped_ascii(&input, &mut pos, len);
            if len < json_text::PREFIX {
                assert!(text.is_none());
                assert_eq!(pos, 0);
            } else {
                let text = text.unwrap();
                let expected = Str::from(format!("{prefix}/").as_str());
                assert_eq!(pos, input.len());
                assert_eq!(text.fingerprint(), expected.fingerprint());
                assert_eq!(text.utf16_len(), len);
                assert_eq!(&*text, &*expected);
            }
        }
    }

    #[test]
    fn json_escaped_ascii_preserves_delimiters_quota_and_cached_metrics() {
        let encoded = r#"\"\\\/\b\f\n\r\t"#;
        let decoded = "\"\\/\u{8}\u{c}\n\r\t";
        for prefix in [0, 1, 15, 16, 17, 256, 4096] {
            let head = "a".repeat(prefix);
            let expected = head.clone() + &decoded.repeat(32);
            let input = format!("  \"{}{}\",next", head, encoded.repeat(32));
            let mut pos = 2;
            assert!(Str::json_escaped_ascii(&input, &mut pos, expected.len() - 1).is_none());
            assert_eq!(pos, 2);
            let got = Str::json_escaped_ascii(&input, &mut pos, expected.len()).unwrap();
            assert_eq!(&input[pos..], ",next");
            assert_eq!(got.utf16_len(), expected.len());
            assert_eq!(got.fingerprint(), Str::from(expected.as_str()).fingerprint());
            assert_eq!(&*got, expected.as_str());
        }
        for tail in ["\\", "\\q\"", "\\u00ff\"", "\n\"", "é\"", "plain", "plain\""] {
            let input = format!("\"{}{tail}", "x".repeat(300));
            let mut pos = 0;
            assert!(Str::json_escaped_ascii(&input, &mut pos, 1024).is_none());
            assert_eq!(pos, 0);
        }
    }

    #[test]
    fn json_plain_strings_match_unicode_metrics_and_never_consume_on_fallback() {
        for text in ["", "lamp", "東京", "Straße", "🎵ok", "aé🎵"] {
            let input = format!("  \"{text}\",");
            let mut pos = 2;
            let actual = Str::json_string(&input, &mut pos, text.len()).unwrap();
            assert_eq!(matches!(actual.0, Storage::Inline { .. }), text.len() <= 6);
            let copy = actual.clone();
            drop(input);
            assert_eq!(copy.append("!"), format!("{text}!"));
            let expected = Str::from(text);
            assert_eq!(actual, expected);
            assert_eq!(actual.utf16_len(), expected.utf16_len());
            assert_eq!(actual.fingerprint(), expected.fingerprint());
            assert_eq!(pos, text.len() + 4);
        }
        for input in [r#""a\n""#, "\"a\n\"", "\"abc", "\"abcd\"", "null"] {
            let mut pos = 0;
            assert!(Str::json_string(input, &mut pos, 3).is_none());
            assert_eq!(pos, 0);
        }
    }

    #[test]
    fn json_ascii_groups_respect_every_delimiter_lane_and_byte_limit() {
        for offset in (0..8).chain(16..33).chain(80..96) {
            let prefix = "b".repeat(offset);
            for b in 0..=127u8 {
                let body = format!("{prefix}{}xyz😃", char::from(b));
                let input = format!(" \"{body}\"");
                let mut pos = 1;
                let value = Str::json_string(&input, &mut pos, body.len());
                if b < 32 || b == b'\\' {
                    assert!(value.is_none());
                    assert_eq!(pos, 1);
                    continue;
                }
                let expected = if b == b'"' { &prefix } else { &body };
                let value = value.unwrap();
                assert_eq!(value, Str::from(expected));
                assert_eq!(value.utf16_len(), expected.encode_utf16().count());
                assert_eq!(pos, expected.len() + 3);
                if !expected.is_empty() {
                    pos = 1;
                    assert!(Str::json_string(&input, &mut pos, expected.len() - 1).is_none());
                    assert_eq!(pos, 1);
                }
            }
        }
    }

    #[test]
    fn json_word_scan_preserves_unicode_lanes_and_limits() {
        for offset in 0..4 {
            for prefix in ["é", "中", "🎵", "aé🎵中"] {
                let body = format!("{}{}{}", "x".repeat(offset), prefix.repeat(23), "ab".repeat(50));
                let expected = Str::from(body.as_str());
                for ending in ["\"", "\\", "\n", "\0"] {
                    let input = format!("  \"{body}{ending}é🎵\"");
                    let mut pos = 2;
                    let value = Str::json_string(&input, &mut pos, input.len());
                    if ending == "\"" {
                        let text = value.unwrap();
                        assert_eq!(text, expected);
                        assert_eq!(text.fingerprint(), expected.fingerprint());
                        assert_eq!(text.utf16_len(), body.encode_utf16().count());
                        assert_eq!(pos, body.len() + 4);
                    } else {
                        assert!(value.is_none());
                        assert_eq!(pos, 2);
                    }
                    for limit in [offset + 1, offset + 3, body.len() - 1] {
                        pos = 2;
                        assert!(Str::json_string(&input, &mut pos, limit).is_none());
                        assert_eq!(pos, 2);
                    }
                }
            }
        }
    }

    #[test]
    fn deferred_json_hash_matches_every_prefix_boundary_and_real_zero() {
        for len in (json_text::PREFIX - 6..json_text::PREFIX + 8).chain(58..72) {
            for end in ["", "ab", "é", "中", "🎵", "🎵hello"] {
                let body = "a".repeat(len) + end;
                let input = format!("\"{body}\"");
                let text = Str::json_string(&input, &mut 0, body.len()).unwrap();
                let copy = text.clone();
                let borrowed = text.as_str();
                let reference = Str::from(body.as_str());
                assert_eq!(text.byte_len(), body.len());
                assert_eq!(text.utf16_len(), body.encode_utf16().count());
                assert_eq!(text, reference);
                assert_eq!(copy.fingerprint(), reference.fingerprint());
                assert_eq!(text.fingerprint(), reference.fingerprint());
                assert_eq!(borrowed, copy.as_str());
                assert_eq!(text.utf16_len(), reference.utf16_len());
                assert_eq!(text.append("!"), reference.append("!"));
            }
        }
        let input = format!("\"{}GZSnQ\"", "a".repeat(64));
        let zero = Str::json_string(&input, &mut 0, input.len()).unwrap();
        assert_eq!(zero.fingerprint(), 0);
        assert_eq!(zero.clone().fingerprint(), 0);
        assert_eq!(zero.utf16_len(), 69);
    }

    #[test]
    fn json_payload_scan_cost() {
        let Some(iterations) = std::env::var("UVM_JSON_BENCH_ITERATIONS").ok()
            .and_then(|v| v.parse::<usize>().ok()) else { return };
        for (case, body) in [
            ("ascii", "a".repeat(1024)),
            ("mixed", "é".to_owned() + &"b".repeat(1022)),
            ("utf8", "aé🎵z".repeat(128)),
        ] {
            let input = format!("\"{body}\"");
            let started = std::time::Instant::now();
            for _ in 0..iterations.clamp(1, 500_000) {
                let value = Str::json_string(std::hint::black_box(&input), &mut 0, body.len()).unwrap();
                std::hint::black_box(value);
            }
            eprintln!("{case}: {} ns/scan", started.elapsed().as_nanos() / iterations.clamp(1, 500_000) as u128);
        }
    }

    #[test]
    fn immutable_text_shares_storage_and_metrics() {
        static LINKED: FixedString = FixedString::from_image(b"xxhello", 2, 5);
        let literal = Str::fixed(&LINKED);
        assert_eq!(literal.byte_len(), LINKED.text.len());
        assert_eq!(Str::from("").byte_len(), 0);
        assert_eq!(literal.as_ptr(), LINKED.text.as_ptr());
        assert_eq!(literal, Str::from("hello"));
        for text in ["", "hello", "é", "豆", "\u{1f680}", "e\u{301}\u{1f680}"] {
            let joined = literal.append(text);
            assert_eq!(joined, Str::concat("hello", text));
            assert_eq!(joined, Str::from(format!("hello{text}")));
            assert_eq!(joined.byte_len(), literal.byte_len() + text.len());
            assert_eq!(joined.utf16_len(), joined.encode_utf16().count());
            assert_eq!(joined.as_ptr(), joined.clone().as_ptr());
        }
        let full = Str::from("x".repeat(65536));
        assert_eq!(full.utf16_len(), 65536);
        assert!(std::mem::size_of::<Str>() <= std::mem::size_of::<String>());
    }

    #[test]
    fn immutable_text_compares_bytes_after_hash_collision() {
        let left = Str::from("793d41fe");
        let right = Str::from("0618206b");
        assert_eq!(left.fingerprint(), right.fingerprint());
        assert_ne!(left, right);
    }
}
