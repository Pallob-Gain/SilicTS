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
    /// Record descriptors are linked separately, leaving a single tag.
    #[cfg(not(target_os = "espidf"))]
    pub fn spans(image: &[u8]) -> Result<Vec<(usize, usize)>, String> {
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
                0 | 4 | 8 => 0,
                1 => 8,
                2 | 9 => 1,
                5 => 9,
                6 => u16::from_le_bytes(take(&mut bytes, 3)?[1..].try_into().unwrap()) as usize,
                3 | 7 | 10 => u32::from_le_bytes(take(&mut bytes, 4)?.try_into().unwrap()) as usize,
                _ => return Err("invalid fixed constant tag".into()),
            };
            let start = image.len() - bytes.len();
            let payload = take(&mut bytes, len)?;
            if tag == 3 {
                std::str::from_utf8(payload).map_err(|_| "invalid fixed UTF-8")?;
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
#[derive(Clone)]
enum Storage {
    Fixed(&'static FixedString),
    // One allocation with the Rc counters, UTF-16 length, hash and UTF-8.
    // Private so only build() can establish the immutable UTF-8 invariant.
    Shared(Rc<[u8]>),
}

#[derive(Clone)]
pub(crate) struct Str(Storage);
impl Str {
    pub(crate) const fn fixed(value: &'static FixedString) -> Self {
        Self(Storage::Fixed(value))
    }
    #[cfg(feature = "threading")]
    pub(crate) fn as_fixed(&self) -> Option<&'static FixedString> {
        match &self.0 {
            Storage::Fixed(literal) => Some(*literal),
            Storage::Shared(_) => None,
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
        let mut bytes = &rest[..rest.len().min(limit.saturating_add(1))];
        // Most network text is plain ASCII. Check four bytes together and
        // keep the FNV updates in byte order. No alignment or endian assumptions.
        // A high bit, byte below space, quote or backslash stops at the start
        // of its group. The scalar tail handles Unicode and exact offsets.
        let mut consumed = 0;
        while let Some(chunk) = bytes.first_chunk::<4>() {
            let word = u32::from_ne_bytes(*chunk);
            if (word
                | word.wrapping_sub(0x2020_2020)
                | (word ^ 0x2222_2222).wrapping_sub(0x0101_0101)
                | (word ^ 0x5c5c_5c5c).wrapping_sub(0x0101_0101))
                & 0x8080_8080 != 0
            {
                break;
            }
            // Explicit pairs avoid a second byte loop on size-optimized Xtensa.
            hash = hash_byte(hash_byte(hash, chunk[0]), chunk[1]);
            hash = hash_byte(hash_byte(hash, chunk[2]), chunk[3]);
            consumed += 4;
            bytes = &bytes[4..];
        }
        let mut units = consumed as u32;
        for (i, &b) in bytes.iter().enumerate() {
            match b {
                b'"' => {
                    let end = start + consumed + i;
                    *pos = end + 1;
                    return Some(Self::build(&text[start..end], "", units, hash));
                }
                0..=31 | b'\\' => return None,
                _ => {
                    units += ((b & 0xc0) != 0x80) as u32 + (b >= 0xf0) as u32;
                    hash = hash_byte(hash, b);
                }
            }
        }
        None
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
            Storage::Shared(_) => std::borrow::Cow::Owned(self.to_string()),
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        match &self.0 {
            Storage::Fixed(s) => s.text,
            // SAFETY: only build() constructs Shared, by concatenating two
            // valid UTF-8 slices after the header. No mutable access escapes.
            Storage::Shared(s) => unsafe { std::str::from_utf8_unchecked(&s[HEADER..]) },
        }
    }
    /// The shared allocation includes the metric header. Computing the
    /// charge never needs to construct a UTF-8 slice or visit the payload.
    #[inline]
    pub(crate) fn byte_len(&self) -> usize {
        match &self.0 {
            Storage::Fixed(s) => s.text.len(),
            Storage::Shared(s) => s.len() - HEADER,
        }
    }
    pub(crate) fn utf16_len(&self) -> usize {
        match &self.0 {
            Storage::Fixed(s) => s.units as usize,
            Storage::Shared(s) => u32::from_ne_bytes(s[..4].try_into().unwrap()) as usize,
        }
    }
    pub(crate) fn fingerprint(&self) -> u32 {
        match &self.0 {
            Storage::Fixed(s) => s.hash,
            Storage::Shared(s) => u32::from_ne_bytes(s[4..HEADER].try_into().unwrap()),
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
        self.len() == other.len()
            && (self.as_ptr() == other.as_ptr()
                || self.fingerprint() == other.fingerprint() && self.as_str() == other.as_str())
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
    fn json_plain_strings_match_unicode_metrics_and_never_consume_on_fallback() {
        for text in ["", "lamp", "東京", "Straße", "🎵ok", "aé🎵"] {
            let input = format!("  \"{text}\",");
            let mut pos = 2;
            let actual = Str::json_string(&input, &mut pos, text.len()).unwrap();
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
        for offset in 0..8 {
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
