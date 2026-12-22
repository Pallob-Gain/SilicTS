// SilicTS binary32 sine and cosine in integer arithmetic. Project license not selected.
// The ESP32-S3 multiplies 32 by 32 bits in hardware but computes binary64 in
// software. Every result here has the exact bits of libm::sinf and cosf: a
// value too close to a rounding boundary is left to them, and a test
// compares all binary32 inputs.

/// Overlapping words of 2/pi, one byte apart, after four zero bytes.
const INV_PIO2: [u32; 25] = [
    0x00000000, 0x000000a2, 0x0000a2f9, 0x00a2f983, 0xa2f9836e, 0xf9836e4e, 0x836e4e44, 0x6e4e4415,
    0x4e441529, 0x441529fc, 0x1529fc27, 0x29fc2757, 0xfc2757d1, 0x2757d1f5, 0x57d1f534, 0xd1f534dd,
    0xf534ddc0, 0x34ddc0db, 0xddc0db62, 0xc0db6295, 0xdb629599, 0x6295993c, 0x95993c43, 0x993c4390,
    0x3c439041,
];
const PIO2_HIGH: u32 = 0xc90fdaa2;
const PIO2_LOW: u32 = 0x2168c234;

#[inline(always)]
fn wide(a: u32, b: u32) -> u64 {
    u64::from(a) * u64::from(b)
}
#[inline(always)]
fn high(a: u32, b: u32) -> u32 {
    (wide(a, b) >> 32) as u32
}

/// `sine` selects sin or cos of the finite `x`. None asks for libm.
#[inline(always)]
fn exact(x: f32, sine: bool) -> Option<f32> {
    let bits = x.to_bits() & 0x7fff_ffff;
    let mut negative = sine && x.is_sign_negative();
    let exponent = bits >> 23;
    let mantissa = bits & 0x007f_ffff | 0x0080_0000;
    // The angle is angle * 2^(scale - 64), below or at a quarter of pi.
    let (angle, scale, quadrant, below);
    if bits <= 0x3f49_0fda {
        if exponent < 115 { return Some(if sine { x } else { 1.0 }); }
        (angle, scale, quadrant, below) = (u64::from(mantissa) << 40, exponent as i32 - 126, 0, false);
    } else {
        if exponent == 255 { return None; }
        // Fractions of a quadrant with 62 bits, and two bits of quadrant.
        let words = &INV_PIO2[(exponent >> 3) as usize - 15..];
        let m = mantissa << (exponent & 7);
        let turn = (u64::from(m.wrapping_mul(words[0])) << 32)
            .wrapping_add(wide(m, words[4]))
            .wrapping_add(u64::from(high(m, words[8])));
        let nearest = turn.wrapping_add(1 << 61) >> 62;
        let rest = turn.wrapping_sub(nearest << 62) as i64;
        let fraction = rest.unsigned_abs().min((1 << 61) - 1);
        let zeros = fraction.leading_zeros();
        // No binary32 number is this close to a multiple of pi/2.
        if zeros > 40 { return None; }
        let part = fraction << zeros;
        let (hi, lo) = ((part >> 32) as u32, part as u32);
        angle = wide(hi, PIO2_HIGH) + u64::from(high(hi, PIO2_LOW)) + u64::from(high(lo, PIO2_HIGH));
        (scale, quadrant, below) = (3 - zeros as i32, nearest as u32 & 3, rest < 0);
    }
    let radians = angle >> -scale;
    let (hi, lo) = ((radians >> 32) as u32, radians as u32);
    let square = ((wide(hi, hi) + 2 * u64::from(high(hi, lo)) + (1 << 31)) >> 32) as u32;
    let use_sine = sine == (quadrant & 1 == 0);
    negative ^= if sine { quadrant & 2 != 0 } else { matches!(quadrant, 1 | 2) };
    let (value, scale) = if use_sine {
        negative ^= below;
        // sin(r) = r * (1 - z * (S1 - z * (S2 - z * (S3 - z * S4)))).
        let t = 0xd007_cf16 - high(square, 0x02d9_b0f2);
        let t = 0x8888_844b - (high(square, t) >> 6);
        let t = 0xaaaa_aaa6 - (high(square, t) >> 4);
        let factor = !(wide(square, t) >> 2);
        let (hi, lo) = ((angle >> 32) as u32, angle as u32);
        let (top, low) = ((factor >> 32) as u32, factor as u32);
        (wide(hi, top) + u64::from(high(hi, low)) + u64::from(high(lo, top)), scale)
    } else {
        // cos(r) = 1 - z * (C0 - z * (C1 - z * (C2 - z * C3))).
        let t = 0xb604_3f40 - high(square, 0x0332_685c);
        let t = 0xaaaa_9f08 - (high(square, t) >> 5);
        let t = 0xffff_ffe8_62f4_0800 - (wide(square, t) >> 3);
        (!((wide(square, (t >> 32) as u32) + u64::from(high(square, t as u32))) >> 1), 0)
    };
    let shift = value.leading_zeros();
    let top = ((value << shift) >> 32) as u32;
    // The error is below 2^-32 of the value. Next to the middle of two
    // binary32 numbers it could change the rounding.
    if matches!(top & 0xff, 0x7f | 0x80) { return None; }
    let rounded = (top >> 8) + (top >> 7 & 1);
    let bits = (((125 + scale - shift as i32) as u32) << 23) + rounded;
    Some(f32::from_bits(bits | u32::from(negative) << 31))
}

pub(super) fn sinf(x: f32) -> f32 {
    match exact(x, true) { Some(value) => value, None => slow(x, true) }
}
pub(super) fn cosf(x: f32) -> f32 {
    match exact(x, false) { Some(value) => value, None => slow(x, false) }
}
#[cold]
#[inline(never)]
fn slow(x: f32, sine: bool) -> f32 {
    if sine { libm::sinf(x) } else { libm::cosf(x) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compare(inputs: impl Iterator<Item = u32>) {
        for bits in inputs {
            let x = f32::from_bits(bits);
            for (sine, expected) in [(true, libm::sinf(x)), (false, libm::cosf(x))] {
                if let Some(value) = exact(x, sine) {
                    assert_eq!(value.to_bits(), expected.to_bits(), "{} {x:e}", if sine { "sin" } else { "cos" });
                }
            }
        }
    }

    #[test]
    fn a_sample_of_all_inputs_has_the_bits_of_libm() {
        compare((0..=u32::MAX).step_by(9973));
        // Both sides of every power of two and of the first quadrants.
        for exponent in 0..=255u32 {
            compare((-3..4).flat_map(|i: i32| [0u32, 1 << 31].map(|sign| (exponent << 23).wrapping_add_signed(i) ^ sign)));
        }
        for quarter in 1..64 {
            let near = (quarter as f32 * std::f32::consts::FRAC_PI_4).to_bits();
            compare(near - 40..near + 40);
        }
    }

    #[test]
    fn few_inputs_need_the_slow_path() {
        let slow = (0..=u32::MAX).step_by(99_991)
            .filter(|&bits| f32::from_bits(bits).is_finite() && exact(f32::from_bits(bits), true).is_none()).count();
        assert!(slow < 43_000 / 60, "{slow}");
    }

    /// Several minutes in a release build. Run it after any change here.
    #[test]
    #[ignore]
    fn every_input_has_the_bits_of_libm() {
        std::thread::scope(|scope| for part in 0..8u32 {
            scope.spawn(move || compare((part..=u32::MAX).step_by(8)));
        });
    }
}
