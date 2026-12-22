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
// positions: a borrow can flag a neighbouring byte. XOR with 2 permutes
// the control bytes within 0..32 and maps a quote to 32. Subtracting
// 33 tests both at once. Only backslash needs a separate equality test.
// The masks differ at bit 6, so one maps each non-ASCII byte to at
// least 0xc0. Even subtracting 33 with a borrow keeps its high bit set.
#[inline(always)]
pub(super) fn string_flags(word: u32) -> u32 {
    (word ^ 0x0202_0202).wrapping_sub(0x2121_2121)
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
    let pos = ascii_end(bytes, pos);
    // Stop at a delimiter. Long or non-ASCII text needs the full scanner.
    if bytes.get(pos).is_some_and(|&b| advance::<false>(b)) { end::<false>(bytes, pos) } else { pos }
}

// The first byte after start that is not plain ASCII text, looking at no more
// than ASCII_WORDS aligned words. A plain or missing byte at the result means
// the payload continues past that window or the input ended.
//
// The lowest flagged lane is exact even though higher ones are not: only a
// flagged lane can borrow from the next one, so nothing below it did.
const ASCII_WORDS: usize = 8;

// The bytes ahead of the first aligned word. Ordinary string blocks have
// none, but a thread message packs its texts without padding.
#[cold]
#[inline(never)]
fn unaligned_ascii(prefix: &[u8], start: usize) -> usize {
    let plain = |&b: &u8| b < 0x80 && advance::<false>(b);
    prefix[start..].iter().position(|b| !plain(b)).map_or(prefix.len(), |n| start + n)
}

#[inline]
pub(crate) fn ascii_end(bytes: &[u8], start: usize) -> usize {
    // SAFETY: every bit pattern is a valid u32, and align_to returns only
    // complete aligned groups borrowed from this immutable slice.
    let (prefix, words, _) = unsafe { bytes.align_to::<u32>() };
    let mut pos = start;
    if start < prefix.len() {
        pos = unaligned_ascii(prefix, start);
        if pos < prefix.len() { return pos; }
    }
    // Load the group that holds the first byte. It may begin with earlier
    // bytes of this same slice. Replace them with spaces.
    let at = pos - prefix.len();
    let mut index = at / 4;
    let limit = words.len().min(index + ASCII_WORDS);
    let skipped = (1u32 << (at % 4 * 8)) - 1;
    let mut ignore = skipped & 0x2020_2020;
    let mut keep = !skipped;
    while index < limit {
        let flags = string_flags(words[index] & keep | ignore) & HI;
        let base = prefix.len() + 4 * index;
        if flags != 0 { return base + flags.trailing_zeros() as usize / 8; }
        index += 1;
        pos = base + 4;
        (keep, ignore) = (u32::MAX, 0);
    }
    if index < words.len() { return pos; }
    while bytes.get(pos).is_some_and(|&b| b < 0x80 && advance::<false>(b)) { pos += 1; }
    pos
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

// Parse a short fractional/exponent suffix once for either raw or typed
// JSON. On a miss the full scanner resumes from the first group boundary.
pub(crate) fn short_exponent(bytes: &[u8], mut pos: usize) -> Option<(i32, usize)> {
    let negative = bytes.get(pos) == Some(&b'-');
    if negative || bytes.get(pos) == Some(&b'+') { pos += 1; }
    let start = pos;
    let mut n = 0i32;
    while let Some(digit @ b'0'..=b'9') = bytes.get(pos) {
        if pos - start >= 3 { return None; }
        n = n * 10 + i32::from(*digit - b'0');
        pos += 1;
    }
    (pos != start).then_some((if negative { -n } else { n }, pos))
}

pub(crate) fn short_suffix(
    bytes: &[u8], start: usize, mut end: usize, mut magnitude: u32,
) -> Option<(u32, u32, usize)> {
    let mut places = 0u32;
    if bytes.get(end) == Some(&b'.') {
        end += 1;
        while let Some(&digit @ b'0'..=b'9') = bytes.get(end) {
            if end - start >= 10 { return None; }
            magnitude = magnitude * 10 + u32::from(digit - b'0');
            end += 1;
            places += 1;
        }
        if places == 0 { return None; }
    }
    if matches!(bytes.get(end), Some(b'e' | b'E')) {
        let (power, tail) = short_exponent(bytes, end + 1)?;
        let scale = places as i32 - power;
        if scale < 0 {
            magnitude = magnitude.checked_mul(*POW10.get((-scale) as usize)?)?;
            places = 0;
        } else if scale <= 9 {
            places = scale as u32;
        } else {
            return None;
        }
        end = tail;
    }
    Some((magnitude, places, end))
}

// Normalize a nonzero n / 10^places, 1 <= places <= 9. Return the 64
// leading bits, exponent biased by 127 and whether any trailing bit is set.
// No software floating-point conversions or division on Xtensa.
fn decimal_parts(n: u32, places: u32) -> (u64, u32, bool) {
    // Each scale d has bit length k. Compute floor(2^(63+k)/d) on the
    // build machine. Every factor fits in 64 bits since d is not dyadic.
    const FACTORS: [u64; 10] = {
        let mut table = [0; 10];
        let mut i = 1;
        while i < table.len() {
            let d = POW10[i];
            table[i] = ((1_u128 << (95 - d.leading_zeros())) / d as u128) as u64;
            i += 1;
        }
        table
    };
    debug_assert!(n != 0 && (1..=9).contains(&places));
    let d = POW10[places as usize];
    let factor = FACTORS[places as usize];
    let zeros = n.leading_zeros();
    let m = u64::from(n << zeros);
    // X = m*2^(31+k)/d. Two 32x32 products give a lower bound for
    // floor(X). Truncating the factor and its product loses < 2 units.
    let lo = m * u64::from(factor as u32);
    let q = m * (factor >> 32) + (lo >> 32);
    // The exact difference m*2^(31+k) - (q+1)*d lies in [-d,d).
    // The first term is divisible by 2^32, and d <= 10^9. Its low word
    // therefore determines the sign exactly and corrects any lost unit.
    let diff = 0u32.wrapping_sub((q as u32).wrapping_add(1).wrapping_mul(d)) as i32;
    let scaled = q + u64::from(diff >= 0);
    // 2^62 <= X < 2^64. A left shift may discard a fractional bit
    // below the rounding position. Account for it in the sticky bit.
    let top = (scaled >> 63) as u32;
    let normalized = if top == 0 { scaled << 1 } else { scaled };
    let exponent = 127 + 62 + top - 31 - (32 - d.leading_zeros()) - zeros;
    let sticky = diff != 0 && diff != -(d as i32);
    (normalized, exponent, sticky)
}

#[cfg(any(test, not(target_os = "espidf"), feature = "json-decode"))]
#[inline]
pub(crate) fn decimal_single(n: u32, places: u32) -> f32 {
    if places == 0 { return n as f32; }
    // Use hardware binary32 division whenever both operands are exact.
    if n <= 1 << 24 { return n as f32 / POW10[places as usize] as f32; }
    // A larger numerator must not round before division. Round directly
    // to nearest even from the normalized quotient and exact remainder.
    let (bits, exponent, sticky) = decimal_parts(n, places);
    let whole = (bits >> 40) as u32;
    let round = bits & (1 << 39) != 0;
    let extra = bits & ((1 << 39) - 1) != 0;
    let up = u32::from(round && (extra || sticky || whole & 1 != 0));
    f32::from_bits(((exponent - 1) << 23) + whole + up)
}

#[inline]
pub(crate) fn decimal_double(n: u32, places: u32, negative: bool) -> f64 {
    if places == 0 || n == 0 { return small_double(n, 0, negative); }
    #[cfg(any(test, target_arch = "xtensa"))]
    let bits = {
        // A midpoint would be dyadic. A dyadic n/d here has at most 32
        // significant bits and is exactly representable in binary64.
        let (mantissa, exponent, _) = decimal_parts(n, places);
        (u64::from(exponent + 1023 - 127 - 1) << 52)
            + (mantissa >> 11) + ((mantissa >> 10) & 1)
    };
    #[cfg(not(any(test, target_arch = "xtensa")))]
    let bits = (f64::from(n) / f64::from(POW10[places as usize])).to_bits();
    f64::from_bits(bits | (u64::from(negative) << 63))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimal_scales_preserve_exact_float_rounding() {
        let mut seed = 1u32;
        for places in 0..=9 {
            let d = f64::from(POW10[places as usize]);
            let check = |n: u32| {
                let expected = f64::from(n) / d;
                assert_eq!(decimal_single(n, places).to_bits(), (expected as f32).to_bits(), "{n}/{d}");
                assert_eq!(decimal_double(n, places, false).to_bits(), expected.to_bits(), "{n}/{d}");
                assert_eq!(decimal_double(n, places, true).to_bits(), (-expected).to_bits(), "-{n}/{d}");
            };
            check(0);
            check(u32::MAX);
            // Halfway cases and neighbors on both sides of even and odd mantissas.
            for factor in [1, 5, 25, 125] {
                for offset in [1, 3] {
                    let tie = factor * ((1 << 24) + offset);
                    for n in tie - 1..=tie + 1 {
                        let wire = format!("{n}e-{places}");
                        assert_eq!(decimal_single(n, places).to_bits(), wire.parse::<f32>().unwrap().to_bits(), "{wire}");
                    }
                }
            }
            for bit in 0..32 {
                for offset in -1..=1 { check((1u32 << bit).wrapping_add_signed(offset)); }
            }
            for n in 0..32768 {
                check(n);
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                check(seed);
            }
        }
    }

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
    fn ascii_scan_stops_exactly_at_every_lane_length_and_alignment() {
        // A run after the special byte exercises borrow chains into it from
        // below and out of it. The scan may stop early only at a plain byte
        // past its window, on an aligned group.
        for start in 0..8 {
            for len in 0..=40 {
                for next in [b'#', b']', b'a', b'"', 0, 0xc3] {
                    for special in [b'"', b'\\', 0, 9, 31, 0x80, 0xc3, 0xe4, 0xf0, 0xff] {
                        let mut input = vec![b'x'; start];
                        input[..start].fill(special);
                        input.extend((0..len).map(|i| if i % 2 == 0 { b'#' } else { b']' }));
                        input.push(special);
                        input.extend([next; 5]);
                        for tail in 0..=6 {
                            let bytes = &input[..start + len + tail];
                            let at = ascii_end(bytes, start);
                            let stop = start + len;
                            if at < stop {
                                assert!(at - start > 4 * (ASCII_WORDS - 1));
                                assert_eq!(bytes[at..].as_ptr().addr() % 4, 0);
                            } else {
                                assert_eq!(at, stop, "{start} {len} {special} {tail}");
                            }
                            let expected = bytes[start..].iter().position(|&b| !advance::<false>(b));
                            assert_eq!(string_end(bytes, start), expected.map_or(bytes.len(), |n| start + n));
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn ascii_scan_reads_words_when_the_text_itself_starts_unaligned() {
        // Backed by words so that every offset has a known alignment.
        let words = [u32::from_ne_bytes(*b"text"); 64];
        // SAFETY: a borrowed word array viewed as its own bytes.
        let (_, block, _) = unsafe { words.align_to::<u8>() };
        for origin in 0..8 {
            for start in 0..8 {
                let bytes = &block[origin..];
                let at = ascii_end(bytes, start);
                // A plain run ends at the window. A byte loop would not stop
                // before the end of the text.
                assert_eq!(bytes[at..].as_ptr().addr() % 4, 0, "{origin} {start}");
                assert!((4 * ASCII_WORDS - 3..=4 * ASCII_WORDS + 3).contains(&(at - start)), "{origin} {start} {at}");
                assert_eq!(string_end(bytes, start), bytes.len());
            }
        }
        // Every stop position and length, for each origin of the slice.
        for origin in 0..4 {
            for len in 0..=24 {
                for special in [b'"', b'\\', 0, 31, 0x80, 0xc3, 0xff] {
                    for tail in 0..=5 {
                        let mut input = vec![b'#'; origin + len + tail];
                        if tail > 0 { input[origin + len] = special; }
                        let bytes = &input[origin..];
                        for start in 0..=len {
                            assert_eq!(ascii_end(bytes, start), len, "{origin} {len} {special} {tail} {start}");
                        }
                    }
                }
            }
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
    fn json_string_flags_handle_borrow_chains_in_both_masks() {
        // A quote followed by '#' or a backslash followed by ']' carries
        // the borrow to the next byte. Check all four lanes together.
        for (first, next) in [(b'"', b'#'), (b'\\', b']')] {
            for head in [first, 0, b' ', b'a', 0x80, 0xfe] {
                for last in 0..=u8::MAX {
                    let bytes = [head, next, next, last];
                    let word = u32::from_le_bytes(bytes);
                    let plain = bytes.iter().all(|&b| advance::<false>(b));
                    assert_eq!(string_flags(word) & HI == 0, plain && bytes.is_ascii());
                    assert_eq!(group::<false>(word), plain);
                }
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
