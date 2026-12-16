// SilicTS bounded exact BigInt values. Project license not yet selected.
// The quota limits resource consumption, not integer width/wrapping semantics.
use super::Result;
use num_bigint::{BigInt as Integer, Sign};
use num_traits::{FromPrimitive, ToPrimitive};
use std::{borrow::Cow, cmp::Ordering, rc::Rc};

pub(super) const MAX_BITS: u64 = 4096;
pub(super) const MAX_BYTES: usize = MAX_BITS as usize / 8;

// Compile-time check also runs in the selected MCU build. The wrapper must not
// raise the existing tagged-value payload size/alignment.
const _: () =
    assert!(std::mem::size_of::<BigInt>() <= std::mem::size_of::<super::primitives::Primitive>());

#[derive(Clone, Debug)]
pub(super) enum BigInt {
    Small(i64),
    // Canonical: every value representable by i64 uses Small.
    Large(Rc<Integer>),
    Fixed(FixedMagnitude),
}

// A thin pointer to an immutable slice descriptor keeps the existing Value
// width on both hosts and firmware. The bytes are the sign, two-byte length
// and little-endian magnitude already present in the verified fixed image.
#[derive(Clone, Copy, Debug)]
pub(super) struct FixedMagnitude(&'static &'static [u8]);

impl FixedMagnitude {
    fn negative(self) -> bool {
        self.0[0] != 0
    }
    fn bytes(self) -> &'static [u8] {
        &self.0[3..]
    }
    const fn bits(self) -> u64 {
        let wire = self.0;
        ((wire.len() - 3) * 8 - wire[wire.len() - 1].leading_zeros() as usize) as u64
    }
    fn digits(self) -> impl DoubleEndedIterator<Item = u32> {
        self.bytes().chunks(4).map(|chunk| {
            let mut word = [0; 4];
            word[..chunk.len()].copy_from_slice(chunk);
            u32::from_le_bytes(word)
        })
    }
    pub(super) const fn storage_bytes(self) -> usize {
        large_charge(self.bits())
    }
}

// Preserve the checked loader's logical quota even for flash-backed values.
// num-bigint 0.4.6 can retain 4*len+3 limbs after cancellation. Round to
// 64-bit limbs and add a limb before multiplying to cover division slack.
const fn large_charge(bits: u64) -> usize {
    std::mem::size_of::<Integer>()
        + 2 * std::mem::size_of::<usize>()
        + 4 * (((bits as usize + 63) / 64) * 8 + 8)
}

impl PartialEq for BigInt {
    fn eq(&self, other: &Self) -> bool {
        self.compare(other) == Ordering::Equal
    }
}
impl Eq for BigInt {}

impl BigInt {
    pub(super) fn from_i64(value: i64) -> Self {
        Self::Small(value)
    }
    pub(super) fn from_i128(value: i128) -> Self {
        if let Ok(value) = i64::try_from(value) {
            Self::Small(value)
        } else {
            Self::Large(Rc::new(Integer::from(value)))
        }
    }
    fn checked(value: Integer) -> Result<Self> {
        if value.bits() > MAX_BITS {
            return Err("BigInt magnitude exceeds 4096-bit resource limit".into());
        }
        Ok(if let Some(value) = value.to_i64() {
            Self::Small(value)
        } else {
            Self::Large(Rc::new(value))
        })
    }
    fn integer(&self) -> Cow<'_, Integer> {
        match self {
            Self::Small(v) => Cow::Owned(Integer::from(*v)),
            Self::Large(v) => Cow::Borrowed(v),
            Self::Fixed(v) => Cow::Owned(Integer::from_bytes_le(
                if v.negative() { Sign::Minus } else { Sign::Plus },
                v.bytes(),
            )),
        }
    }
    pub(super) fn from_bytes(sign: u8, bytes: &[u8]) -> Result<Self> {
        if sign > 1
            || bytes.len() > MAX_BYTES
            || bytes.last() == Some(&0)
            || (bytes.is_empty() && sign != 0)
        {
            return Err("invalid or noncanonical BigInt constant".into());
        }
        Self::checked(Integer::from_bytes_le(
            if sign == 1 { Sign::Minus } else { Sign::Plus },
            bytes,
        ))
    }
    // Evaluated when rustc builds the registration. Only magnitudes outside
    // i64 need a descriptor. Check the complete slice against its image slot.
    pub(super) const fn linked(
        wire: &'static [u8],
        wide: &'static [&'static [u8]],
        next: &mut usize,
    ) -> Self {
        let sign = wire[0];
        let len = wire.len() - 3;
        assert!(len == u16::from_le_bytes([wire[1], wire[2]]) as usize);
        assert!(sign <= 1 && len <= MAX_BYTES);
        assert!(if len == 0 { sign == 0 } else { wire[len + 2] != 0 });
        if len <= 8 {
            let mut magnitude = 0u64;
            let mut i = 0;
            while i < len {
                magnitude |= (wire[3 + i] as u64) << (8 * i);
                i += 1;
            }
            if magnitude <= i64::MAX as u64 + sign as u64 {
                let value = magnitude as i64;
                return Self::Small(if sign == 1 { value.wrapping_neg() } else { value });
            }
        }
        let entry = &wide[*next];
        assert!(entry.len() == wire.len());
        let mut i = 0;
        while i < wire.len() {
            assert!(entry[i] == wire[i]);
            i += 1;
        }
        *next += 1;
        Self::Fixed(FixedMagnitude(entry))
    }
    pub(super) fn owned_bytes(&self) -> (u8, Vec<u8>) {
        if let Self::Fixed(v) = self {
            return (v.negative() as u8, v.bytes().to_vec());
        }
        let (sign, bytes) = self.integer().to_bytes_le();
        if self.is_zero() {
            (0, Vec::new())
        } else {
            ((sign == Sign::Minus) as u8, bytes)
        }
    }
    pub(super) fn storage_bytes(&self) -> usize {
        match self {
            Self::Small(_) => 0,
            Self::Large(v) => large_charge(v.bits()),
            Self::Fixed(v) => v.storage_bytes(),
        }
    }
    pub(super) fn bits(&self) -> u64 {
        match self {
            Self::Small(v) => (64 - v.unsigned_abs().leading_zeros()) as u64,
            Self::Large(v) => v.bits(),
            Self::Fixed(v) => v.bits(),
        }
    }
    pub(super) fn is_zero(&self) -> bool {
        matches!(self, Self::Small(0))
    }
    fn negative(&self) -> bool {
        match self {
            Self::Small(v) => *v < 0,
            Self::Large(v) => v.sign() == Sign::Minus,
            Self::Fixed(v) => v.negative(),
        }
    }
    fn odd(&self) -> bool {
        match self {
            Self::Small(v) => v & 1 != 0,
            Self::Large(v) => v.bit(0),
            Self::Fixed(v) => v.bytes()[0] & 1 != 0,
        }
    }
    pub(super) fn parse(text: &str) -> Result<Self> {
        let text = text.trim_matches(whitespace);
        if text.is_empty() {
            return Ok(Self::Small(0));
        }
        let (negative, unsigned, signed) = match text.as_bytes()[0] {
            b'-' => (true, &text[1..], true),
            b'+' => (false, &text[1..], true),
            _ => (false, text, false),
        };
        let (radix, digits) = if unsigned.starts_with("0x") || unsigned.starts_with("0X") {
            (16, &unsigned[2..])
        } else if unsigned.starts_with("0o") || unsigned.starts_with("0O") {
            (8, &unsigned[2..])
        } else if unsigned.starts_with("0b") || unsigned.starts_with("0B") {
            (2, &unsigned[2..])
        } else {
            (10, unsigned)
        };
        if digits.is_empty()
            || (signed && radix != 10)
            || !digits
                .bytes()
                .all(|c| (c as char).to_digit(radix).is_some())
        {
            return Err("Cannot convert string to BigInt".into());
        }
        let digits = digits.trim_start_matches('0');
        if digits.is_empty() {
            return Ok(Self::Small(0));
        }
        let max_digits = match radix {
            2 => 4096,
            8 => 1366,
            16 => 1024,
            _ => 1234,
        };
        if digits.len() > max_digits {
            return Err("BigInt magnitude exceeds 4096-bit resource limit".into());
        }
        let mut value = Integer::parse_bytes(digits.as_bytes(), radix)
            .ok_or("Cannot convert string to BigInt")?;
        if negative {
            value = -value;
        }
        Self::checked(value)
    }
    pub(super) fn from_number(value: f64) -> Result<Self> {
        if !value.is_finite() || value.fract() != 0.0 {
            return Err("BigInt requires a finite integral number".into());
        }
        Self::checked(Integer::from_f64(value).ok_or("BigInt requires a finite integral number")?)
    }
    // Every target range fits in i128. For wrapping, only the low word is
    // needed, even when the original magnitude exceeds the machine width.
    #[cfg(not(target_os = "espidf"))]
    pub(super) fn machine_integer(&self, wrap: bool) -> i128 {
        if let Self::Small(n) = self { return i128::from(*n); }
        let n = self.integer();
        if wrap {
            let word = n.magnitude().iter_u64_digits().next().unwrap_or(0);
            return if self.negative() { -i128::from(word) } else { i128::from(word) };
        }
        n.to_i128().unwrap_or_else(|| if self.negative() { i128::MIN } else { i128::MAX })
    }

    #[cfg(not(target_os = "espidf"))]
    pub(super) fn machine_single(&self) -> f32 {
        if let Self::Small(n) = self { return *n as f32; }
        // Every magnitude past u128::MAX rounds to infinity in binary32.
        let x = self.integer().magnitude().to_u128().map_or(f32::INFINITY, |n| n as f32);
        if self.negative() { -x } else { x }
    }

    pub(super) fn to_number(&self) -> f64 {
        match self {
            Self::Small(v) => *v as f64,
            Self::Large(_) | Self::Fixed(_) => self.integer().to_f64().unwrap_or(if self.negative() {
                f64::NEG_INFINITY
            } else {
                f64::INFINITY
            }),
        }
    }
    pub(super) fn display(&self) -> String {
        self.to_radix(10).expect("decimal BigInt radix")
    }
    pub(super) fn to_radix(&self, radix: u32) -> Result<String> {
        if !(2..=36).contains(&radix) {
            return Err("BigInt radix must be in 2..36".into());
        }
        if radix == 10 {
            if let Self::Small(v) = self {
                return Ok(v.to_string());
            }
        }
        Ok(self.integer().to_str_radix(radix))
    }
    pub(super) fn hash_word(&self) -> u32 {
        let mix = |a: u32, digit| a.rotate_left(7) ^ digit;
        match self {
            Self::Small(v) => *v as u32,
            Self::Large(v) => v.iter_u32_digits().fold(0, mix),
            Self::Fixed(v) => v.digits().fold(0, mix),
        }
    }
    pub(super) fn compare(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Small(a), Self::Small(b)) => a.cmp(b),
            (Self::Large(a), Self::Large(b)) => a.cmp(b),
            (_, Self::Small(_)) => {
                if self.negative() {
                    Ordering::Less
                } else {
                    Ordering::Greater
                }
            }
            (Self::Small(_), _) => {
                if other.negative() {
                    Ordering::Greater
                } else {
                    Ordering::Less
                }
            }
            // Hashing and comparison can read little-endian digits directly,
            // including mixed flash/owned Map and Set probes.
            (Self::Large(_), Self::Fixed(_)) => other.compare(self).reverse(),
            (Self::Fixed(a), _) => {
                if a.negative() != other.negative() {
                    return if a.negative() { Ordering::Less } else { Ordering::Greater };
                }
                let order = a.bits().cmp(&other.bits()).then_with(|| match other {
                    Self::Large(b) => a.digits().rev().cmp(b.iter_u32_digits().rev()),
                    Self::Fixed(b) => a.bytes().iter().rev().cmp(b.bytes().iter().rev()),
                    Self::Small(_) => unreachable!(),
                });
                if a.negative() { order.reverse() } else { order }
            }
        }
    }
    pub(super) fn compare_number(&self, number: f64) -> Option<Ordering> {
        if number.is_nan() {
            return None;
        }
        if number == f64::INFINITY {
            return Some(Ordering::Less);
        }
        if number == f64::NEG_INFINITY {
            return Some(Ordering::Greater);
        }
        // Every finite binary64 integer needs at most 1024 bits.
        let integer = Self::from_number(number.trunc()).expect("finite truncated binary64");
        let cmp = self.compare(&integer);
        Some(if cmp == Ordering::Equal && number.fract() != 0.0 {
            if number > 0.0 {
                Ordering::Less
            } else {
                Ordering::Greater
            }
        } else {
            cmp
        })
    }
    pub(super) fn neg(&self) -> Result<Self> {
        if let Self::Small(v) = self {
            if let Some(v) = v.checked_neg() {
                return Ok(Self::Small(v));
            }
        }
        Self::checked(-self.integer().as_ref())
    }
    pub(super) fn add(&self, rhs: &Self) -> Result<Self> {
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            if let Some(v) = a.checked_add(*b) {
                return Ok(Self::Small(v));
            }
        }
        Self::checked(self.integer().as_ref() + rhs.integer().as_ref())
    }
    pub(super) fn sub(&self, rhs: &Self) -> Result<Self> {
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            if let Some(v) = a.checked_sub(*b) {
                return Ok(Self::Small(v));
            }
        }
        Self::checked(self.integer().as_ref() - rhs.integer().as_ref())
    }
    pub(super) fn mul(&self, rhs: &Self) -> Result<Self> {
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            if let Some(v) = a.checked_mul(*b) {
                return Ok(Self::Small(v));
            }
        }
        // Reject guaranteed overflow before allocating. The boundary product can
        // transiently use at most 4097 bits, not attacker-controlled storage.
        if !self.is_zero() && !rhs.is_zero() && self.bits() + rhs.bits() - 1 > MAX_BITS {
            return Err("BigInt magnitude exceeds 4096-bit resource limit".into());
        }
        Self::checked(self.integer().as_ref() * rhs.integer().as_ref())
    }
    pub(super) fn div(&self, rhs: &Self) -> Result<Self> {
        if rhs.is_zero() {
            return Err("BigInt division by zero".into());
        }
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            if let Some(v) = a.checked_div(*b) {
                return Ok(Self::Small(v));
            }
        }
        Self::checked(self.integer().as_ref() / rhs.integer().as_ref())
    }
    pub(super) fn rem(&self, rhs: &Self) -> Result<Self> {
        if rhs.is_zero() {
            return Err("BigInt division by zero".into());
        }
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            if let Some(v) = a.checked_rem(*b) {
                return Ok(Self::Small(v));
            }
        }
        Self::checked(self.integer().as_ref() % rhs.integer().as_ref())
    }
    pub(super) fn bitand(&self, rhs: &Self) -> Result<Self> {
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            return Ok(Self::Small(a & b));
        }
        Self::checked(self.integer().as_ref() & rhs.integer().as_ref())
    }
    pub(super) fn bitor(&self, rhs: &Self) -> Result<Self> {
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            return Ok(Self::Small(a | b));
        }
        Self::checked(self.integer().as_ref() | rhs.integer().as_ref())
    }
    pub(super) fn bitxor(&self, rhs: &Self) -> Result<Self> {
        if let (Self::Small(a), Self::Small(b)) = (self, rhs) {
            return Ok(Self::Small(a ^ b));
        }
        Self::checked(self.integer().as_ref() ^ rhs.integer().as_ref())
    }
    pub(super) fn not(&self) -> Result<Self> {
        if let Self::Small(v) = self {
            return Ok(Self::Small(!v));
        }
        Self::checked(!self.integer().as_ref())
    }
    pub(super) fn shift(&self, rhs: &Self, left: bool) -> Result<Self> {
        if self.is_zero() {
            return Ok(Self::Small(0));
        }
        let left = left != rhs.negative();
        let amount = match rhs {
            Self::Small(v) => v.unsigned_abs(),
            Self::Large(_) | Self::Fixed(_) => u64::MAX,
        };
        if !left && amount >= self.bits() {
            return Ok(Self::Small(if self.negative() { -1 } else { 0 }));
        }
        if left && amount > MAX_BITS - self.bits() {
            return Err("BigInt magnitude exceeds 4096-bit resource limit".into());
        }
        let amount = amount as usize; // Bounded by MAX_BITS above.
        if let Self::Small(v) = self {
            if !left {
                return Ok(Self::Small(v >> amount));
            }
            if amount < 64 {
                if let Some(value) = (*v as i128)
                    .checked_shl(amount as u32)
                    .and_then(|v| i64::try_from(v).ok())
                {
                    return Ok(Self::Small(value));
                }
            }
        }
        Self::checked(if left {
            self.integer().as_ref() << amount
        } else {
            self.integer().as_ref() >> amount
        })
    }
    pub(super) fn pow(&self, exponent: &Self) -> Result<Self> {
        if exponent.negative() {
            return Err("BigInt exponent must be nonnegative".into());
        }
        if exponent.is_zero() {
            return Ok(Self::Small(1));
        }
        if self.is_zero() {
            return Ok(Self::Small(0));
        }
        if let Self::Small(1 | -1) = self {
            return Ok(Self::Small(if self.negative() && exponent.odd() {
                -1
            } else {
                1
            }));
        }
        let mut exponent = match exponent {
            Self::Small(v) if *v <= MAX_BITS as i64 => *v as u64,
            _ => return Err("BigInt magnitude exceeds 4096-bit resource limit".into()),
        };
        if (self.bits() - 1) * exponent + 1 > MAX_BITS {
            return Err("BigInt magnitude exceeds 4096-bit resource limit".into());
        }
        let mut base = self.clone();
        let mut result = Self::Small(1);
        while exponent != 0 {
            if exponent & 1 != 0 {
                result = result.mul(&base)?;
            }
            exponent >>= 1;
            if exponent != 0 {
                base = base.mul(&base)?;
            }
        }
        Ok(result)
    }
    pub(super) fn as_width(&self, bits: u32, signed: bool) -> Result<Self> {
        if bits as u64 > MAX_BITS {
            return Err("BigInt width exceeds 4096-bit resource limit".into());
        }
        if bits == 0 {
            return Ok(Self::Small(0));
        }
        if let Self::Small(v) = self {
            if bits <= 63 {
                let mask = (1u64 << bits) - 1;
                let value = *v as u64 & mask;
                return Ok(Self::Small(if signed && value & (1 << (bits - 1)) != 0 {
                    (value | !mask) as i64
                } else {
                    value as i64
                }));
            }
            if signed && bits >= 64 {
                return Ok(self.clone());
            }
            if !signed && *v >= 0 {
                return Ok(self.clone());
            }
        }
        let modulus = Integer::from(1u8) << bits as usize;
        let mut result = self.integer().as_ref() % &modulus;
        if result.sign() == Sign::Minus {
            result += &modulus;
        }
        if signed && result.bit((bits - 1) as u64) {
            result -= modulus;
        }
        Self::checked(result)
    }
}

pub(super) fn from_value(value: &super::Value) -> Result<BigInt> {
    use super::Value;
    match value {
        Value::BigInt(value) => Ok(value.clone()),
        Value::Bool(value) => Ok(BigInt::from_i64(i64::from(*value))),
        Value::String(value) => BigInt::parse(value),
        Value::Number(value) => BigInt::from_number(*value),
        Value::Primitive(k, bits) if *k <= 8 => {
            let value = bits.unpack(*k);
            let width = super::primitives::width(value.kind).unwrap();
            let integer = if value.kind % 2 == 0 {
                ((value.bits << (64 - width)) as i64 >> (64 - width)) as i128
            } else {
                value.bits as i128
            };
            Ok(BigInt::from_i128(integer))
        }
        Value::Primitive(k, bits) => BigInt::from_number(bits.unpack(*k).float()),
        _ => Err("BigInt requires a string, boolean, integral numeric value, or BigInt".into()),
    }
}

pub(super) fn compare_values(
    left: &super::Value,
    right: &super::Value,
) -> Result<Option<Ordering>> {
    use super::Value;
    match (left, right) {
        (Value::BigInt(a), Value::BigInt(b)) => Ok(Some(a.compare(b))),
        (Value::BigInt(a), Value::Number(b)) => Ok(a.compare_number(*b)),
        (Value::BigInt(a), Value::Primitive(1..=8, _)) => {
            Ok(Some(a.compare(&from_value(right)?)))
        }
        (Value::BigInt(a), Value::Primitive(k, bits)) => Ok(a.compare_number(bits.unpack(*k).float())),
        (Value::BigInt(a), Value::String(b)) => match BigInt::parse(b) {
            Ok(b) => Ok(Some(a.compare(&b))),
            Err(message) if message == "Cannot convert string to BigInt" => Ok(None),
            Err(message) => Err(message),
        },
        (Value::BigInt(a), Value::Bool(b)) => Ok(Some(a.compare(&BigInt::from_i64(i64::from(*b))))),
        (Value::BigInt(a), Value::Null) => Ok(Some(a.compare(&BigInt::from_i64(0)))),
        (Value::BigInt(_), Value::Undefined) => Ok(None),
        (_, Value::BigInt(_)) => Ok(compare_values(right, left)?.map(Ordering::reverse)),
        _ => Err("BigInt comparison requires primitive operands".into()),
    }
}

pub(super) fn binary(op: usize, left: &super::Value, right: &super::Value) -> Result<super::Value> {
    use super::Value;
    let (Value::BigInt(left), Value::BigInt(right)) = (left, right) else {
        return Err("Cannot mix BigInt and other numeric types; use explicit conversions".into());
    };
    Ok(Value::BigInt(match op {
        4 => left.add(right)?,
        5 => left.sub(right)?,
        6 => left.mul(right)?,
        7 => left.div(right)?,
        8 => left.rem(right)?,
        37 => left.bitand(right)?,
        38 => left.bitor(right)?,
        39 => left.bitxor(right)?,
        41 => left.shift(right, true)?,
        42 => left.shift(right, false)?,
        43 => return Err("Unsigned right shift is not defined for BigInt".into()),
        44 => left.pow(right)?,
        _ => return Err("invalid BigInt arithmetic operation".into()),
    }))
}

pub(super) fn operation(op: usize, args: &[&super::Value]) -> Result<super::Value> {
    use super::Value;
    Ok(match op {
        134 => Value::BigInt(from_value(args[0])?),
        138 => {
            let Value::BigInt(value) = args[0] else {
                return Err("BigInt.valueOf requires a BigInt receiver".into());
            };
            Value::BigInt(value.clone())
        }
        135 | 136 => {
            let width = super::values::scalar_number(args[0])?;
            let width = if width.is_nan() { 0.0 } else { width.trunc() };
            if width < 0.0 || width > MAX_BITS as f64 {
                return Err("BigInt width exceeds 4096-bit resource limit".into());
            }
            // asIntN/asUintN use ToBigInt: unlike BigInt(), ordinary numbers are rejected.
            if matches!(args[1], Value::Number(_) | Value::Primitive(..)) {
                return Err(
                    "BigInt.asIntN/asUintN require a BigInt, boolean, or integer string".into(),
                );
            }
            Value::BigInt(from_value(args[1])?.as_width(width as u32, op == 135)?)
        }
        137 => {
            let Value::BigInt(value) = args[0] else {
                return Err("BigInt.toString requires a BigInt receiver".into());
            };
            let radix = if matches!(args[1], Value::Undefined) {
                10.0
            } else {
                super::values::scalar_number(args[1])?
            };
            if !radix.is_finite() || !(2.0..37.0).contains(&radix) {
                return Err("BigInt radix must be in 2..36".into());
            }
            Value::String(value.to_radix(radix.trunc() as u32)?.into())
        }
        _ => return Err("invalid BigInt value operation".into()),
    })
}

fn whitespace(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000D}' | '\u{0020}' | '\u{00A0}' | '\u{1680}' | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

#[cfg(test)]
mod tests {
    use super::*;
    fn b(s: &str) -> BigInt {
        BigInt::parse(s).unwrap()
    }
    #[test]
    fn exact_promotion_normalization_and_arithmetic() {
        assert!(matches!(
            b("9223372036854775807").add(&b("1")).unwrap(),
            BigInt::Large(_)
        ));
        assert!(matches!(
            b("9223372036854775808").sub(&b("1")).unwrap(),
            BigInt::Small(i64::MAX)
        ));
        assert_eq!(
            b("18446744073709551616")
                .mul(&b("18446744073709551616"))
                .unwrap()
                .display(),
            "340282366920938463463374607431768211456"
        );
        assert_eq!(b("-7").div(&b("3")).unwrap().display(), "-2");
        assert_eq!(b("-7").rem(&b("3")).unwrap().display(), "-1");
        assert_eq!(
            b("-9223372036854775808").neg().unwrap().display(),
            "9223372036854775808"
        );
        assert!(b("1").div(&b("0")).is_err());
    }
    #[test]
    fn string_grammar_and_number_conversion() {
        assert_eq!(b(" \u{feff}+123 ").display(), "123");
        assert_eq!(b("0x10000000000000000").display(), "18446744073709551616");
        assert_eq!(b("0o777").display(), "511");
        assert_eq!(b("0b101").display(), "5");
        assert_eq!(b("").display(), "0");
        for s in [
            "-0x1", "+0b1", "1n", "1.0", "1e2", "1_000", "\u{85}1", "Infinity", "0x", "-", "++1",
        ] {
            assert!(BigInt::parse(s).is_err(), "{s}");
        }
        assert_eq!(
            BigInt::from_number(9007199254740992.0).unwrap().display(),
            "9007199254740992"
        );
        assert!(BigInt::from_number(1.5).is_err());
        assert!(BigInt::from_number(f64::INFINITY).is_err());
        assert_eq!(
            b("9007199254740993").compare_number(9007199254740992.0),
            Some(Ordering::Greater)
        );
        assert_eq!(b("-1").compare_number(-1.25), Some(Ordering::Greater));
        assert_eq!(b("1").compare_number(1.25), Some(Ordering::Less));
        assert_eq!(b("0").compare_number(f64::NAN), None);
        assert_eq!(b("9007199254740993").to_number(), 9007199254740992.0);
    }
    #[test]
    fn signed_bits_shifts_and_widths() {
        assert_eq!(
            b("-1")
                .bitand(&b("18446744073709551616"))
                .unwrap()
                .display(),
            "18446744073709551616"
        );
        assert_eq!(
            b("18446744073709551616").not().unwrap().display(),
            "-18446744073709551617"
        );
        assert_eq!(b("-7").shift(&b("1"), false).unwrap().display(), "-4");
        assert_eq!(b("8").shift(&b("-2"), true).unwrap().display(), "2");
        assert_eq!(
            b("-7")
                .shift(&b("999999999999999999999999"), false)
                .unwrap()
                .display(),
            "-1"
        );
        assert_eq!(
            b("-1").as_width(64, false).unwrap().display(),
            "18446744073709551615"
        );
        assert_eq!(b("255").as_width(8, true).unwrap().display(), "-1");
        assert_eq!(b("-129").as_width(8, true).unwrap().display(), "127");
        assert_eq!(b("123").as_width(0, false).unwrap().display(), "0");
        assert_eq!(b("255").to_radix(16).unwrap(), "ff");
    }
    #[test]
    fn storage_accounts_for_limb_capacity_retained_after_cancellation() {
        let high = b("1").shift(&b("4095"), true).unwrap();
        let low = b("1").shift(&b("1100"), true).unwrap();
        let result = high.add(&low).unwrap().sub(&high).unwrap();
        assert_eq!(result, low);
        // The library can retain the original 512-byte magnitude allocation:
        // 18 live u64 limbs do not trigger capacity/4 shrink at capacity 64.
        let metadata = std::mem::size_of::<Integer>() + 2 * std::mem::size_of::<usize>();
        assert!(result.storage_bytes() >= metadata + 512);
        assert_eq!(BigInt::Small(1).storage_bytes(), 0);
    }

    #[test]
    fn resource_bounds_and_constant_canonicalization() {
        let maximum = b("1").shift(&b("4095"), true).unwrap();
        assert_eq!(maximum.bits(), 4096);
        assert!(maximum.mul(&b("2")).is_err());
        assert!(b("2").pow(&b("4096")).is_err());
        assert_eq!(b("2").pow(&b("4095")).unwrap(), maximum);
        assert_eq!(
            b("-1")
                .pow(&b("999999999999999999999999999999999"))
                .unwrap()
                .display(),
            "-1"
        );
        assert!(b("2").pow(&b("-1")).is_err());
        assert!(BigInt::parse(&"9".repeat(1234)).is_err());
        assert!(BigInt::parse(&"1".repeat(4097)).is_err());
        for (sign, bytes) in [
            (1, vec![]),
            (2, vec![1]),
            (0, vec![1, 0]),
            (0, vec![1; 513]),
        ] {
            assert!(BigInt::from_bytes(sign, &bytes).is_err());
        }
        let (sign, bytes) = maximum.neg().unwrap().owned_bytes();
        assert_eq!(
            BigInt::from_bytes(sign, &bytes).unwrap(),
            maximum.neg().unwrap()
        );
        assert_eq!(BigInt::from_bytes(0, &[]).unwrap(), b("0"));
        assert!(
            std::mem::size_of::<BigInt>()
                <= std::mem::size_of::<super::super::primitives::Primitive>()
        );
    }
}
