// SilicTS fixed-width primitive arithmetic. Project license not yet selected.
use super::{Result, Value};
use std::cmp::Ordering;

#[path = "numeric_math.rs"]
pub(super) mod machine;

// Slot payloads start at byte four. Always copy the inner word by value,
// never borrow it as a u64 with stronger alignment.
// Scalar blocks use this unit too. ESP-IDF's malloc promises four byte
// alignment. A u64 element selects posix_memalign for every new block and
// a copy for every growth, without any benefit to 32-bit loads.
#[repr(C, packed(4))]
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Bits(pub u64);

impl From<Bits> for u64 {
    #[inline]
    fn from(bits: Bits) -> u64 { bits.0 }
}

impl Bits {
    #[inline]
    pub(super) const fn unpack(self, kind: u8) -> Primitive {
        Primitive { kind, bits: self.0 }
    }
}

impl Value {
    #[inline]
    pub(super) const fn primitive(value: Primitive) -> Self {
        Self::Primitive(value.kind, Bits(value.bits))
    }
}

// SDK boundaries publish exact register bits directly. A signed source is
// masked to its own width before extension into the scalar slot.
macro_rules! integer_values {
    ($($ty:ty => $kind:literal),+) => {$(
        impl From<$ty> for Value {
            #[inline]
            fn from(n: $ty) -> Self {
                Self::primitive(Primitive::wrapped($kind, n as u64))
            }
        }
    )+};
}
integer_values!(u8 => 1, u16 => 3, u32 => 5, i32 => 6, u64 => 7, i64 => 8);

impl From<f32> for Value {
    #[inline]
    fn from(n: f32) -> Self {
        Self::Primitive(9, Bits(u64::from(n.to_bits())))
    }
}

// Standalone arithmetic and promise operands retain their existing layout.
#[cfg_attr(all(target_os = "espidf", not(feature = "bigint")), repr(C, packed(4)))]
#[derive(Clone, Copy, Debug)]
pub(super) struct Primitive {
    pub kind: u8,
    pub bits: u64,
}

#[cfg(all(target_os = "espidf", not(feature = "bigint")))]
const _: () = {
    assert!(std::mem::offset_of!(Primitive, bits) == 4);
    assert!(std::mem::size_of::<Value>() == 16);
    assert!(std::mem::size_of::<Option<Value>>() == 16);
};

pub(super) fn width(kind: u8) -> Option<u32> {
    match kind {
        1 | 2 => Some(8),
        3 | 4 => Some(16),
        5 | 6 | 9 => Some(32),
        7 | 8 | 10 => Some(64),
        _ => None,
    }
}
fn signed(kind: u8) -> bool {
    matches!(kind, 2 | 4 | 6 | 8)
}
fn mask(kind: u8) -> u64 {
    u64::MAX >> (64 - width(kind).unwrap())
}
impl Primitive {
    pub fn new(kind: u8, bits: u64) -> Result<Self> {
        let width = width(kind).ok_or("invalid primitive numeric kind")?;
        if width < 64 && bits >> width != 0 {
            return Err("noncanonical primitive numeric bits".into());
        }
        Ok(Self { kind, bits })
    }
    fn wrapped(kind: u8, bits: u64) -> Self {
        Self {
            kind,
            bits: bits & mask(kind),
        }
    }
    fn integer(self) -> i128 {
        match self.kind {
            2 | 4 | 6 | 8 => self.signed() as i128,
            _ => self.bits as i128,
        }
    }
    /// The value of a signed kind.
    fn signed(self) -> i64 {
        match self.kind {
            2 => self.bits as i8 as i64,
            4 => self.bits as i16 as i64,
            6 => self.bits as i32 as i64,
            _ => self.bits as i64,
        }
    }
    /// The value of an integer kind of at most 32 bits.
    #[inline]
    pub fn narrow(self) -> Option<i64> {
        match self.kind {
            1 | 3 | 5 => Some(self.bits as u32 as i64),
            2 | 4 | 6 => Some(self.signed()),
            _ => None,
        }
    }
    /// Nonnegative integer index. Callers handle floats, relative indices and
    /// legacy wide-integer conversion errors on their respective slow paths.
    #[inline]
    pub fn integer_index(self) -> Option<usize> {
        match self.kind {
            1 | 3 | 5 => Some(self.bits as u32 as usize),
            2 => usize::try_from(self.bits as i8).ok(),
            4 => usize::try_from(self.bits as i16).ok(),
            6 => usize::try_from(self.bits as i32).ok(),
            7 => usize::try_from(self.bits).ok(),
            8 => usize::try_from(self.bits as i64).ok(),
            _ => None,
        }
    }
    pub fn float(self) -> f64 {
        match self.kind {
            9 => f32::from_bits(self.bits as u32) as f64,
            10 => f64::from_bits(self.bits),
            1 | 3 | 5 => f64::from(self.bits as u32),
            7 => self.bits as f64,
            8 => self.bits as i64 as f64,
            _ => f64::from(self.signed() as i32),
        }
    }
    pub fn lossless_number(self) -> Result<f64> {
        let value = self.float();
        // A double holds every 32-bit integer, and a wider one whose
        // significant bits span at most 53 places.
        let magnitude = match self.kind {
            7 => self.bits,
            8 => (self.bits as i64).unsigned_abs(),
            _ => 0,
        };
        if magnitude != 0 && 64 - magnitude.leading_zeros() - magnitude.trailing_zeros() > 53 {
            return Err("primitive integer cannot cross a number boundary without precision loss; use an explicit Number conversion".into());
        }
        Ok(value)
    }
    pub fn truthy(self) -> bool {
        if self.kind <= 8 {
            self.bits != 0
        } else {
            let n = self.float();
            n != 0.0 && !n.is_nan()
        }
    }
    pub fn display(self) -> String {
        // Integer kinds are at most 64 bits wide. Format them as i64/u64 so
        // firmware links no 128-bit formatting or division.
        if self.kind <= 8 {
            let bits = self.bits;
            return if signed(self.kind) {
                let shift = 64 - width(self.kind).unwrap();
                ((bits << shift) as i64 >> shift).to_string()
            } else {
                bits.to_string()
            };
        }
        if self.kind == 9 {
            format_f32(f32::from_bits(self.bits as u32))
        } else {
            format_f64(f64::from_bits(self.bits))
        }
    }
    pub fn same_value(self, other: Self) -> bool {
        self.kind == other.kind
            && (self.bits == other.bits
                || (self.kind >= 9 && self.float().is_nan() && other.float().is_nan()))
    }
}

// A value can lie exactly between two shortest texts. ECMAScript then takes the
// even last digit, while Rust rounds up. Such a value has one decimal place more
// than both texts, and its places equal its fractional bits, because each factor
// of 1/2 adds a digit. Both texts read back as the value only if the distance to
// the next value is at least one unit of their last digit: 5^(places - 1) must
// be greater than 2^zeros. Below a power of two that distance is half as large.
// Returns 0 if no such texts exist. The rest needs at most 25 places, because
// 5^26 has more digits than any shortest text and the final 5.
#[inline(never)]
fn halfway_places(magnitude: u64, fraction: u32, bias: i32) -> usize {
    let zeros = (magnitude | 1 << fraction).trailing_zeros();
    let places = bias - (magnitude >> fraction) as i32 - zeros as i32;
    let gap = zeros + (zeros == fraction) as u32;
    // 1189 / 512 is log2(5), exact enough for these few places.
    if (2..=25).contains(&places) && ((places - 1) as u32 * 1189) >> 9 > gap {
        places as usize
    } else {
        0
    }
}

// The text is one of the two if it has all places but the last one. The parity
// of an ASCII digit is that of its value. An odd digit is at least 1, so the
// other text differs only there.
#[inline(never)]
fn round_to_even(text: &mut String, places: usize) {
    if places == 0 {
        return;
    }
    let bytes = text.as_bytes();
    let (end, exponent) = match bytes {
        [digits @ .., b'e', b'-', exponent] => (digits.len(), (exponent - b'0') as usize),
        _ => (bytes.len(), 0),
    };
    if bytes[end - 1] % 2 == 1 && (end + exponent).checked_sub(places).is_some_and(|point| bytes[point] == b'.') {
        // SAFETY: an ASCII digit replaces an ASCII digit.
        unsafe { text.as_bytes_mut()[end - 1] -= 1 };
    }
}

// Compare positive IEEE bit patterns so the MCU does not need software
// double comparisons. Keep both decimal cutoffs in the original precision.
macro_rules! float_format {
    ($name:ident, $write_json:ident, $scientific:ident, $integral:ident, $halfway:ident, $ty:ty, $bits:ty) => {
        pub(super) fn $name(value: $ty) -> String {
            let magnitude = value.abs().to_bits();
            let mut text;
            if ((1e-6 as $ty).to_bits()..(1e21 as $ty).to_bits()).contains(&magnitude) {
                text = value.to_string();
            } else if magnitude == 0 {
                return "0".into();
            } else if magnitude >= <$ty>::INFINITY.to_bits() {
                return if magnitude > <$ty>::INFINITY.to_bits() {
                    "NaN"
                } else if value.is_sign_negative() {
                    "-Infinity"
                } else {
                    "Infinity"
                }.into();
            } else {
                // Rust supplies the shortest significand and omits a positive
                // exponent sign. Allow room for the sign without a second allocation.
                text = String::with_capacity(24);
                $scientific(&mut text, value);
            }
            round_to_even(&mut text, $halfway(magnitude));
            text
        }

        #[inline]
        fn $halfway(magnitude: $bits) -> usize {
            let fraction = <$ty>::MANTISSA_DIGITS - 1;
            halfway_places(magnitude.into(), fraction, <$ty>::MAX_EXP - 1 + fraction as i32)
        }

        // JSON writes straight into its existing allocation. Formatting
        // stays in the source width, including for subnormal binary32.
        // Integers, with either zero, need no shortest-digit search.
        #[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
        pub(super) fn $write_json(out: &mut super::text::json_output::JsonText, value: $ty) {
            use std::fmt::Write;
            let magnitude = value.abs().to_bits();
            if let Some((negative, n)) = $integral(value) {
                out.integer(negative, n);
            } else if ((1e-6 as $ty).to_bits()..(1e21 as $ty).to_bits()).contains(&magnitude)
                && $halfway(magnitude) == 0
            {
                write!(out, "{value}").unwrap();
            } else if magnitude >= <$ty>::INFINITY.to_bits() {
                out.ascii("null");
            } else {
                out.ascii(&$name(value));
            }
        }

        fn $scientific(out: &mut String, value: $ty) {
            use std::fmt::Write;
            let start = out.len();
            write!(out, "{value:e}").unwrap();
            if value.abs().to_bits() >= (1e21 as $ty).to_bits() {
                let position = start + out[start..].find('e').unwrap() + 1;
                out.insert(position, '+');
            }
        }
    };
}
// The shortest text of an integer is its complete decimal only while every
// integer of that size is representable, below 2^24 and 2^53.
#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
fn integral_f32(value: f32) -> Option<(bool, u64)> {
    if value.abs() >= 16_777_216.0 { return None; }
    let n = value as i32;
    (n as f32 == value).then_some((n < 0, u64::from(n.unsigned_abs())))
}
#[cfg(any(not(target_os = "espidf"), feature = "json-stringify"))]
fn integral_f64(value: f64) -> Option<(bool, u64)> {
    super::kernel::strings::integral(value.to_bits())
}
float_format!(format_f32, json_f32, scientific_f32, integral_f32, halfway_f32, f32, u32);
float_format!(format_f64, json_f64, scientific_f64, integral_f64, halfway_f64, f64, u64);

fn numeric(value: &Value) -> Option<Numeric> {
    match value {
        Value::Primitive(k, b) if *k <= 8 => Some(Numeric::Integer(b.unpack(*k).integer())),
        Value::Primitive(k, b) => Some(Numeric::Float(b.unpack(*k).float())),
        Value::Number(v) => Some(Numeric::Float(*v)),
        _ => None,
    }
}
/// The value without its fraction, and whether it had none. Software routines
/// for 128-bit conversion and for the fraction cost the MCU hundreds of
/// instructions, so this works on the bits. A magnitude from 2^64 on, beyond
/// every machine kind, becomes the largest one. NaN becomes zero.
pub(super) fn whole(x: f64) -> (i128, bool) {
    let bits = x.to_bits();
    let exponent = (bits >> 52) as u32 & 0x7ff;
    let fraction = bits & ((1 << 52) - 1);
    if exponent < 1023 {
        return (0, bits << 1 == 0);
    }
    if exponent == 0x7ff && fraction != 0 {
        return (0, false);
    }
    let significand = fraction | 1 << 52;
    let (magnitude, exact) = match exponent - 1023 {
        shift @ 0..=52 => {
            let magnitude = significand >> (52 - shift);
            (magnitude as i128, magnitude << (52 - shift) == significand)
        }
        shift @ 53..=63 => ((significand << (shift - 52)) as i128, true),
        _ => (i128::MAX, exponent != 0x7ff),
    };
    (if bits >> 63 != 0 { -magnitude } else { magnitude }, exact)
}
enum Numeric {
    Integer(i128),
    Float(f64),
}
fn float_integer(float: f64, integer: i128) -> Option<Ordering> {
    if float.is_nan() {
        return None;
    }
    // Primitive integer magnitudes are at most 2^64. Saturating this conversion
    // to i128 therefore preserves ordering even for enormous ordinary numbers.
    match whole(float).0.cmp(&integer) {
        Ordering::Equal => float.fract().partial_cmp(&0.0),
        order => Some(order),
    }
}
pub(super) fn compare(left: &Value, right: &Value) -> Option<Ordering> {
    match (numeric(left)?, numeric(right)?) {
        (Numeric::Integer(a), Numeric::Integer(b)) => Some(a.cmp(&b)),
        (Numeric::Float(a), Numeric::Float(b)) => a.partial_cmp(&b),
        (Numeric::Float(a), Numeric::Integer(b)) => float_integer(a, b),
        (Numeric::Integer(a), Numeric::Float(b)) => float_integer(b, a).map(Ordering::reverse),
    }
}
pub(super) fn is_numeric(value: &Value) -> bool {
    numeric(value).is_some()
}
pub(super) fn is_nan(value: &Value) -> bool {
    matches!(numeric(value), Some(Numeric::Float(n)) if n.is_nan())
}

fn bounds(kind: u8) -> (i128, i128) {
    match kind {
        1 => (0, u8::MAX as i128),
        2 => (i8::MIN as i128, i8::MAX as i128),
        3 => (0, u16::MAX as i128),
        4 => (i16::MIN as i128, i16::MAX as i128),
        5 => (0, u32::MAX as i128),
        6 => (i32::MIN as i128, i32::MAX as i128),
        7 => (0, u64::MAX as i128),
        8 => (i64::MIN as i128, i64::MAX as i128),
        _ => unreachable!("a machine integer kind"),
    }
}
// An unrepresentable search needle is a normal miss. Check it without
// constructing a conversion error or allocating a diagnostic string.
pub(super) fn search_integer_bits(kind: u8, needle: &Value) -> Option<u64> {
    if !(1..=8).contains(&kind) {
        return None;
    }
    if let Value::Primitive(k, bits) = needle {
        if *k == kind {
            return Some(bits.0);
        }
    }
    let n = match numeric(needle)? {
        Numeric::Integer(n) => n,
        Numeric::Float(x) => {
            let (n, exact) = whole(x);
            if !exact { return None; }
            n
        }
    };
    let (min, max) = bounds(kind);
    (min..=max).contains(&n).then(|| Primitive::wrapped(kind, n as u64).bits)
}

fn string_integer(text: &str) -> Result<i128> {
    parse_integer(text, None).ok_or_else(|| "invalid primitive integer string".into())
}

fn parse_integer(text: &str, radix: Option<u32>) -> Option<i128> {
    let text = text.trim();
    let (negative, text) = if let Some(t) = text.strip_prefix('-') {
        (true, t)
    } else {
        (false, text.strip_prefix('+').unwrap_or(text))
    };
    let (radix, text) = if let Some(radix) = radix {
        if !(2..=36).contains(&radix) { return None; }
        (radix, text)
    } else if let Some(t) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X"))
    {
        (16, t)
    } else if let Some(t) = text.strip_prefix("0b").or_else(|| text.strip_prefix("0B")) {
        (2, t)
    } else if let Some(t) = text.strip_prefix("0o").or_else(|| text.strip_prefix("0O")) {
        (8, t)
    } else {
        (10, text)
    };
    // from_str_radix accepts its own sign; only the single leading sign above
    // belongs to the public grammar. Reject nested signs before parsing.
    if text.starts_with(['+', '-']) { return None; }
    let magnitude = i128::from(u64::from_str_radix(text, radix).ok()?);
    Some(if negative { -magnitude } else { magnitude })
}

// The selector supplies the destination kind. Invalid text is an optional
// miss; malformed argument tags in bytecode remain runtime errors.
#[cfg(any(not(target_os = "espidf"), feature = "numeric-parse"))]
pub(super) fn parse_value(kind: u8, args: &[&Value]) -> Result<Value> {
    let [Value::String(text), rest @ ..] = args else {
        return Err("numeric parse requires text".into());
    };
    let value = match (kind, rest) {
        (9, []) => text.trim().parse::<f32>().ok().map(Value::from),
        (10, []) => text.trim().parse::<f64>().ok().map(Value::Number),
        (1..=8, _) => {
            let radix = match rest {
                [] | [Value::Undefined] => None,
                [Value::Primitive(6, bits)] => Some(bits.0 as u32),
                _ => return Err("integer parse requires an optional int radix".into()),
            };
            let (min, max) = bounds(kind);
            parse_integer(text, radix).filter(|n| (min..=max).contains(n))
                .map(|n| Value::primitive(Primitive::wrapped(kind, n as u64)))
        }
        _ => return Err("invalid numeric parse selector or argument count".into()),
    };
    Ok(value.unwrap_or(Value::Undefined))
}
pub(super) fn convert(kind: u8, value: &Value) -> Result<Primitive> {
    width(kind).ok_or("invalid primitive numeric kind")?;
    if let Value::Primitive(k, bits) = value {
        if *k == kind {
            return Ok(bits.unpack(kind));
        }
    }
    if kind == 9 {
        // Convert directly to binary32. Going through a double can round a
        // wide integer or decimal to a midpoint and then to the wrong side.
        let single = match value {
            Value::String(s) => s.trim().parse::<f32>()
                .map_err(|_| "invalid primitive floating string")?,
            Value::Number(n) => *n as f32,
            Value::Primitive(k, b) => {
                let source = b.unpack(*k);
                match k {
                    7 => source.bits as f32,
                    8 => source.bits as i64 as f32,
                    1 | 3 | 5 => source.bits as u32 as f32,
                    2 | 4 | 6 => source.integer() as i32 as f32,
                    _ => source.float() as f32,
                }
            }
            _ => return Err("primitive conversion requires a number, primitive or numeric string".into()),
        };
        return Ok(Primitive { kind, bits: single.to_bits() as u64 });
    }
    if kind == 10 {
        let number = match value {
            Value::String(s) => s
                .trim()
                .parse::<f64>()
                .map_err(|_| "invalid primitive floating string")?,
            Value::Number(n) => *n,
            Value::Primitive(k, b) => b.unpack(*k).float(),
            _ => {
                return Err(
                    "primitive conversion requires a number, primitive or numeric string".into(),
                )
            }
        };
        return Ok(Primitive {
            kind,
            bits: number.to_bits(),
        });
    }
    let (min, max) = bounds(kind);
    let integer = match value {
        Value::String(s) => string_integer(s)?,
        Value::Primitive(k, b) if *k <= 8 => b.unpack(*k).integer(),
        Value::Number(n) => checked_float_integer(*n, min, max)?,
        Value::Primitive(k, b) => checked_float_integer(b.unpack(*k).float(), min, max)?,
        _ => {
            return Err(
                "primitive conversion requires a number, primitive or numeric string".into(),
            )
        }
    };
    if integer < min || integer > max {
        return Err("primitive integer conversion is out of range".into());
    }
    Ok(Primitive::wrapped(kind, integer as u64))
}
fn checked_float_integer(number: f64, min: i128, max: i128) -> Result<i128> {
    let (integer, exact) = whole(number);
    if !exact {
        return Err("primitive integer conversion requires a finite integral value".into());
    }
    if integer < min || integer > max {
        return Err("primitive integer conversion is out of range".into());
    }
    Ok(integer)
}
pub(super) fn unary(op: usize) -> bool {
    matches!(op, 0 | 6 | 15)
}
pub fn valid_operation(kind: u8, op: usize) -> bool {
    width(kind).is_some() && op <= 15 && (kind <= 8 || !matches!(op, 7..=11 | 15))
}
pub(super) fn operation(kind: u8, op: usize, left: &Value, right: Option<&Value>) -> Result<Value> {
    if !valid_operation(kind, op) {
        return Err("invalid primitive operation".into());
    }
    if op == 0 {
        return convert(kind, left).map(Value::primitive);
    }
    let Value::Primitive(lk, lhs) = left else {
        return Err("primitive operation requires a typed operand".into());
    };
    if *lk != kind {
        return Err("primitive numeric kind mismatch".into());
    }
    let left = lhs.unpack(kind);
    let right = if unary(op) {
        left
    } else {
        let Some(Value::Primitive(rk, rhs)) = right else {
            return Err("primitive operation requires a typed operand".into());
        };
        if *rk != kind {
            return Err("primitive numeric kind mismatch".into());
        }
        rhs.unpack(kind)
    };
    if matches!(op, 12..=14) {
        let order = match kind {
            2 | 4 | 6 | 8 => Some(left.signed().cmp(&right.signed())),
            1 | 3 | 5 | 7 => Some({ left.bits }.cmp(&{ right.bits })),
            _ => left.float().partial_cmp(&right.float()),
        };
        return Ok(Value::Bool(match op {
            12 => order == Some(Ordering::Equal),
            13 => order == Some(Ordering::Less),
            _ => matches!(order, Some(Ordering::Less | Ordering::Equal)),
        }));
    }
    if kind >= 9 {
        let a = left.float();
        let b = right.float();
        // Separate f32 expressions ensure every operation rounds at its declared
        // precision; no fused operation or fast-math semantics are introduced.
        let bits = if kind == 9 {
            let a = a as f32;
            let b = b as f32;
            let r = match op {
                1 => a + b,
                2 => a - b,
                3 => a * b,
                4 => a / b,
                5 => a % b,
                6 => -a,
                _ => unreachable!(),
            };
            r.to_bits() as u64
        } else {
            let r = match op {
                1 => a + b,
                2 => a - b,
                3 => a * b,
                4 => a / b,
                5 => a % b,
                6 => -a,
                _ => unreachable!(),
            };
            r.to_bits()
        };
        return Ok(Value::Primitive(kind, Bits(bits)));
    }
    let a = left.bits;
    let b = right.bits;
    let shift = (b & (width(kind).unwrap() as u64 - 1)) as u32;
    let bits = match op {
        1 => a.wrapping_add(b),
        2 => a.wrapping_sub(b),
        3 => a.wrapping_mul(b),
        6 => a.wrapping_neg(),
        7 => a & b,
        8 => a | b,
        9 => a ^ b,
        10 => a.wrapping_shl(shift),
        11 => {
            if signed(kind) {
                (left.signed() >> shift) as u64
            } else {
                a >> shift
            }
        }
        15 => !a,
        4 | 5 => {
            if b == 0 {
                return Err("primitive integer division by zero".into());
            }
            // The wrapping forms define signed MIN / -1. Kinds of at most 32
            // bits divide in one hardware instruction.
            match (kind, op) {
                (7, 4) => a / b,
                (7, _) => a % b,
                (8, 4) => left.signed().wrapping_div(right.signed()) as u64,
                (8, _) => left.signed().wrapping_rem(right.signed()) as u64,
                (2 | 4 | 6, 4) => (left.signed() as i32).wrapping_div(right.signed() as i32) as u64,
                (2 | 4 | 6, _) => (left.signed() as i32).wrapping_rem(right.signed() as i32) as u64,
                (_, 4) => u64::from(a as u32 / b as u32),
                _ => u64::from(a as u32 % b as u32),
            }
        }
        _ => unreachable!(),
    };
    Ok(Value::primitive(Primitive::wrapped(kind, bits)))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn n(kind: u8, text: &str) -> Value {
        Value::primitive(convert(kind, &Value::String(text.into())).unwrap())
    }
    fn op(kind: u8, op: usize, a: &Value, b: &Value) -> Value {
        operation(kind, op, a, Some(b)).unwrap()
    }
    #[test]
    fn machine_text_uses_each_precision_and_signed_exponents() {
        for (value, text) in [
            (0.1, "0.1"), (1e-6, "0.000001"), (1e-7, "1e-7"),
            (-1e21, "-1e+21"), (1e20, "100000000000000000000"),
            (-0.0, "0"), (f64::NEG_INFINITY, "-Infinity"), (f64::NAN, "NaN"),
        ] {
            assert_eq!(Value::Number(value).display(), text);
            assert_eq!(format_f32(value as f32), text);
        }
        assert_eq!(format_f32(f32::from_bits(1)), "1e-45");
        assert_eq!(format_f64(f64::from_bits(1)), "5e-324");
        assert_eq!(format_f32(f32::MAX), "3.4028235e+38");
        assert_eq!(format_f64(f64::MAX), "1.7976931348623157e+308");
    }
    #[test]
    fn a_value_between_two_shortest_texts_takes_the_even_digit() {
        fn json(write: impl Fn(&mut crate::text::json_output::JsonText)) -> String {
            let mut out = crate::text::json_output::JsonText::new();
            write(&mut out);
            out.written().to_string()
        }
        for (value, text) in [
            (2.43650054931640625, "2.4365005493164062"),
            (-2.49997711181640625, "-2.4999771118164062"),
            (2f64.powi(-25), "2.9802322387695312e-8"),
            (3.0 * 2f64.powi(-24), "1.7881393432617188e-7"),
            // The lower text would read back as the value below this power of two.
            (2f64.powi(-24), "5.960464477539063e-8"),
        ] {
            assert_eq!(format_f64(value), text);
            assert_eq!(json(|out| json_f64(out, value)), text);
        }
        for (value, text) in [
            (2f32.powi(-12), "0.00024414062"),
            (3.0 * 2f32.powi(-12), "0.0007324219"),
            (-1048576.25, "-1048576.2"),
            (1048576.75, "1048576.8"),
            (512.00048828125, "512.0005"),
        ] {
            assert_eq!(format_f32(value), text);
            assert_eq!(json(|out| json_f32(out, value)), text);
        }
        // An exact decimal has one digit for each fractional bit. A shortest
        // text with one digit less is therefore one of two equally close texts.
        let mut halfway = 0;
        for places in 2..=25u32 {
            for odd in (0..4000u64).map(|i| (i.wrapping_mul(0x9e37_79b9_7f4a_7c15) >> (12 + i % 52)) | 1) {
                let value = odd as f64 / f64::from(1 << places);
                let text = format_f64(value);
                assert_eq!(text.parse::<f64>().unwrap(), value);
                let (digits, exponent) = text.split_once("e-").unwrap_or((&text, "0"));
                let digits = digits.split_once('.').map_or("", |parts| parts.1);
                if digits.len() as u32 + exponent.parse::<u32>().unwrap() + 1 == places && value != 2f64.powi(-24) {
                    halfway += 1;
                    assert_eq!(digits.as_bytes()[digits.len() - 1] % 2, 0, "{text}");
                }
            }
        }
        assert!(halfway > 1000, "{halfway}");
    }
    #[test]
    fn exact_wide_values_and_checked_conversions() {
        let max = n(7, "18446744073709551615");
        assert_eq!(max.display(), "18446744073709551615");
        assert!(max.number().is_err());
        assert_eq!(
            n(8, "-9223372036854775808").display(),
            "-9223372036854775808"
        );
        assert!(convert(1, &Value::Number(1.5)).is_err());
        assert!(convert(1, &Value::Number(256.)).is_err());
        assert!(convert(7, &Value::Number(18446744073709551616.)).is_err());
        assert!(convert(8, &Value::Number(9223372036854775808.)).is_err());
        assert!(convert(7, &Value::Number(f64::NAN)).is_err());
        for text in [
            "--1",
            "-+1",
            "+-1",
            "0x-1",
            "--170141183460469231731687303715884105728",
        ] {
            assert!(convert(7, &Value::String(text.into())).is_err());
        }
        assert_eq!(
            compare(&max, &Value::Number(18446744073709551616.)),
            Some(Ordering::Less)
        );
    }
    #[test]
    fn conversions_agree_with_wide_arithmetic() {
        let mut numbers = vec![0.0, 0.5, f64::MIN_POSITIVE, f64::from_bits(1), f64::MAX, f64::INFINITY, f64::NAN];
        for power in 0..=70 {
            let n = 2f64.powi(power);
            numbers.extend([n, n + 1.0, n - 1.0, n + 0.5, n - 0.5, f64::from_bits(n.to_bits() - 1), f64::from_bits(n.to_bits() + 1)]);
        }
        for n in numbers.iter().flat_map(|&n| [n, -n]) {
            let (integer, exact) = whole(n);
            assert_eq!(exact, n.is_finite() && n.fract() == 0.0, "{n}");
            if n.abs() < 2f64.powi(64) || n.is_nan() {
                assert_eq!(integer, n as i128, "{n}");
            } else {
                assert_eq!(integer, if n < 0.0 { -i128::MAX } else { i128::MAX }, "{n}");
            }
        }
        for kind in 1..=8 {
            let bits = width(kind).unwrap();
            let (min, max) = bounds(kind);
            assert_eq!(max - min, (1i128 << bits) - 1);
            assert_eq!(min, if signed(kind) { -(1i128 << (bits - 1)) } else { 0 });
            let mut values = vec![min, max, min + 1, max - 1];
            for power in 0..bits {
                values.extend([1i128 << power, (1 << power) + 1, (1 << power) - 1, -(1 << power), 1 - (1 << power)]);
            }
            values.retain(|n| (min..=max).contains(n));
            let exact = |n: i128| Primitive::wrapped(kind, n as u64);
            for &n in &values {
                let p = exact(n);
                assert_eq!(p.integer(), n);
                assert_eq!(p.narrow(), (bits <= 32).then_some(n as i64));
                assert_eq!(p.float(), n as f64);
                assert_eq!(p.lossless_number().ok(), (n as f64 as i128 == n).then_some(n as f64), "{n}");
                for &m in &values {
                    let run = |op| operation(kind, op, &Value::primitive(p), Some(&Value::primitive(exact(m))));
                    assert_eq!(run(12).unwrap(), Value::Bool(n == m));
                    assert_eq!(run(13).unwrap(), Value::Bool(n < m));
                    assert_eq!(run(14).unwrap(), Value::Bool(n <= m));
                    if m == 0 { continue; }
                    assert_eq!(run(4).unwrap(), Value::primitive(exact(n / m)), "{n} / {m}");
                    assert_eq!(run(5).unwrap(), Value::primitive(exact(n % m)), "{n} % {m}");
                }
            }
        }
    }
    #[test]
    fn widths_wrap_and_signed_division_is_defined() {
        assert_eq!(op(1, 1, &n(1, "255"), &n(1, "1")).display(), "0");
        assert_eq!(op(2, 1, &n(2, "127"), &n(2, "1")).display(), "-128");
        assert_eq!(
            op(7, 1, &n(7, "18446744073709551615"), &n(7, "1")).display(),
            "0"
        );
        assert_eq!(
            op(8, 4, &n(8, "-9223372036854775808"), &n(8, "-1")).display(),
            "-9223372036854775808"
        );
        assert_eq!(
            op(8, 5, &n(8, "-9223372036854775808"), &n(8, "-1")).display(),
            "0"
        );
        assert_eq!(op(6, 4, &n(6, "-7"), &n(6, "2")).display(), "-3");
        assert!(operation(6, 4, &n(6, "1"), Some(&n(6, "0"))).is_err());
        assert_eq!(op(1, 10, &n(1, "1"), &n(1, "8")).display(), "1");
    }
    #[test]
    fn f32_rounds_wide_and_text_inputs_only_once() {
        let single = |v: &Value| convert(9, v).unwrap().bits;
        let above = "9223372586610589697";
        assert_eq!(single(&n(7, above)), 0x5f00_0001);
        assert_eq!(single(&Value::String(above.into())), 0x5f00_0001);
        assert_eq!(single(&n(8, "-4611686293305294849")), 0xde80_0001);
        assert_eq!(single(&Value::String("1.000000059604644775390626".into())), 0x3f80_0001);
        // A deliberate intermediate f64 has already rounded to the tie.
        assert_eq!(single(&n(10, above)), 0x5f00_0000);
        assert_eq!(single(&Value::Number(1.0 + 2f64.powi(-24))), 0x3f80_0000);
        assert_eq!(single(&n(2, "-128")), (-128f32).to_bits() as u64);
        assert_eq!(single(&n(5, "4294967295")), (u32::MAX as f32).to_bits() as u64);
    }

    #[test]
    fn f32_rounds_each_operation_and_keeps_signed_zero() {
        assert_eq!(
            op(9, 1, &n(9, "16777216"), &n(9, "1")).display(),
            "16777216"
        );
        assert_eq!(
            op(10, 1, &n(10, "16777216"), &n(10, "1")).display(),
            "16777217"
        );
        let minus = convert(9, &Value::Number(-0.0)).unwrap();
        assert_eq!(minus.bits, 0x80000000);
        assert!(!minus.same_value(convert(9, &Value::Number(0.0)).unwrap()));
        assert!(Primitive::new(1, 256).is_err());
        assert!(Primitive::new(9, 1 << 32).is_err());
        for bits in [
            f32::INFINITY.to_bits(),
            f32::NEG_INFINITY.to_bits(),
            f32::NAN.to_bits(),
        ] {
            assert_eq!(
                Primitive::new(9, u64::from(bits)).unwrap().bits,
                u64::from(bits)
            );
        }
        for bits in [
            f64::INFINITY.to_bits(),
            f64::NEG_INFINITY.to_bits(),
            f64::NAN.to_bits(),
        ] {
            assert_eq!(Primitive::new(10, bits).unwrap().bits, bits);
        }
    }
    #[test]
    fn primitive_verifier_rejects_bad_fields_and_uninitialized_operands() {
        use crate::tests::{function, instruction};
        let make = |packed| {
            function(
                vec![
                    instruction(0, 0, 0, 0),
                    instruction(60, 1, 0, packed),
                    instruction(16, 1, 0, 0),
                ],
                2,
            )
        };
        let check =
            |code: &crate::Function| crate::verify_function_full(code, 1, 0, None, 0, &[], &[]);
        assert!(check(&make(5)).is_ok());
        assert!(check(&make(11)).is_err());
        assert!(check(&make(5 | (26 << 8))).is_err());
        assert!(check(&make(5 | (1 << 16))).is_err());
        assert!(check(&make(9 | (7 << 8))).is_err());
        assert!(check(&make(5 | (1 << 8) | (1 << 16))).is_err());
    }

    #[test]
    fn primitive_numbers_keep_exact_keys_json_truth_and_explicit_number_conversion() {
        let max = n(7, "18446744073709551615");
        let next = n(7, "18446744073709551614");
        assert_ne!(max, next);
        assert_eq!(n(1, "1"), Value::Number(1.));
        let mut registry = crate::values::Registry::default();
        assert_eq!(
            registry.operation(34, &[&max], 0).unwrap(),
            Value::String("number".into())
        );
        assert_eq!(
            registry.operation(128, &[&max], 0).unwrap(),
            Value::String("18446744073709551615".into())
        );
        assert_eq!(
            registry.operation(35, &[&max], 0).unwrap(),
            Value::Number(18446744073709551616.)
        );
        assert_eq!(
            registry.operation(32, &[&n(7, "0")], 0).unwrap(),
            Value::Bool(false)
        );
        assert_eq!(
            registry.operation(32, &[&max], 0).unwrap(),
            Value::Bool(true)
        );
        let map = registry.operation(160, &[], 0).unwrap();
        registry
            .operation(162, &[&map, &max, &Value::String("max".into())], 0)
            .unwrap();
        registry
            .operation(162, &[&map, &next, &Value::String("next".into())], 0)
            .unwrap();
        assert_eq!(
            registry.operation(161, &[&map, &max], 0).unwrap(),
            Value::String("max".into())
        );
        assert_eq!(
            registry.operation(161, &[&map, &next], 0).unwrap(),
            Value::String("next".into())
        );
    }
}
