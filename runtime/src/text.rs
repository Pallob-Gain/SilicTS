// SilicTS immutable text values. Project license not selected.
use crate::kernel::{self, Header, KRef, StrHeader, HASH_PENDING, IMMORTAL, STRING};
use std::{
    borrow::Borrow,
    fmt,
    hash::{Hash, Hasher},
    mem::{align_of, offset_of, size_of, ManuallyDrop},
    ops::Deref,
    ptr::{self, NonNull},
};

// One flash allocation, shared by code, names, schemas and string slots.
// The wrapper, rather than a byte-slice address guess, guarantees alignment
// even when the host builds for a different target.
#[repr(C, align(8))]
pub struct FixedImage<const N: usize>(pub [u8; N]);

impl<const N: usize> FixedImage<N> {
    pub const fn literal(&'static self, start: usize) -> FixedString {
        assert!(valid_record(&self.0, start), "invalid immutable string record");
        // SAFETY: start is four-byte aligned in this static allocation.
        // valid_record checked every header field and the complete payload.
        FixedString(unsafe { self.0.as_ptr().add(start).cast() })
    }
}

const fn valid_record(image: &[u8], start: usize) -> bool {
    const fn word(bytes: &[u8], i: usize) -> u32 {
        u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]])
    }
    if start % 4 != 0 || start > image.len() || image.len() - start < size_of::<StrHeader>() {
        return false;
    }
    if word(image, start) != IMMORTAL || word(image, start + 4) != STRING as u32 {
        return false;
    }
    let n = word(image, start + 8) as usize;
    let (_, rest) = image.split_at(start + size_of::<StrHeader>());
    if n > crate::MAX_STRING_BYTES || n > rest.len() { return false; }
    let Ok(text) = std::str::from_utf8(rest.split_at(n).0) else { return false };
    let (units, hash) = metrics(text, 0, SEED);
    word(image, start + 12) == units && word(image, start + 16) == hash
}

// The builder has already removed code and externalized the pattern and
// layout bodies. Replace only length-prefixed text, preserving all other
// bytes and computing padding from the final image position.
#[cfg(not(target_os = "espidf"))]
pub(super) fn align_literals(source: Vec<u8>) -> Result<Vec<u8>, String> {
    let spans = FixedString::walk::<false>(&source, 3)?;
    if spans.is_empty() { return Ok(source); }
    let mut image = Vec::with_capacity(source.len() + spans.len() * 19);
    let mut from = 0;
    for (start, len) in spans {
        image.extend_from_slice(&source[from..start - 4]);
        image.resize(image.len().next_multiple_of(4), 0);
        let payload = &source[start..start + len];
        let text = std::str::from_utf8(payload).map_err(|_| "invalid fixed UTF-8")?;
        let (units, hash) = metrics(text, 0, SEED);
        for word in [IMMORTAL, STRING as u32, len as u32, units, hash] {
            image.extend_from_slice(&word.to_le_bytes());
        }
        image.extend_from_slice(payload);
        from = start + len;
    }
    image.extend_from_slice(&source[from..]);
    Ok(image)
}

// Small built-in labels use the same layout as application literals.
#[repr(C)]
pub struct FixedText<const N: usize> {
    header: StrHeader,
    bytes: [u8; N],
}

impl<const N: usize> FixedText<N> {
    pub const fn new(text: &str) -> Self {
        assert!(N == text.len() && N <= crate::MAX_STRING_BYTES);
        let (units, hash) = metrics(text, 0, SEED);
        Self {
            header: StrHeader {
                header: Header { rc: IMMORTAL, kind: STRING, flags: 0 },
                len: N as u32,
                units,
                hash,
            },
            bytes: *text.as_bytes().first_chunk::<N>().unwrap(),
        }
    }

    pub const fn from_image(image: &[u8], start: usize) -> Self {
        let (_, tail) = image.split_at(start);
        let (bytes, _) = tail.split_at(N);
        match std::str::from_utf8(bytes) {
            Ok(text) => Self::new(text),
            Err(_) => panic!("invalid linked UTF-8"),
        }
    }
}

// Keep provenance for the complete allocation, including bytes past the
// sized header. References to the header alone would not be sufficient.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(transparent)]
pub struct FixedString(*const StrHeader);

// SAFETY: only immutable static records are admitted. All fields including
// the count and completed hash remain read-only across all execution owners.
unsafe impl Send for FixedString {}
unsafe impl Sync for FixedString {}

impl FixedString {
    pub const fn from_record<const N: usize>(text: &'static FixedText<N>) -> Self {
        Self(ptr::from_ref(text).cast())
    }

    pub(crate) const fn utf8_len(&self) -> usize {
        // SAFETY: the static record is correctly aligned and immutable.
        unsafe { (*self.0).len as usize }
    }

    fn text(&self) -> &'static str {
        // SAFETY: both constructors validate UTF-8 and retain this entire
        // allocation in static storage for the lifetime of the program.
        unsafe { record_text(self.0) }
    }
    /// Walk the already verified constant prefix on the build host only.
    /// Record and pattern descriptors are linked separately, leaving a single tag.
    #[cfg(not(target_os = "espidf"))]
    pub fn spans(image: &[u8]) -> Result<Vec<(usize, usize)>, String> {
        Self::image_spans(image, 3)
    }

    #[cfg(not(target_os = "espidf"))]
    pub fn image_spans(image: &[u8], wanted: u8) -> Result<Vec<(usize, usize)>, String> {
        Self::walk::<true>(image, wanted)
    }

    #[cfg(not(target_os = "espidf"))]
    fn walk<const FIXED: bool>(image: &[u8], wanted: u8) -> Result<Vec<(usize, usize)>, String> {
        Ok(Self::scan::<FIXED>(image, wanted)?.0)
    }

    /// Locate the first variable-length widget row after the immutable
    /// constants, states and stripped functions. Only the build host walks
    /// style tags. The emitted offsets refer to these same verified bytes.
    #[cfg(not(target_os = "espidf"))]
    pub fn widget_style_lengths(image: &[u8]) -> Result<Vec<u8>, String> {
        let (_, at) = Self::scan::<true>(image, u8::MAX)?;
        let mut rest = &image[at..];
        fn take<'a>(rest: &mut &'a [u8], n: usize) -> Result<&'a [u8], String> {
            let (row, tail) = rest.split_at_checked(n).ok_or("truncated fixed widget prefix")?;
            *rest = tail;
            Ok(row)
        }
        fn count(rest: &mut &[u8], max: usize) -> Result<usize, String> {
            let len = u16::from_le_bytes(take(rest, 2)?.try_into().unwrap()) as usize;
            if len > max { return Err("invalid fixed widget prefix count".into()); }
            Ok(len)
        }
        let states = count(&mut rest, 1024)?;
        take(&mut rest, states * 4)?;
        let functions = count(&mut rest, 4096)?;
        take(&mut rest, functions * 8)?;
        let widgets = count(&mut rest, 4096)?;
        let mut lengths = Vec::with_capacity(widgets);
        for _ in 0..widgets {
            take(&mut rest, 5)?;
            let record = rest;
            let entries = take(&mut rest, 1)?[0];
            if entries > 16 { return Err("invalid fixed widget style".into()); }
            for _ in 0..entries {
                let tag = take(&mut rest, 1)?[0];
                take(&mut rest, crate::widget_records::style_payload(tag)?)?;
            }
            let length = record.len() - rest.len();
            crate::widget_records::validate_style(&record[..length])?;
            lengths.push(length as u8);
        }
        Ok(lengths)
    }

    #[cfg(not(target_os = "espidf"))]
    fn scan<const FIXED: bool>(image: &[u8], wanted: u8) -> Result<(Vec<(usize, usize)>, usize), String> {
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
                3 if FIXED => {
                    let at = image.len() - bytes.len();
                    let pad = at.next_multiple_of(4) - at;
                    if take(&mut bytes, pad)?.iter().any(|&b| b != 0) || !valid_record(image, at + pad) {
                        return Err("invalid fixed string record".into());
                    }
                    let header = take(&mut bytes, size_of::<StrHeader>())?;
                    u32::from_le_bytes(header[8..12].try_into().unwrap()) as usize
                }
                3 | 10 => u32::from_le_bytes(take(&mut bytes, 4)?.try_into().unwrap()) as usize,
                _ => return Err("invalid fixed constant tag".into()),
            };
            let start = image.len() - bytes.len();
            take(&mut bytes, len)?;
            if tag == 3 && len > crate::MAX_STRING_BYTES {
                return Err("fixed string length exceeds 65536 bytes".into());
            }
            if tag == wanted {
                spans.push((start, len));
            }
        }
        Ok((spans, image.len() - bytes.len()))
    }

    #[cfg(not(target_os = "espidf"))]
    pub fn leak_for_probe(image: &'static [u8]) -> Result<&'static [Self], String> {
        let spans = Self::spans(image)?;
        let records: Vec<_> = spans.into_iter().map(|(start, len)| {
            let record = image.as_ptr().wrapping_add(start - size_of::<StrHeader>());
            if record.cast::<StrHeader>().is_aligned() {
                // SAFETY: spans validated this static record. Keep provenance
                // for the entire image, including the UTF-8 following it.
                return Self(record.cast());
            }
            // A host probe may be given an unaligned slice. Only that probe
            // needs an aligned copy. Firmware uses FixedImage directly.
            let bytes = &image[start..start + len];
            // SAFETY: spans checked this complete span for valid UTF-8.
            let text = unsafe { std::str::from_utf8_unchecked(bytes) };
            let (units, hash) = metrics(text, 0, SEED);
            let raw = kernel::private_str(len).into_raw().as_ptr();
            // SAFETY: initialize the aligned record, leak this sole owner
            // and mark the count immortal before publishing the pointer.
            unsafe {
                ptr::copy_nonoverlapping(bytes.as_ptr(), raw.add(1).cast(), len);
                (*raw).units = units;
                (*raw).hash = hash;
                (*raw).header.rc = IMMORTAL;
                (*raw).header.flags = 0;
            }
            Self(raw)
        }).collect();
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
// Decoded text up to this length fills an inline value, which carries its
// hash. Longer JSON strings may never become keys, so leave the dependent
// FNV chain to their first use.
#[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse", feature = "json-stringify"))]
const JSON_INLINE: usize = 6;
#[cfg(any(not(target_os = "espidf"), feature = "json-parse", feature = "json-decode", feature = "json-stringify"))]
#[path = "json_scan.rs"]
pub(crate) mod json_scan;
#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
#[path = "json_output.rs"]
pub(crate) mod json_output;
#[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
mod json_text {
    use super::json_scan::string_flags;
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    use super::{Builder, Str, JSON_INLINE};

    const HI: u32 = 0x8080_8080;

    // Continue a payload whose first bytes, up to pos, are plain ASCII. It
    // is long or reached another alphabet. Return its closing quote and
    // UTF-16 length, or nothing at an escape, control byte or missing quote.
    #[inline(never)]
    pub(super) fn long_plain(bytes: &[u8], start: usize, mut pos: usize) -> Option<(usize, u32)> {
        // SAFETY: only complete aligned groups of this immutable slice are
        // read, and every bit pattern is a valid u32.
        if let ([], mut words, _) = unsafe { bytes.get(pos..)?.align_to::<u32>() } {
            // Keep the common ASCII loop free of UTF-16 accounting. Locate
            // the closing quote inside the group that stops it.
            while let [a, b, c, d, tail @ ..] = words {
                let flags = string_flags(*a) | string_flags(*b) | string_flags(*c) | string_flags(*d);
                if flags & HI != 0 { break; }
                pos += 16;
                words = tail;
            }
            pos = super::json_scan::ascii_end(bytes, pos);
            if bytes.get(pos) == Some(&b'"') { return Some((pos, (pos - start) as u32)); }
        }
        let mut units = (pos - start) as u32;
        let (consumed, count) = plain_run(bytes.get(pos..)?);
        units += count;
        pos += consumed;
        loop {
            match *bytes.get(pos)? {
                b'"' => return Some((pos, units)),
                0..=31 | b'\\' => return None,
                b => units += ((b & 0xc0) != 0x80) as u32 + (b >= 0xf0) as u32,
            }
            pos += 1;
        }
    }

    // Use aligned loads throughout, including text after the first Unicode
    // character. A leading byte contributes one UTF-16 unit (two for a
    // four-byte scalar) regardless of where an aligned group splits it.
    fn plain_run(bytes: &[u8]) -> (usize, u32) {
        #[inline]
        fn units(word: u32) -> u32 {
            let first = (!word | (word << 1)) & HI;
            let pair = word & (word << 1);
            let astral = pair & (pair << 2) & HI;
            let counts = (first >> 7) + (astral >> 7);
            counts.wrapping_mul(0x0101_0101) >> 24
        }
        // SAFETY: only complete naturally aligned groups inside this
        // immutable byte slice are read. Every bit pattern is a valid u32.
        let (prefix, words, _) = unsafe { bytes.align_to::<u32>() };
        let mut count = 0;
        for (n, &byte) in prefix.iter().enumerate() {
            if matches!(byte, 0..=31 | b'"' | b'\\') { return (n, count); }
            count += ((byte & 0xc0) != 0x80) as u32 + (byte >= 0xf0) as u32;
        }
        let mut remaining = words;
        while let [a, b, tail @ ..] = remaining {
            let fa = string_flags(*a);
            let fb = string_flags(*b);
            if (fa | fb) & HI == 0 {
                count += 8;
            } else if (fa & !a | fb & !b) & HI == 0 {
                count += units(*a) + units(*b);
            } else {
                break;
            }
            remaining = tail;
        }
        // The caller finishes a suspect pair or short tail bytewise.
        (prefix.len() + 4 * (words.len() - remaining.len()), count)
    }

    // Count simple escaped ASCII first, then fill one exact immutable
    // allocation. An escaped packet otherwise grows an intermediate
    // String and copies it again to attach the text metadata.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    #[inline(never)]
    pub(super) fn escaped_ascii(input: &[u8], limit: usize) -> Option<(Str, usize)> {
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
        if len <= JSON_INLINE || i == len || len > crate::MAX_STRING_BYTES { return None; }
        let mut data = Builder::new(len);
        let body = data.data();
        let mut bytes = input[..i].iter().copied();
        for slot in body.iter_mut() {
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
            slot.write(byte);
        }
        // SAFETY: both passes agree on the exact length, and only ASCII
        // can be written. The complete payload is initialized.
        Some((unsafe { data.finish(len as u32, super::SEED, true) }, i + 1))
    }

    // A validated Unicode escape stream has an exact UTF-8 byte count.
    // Accept only char values here so callers cannot expose malformed UTF-8.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(super) fn decoded(len: usize, chars: impl Iterator<Item = char>) -> Option<Str> {
        if !(1..=crate::MAX_STRING_BYTES).contains(&len) {
            return None;
        }
        // Keep short escaped values in the same inline representation as
        // plain JSON text. Use the validated characters, never the raw
        // escape bytes. A bad predicted width must still fail atomically.
        if len <= JSON_INLINE {
            let mut bytes = [0; JSON_INLINE];
            let mut used = 0;
            for ch in chars {
                let end = used + ch.len_utf8();
                ch.encode_utf8(bytes.get_mut(used..end)?);
                used = end;
            }
            if used != len { return None; }
            // SAFETY: all bytes up to used came from char::encode_utf8.
            let text = unsafe { std::str::from_utf8_unchecked(&bytes[..used]) };
            let (units, hash) = super::metrics(text, 0, super::SEED);
            return Some(Str::short(text, "", units, hash));
        }
        let mut data = Builder::new(len);
        let body = data.data();
        let mut used = 0;
        let mut units = 0;
        for ch in chars {
            let mut buffer = [0; 4];
            units += ch.len_utf16();
            for &byte in ch.encode_utf8(&mut buffer).as_bytes() {
                body.get_mut(used)?.write(byte);
                used += 1;
            }
        }
        if used != len {
            return None;
        }
        // SAFETY: all bytes came from char::encode_utf8 and used == len.
        Some(unsafe { data.finish(units as u32, super::SEED, true) })
    }
}

// Both targets encode the inline marker, UTF-16 count and byte count in
// byte zero. Offset 7 stays zero, and the hash always begins at byte 8.
#[derive(Clone, Copy)]
#[repr(C)]
struct Inline {
    lengths: u8,
    bytes: [u8; 6],
    reserved: u8,
    hash: u32,
}

#[repr(C)]
union Storage {
    word: *mut StrHeader,
    owner: ManuallyDrop<KRef<StrHeader>>,
    inline: Inline,
}

#[repr(transparent)]
pub(crate) struct Str(Storage);

const _: () = {
    assert!(cfg!(target_endian = "little"));
    assert!(size_of::<Str>() == kernel::layout::TARGET.sref_size as usize);
    assert!(align_of::<Str>() == align_of::<usize>());
    assert!(size_of::<FixedString>() == size_of::<usize>());
    assert!(offset_of!(FixedText<1>, bytes) == size_of::<StrHeader>());
    assert!(offset_of!(Inline, bytes) == 1 && offset_of!(Inline, hash) == 8);
    assert!(size_of::<Inline>() >= size_of::<usize>());
};

// SAFETY: ptr must carry provenance for the header and initialized UTF-8
// bytes. That allocation must stay live and its payload immutable for 'a.
#[inline]
unsafe fn record_text<'a>(ptr: *const StrHeader) -> &'a str {
    unsafe {
        let bytes = std::slice::from_raw_parts(ptr.add(1).cast(), (*ptr).len as usize);
        std::str::from_utf8_unchecked(bytes)
    }
}

// The builder retains ownership even if a malformed JSON stream stops
// halfway through a write. No read of the payload is possible until finish.
struct Builder(KRef<StrHeader>);
impl Builder {
    fn new(len: usize) -> Self {
        Self(kernel::private_str(len))
    }

    fn data(&mut self) -> &mut [std::mem::MaybeUninit<u8>] {
        let ptr = self.0.as_ptr();
        // SAFETY: a fresh builder owns its whole payload exclusively.
        unsafe { std::slice::from_raw_parts_mut(ptr.add(1).cast(), (*ptr).len as usize) }
    }

    // SAFETY: every payload byte must have been initialized as valid UTF-8.
    unsafe fn finish(self, units: u32, hash: u32, pending: bool) -> Str {
        let ptr = self.0.as_ptr();
        unsafe {
            (*ptr).units = units;
            (*ptr).hash = hash;
            if pending {
                (*ptr).header.flags |= HASH_PENDING;
            }
        }
        Str(Storage { owner: ManuallyDrop::new(self.0) })
    }
}

impl Clone for Str {
    #[inline]
    fn clone(&self) -> Self {
        match self.inline() {
            Some(value) => Self(Storage { inline: *value }),
            // SAFETY: an even first word is always a live counted owner.
            None => Self(Storage { owner: unsafe { self.0.owner.clone() } }),
        }
    }
}
impl Drop for Str {
    #[inline]
    fn drop(&mut self) {
        if self.inline().is_none() {
            // SAFETY: an even word owns exactly one count, released here.
            unsafe { ManuallyDrop::drop(&mut self.0.owner) }
        }
    }
}

impl Str {
    #[inline]
    fn ptr(&self) -> *mut StrHeader {
        // SAFETY: both representations initialize a full pointer-sized
        // word. Inline bytes are inspected only for the marker, never followed.
        unsafe { self.0.word }
    }

    #[inline]
    fn inline(&self) -> Option<&Inline> {
        if self.ptr().addr() & 1 != 0 {
            // SAFETY: all pointers are aligned. Only Inline sets bit zero.
            Some(unsafe { &self.0.inline })
        } else {
            None
        }
    }

    pub(crate) const fn fixed(value: &FixedString) -> Self {
        // SAFETY: FixedString holds one permanent, immutable static record.
        let ptr = unsafe { NonNull::new_unchecked(value.0.cast_mut()) };
        Self(Storage { owner: ManuallyDrop::new(unsafe { KRef::from_raw(ptr) }) })
    }

    pub(crate) fn as_fixed(&self) -> Option<FixedString> {
        // SAFETY: the aligned record is live and only immutable linked
        // records have an immortal count. No owner-local reference escapes.
        if self.inline().is_none() && unsafe { (*self.ptr()).header.rc & IMMORTAL != 0 } {
            Some(FixedString(self.ptr()))
        } else {
            None
        }
    }

    /// Long ASCII buffer slices (for example incoming Base64) already have
    /// their UTF-16 length. They usually never become keys. Use the same
    /// deferred hash as decoded JSON, without claiming a validated JSON body.
    pub(crate) fn from_buffer(text: &str) -> Self {
        if text.len() >= 128 && text.is_ascii() {
            Self::build(text, "", text.len() as u32, SEED, true)
        } else {
            Self::from(text)
        }
    }

    fn build(left: &str, right: &str, units: u32, hash: u32, pending: bool) -> Self {
        let len = left.len() + right.len();
        if len == 0 {
            static EMPTY: FixedString = FixedString::from_record(&FixedText::<0>::new(""));
            return Self::fixed(&EMPTY);
        }
        let mut data = Builder::new(len);
        let out = data.data().as_mut_ptr().cast::<u8>();
        // SAFETY: the fresh output covers the sum of both disjoint valid
        // UTF-8 inputs, and concatenation preserves code point boundaries.
        unsafe {
            ptr::copy_nonoverlapping(left.as_ptr(), out, left.len());
            ptr::copy_nonoverlapping(right.as_ptr(), out.add(left.len()), right.len());
            data.finish(units, hash, pending)
        }
    }

    #[inline]
    fn short(left: &str, right: &str, units: u32, hash: u32) -> Self {
        let len = left.len() + right.len();
        let mut bytes = [0; 6];
        bytes[..left.len()].copy_from_slice(left.as_bytes());
        bytes[left.len()..len].copy_from_slice(right.as_bytes());
        Self::inline_body(bytes, len, units, hash)
    }

    #[inline]
    fn inline_body(bytes: [u8; 6], len: usize, units: u32, hash: u32) -> Self {
        let lengths = 1 | ((len as u8) << 1) | ((units as u8) << 4);
        Self(Storage { inline: Inline { lengths, bytes, reserved: 0, hash } })
    }

    // Scan plain JSON string payloads once. Delimiters are ASCII, so the
    // borrowed span is necessarily on UTF-8 boundaries. Escapes, bad input
    // and quota errors use the full decoder at the original source offset.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    pub(crate) fn json_string(text: &str, pos: &mut usize, limit: usize) -> Option<Self> {
        let (body, units) = Self::json_span(text, pos, limit)?;
        Some(if body.len() <= JSON_INLINE {
            Self::json_short(body, units)
        } else {
            Self::json_owned(body, units)
        })
    }

    // The only pass over a payload. Its length decides the storage, so no
    // work is thrown away. On every miss the cursor stays at the quote.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    #[inline]
    pub(crate) fn json_span<'a>(text: &'a str, pos: &mut usize, limit: usize) -> Option<(&'a str, u32)> {
        let bytes = text.as_bytes();
        if bytes.get(*pos) != Some(&b'"') { return None; }
        let start = *pos + 1;
        let mut end = json_scan::ascii_end(bytes, start);
        let mut units = (end - start) as u32;
        if bytes.get(end) != Some(&b'"') {
            (end, units) = json_text::long_plain(bytes, start, end)?;
        }
        if end - start > limit.min(crate::MAX_STRING_BYTES) { return None; }
        *pos = end + 1;
        // SAFETY: both ends are in bounds and adjoin an ASCII quote, so they
        // are character boundaries of the checked input.
        Some((unsafe { text.get_unchecked(start..end) }, units))
    }

    // Hash while filling the inline payload. The span is already validated.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    #[inline]
    pub(crate) fn json_short(body: &str, units: u32) -> Self {
        debug_assert!(body.len() <= JSON_INLINE);
        let mut bytes = [0; JSON_INLINE];
        let mut hash = SEED;
        for (slot, &b) in bytes.iter_mut().zip(body.as_bytes()) {
            *slot = b;
            hash = hash_byte(hash, b);
        }
        Self::inline_body(bytes, body.len(), units, hash)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    pub(crate) fn json_owned(body: &str, units: u32) -> Self {
        debug_assert!(body.len() > JSON_INLINE);
        let result = Self::build(body, "", units, SEED, true);
        // SAFETY: a fresh, non-inline allocation, with no other owner.
        // The complete body passed json_span at this byte length.
        unsafe { (*result.ptr()).header.flags |= kernel::JSON_PLAIN; }
        result
    }

    // A previous row may hold any string. Only the parser's plain-body
    // proof allows equality to replace a scan. Test the closing quote at
    // this length first, so other text usually costs one load. The caller
    // still checks keys, delimiters and the enclosing row.
    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse"))]
    #[inline]
    pub(crate) fn json_repeats(&self, text: &str, pos: &mut usize, limit: usize) -> bool {
        let len = self.byte_len();
        let Some(rest) = text.as_bytes().get(*pos..) else { return false };
        if len > limit || rest.get(len + 1) != Some(&b'"') || rest[0] != b'"'
            || !self.plain_json_body() || rest[1..=len] != *self.as_bytes()
        { return false; }
        *pos += len + 2;
        true
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode", feature = "json-parse", feature = "json-stringify"))]
    #[inline]
    pub(crate) fn plain_json_body(&self) -> bool {
        // SAFETY: only a live header is read. Inline payloads have no header.
        self.inline().is_none() && unsafe { (*self.ptr()).header.flags & kernel::JSON_PLAIN != 0 }
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(crate) fn json_escaped_ascii(text: &str, pos: &mut usize, limit: usize) -> Option<Self> {
        let input = text.as_bytes().get(*pos..)?;
        // Two quotes and at least one escape in addition to the output.
        // Shorter results belong in an inline value.
        if input.len() < JSON_INLINE + 4 || input[0] != b'"' { return None; }
        let (body, consumed) = json_text::escaped_ascii(&input[1..], limit)?;
        *pos += consumed + 1;
        Some(body)
    }

    #[cfg(any(not(target_os = "espidf"), feature = "json-decode"))]
    pub(crate) fn json_decoded(len: usize, chars: impl Iterator<Item = char>) -> Option<Self> {
        json_text::decoded(len, chars)
    }

    fn capacity(&self) -> usize {
        if self.inline().is_some() {
            return 0;
        }
        // SAFETY: only aligned records have a header. Immutable records
        // and unvalidated over-limit temporaries have no editable capacity.
        unsafe { kernel::allocation_bytes((*self.ptr()).header.flags) }
    }

    #[inline]
    fn unique_room(&mut self, len: usize) -> Option<*mut StrHeader> {
        let bytes = self.capacity();
        if len > crate::MAX_STRING_BYTES || bytes < size_of::<StrHeader>() + len {
            return None;
        }
        // SAFETY: nonzero capacity proves a heap reference. Borrowing
        // through &mut self excludes live views into this slot. Every other
        // slot, field or stack holder of these bytes increments the count.
        if unsafe { self.0.owner.is_unique() } {
            Some(self.ptr())
        } else {
            None
        }
    }

    // Called only for an independent destination. A repeated smaller
    // rebuild must preserve the old layout for both future edits and free.
    pub(crate) fn try_rebuild(&mut self, left: &str, right: &str) -> bool {
        self.rebuild_with(left, right, || {
            let (units, hash) = metrics(left, 0, SEED);
            let (units, hash) = metrics(right, units, hash);
            (units, hash, false)
        })
    }

    // Reuse the prefix's cached UTF-16 length and hash. A deferred hash
    // remains deferred on the output, exactly as for a fresh append.
    pub(crate) fn try_rebuild_appended(&mut self, left: &Str, right: &str) -> bool {
        self.rebuild_with(left, right, || left.extended_metrics(right))
    }

    fn rebuild_with(
        &mut self, left: &str, right: &str, metadata: impl FnOnce() -> (u32, u32, bool),
    ) -> bool {
        let len = left.len() + right.len();
        let Some(record) = self.unique_room(len) else { return false };
        let (units, hash, pending) = metadata();
        // SAFETY: the live record is unique with room for both disjoint
        // inputs. Publish lengths and the hash state after the copy.
        unsafe {
            let bytes = record.add(1).cast::<u8>();
            ptr::copy_nonoverlapping(left.as_ptr(), bytes, left.len());
            ptr::copy_nonoverlapping(right.as_ptr(), bytes.add(left.len()), right.len());
            (*record).len = len as u32;
            (*record).units = units;
            (*record).hash = hash;
            (*record).header.flags &= !(HASH_PENDING | kernel::JSON_PLAIN);
            if pending { (*record).header.flags |= HASH_PENDING; }
        }
        true
    }

    // A pending JSON hash stays lazy after concatenation. Its first
    // actual use hashes the complete payload including the suffix.
    fn extended_metrics(&self, suffix: &str) -> (u32, u32, bool) {
        let units = self.utf16_len() as u32;
        if let Some(hash) = self.ready_hash() {
            let (units, hash) = metrics(suffix, units, hash);
            (units, hash, false)
        } else {
            let units = metrics(suffix, units, SEED).0;
            (units, SEED, true)
        }
    }

    pub(crate) fn append_into(&mut self, suffix: &str) {
        let prefix = self.byte_len();
        let len = prefix + suffix.len();
        let (units, hash, pending) = self.extended_metrics(suffix);
        if let Some(record) = self.unique_room(len) {
            // SAFETY: no view through this slot survives here and the
            // suffix is independent. The former prefix remains untouched.
            unsafe {
                let bytes = record.add(1).cast::<u8>().add(prefix);
                ptr::copy_nonoverlapping(suffix.as_ptr(), bytes, suffix.len());
                (*record).len = len as u32;
                (*record).units = units;
                (*record).hash = hash;
                (*record).header.flags &= !kernel::JSON_PLAIN;
            }
            return;
        }
        // Match the linked prelude: reserve small builders once, double up
        // to 128 bytes, then grow by 50%. The kernel clips at the payload
        // limit and retries the exact allocation on pressure.
        let old = self.capacity();
        let grow = if old < 48 { 48 } else if old < 128 { 2 * old } else { old + old / 2 };
        let spare = grow.saturating_sub(size_of::<StrHeader>() + len);
        let mut builder = Builder(kernel::growing_str(len, spare));
        let out = builder.data().as_mut_ptr().cast::<u8>();
        // SAFETY: the fresh block is large enough for both UTF-8 slices.
        // Neither old input is dropped until the copy is complete.
        unsafe {
            ptr::copy_nonoverlapping(self.as_ptr(), out, prefix);
            ptr::copy_nonoverlapping(suffix.as_ptr(), out.add(prefix), suffix.len());
            *self = builder.finish(units, hash, pending);
        }
    }

    pub(crate) fn append(&self, suffix: &str) -> Self {
        if suffix.is_empty() { return self.clone(); }
        let (units, hash, pending) = self.extended_metrics(suffix);
        Self::build(self, suffix, units, hash, pending)
    }
    pub(crate) fn concat(left: &str, right: &str) -> Self {
        let (units, hash) = metrics(left, 0, SEED);
        let (units, hash) = metrics(right, units, hash);
        if left.len() + right.len() <= 6 {
            return Self::short(left, right, units, hash);
        }
        Self::build(left, right, units, hash, false)
    }

    /// Only linked records can be shared between execution owners.
    pub(crate) fn into_name(self) -> std::borrow::Cow<'static, str> {
        match self.as_fixed() {
            Some(value) => std::borrow::Cow::Borrowed(value.text()),
            None => std::borrow::Cow::Owned(self.to_string()),
        }
    }

    #[inline]
    pub(crate) fn as_str(&self) -> &str {
        match self.inline() {
            Some(inline) => {
                let len = ((inline.lengths >> 1) & 7) as usize;
                // SAFETY: short copies two complete UTF-8 slices into bytes.
                unsafe { std::str::from_utf8_unchecked(&inline.bytes[..len]) }
            }
            // SAFETY: the counted reference is live for the borrow. Only
            // the disjoint header is ever changed, never a payload byte.
            None => unsafe { record_text(self.ptr()) },
        }
    }

    #[inline]
    pub(crate) fn byte_len(&self) -> usize {
        match self.inline() {
            Some(inline) => ((inline.lengths >> 1) & 7) as usize,
            // SAFETY: the aligned record is live, and length is immutable.
            None => unsafe { (*self.ptr()).len as usize },
        }
    }

    #[inline]
    pub(crate) fn utf16_len(&self) -> usize {
        match self.inline() {
            Some(inline) => (inline.lengths >> 4) as usize,
            // SAFETY: the aligned record is live, and units is immutable.
            None => unsafe { (*self.ptr()).units as usize },
        }
    }

    #[inline]
    fn ready_hash(&self) -> Option<u32> {
        match self.inline() {
            Some(inline) => Some(inline.hash),
            // SAFETY: the aligned record is live on this execution owner.
            None => unsafe {
                let ptr = self.ptr();
                if (*ptr).header.flags & HASH_PENDING == 0 { Some((*ptr).hash) } else { None }
            },
        }
    }

    pub(crate) fn fingerprint(&self) -> u32 {
        if let Some(hash) = self.ready_hash() {
            return hash;
        }
        // SAFETY: only owner-local strings can have a pending hash.
        // A live reference holds the allocation and no other execution
        // owner can touch these fields. Borrowed text never overlaps them.
        unsafe {
            let ptr = self.ptr();
            debug_assert_eq!((*ptr).header.rc & IMMORTAL, 0);
            let hash = self.as_bytes().iter().copied().fold(SEED, hash_byte);
            (*ptr).hash = hash;
            (*ptr).header.flags &= !HASH_PENDING;
            hash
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
        // Single characters, short slices and small numbers need no record.
        if matches!(s.len(), 1..=6) { return Self::short(s, "", units, hash); }
        Self::build(s, "", units, hash, false)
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
impl Str {
    /// Both values are the same reference or the same inline text. Two texts
    /// of equal content in different records are not.
    #[inline]
    pub(crate) fn same(&self, other: &Self) -> bool {
        match (self.inline(), other.inline()) {
            (None, None) => self.ptr() == other.ptr(),
            (Some(left), Some(right)) => (left.lengths, left.bytes) == (right.lengths, right.bytes),
            _ => false,
        }
    }
}
impl PartialEq for Str {
    fn eq(&self, other: &Self) -> bool {
        if self.ptr() == other.ptr() && self.inline().is_none() { return true; }
        if self.byte_len() != other.byte_len() { return false; }
        if let (Some(a), Some(b)) = (self.ready_hash(), other.ready_hash()) {
            if a != b { return false; }
        }
        // Pending hashes should stay lazy. Even two equal complete hashes
        // can collide, so always compare the bytes when still undecided.
        self.as_str() == other.as_str()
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
    fn reference_bytes_match_the_native_view_on_all_three_paths() {
        static RECORD: FixedText<7> = FixedText::new("x\0🚀!");
        static LINK: FixedString = FixedString::from_record(&RECORD);
        let literal = Str::fixed(&LINK);
        let local = Str::from("x\0🚀!");
        let copy = local.clone();
        assert_eq!(literal, local);
        assert_eq!(literal.ptr().cast_const(), ptr::from_ref(&RECORD).cast());
        assert_eq!(literal.as_ptr(), RECORD.bytes.as_ptr());
        assert_eq!(literal.utf16_len(), 5);
        assert_eq!(literal.as_fixed(), Some(LINK));
        assert_eq!(local.as_fixed(), None);
        assert_eq!(copy.as_ptr(), local.as_ptr());
        // SAFETY: the aligned records remain live throughout the inspection.
        unsafe {
            assert_eq!((*local.ptr()).header.rc, 2);
            drop(copy);
            assert_eq!((*local.ptr()).header.rc, 1);
            assert_eq!(local.as_ptr(), local.ptr().add(1).cast());
            assert_eq!((*local.ptr()).hash, RECORD.header.hash);
        }
        drop(literal.clone());
        assert_eq!(RECORD.header.header.rc, IMMORTAL);

        let small = Str::short("\0", "🚀!", 4, metrics("\0🚀!", 0, SEED).1);
        assert_eq!(small.as_fixed(), None);
        let inline = small.inline().unwrap();
        assert_eq!(inline.lengths, 1 | 6 << 1 | 4 << 4);
        assert_eq!(&inline.bytes, "\0🚀!".as_bytes());
        assert_eq!(inline.reserved, 0);
        assert_eq!(inline.hash, metrics("\0🚀!", 0, SEED).1);
        assert_eq!(small.clone(), Str::from("\0🚀!"));
    }

    #[test]
    fn short_joins_and_numeric_labels_use_inline_storage() {
        for (left, right) in [("", ""), ("-", "12345"), ("\0", "\u{1f680}!"), ("12", "34567")] {
            let joined = Str::concat(left, right);
            let expected = Str::from(format!("{left}{right}"));
            assert_eq!(joined.inline().is_some(), expected.len() <= 6);
            assert_eq!(joined.clone(), expected);
            assert_eq!(joined.utf16_len(), expected.utf16_len());
            assert_eq!(joined.fingerprint(), expected.fingerprint());
        }
        for value in [crate::Value::from(-12345i32), crate::Value::from(999999u64), crate::Value::Number(-1.)] {
            let crate::Value::String(text) = crate::values::display_text(&value) else { panic!() };
            assert!(text.inline().is_some());
            assert_eq!(text, value.display());
        }
    }

    #[test]
    fn json_hash_stays_pending_during_equality_and_preserves_the_free_layout() {
        let body = "🎵".repeat(crate::MAX_STRING_BYTES / 4);
        let input = format!("\"{body}\"");
        let json = Str::json_string(&input, &mut 0, body.len()).unwrap();
        let reference = Str::from(body);
        let copy = json.clone();
        let borrowed = json.as_str();
        assert_eq!(json, reference);
        assert_eq!(json.ready_hash(), None);
        // SAFETY: json retains the same live record while the copy fills its cache.
        let before = unsafe { (*json.ptr()).header.flags };
        assert!(kernel::allocation_bytes(before) >= size_of::<StrHeader>() + reference.len());
        assert_eq!(copy.fingerprint(), reference.fingerprint());
        assert_eq!(json.ready_hash(), Some(reference.fingerprint()));
        assert_eq!(borrowed, copy.as_str());
        assert_eq!(unsafe { (*json.ptr()).header.flags }, before & !HASH_PENDING);

        let mut pos = 0;
        assert!(Str::json_string(&input, &mut pos, reference.len() - 1).is_none());
        assert_eq!(pos, 0);
    }

    #[test]
    fn oversized_rust_conversions_retain_the_length_for_quota_checks() {
        for len in [crate::MAX_STRING_BYTES + 1, 3 * crate::MAX_STRING_BYTES] {
            let value = Str::from("x".repeat(len));
            assert_eq!(value.byte_len(), len);
            assert_eq!(value.utf16_len(), len);
            assert_eq!(value.clone().as_ptr(), value.as_ptr());
            assert!(kernel::uvm_kernel_alloc_str(ptr::null_mut(), len as u32, 0).is_null());
        }
    }

    #[test]
    fn inline_json_preserves_offsets_units_hash_and_slow_path_input() {
        for body in ["", "plain", "123456", "é🎵", "中文"] {
            let input = format!("  \"{body}\",0");
            let mut pos = 2;
            let result = Str::json_string(&input, &mut pos, body.len()).unwrap();
            assert!(result.inline().is_some());
            assert_eq!(result.as_str(), body);
            assert_eq!(pos, 4 + body.len());
            assert_eq!(result.utf16_len(), body.encode_utf16().count());
            assert_eq!(result.fingerprint(), Str::from(body).fingerprint());
        }
        assert!(Str::json_string("\"abcdefg\"", &mut 0, 99).unwrap().inline().is_none());
        for (bad, limit) in [("\"abcdefg\"", 6), ("\"é🎵\"", 5), ("\"a\\n\"", 4),
            ("\"a\n\"", 4), ("\"no", 2), ("0", 0), ("\"", 9)] {
            let mut pos = 1;
            assert!(Str::json_string(&format!(" {bad}"), &mut pos, limit).is_none());
            assert_eq!(pos, 1);
        }
    }

    // The registry's order: compare with a remembered body, else scan.
    fn json_string_with(text: &str, pos: &mut usize, limit: usize, old: &Str) -> Option<Str> {
        if old.json_repeats(text, pos, limit) { return Some(old.clone()); }
        Str::json_string(text, pos, limit)
    }

    #[test]
    fn matching_plain_json_body_still_checks_boundaries_budget_and_mutation() {
        let body = "value🎵/".repeat(17);
        let token = format!("\"{body}\"");
        let mut original = Str::json_string(&token, &mut 0, body.len()).unwrap();
        assert!(original.plain_json_body());
        let _ = original.fingerprint();
        assert!(original.plain_json_body());
        let input = format!("  {token},true");
        let mut pos = 2;
        let alias = json_string_with(&input, &mut pos, body.len(), &original).unwrap();
        assert_eq!(pos, token.len() + 2);
        assert_eq!(alias.as_ptr(), original.as_ptr());
        for (bad, limit) in [(&token[..token.len()-1], body.len()), (&token[..], body.len()-1),
            (&token[1..], body.len())] {
            let mut at = 0;
            assert!(json_string_with(bad, &mut at, limit, &alias).is_none());
            assert_eq!(at, 0);
        }
        original.append_into("\\");
        assert!(alias.plain_json_body());
        assert!(!original.plain_json_body());
        let mut owned = alias;
        assert!(owned.try_rebuild("a corrupt", "\nstring"));
        assert!(!owned.plain_json_body());
        assert!(json_string_with("\"a corrupt\nstring\"", &mut 0, 100, &owned).is_none());

        let mut appended = Str::json_string("\"1234567890123\"", &mut 0, 13).unwrap();
        let ptr = appended.as_ptr();
        appended.append_into("\"");
        assert_eq!(ptr, appended.as_ptr());
        assert!(!appended.plain_json_body());
        let mut at = 0;
        let short = json_string_with("\"1234567890123\"\"", &mut at, 20, &appended).unwrap();
        assert_eq!(short.as_str(), "1234567890123");
        assert_eq!(at, 15);
        for s in ["quoted\\nstring", "unescaped\u{0001}byte", "a\nnew line"] {
            let previous = Str::from(s);
            assert!(!previous.plain_json_body());
            let mut pos = 0;
            assert!(json_string_with(&format!("\"{s}\""), &mut pos, s.len(), &previous).is_none());
            assert_eq!(pos, 0);
        }
    }

    #[test]
    fn json_escaped_ascii_leaves_inline_results_to_the_general_path() {
        for len in [2, 5, 6, 7, 8, 15, 16, 17, 32] {
            let prefix = "a".repeat(len - 1);
            let input = format!(r#""{prefix}\/""#);
            let mut pos = 0;
            let text = Str::json_escaped_ascii(&input, &mut pos, len);
            if len <= JSON_INLINE {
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
            assert_eq!(actual.inline().is_some(), text.len() <= 6);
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
    fn one_scan_matches_the_bytewise_reader_at_every_length_and_alignment() {
        fn reference(text: &str, pos: usize, limit: usize) -> Option<(&str, u32)> {
            let rest = text.as_bytes()[pos..].strip_prefix(b"\"")?;
            let len = rest.iter().position(|b| matches!(b, 0..=31 | b'"' | b'\\'))?;
            if rest[len] != b'"' || len > limit { return None; }
            let body = &text[pos + 1..pos + 1 + len];
            Some((body, body.encode_utf16().count() as u32))
        }
        for start in 0..8 {
            for len in 0..=40 {
                for special in ["", "\"", "\\", "\u{1f}", "\0", "é", "中", "🎵", "\u{7f}", "#]"] {
                    for at in 0..=len {
                        let input = format!("{}\"{}{special}{}\",1", " ".repeat(start), "#".repeat(at), "]".repeat(len - at));
                        for limit in [len, len + special.len(), at, usize::MAX] {
                            let mut pos = start;
                            let got = Str::json_span(&input, &mut pos, limit);
                            let expected = reference(&input, start, limit);
                            assert_eq!(got, expected, "{input:?} {limit}");
                            assert_eq!(pos, expected.map_or(start, |(body, _)| start + body.len() + 2));
                            let mut pos = start;
                            let text = Str::json_string(&input, &mut pos, limit);
                            assert_eq!(text.is_some(), expected.is_some());
                            if let (Some(text), Some((body, _))) = (text, expected) {
                                assert_eq!(text.as_str(), body);
                                assert_eq!(text.inline().is_some(), body.len() <= JSON_INLINE);
                                // A hash computed on first use equals an eager one.
                                assert_eq!(text.fingerprint(), Str::from(body).fingerprint());
                            }
                        }
                        // An input that ends inside the payload never matches.
                        for cut in start + 1..start + 1 + at {
                            assert!(Str::json_span(&input[..cut], &mut { start }, usize::MAX).is_none());
                        }
                    }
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
        for len in (0..24).chain(58..72) {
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
    fn buffer_text_defers_only_long_ascii_hashes_and_never_assumes_json() {
        for input in ["A".repeat(127), "A".repeat(128), "x\"\n".repeat(100), "a🚀".repeat(80)] {
            let value = Str::from_buffer(&input);
            let expected = Str::from(&input);
            assert_eq!(value.ready_hash().is_none(), input.len() >= 128 && input.is_ascii());
            assert!(!value.plain_json_body());
            assert_eq!(value.utf16_len(), expected.utf16_len());
            assert_eq!(value, expected);
            assert_eq!(value.append("!").fingerprint(), expected.append("!").fingerprint());
            assert_eq!(value.clone().fingerprint(), expected.fingerprint());
            assert_eq!(value.ready_hash(), Some(expected.fingerprint()));
        }
    }

    #[test]
    fn json_long_text_defers_all_hash_work_until_first_key_use() {
        for n in [7, 8, 16, 17, 33, 100, 996] {
            let body = "a".repeat(n - 1) + "/";
            let expected = Str::from(body.as_str());
            let plain = format!("\"{body}\"");
            let escaped = format!("\"{}\\/\"", "a".repeat(n - 1));
            for text in [
                Str::json_string(&plain, &mut 0, n).unwrap(),
                Str::json_escaped_ascii(&escaped, &mut 0, n).unwrap(),
                Str::json_decoded(n, body.chars()).unwrap(),
            ] {
                assert_eq!(text, expected);
                assert_eq!(text.ready_hash(), None);
                // SAFETY: a long non-inline JSON string owns a live header.
                assert_eq!(unsafe { (*text.ptr()).hash }, SEED);
                let joined = text.append("!");
                assert_eq!(joined.fingerprint(), expected.append("!").fingerprint());
                assert_eq!(text.fingerprint(), expected.fingerprint());
                assert_eq!(text.ready_hash(), Some(expected.fingerprint()));
            }
        }
    }

    #[test]
    fn escaped_small_text_has_inline_storage_and_exact_width() {
        for text in ["x", "\n", "\u{1f680}", "\u{00e9}\u{1f680}", "\0\t1234"] {
            let got = Str::json_decoded(text.len(), text.chars()).unwrap();
            assert!(got.inline().is_some());
            assert_eq!(got.as_str(), text);
            assert_eq!(got.utf16_len(), text.encode_utf16().count());
            assert_eq!(got.fingerprint(), Str::from(text).fingerprint());
            assert!(Str::json_decoded(text.len() - 1, text.chars()).is_none());
            assert!(Str::json_decoded(text.len() + 1, text.chars()).is_none());
        }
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
        static LINKED: FixedString = FixedString::from_record(&FixedText::<5>::from_image(b"xxhello", 2));
        let literal = Str::fixed(&LINKED);
        assert_eq!(literal.byte_len(), LINKED.text().len());
        assert_eq!(Str::from("").byte_len(), 0);
        assert_eq!(literal.as_ptr(), LINKED.text().as_ptr());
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
