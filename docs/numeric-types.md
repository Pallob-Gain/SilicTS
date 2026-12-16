# Global native numeric types

SilicTS supplies global numeric types and conversion functions. No imports are
required. These are compiler-supported types with runtime representations;
ordinary TypeScript tooling alone does not implement their execution semantics.

```ts
let count: u32 = 0;
let gain: f32 = 0.5;
const sequence: u64 = u64('9007199254740993');
```

| Types | Representation |
| --- | --- |
| `u8`, `u16`, `u32`, `u64` | Unsigned integers of the stated width |
| `i8`, `i16`, `i32`, `i64` | Signed two's-complement integers of the stated width |
| `f32` | IEEE 754 binary32; arithmetic rounds after each operation |
| `f64` | IEEE 754 binary64 |
| `usize`, `isize` | Target-sized unsigned/signed integers: 32 bits on ESP32-S3, 64 bits for the desktop target |

The interpreter uses the **compiled target's** width for `usize` and `isize`, even
when the simulator runs on a different machine. Ordinary `number` retains its
existing binary64 semantics and automatic safe integer optimization.

## Inferring ordinary numbers

The source checker follows literals, branches, arithmetic and later writes,
including writes in closures and methods. When an unannotated numeric
binding mixes integer and fractional alternatives, SilicTS reports
`98016` at the declaration. Choose an explicit type to resolve it.

```ts
function choose(flag: boolean) {
    let count = flag ? 10 : 20;            // integer
    let gain = flag ? 0.25 : 0.75;         // floating point
    // let value = flag ? 10 : 10.5;      // error 98016
    let value: number = flag ? 10 : 10.5;  // explicit binary64
    count += 1;
    // count += 0.5;                      // error at count's declaration
    return value + count * gain;
}
```

A declared `number` input or return type already provides a binary64
contract. Copies can use it. The checker can fold `8 / 2` exactly.
When integer division could produce either family, annotate the result.
For example, write `const half: number = count / 2` if count may be odd.
Choose `i32`, `f32` or another native type when a particular width,
rounding or wraparound is part of your contract.

This check runs at build time. The AOT compiler separately proves the
range and behavior of each operation before using integer instructions.
Ordinary numbers retain binary64 semantics where narrowing could change
the result. Proven Number masks and shifts use native 32-bit operations
with the shift count masked to five bits. BigInt uses separate semantics.

## Arithmetic and conversions

Integer addition, subtraction, multiplication, negation and increment/decrement
wrap within the selected width. There is no signed-overflow undefined behavior.
For example, incrementing `u8(255)` produces zero, while incrementing `i8(127)`
produces -128. Integer division truncates toward zero. Division or remainder by
zero is a fatal runtime error. Signed minimum divided by -1 wraps to the signed
minimum; its remainder is zero.

Integer bitwise operations retain the selected width. Shift counts are masked
by width minus one; signed `>>` extends the sign bit and unsigned `>>` inserts
zeros. Primitive `>>>` and exponentiation are currently rejected rather than
silently applying ordinary JavaScript's 32-bit or double-precision rules.

Assignments to typed destinations, typed function parameters/results and explicit
integer conversions are checked for integral, finite, in-range input. Conversion
does not wrap an out-of-range value: `u8(300)` is invalid. Use matching primitive
types for arithmetic; explicit constructors convert between different widths.

```ts
let byte: u8 = 255;
byte++;                         // 0: arithmetic wraps
const wide: u64 = u64(byte);     // checked conversion
const exact: u64 = u64('18446744073709551615');
```

The native compiler can lower a conversion to LLVM instructions if it proves
that every possible input fits the destination. For example, converting a
`u8` to `u32` can use zero extension, and converting an `i8` to `i32` can use
sign extension. An `i16` going to `u32` still needs a check for negative
values. Explicit `Number(value)` permits a lossy conversion. Converting
a 64-bit integer to `f32` first rounds it to binary64, then to binary32.

Use decimal strings for exact large 64-bit constants, especially when the text
also passes through ordinary JavaScript tooling. Integer literals directly in a
native typed context are parsed from their source text without first rounding
through `number`. A value already calculated as an ordinary `number` cannot
recover precision that it has lost.

Floating-point conversions use IEEE rounding. `f32` can produce infinity when a
finite input exceeds its range; NaN and signed zero are preserved. `f64` and
ordinary `number` are not silently narrowed to `f32`.
Native arithmetic uses ordinary IEEE operations without fast-math flags. Each
`f32` operation rounds separately. The compiler [prevents multiply-add
contraction and protects conversions](plans/design/ng3-ieee.md). Moving or
storing a value preserves its bits. A floating operation can quiet a signaling
NaN, and the sign or payload of an arithmetic NaN can depend on compiler
constant folding. Do not use those arithmetic results to transport raw bits.

`Number(value)` explicitly converts back to ordinary double precision and may
round a large 64-bit integer. Source declarations that explicitly require ordinary
`number` require this conversion. A type assertion such as `value as u32` does
not perform a conversion and cannot grant a numeric representation.

## BigInt is a separate integer type

Global `bigint`, `123n` literals and `BigInt(value)` preserve exact integers beyond
64 bits, within a 4096-bit resource quota. BigInt arithmetic does not wrap; explicit
`BigInt.asIntN`/`BigInt.asUintN` request wrapping to a chosen width. Native `u8`
through `u64` and `i8` through `i64` keep their existing fixed-width wrapping and
performance characteristics. `BigInt(u64Value)` preserves all integer bits;
`Number(bigintValue)` may round. Mixed BigInt/number arithmetic requires explicit
conversion. See the [BigInt guide](bigint-guide.md) for semantics and limits.

## Values across calls and storage

Native numeric values retain their kind and exact bits in supported variables,
arrays, object/class fields, captured locals, Promise continuations and explicit
thread transfers. `Shared<T>`, signals, queues and joins copy the scalar bits;
they do not convert exact wide integers through floating point.

For UI state, use an explicit type argument, such as `state<u32>(0)`, so the
state's width is retained. Existing `state(0)` continues to use ordinary `number`.

Existing SDK/native APIs whose contract accepts `number` allow native numeric
values only when the conversion is lossless. The existing external-library ABI
v1 still represents its numeric arguments as binary64. New generated C/C++
bindings use [ABI2](spec/native-library-abi-v2.md), preserving primitive kinds and
bits without a cast to double. Existing ABI1 bindings remain supported.

JSON output writes exact integer decimal tokens, but JSON input still creates
ordinary `number` values. JSON therefore does not round-trip the native type or
all 64-bit integers. Use a string field for wide identifiers shared with ordinary
JavaScript consumers.

## Compilation and example

Programs using native numeric values select [UVM24](spec/package-v24.md).
The simulator executes typed instructions; LLVM emits native integer and floating
operations where verified, with checked runtime boundaries for conversions and
dynamic values. Unsupported or unsafe native specialization uses the checked
implementation. Existing budgets, watchdog/cancellation checks and async semantics
remain active. New native builds use [AOT ABI v7](spec/aot-abi-v7.md).

A module-level integer constant with a literal initializer, such as
`const SLOTS: usize = 6`, is folded at compile time when its value is exact as a
Number (within ±2^53): reads load that value as the declared type, and the
constant takes no runtime variable. Larger 64-bit constants and floating
constants stay runtime variables, so their exact bits are kept.

See [the primitive example](../examples/primitives/README.md) for build, simulation
and ESP32-S3 upload commands. Fixed-width scalar types do not by themselves turn
ordinary arrays or class instances into packed C memory layouts. Use an explicit
[PackedArray](packed-memory-guide.md) for contiguous native-width elements.

## Validation

The conformance tests compare interpreted execution with actual LLVM builds at
O0 and O2, including exact values across functions, classes, async and threads.
On the Hosyond ESP32-S3 at COM46, all integer widths wrapped correctly, adding
two to `9007199254740993` returned exactly `9007199254740995`, and f32/f64 precision
differed as specified. Separate device checks preserved subnormal addition,
normal-to-subnormal multiplication, signed zero and separate multiply/add
rounding. Generated Xtensa code uses hardware `add.s`/`mul.s` for these native
operations. These checks establish those cases, not a general C++ performance
equivalence claim.
