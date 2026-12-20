// Shared JSON byte scanners. Project license not yet selected.
// A checked str guarantees UTF-8. A quote, backslash or control byte is
// necessarily a code-point boundary, even when an aligned group is not.
const HI: u32 = 0x8080_8080;

#[inline(always)]
fn whitespace(b: u8) -> bool {
    matches!(b, b' ' | b'\n' | b'\r' | b'\t')
}

#[inline(always)]
fn advance<const SPACE: bool>(b: u8) -> bool {
    if SPACE { whitespace(b) } else { !matches!(b, 0..=31 | b'"' | b'\\') }
}

// Test the high bits of the result as a group, never as individual
// positions: a borrow can flag a neighbouring byte. Non-ASCII bytes
// already stop an ASCII run. Quote and backslash differ at bit 6, so
// one XOR maps each high byte to >= 0xc0. Even subtracting 1 with
// an incoming borrow leaves that high bit set.
#[inline(always)]
pub(super) fn string_flags(word: u32) -> u32 {
    word.wrapping_sub(0x2020_2020)
        | (word ^ 0x2222_2222).wrapping_sub(0x0101_0101)
        | (word ^ 0x5c5c_5c5c).wrapping_sub(0x0101_0101)
}

#[inline(always)]
fn group<const SPACE: bool>(word: u32) -> bool {
    if SPACE {
        if word == 0x2020_2020 { return true; }
        // A high bit for each nonzero lane. Clear the high bits before
        // adding so a carry cannot make a neighbouring lane look valid.
        #[inline(always)]
        fn different(x: u32) -> u32 {
            (x & !HI).wrapping_add(!HI) | x
        }
        different(word ^ 0x2020_2020) & different(word ^ 0x0909_0909)
            & different(word ^ 0x0a0a_0a0a) & different(word ^ 0x0d0d_0d0d) & HI == 0
    } else {
        // A borrow into the next byte is harmless. A suspect word always
        // restarts at its first byte rather than trusting individual lanes.
        string_flags(word) & !word & HI == 0
    }
}

fn end<const SPACE: bool>(bytes: &[u8], mut pos: usize) -> usize {
    // Xtensa can read a naturally aligned group in one instruction.
    // SAFETY: align_to returns only complete aligned groups borrowed
    // from this immutable slice. Every bit pattern is valid for u32.
    let (prefix, words, _) = unsafe { bytes[pos..].align_to::<u32>() };
    for &b in prefix {
        if !advance::<SPACE>(b) { return pos; }
        pos += 1;
    }
    for &word in words {
        if !group::<SPACE>(word) { break; }
        pos += 4;
    }
    while bytes.get(pos).is_some_and(|&b| advance::<SPACE>(b)) {
        pos += 1;
    }
    pos
}

pub(crate) fn string_end(bytes: &[u8], pos: usize) -> usize {
    end::<false>(bytes, pos)
}

// Compact input has zero or one separator, so keep it outside the
// alignment and four-lane checks for indented and padded input.
#[inline]
pub(crate) fn space(bytes: &[u8], pos: usize) -> usize {
    if !bytes.get(pos).is_some_and(|&b| whitespace(b)) { return pos; }
    if !bytes.get(pos + 1).is_some_and(|&b| whitespace(b)) { return pos + 1; }
    end::<true>(bytes, pos + 2)
}

// A valid ASCII digit never borrows from or carries into the next
// byte, so the first invalid lane always raises a high bit. Check the
// complete word, never trust individual flags after the first miss.
#[inline(always)]
fn all_digits(word: u32) -> bool {
    (word.wrapping_sub(0x3030_3030) | word.wrapping_add(0x4646_4646)) & HI == 0
}

// Keep short numbers out of the block scanner. Only the remaining
// complete, aligned groups are read as native words on 32-bit targets.
pub(crate) fn digit_end(bytes: &[u8], mut pos: usize) -> usize {
    // SAFETY: all u32 bit patterns are valid. Only borrow aligned, whole
    // words from the immutable byte slice, exactly as in end().
    let (prefix, words, _) = unsafe { bytes[pos..].align_to::<u32>() };
    for b in prefix {
        if !b.is_ascii_digit() { return pos; }
        pos += 1;
    }
    for &word in words {
        if !all_digits(word) { break; }
        pos += 4;
    }
    while bytes.get(pos).is_some_and(u8::is_ascii_digit) { pos += 1; }
    pos
}

// Up to nine digits fit in an MCU word. Accumulating groups avoids a
// software 64-bit multiply for every digit of a long integer.
#[inline]
pub(crate) fn digit_group(bytes: &[u8], start: usize) -> (u32, usize) {
    let mut end = start;
    let mut n = 0u32;
    // Do not pay the grouping cost for one- and two-digit values.
    for _ in 0..2 {
        let Some(&digit @ b'0'..=b'9') = bytes.get(end) else { return (n, end) };
        n = n * 10 + u32::from(digit - b'0');
        end += 1;
    }
    if let Some(group) = bytes.get(end..end + 4) {
        let word = u32::from_le_bytes(group.try_into().unwrap());
        if all_digits(word) {
            // Reduce the two decimal pairs in parallel. Their products
            // fit in 16 bits, so there is no cross-lane carry.
            let digits = word ^ 0x3030_3030;
            let pairs = (digits & 0x00ff_00ff) * 10 + ((digits >> 8) & 0x00ff_00ff);
            n = n * 10_000 + (pairs & 0xffff) * 100 + (pairs >> 16);
            end += 4;
        }
    }
    while let Some(&digit @ b'0'..=b'9') = bytes.get(end) {
        if end - start == 9 { break; }
        n = n * 10 + u32::from(digit - b'0');
        end += 1;
    }
    (n, end)
}

pub(crate) const POW10: [u32; 10] = [
    1, 10, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000, 1000000000,
];

// n * 2^-places is exact for a word and up to nine fractional bits.
// Setting the sign here also preserves the spelling of negative zero.
#[inline]
pub(crate) fn small_double(n: u32, places: u32, negative: bool) -> f64 {
    let sign = u32::from(negative) << 31;
    let bits = if n == 0 {
        u64::from(sign) << 32
    } else {
        let shift = n.leading_zeros();
        let normalized = n << shift;
        let exponent = 1023 + 31 - shift - places;
        let high = sign | (exponent << 20) | ((normalized & 0x7fff_ffff) >> 11);
        (u64::from(high) << 32) | u64::from(normalized << 21)
    };
    f64::from_bits(bits)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digits_stop_at_every_invalid_byte_and_never_fold_more_than_nine() {
        for offset in 0..4 {
            let mut input = [b'7'; 24];
            for end in offset..=input.len() {
                for byte in 0..=u8::MAX {
                    if byte.is_ascii_digit() { continue; }
                    if end < input.len() { input[end] = byte; }
                    assert_eq!(digit_end(&input, offset), end);
                    let right = end.min(offset + 9);
                    let expected = input[offset..right].iter().fold(0u32, |n, d| n * 10 + u32::from(d - b'0'));
                    assert_eq!(digit_group(&input, offset), (expected, right));
                }
                if end < input.len() { input[end] = b'7'; }
            }
        }
        for n in 0..10_000 {
            let digits = format!("24{n:04}7890");
            assert_eq!(digit_group(digits.as_bytes(), 0), (240_000_789 + n * 1000, 9));
        }
    }

    #[test]
    fn json_string_flags_distinguish_ascii_runs_from_utf8_payloads() {
        // Exercise every adjacent byte pair, including cross-lane borrows.
        for lane in 0..3 {
            for pair in 0..=u16::MAX {
                let mut bytes = [b' '; 4];
                bytes[lane..lane + 2].copy_from_slice(&pair.to_ne_bytes());
                let word = u32::from_ne_bytes(bytes);
                let plain = bytes.iter().all(|&b| advance::<false>(b));
                assert_eq!(string_flags(word) & HI == 0, plain && bytes.is_ascii());
                assert_eq!(group::<false>(word), plain);
            }
        }
    }

    #[test]
    fn every_lane_and_tail_stops_at_the_first_nonmatching_byte() {
        for b in 0..=u8::MAX {
            for start in 0..4 {
                for at in start..start + 12 {
                    let mut input = [b' '; 20];
                    input[at] = b;
                    for len in at + 1..=at + 4 {
                        let bytes = &input[..len];
                        assert_eq!(space(bytes, start), if whitespace(b) { len } else { at });
                        assert_eq!(string_end(bytes, start), if advance::<false>(b) { len } else { at });
                    }
                }
            }
        }
        let mixed = b"\r\n\t \r\t\n   \r\n\n\t \x0b";
        assert_eq!(space(mixed, 0), mixed.len() - 1);
        let unicode = "gα𝄞🦀βλ中\\\"".as_bytes();
        assert_eq!(string_end(unicode, 0), unicode.len() - 2);
    }
}
