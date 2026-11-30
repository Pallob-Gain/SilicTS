// SilicTS global native numeric types. Project license not yet selected.
// Optional brands retain editor type identity while accepting numeric literals.
// The SilicTS compiler enforces representation, conversions and arithmetic.
declare const __silictsNumericKind: unique symbol;

/** Unsigned 8-bit integer. Arithmetic wraps modulo 2^8. */
type u8 = number & { readonly [__silictsNumericKind]?: 'u8' };
/** Unsigned 16-bit integer. Arithmetic wraps modulo 2^16. */
type u16 = number & { readonly [__silictsNumericKind]?: 'u16' };
/** Unsigned 32-bit integer. Arithmetic wraps modulo 2^32. */
type u32 = number & { readonly [__silictsNumericKind]?: 'u32' };
/** Exact unsigned 64-bit integer. Arithmetic wraps modulo 2^64. */
type u64 = number & { readonly [__silictsNumericKind]?: 'u64' };
/** Signed two's-complement 8-bit integer, with defined wrapping arithmetic. */
type i8 = number & { readonly [__silictsNumericKind]?: 'i8' };
/** Signed two's-complement 16-bit integer, with defined wrapping arithmetic. */
type i16 = number & { readonly [__silictsNumericKind]?: 'i16' };
/** Signed two's-complement 32-bit integer, with defined wrapping arithmetic. */
type i32 = number & { readonly [__silictsNumericKind]?: 'i32' };
/** Exact signed two's-complement 64-bit integer, with defined wrapping arithmetic. */
type i64 = number & { readonly [__silictsNumericKind]?: 'i64' };
/** IEEE 754 single precision; every arithmetic operation rounds to binary32. */
type f32 = number & { readonly [__silictsNumericKind]?: 'f32' };
/** IEEE 754 double precision, explicitly retained as a native numeric type. */
type f64 = number & { readonly [__silictsNumericKind]?: 'f64' };
/** Unsigned target-width integer: 32 bits for ESP32-S3, 64 bits for desktop. */
type usize = number & { readonly [__silictsNumericKind]?: 'usize' };
/** Signed target-width integer: 32 bits for ESP32-S3, 64 bits for desktop. */
type isize = number & { readonly [__silictsNumericKind]?: 'isize' };

/** Checked conversion: the input must be integral and within the target range. */
declare function u8(value: number | string): u8;
/** Checked conversion: the input must be integral and within the target range. */
declare function u16(value: number | string): u16;
/** Checked conversion: the input must be integral and within the target range. */
declare function u32(value: number | string): u32;
/** Checked conversion. Use a decimal string to preserve constants above 2^53. */
declare function u64(value: number | string): u64;
/** Checked conversion: the input must be integral and within the target range. */
declare function i8(value: number | string): i8;
/** Checked conversion: the input must be integral and within the target range. */
declare function i16(value: number | string): i16;
/** Checked conversion: the input must be integral and within the target range. */
declare function i32(value: number | string): i32;
/** Checked conversion. Use a decimal string for exact large signed constants. */
declare function i64(value: number | string): i64;
/** Explicit conversion to binary32, rounding according to IEEE 754. */
declare function f32(value: number | string): f32;
/** Explicit conversion to binary64, rounding large integer values if necessary. */
declare function f64(value: number | string): f64;
/** Checked conversion to the unsigned width of the compiled target. */
declare function usize(value: number | string): usize;
/** Checked conversion to the signed width of the compiled target. */
declare function isize(value: number | string): isize;
