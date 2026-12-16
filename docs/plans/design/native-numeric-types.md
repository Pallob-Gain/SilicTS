# Native primitive numeric types and C++-style conversions (D8, stage N1)

**Status (2026-12-16).** The N1 preview implements the revised inference rules. The first part is the
user's guideline and is binding. The second part lists how the lead reads the points
the guideline leaves open. The [numeric folder](numeric/README.md) turns
both into the normative specification and the N1 migration plan; where its
`decisions.md` refines a row below, it gives the evidence. Until N1 lands,
[numeric-types.md](../../numeric-types.md) describes the current behaviour.

With the guideline the user added: the primitive types should work like C++; keep the
type casts, because they are needed when a conversion is intended; the compiler warns
about these conversions but does not reject them; and the compiler should be smart
enough to know when a warning is unnecessary.

## The user's guideline

We are making a fundamental language design decision for SilicTS. Remove the `number`
type completely from SilicTS application code. Every numeric value must have a
concrete, compiler-resolved machine type.

Our objective is to combine TypeScript's developer experience with C++-like numeric
flexibility and native execution performance.

### 1. Supported primitive types

All primitive types must be globally available without imports.

| Type | Representation |
|---|---|
| `u8`, `u16`, `u32`, `u64` | Unsigned integers |
| `i8`, `i16`, `i32`, `i64` | Signed integers |
| `usize`, `isize` | Target pointer-width integers |
| `int` | Alias for `i32` |
| `uint` | Alias for `u32` |
| `f32` | IEEE 754 single precision |
| `f64` | IEEE 754 double precision |

There must be no hidden `number` fallback or automatic conversion of all numeric
operations into binary64.

### 2. Automatic type inference

The compiler should infer concrete types wherever possible. In strict TypeScript, use `f32` for inferred floating-point work so targets with a single-precision FPU can use it. Request `f64` explicitly for higher precision. Existing `f64` operands, data layouts and API signatures keep their width.

```ts
let count = 0;           // int
let temperature = 25.5;  // f32
let precise: f64 = 25.5; // f64
let voltage: f32 = 3.3;  // f32
let brightness: u8 = 255;
```

Use contextual typing, literal analysis, assignment analysis and compile-time range
analysis. If the compiler genuinely cannot determine an unambiguous numeric type,
require an explicit annotation.

### 3. C++-style implicit conversions

Follow C++ integral promotions and usual arithmetic conversions, with defined behavior
for unsafe cases. Developers should be able to mix numeric types naturally without
unnecessary explicit casts.

```ts
let a: u8 = 200;
let b: i32 = 100;
let c: f32 = 1.5;

let x = a + b;  // i32
let y = b * c;  // f32
let z = a + a;  // i32
```

Implicit conversions must work consistently across:

- arithmetic and comparisons;
- variable assignments;
- function arguments and return values;
- class and interface fields;
- array elements;
- compound assignments;
- increment and decrement operations.

### 4. Warn about potentially lossy conversions

Potentially lossy numeric conversions should produce compiler warnings by default while
remaining legal.

```ts
let a: i32 = 300;
let b: u8 = a;       // Warning: possible truncation

let c: f32 = 12.75;
let d: int = c;      // Warning: fractional part discarded

let e: u8 = 100;
let f: i32 = e;      // No warning
```

The compiler should be intelligent enough to suppress unnecessary warnings when it can
prove that a conversion is safe.

```ts
function convert(value: i32): u8 {
	if (value >= 0 && value <= 255) {
		return value; // Proven safe, no warning
	}
	return 0;
}
```

Warnings must be generated at compile time without introducing runtime overhead.

### 5. Preserve explicit type casting

Keep the existing explicit numeric conversion APIs.

```ts
const a = u8(value);
const b = i32(value);
const c = f32(value);
```

Preserve checked conversions and provide intentional truncating, wrapping and saturating
conversions where appropriate. An intentional explicit conversion should suppress the
corresponding implicit-conversion warning.

### 6. Predictable arithmetic behavior

- Integer division truncates toward zero.
- Fixed-width integer arithmetic wraps predictably within the resulting type's width.
- Narrowing integer assignments retain the destination-width bits.
- Signed overflow must have defined two's-complement behavior.
- Signed and unsigned comparisons must produce mathematically correct results.
- Integer division by zero must produce a defined error.
- Floating-point conversions involving NaN, infinity or out-of-range values must have
  documented, deterministic behavior.
- Preserve exact 64-bit integer precision throughout compilation and execution.

Do not introduce mandatory overflow panics on every arithmetic operation.

### 7. Native performance is mandatory

The compiler should resolve numeric types, promotions, conversions and storage layouts
during compilation. For example:

```ts
const buffer = new Uint8Array(1024);

let sum: u32 = 0;

for (let i = 0; i < buffer.length; i++) {
	sum += buffer[i];
}
```

The generated machine code should approach the equivalent optimized C++ implementation.
Where compile-time proofs permit, eliminate:

- runtime numeric type checks;
- boxing and unboxing;
- floating-point conversions in integer operations;
- per-element runtime helper calls;
- redundant bounds checks;
- duplicate integer and floating-point loop implementations;
- unnecessary temporary allocations.

Use native CPU instructions and hardware floating-point capabilities wherever available.

### 8. Maintain TypeScript ergonomics

Strict TypeScript in SilicTS means every value has a known and verifiable type. Numeric
flexibility is compatible with that objective. Developers should retain the convenience
of C++-style numeric programming without being forced to write explicit casts for every
mixed expression.

VS Code diagnostics, the compiler, verifier, simulator and native firmware must agree on
these semantics.

### 9. Migration

Update the compiler, SDK, examples, declarations, package format, verifier, simulator,
AOT generation, documentation and tests as necessary. Do not mechanically replace every
existing `number` with `f64`. Determine the appropriate native type according to the
purpose of each value. Backward compatibility is unnecessary at this stage.

### 10. Engineering priorities

Correctness and memory safety are mandatory. Within those requirements, optimize in this
order: execution performance, RAM consumption, flash consumption. The compiler may spend
additional compilation time performing analysis and optimization to minimize work on the
MCU.

The ultimate objective is to make writing embedded applications as convenient as
TypeScript while generating machine code competitive with optimized C++ and Rust.

Section 4 is emphasized: implicit conversions with intelligent compile-time warnings give
the wanted flexibility without unnecessary runtime cost.

## Lead decisions on points the guideline leaves open

These are working decisions for the specification. The study may change one only with
evidence, and records the reason.

| Point | Decision | Reason |
|---|---|---|
| Implicit narrowing | Keeps the destination-width bits, always legal, warns unless proven safe. No run-time check. | Guideline 4 and 6 |
| Explicit `u8(x)` | Stays checked: an out-of-range, fractional or NaN value is a fatal error with its source position. Separate named forms wrap, truncate and saturate. | Guideline 5 |
| A literal that does not fit, such as `let b: u8 = 300` | Legal with a warning that states the resulting value (44) | Guideline 4; C++ compilers do the same |
| Whole literal too large for `int` | Takes the first of `i32`, `i64` that holds it | C++ literal rule; values such as `2208988800` in SNTP would otherwise be wrong |
| Implicit float to integer | Drops the fraction with a warning. Out-of-range values saturate and NaN becomes 0, on every target. | Guideline 6 asks for deterministic behaviour where C++ has none |
| Unannotated binding whose writes mix whole and fractional values | Asks for an annotation, as error 98016 does today | Guideline 2: genuinely ambiguous. Silently dropping fractions would be worse. |
| Comparing signed with unsigned | Compares the mathematical values | Guideline 6 |
| Signed and unsigned arithmetic of equal width | The C++ result type (unsigned), with a warning unless the signed operand is proven non-negative | Guideline 3 and 4 |
| Division by zero | The existing fatal error | Guideline 6 |
| `MIN / -1` | Wraps to `MIN`, remainder 0, as today | Two's-complement rule in guideline 6 |
| Lengths and indexes | `int` | Every runtime length is at most 1 MiB; countdown loops and `length - 1` cannot underflow; matches the loop in guideline 7 |
| Containers of different element types, such as `u8[]` to `i32[]` | Still rejected | This is storage, not a value conversion. C++ rejects it too, and accepting it would break memory safety. |
| `f64` representation | Uses the representation that `number` has today | One binary64 form; existing paths keep working and packages do not grow |
| Warnings | A new compile-time category that never fails a build by default | Every SilicTS diagnostic is an error today |
