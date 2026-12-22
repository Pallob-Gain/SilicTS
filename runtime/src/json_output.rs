// JSON text written directly into its final string block. Project license not yet selected.
use super::{json_scan, kernel, metrics, KRef, ManuallyDrop, Storage, Str, StrHeader};
use super::{HASH_PENDING, JSON_INLINE, SEED};
use crate::MAX_STRING_BYTES;

/// One private block that grows and finally becomes the result. Past the
/// string limit only the length advances, so a caller reports the error at
/// its own check, in the same order, without storing the excess.
pub(crate) struct JsonText {
    block: Option<KRef<StrHeader>>,
    body: *mut u8,
    len: usize,
    room: usize,
    // UTF-8 bytes in excess of UTF-16 units, over everything written.
    extra: usize,
}

const DIGITS: [u32; 9] = [
    10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000,
];

#[inline(never)]
fn excess(text: &str) -> usize {
    text.len() - metrics(text, 0, SEED).0 as usize
}

impl JsonText {
    pub fn new() -> Self {
        Self { block: None, body: std::ptr::null_mut(), len: 0, room: 0, extra: 0 }
    }

    #[inline]
    pub fn len(&self) -> usize { self.len }

    /// A size hint for output that follows. It changes no visible state.
    #[inline]
    pub fn expect(&mut self, count: usize) {
        let end = self.len.saturating_add(count).min(MAX_STRING_BYTES);
        if end > self.room { self.grow(end); }
    }

    // Double a block that was already used, so many small members copy each
    // byte a constant number of times. The first request is taken exactly.
    #[inline(never)]
    fn grow(&mut self, end: usize) -> bool {
        if end > MAX_STRING_BYTES { return false; }
        let spare = (2 * self.room).saturating_sub(end);
        let block = match self.block.take() {
            // SAFETY: no other owner or view of this block can exist.
            Some(block) => unsafe { kernel::resize_str(block, end, spare) },
            None => kernel::growing_str(end, spare),
        };
        let ptr = block.as_ptr();
        // SAFETY: a live, exclusively owned allocation with this capacity.
        unsafe {
            self.body = ptr.add(1).cast();
            self.room = (kernel::allocation_bytes((*ptr).header.flags) - size_of::<StrHeader>()).min(MAX_STRING_BYTES);
        }
        self.block = Some(block);
        true
    }

    /// The start of count writable bytes, already part of the length. The
    /// caller must fill all of them. None after the limit was passed.
    #[inline]
    fn take(&mut self, count: usize) -> Option<*mut u8> {
        let start = self.len;
        let end = start + count;
        self.len = end;
        if end > self.room && !self.grow(end) { return None; }
        // SAFETY: body has at least room initialized or reserved bytes.
        Some(unsafe { self.body.add(start) })
    }

    #[inline]
    fn copy(&mut self, bytes: &[u8]) {
        if let Some(to) = self.take(bytes.len()) {
            // SAFETY: take reserved this many bytes in a private block.
            unsafe { to.copy_from_nonoverlapping(bytes.as_ptr(), bytes.len()) };
        }
    }

    /// Punctuation, literals and number text. Never application text.
    #[inline]
    pub fn ascii(&mut self, text: &str) {
        debug_assert!(text.is_ascii());
        self.copy(text.as_bytes());
    }

    /// One member name with its punctuation. The caller has proved that the
    /// name needs no escape.
    #[inline]
    pub fn plain_key(&mut self, first: bool, key: &str) {
        let Some(mut to) = self.take(key.len() + 4 - usize::from(first)) else { return };
        let mut all = 0;
        // SAFETY: the writes below cover exactly the reserved bytes.
        unsafe {
            if !first {
                to.write(b',');
                to = to.add(1);
            }
            to.write(b'"');
            to = to.add(1);
            for &byte in key.as_bytes() {
                to.write(byte);
                all |= byte;
                to = to.add(1);
            }
            to.write(b'"');
            to.add(1).write(b':');
        }
        if !all.is_ascii() { self.extra += excess(key); }
    }

    /// A string value. A parsed body is known to need no escape, and its
    /// UTF-16 length is already stored.
    pub fn string(&mut self, value: &Str) {
        self.extra += value.byte_len() - value.utf16_len();
        let text = value.as_str();
        let clean = if value.plain_json_body() { text.len() } else { json_scan::string_end(text.as_bytes(), 0) };
        self.quoted(text, clean);
    }

    /// Text without stored metrics, such as a dynamic property name.
    pub fn text(&mut self, text: &str) {
        self.extra += excess(text);
        self.quoted(text, json_scan::string_end(text.as_bytes(), 0));
    }

    #[inline]
    fn quoted(&mut self, text: &str, clean: usize) {
        if clean != text.len() { return self.escaped(text.as_bytes(), clean); }
        if let Some(to) = self.take(clean + 2) {
            // SAFETY: both quotes and the body fill the reservation.
            unsafe {
                to.write(b'"');
                to.add(1).copy_from_nonoverlapping(text.as_ptr(), clean);
                to.add(clean + 1).write(b'"');
            }
        }
    }

    // Copy each clean run as a whole and translate only the byte behind it.
    #[inline(never)]
    fn escaped(&mut self, bytes: &[u8], mut end: usize) {
        let mut start = 0;
        self.ascii("\"");
        loop {
            self.copy(&bytes[start..end]);
            let Some(&byte) = bytes.get(end) else { break };
            let short = match byte {
                b'"' | b'\\' => byte,
                b'\n' => b'n',
                b'\r' => b'r',
                b'\t' => b't',
                8 => b'b',
                12 => b'f',
                _ => 0,
            };
            if short != 0 {
                self.copy(&[b'\\', short]);
            } else {
                let digit = |n: u8| if n < 10 { b'0' + n } else { b'a' + n - 10 };
                self.copy(&[b'\\', b'u', b'0', b'0', digit(byte >> 4), digit(byte & 15)]);
            }
            start = end + 1;
            end = json_scan::string_end(bytes, start);
        }
        self.ascii("\"");
    }

    /// The exact decimal text of an integer.
    pub fn integer(&mut self, negative: bool, magnitude: u64) {
        let Ok(mut n) = u32::try_from(magnitude) else {
            let mut buffer = [0; 24];
            return self.ascii(kernel::strings::decimal(&mut buffer, negative, magnitude));
        };
        let count = 1 + usize::from(negative) + DIGITS.iter().take_while(|&&limit| n >= limit).count();
        let Some(to) = self.take(count) else { return };
        // SAFETY: count holds the sign and every digit of n.
        unsafe {
            if negative { to.write(b'-'); }
            let mut at = to.add(count);
            loop {
                at = at.sub(1);
                at.write(b'0' + (n % 10) as u8);
                n /= 10;
                if n == 0 { break; }
            }
        }
    }

    /// Publish the block itself. Its hash stays pending as for other long
    /// JSON text. Every caller has checked the length against the limit.
    pub fn finish(mut self) -> Str {
        let len = self.len;
        assert!(len <= self.room, "unfinished JSON text");
        let Some(mut block) = self.block.take() else { return Str::from("") };
        if len <= JSON_INLINE {
            // SAFETY: only whole UTF-8 strings and ASCII were written, and
            // the block outlives this borrow.
            let text = unsafe { std::str::from_utf8_unchecked(std::slice::from_raw_parts(self.body, len)) };
            return Str::concat("", text);
        }
        // Return the unused part of a doubled block. A small excess stays.
        if self.room - len > 32 + len / 8 {
            // SAFETY: no other owner or view of this block can exist.
            block = unsafe { kernel::resize_str(block, len, 0) };
        }
        let ptr = block.as_ptr();
        // SAFETY: the block is still private and holds len initialized bytes.
        unsafe {
            (*ptr).len = len as u32;
            (*ptr).units = (len - self.extra) as u32;
            (*ptr).hash = SEED;
            (*ptr).header.flags |= HASH_PENDING;
        }
        Str(Storage { owner: ManuallyDrop::new(block) })
    }

    #[cfg(test)]
    pub fn written(&self) -> &str {
        if self.len > self.room || self.len == 0 { return ""; }
        // SAFETY: only whole UTF-8 strings and ASCII were written.
        unsafe { std::str::from_utf8_unchecked(std::slice::from_raw_parts(self.body, self.len)) }
    }
}

// Floating-point formatting emits only ASCII.
impl std::fmt::Write for JsonText {
    fn write_str(&mut self, text: &str) -> std::fmt::Result {
        self.ascii(text);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn published(text: JsonText) -> Str {
        let value = text.finish();
        let expected = Str::from(value.as_str());
        assert_eq!(value, expected);
        assert_eq!(value.utf16_len(), expected.utf16_len());
        assert_eq!(value.fingerprint(), expected.fingerprint());
        assert!(!value.plain_json_body());
        value
    }

    #[test]
    fn integers_match_display_at_every_digit_boundary() {
        let mut values = vec![0, 1, 9, u32::MAX as u64, u32::MAX as u64 + 1, u64::MAX, i64::MIN.unsigned_abs()];
        let mut power = 10u64;
        loop {
            values.extend([power - 1, power, power + 1]);
            let Some(next) = power.checked_mul(10) else { break };
            power = next;
        }
        for n in values {
            for negative in [false, true] {
                let mut out = JsonText::new();
                out.ascii("prefix ");
                out.integer(negative, n);
                assert_eq!(published(out).as_str(), format!("prefix {}{n}", if negative { "-" } else { "" }));
            }
        }
    }

    #[test]
    fn strings_match_the_bytewise_writer_at_every_length_and_alignment() {
        let mut parts: Vec<String> = (0..=0x80u8).map(|b| char::from(b).to_string()).collect();
        parts.extend(["é", "λ\"", "東\n", "\u{1f600}", "\u{ffff}\\"].map(String::from));
        for part in &parts {
            for before in 0..40 {
                for after in [0, 1, 2, 3, 5, 40] {
                    let text = format!("{}{part}{}", "a".repeat(before), "z".repeat(after));
                    let mut expected = String::new();
                    crate::json_string(&mut expected, &text);
                    let value = Str::from(text.as_str());
                    let mut out = JsonText::new();
                    out.string(&value);
                    assert_eq!(published(out).as_str(), expected);
                    let mut out = JsonText::new();
                    out.text(&text);
                    assert_eq!(published(out).as_str(), expected);
                }
            }
        }
        // A parsed body skips the scan, but keeps its non-ASCII metrics.
        for body in ["plain parsed body", "gemäßigt λ 東京 \u{1f600}"] {
            let token = format!("\"{body}\"");
            let value = Str::json_string(&token, &mut 0, usize::MAX).unwrap();
            assert!(value.plain_json_body());
            let mut out = JsonText::new();
            out.string(&value);
            assert_eq!(published(out).as_str(), token);
        }
    }

    #[test]
    fn keys_growth_and_shrinking_keep_exact_bytes() {
        for hint in [0, 1, 7, 64, 5000, usize::MAX] {
            let mut out = JsonText::new();
            let mut expected = String::from("{");
            out.expect(hint);
            out.ascii("{");
            for i in 0..200 {
                let key = ["id", "größe", "a-rather-long-member-name", ""][i % 4];
                out.plain_key(i == 0, key);
                out.integer(i % 2 == 1, i as u64);
                out.expect(i % 7);
                if i != 0 { expected.push(','); }
                expected += &format!("\"{key}\":{}{i}", if i % 2 == 1 { "-" } else { "" });
                assert_eq!(out.written(), expected);
            }
            let value = published(out);
            assert_eq!(value.as_str(), expected);
            assert!(value.capacity() <= size_of::<StrHeader>() + expected.len() + 40 + expected.len() / 8);
        }
        for short in ["", "0", "null", "\"é\"", "123456"] {
            let mut out = JsonText::new();
            out.copy(short.as_bytes());
            out.extra = excess(short);
            assert_eq!(published(out).as_str(), short);
        }
    }

    #[test]
    fn length_continues_past_the_limit_without_storage() {
        let mut out = JsonText::new();
        out.string(&Str::from("x".repeat(MAX_STRING_BYTES - 2)));
        assert_eq!(out.len(), MAX_STRING_BYTES);
        assert_eq!(out.written().len(), MAX_STRING_BYTES);
        let room = out.room;
        for (add, written) in [(1, 1), (6 * MAX_STRING_BYTES + 2, 1 + 6 * MAX_STRING_BYTES + 2)] {
            if add == 1 { out.ascii("]"); } else { out.string(&Str::from("\u{1}".repeat(MAX_STRING_BYTES))); }
            assert_eq!(out.len(), MAX_STRING_BYTES + written);
            assert_eq!(out.room, room);
        }
        out.integer(true, u64::MAX);
        out.plain_key(false, "key");
        assert_eq!(out.room, room);
        // An abandoned builder frees its block.
        drop(out);
        let mut exact = JsonText::new();
        exact.string(&Str::from("y".repeat(MAX_STRING_BYTES - 2)));
        assert_eq!(published(exact).byte_len(), MAX_STRING_BYTES);
    }
}
