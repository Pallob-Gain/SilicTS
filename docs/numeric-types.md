# Numeric types in SilicTS

Use the global numeric types directly in TypeScript and TSX. No import is needed. The default compiler, simulator and firmware builder use [UVM39](spec/package-v39.md). Rebuild earlier packages and their native artifacts from source.

## Choosing a type

| Type | Purpose |
| --- | --- |
| `int`, `uint` | Aliases for `i32` and `u32`. Use `int` for ordinary loop counters. |
| `u8`, `u16`, `u32`, `u64` | Unsigned integers of the stated width. |
| `i8`, `i16`, `i32`, `i64` | Signed integers of the stated width. |
| `usize`, `isize` | Target pointer width. The ESP32-S3 uses 32 bits. |
| `f32`, `f64` | IEEE binary32 and binary64 floating point. |
| `bigint` | Separate [bounded BigInt](bigint-guide.md) arithmetic. |

The TypeScript annotation `number` is rejected. Use `f64` when migrating code that needs binary64 behavior. Plain JavaScript uses its own numeric rules.

```ts
const sampleRate: uint = 16000;
let received: u64 = 0;
let peak = 0.0;                 // f32
let ticks: u8 = 255;
ticks++;                        // 0 after the store
const half = 1.0 / 2;           // 0.5
const phase: f64 = Math.sin(0.5);
```

## Inferring ordinary numbers

An integer decimal literal normally defaults to `int` and can widen to `i64`. Binary, octal and hexadecimal literals can also infer unsigned types. A decimal point or exponent selects floating point. A floating expression normally uses `f32`. An explicit `f64` operand or destination can select double precision for a supported Math call. Converting an already rounded `f32` result to `f64` cannot restore lost bits.

Give an ambiguous binding a type at its declaration. For example, use `let gain: f32 = 0` when subsequent writes include fractions. When inference cannot choose a single representation, diagnostic 98016 asks for an annotation.

## Arithmetic and conversions

- Integer division truncates toward zero. `3 / 2` is `1`. Use a floating operand such as `3.0 / 2` for a fractional result.
- Smaller integer operands promote to `int` before arithmetic. `u8(255) + u8(1)` gives `256`. Storing that result into `u8` wraps to `0`. Typed integer arithmetic wraps at the operation width. Pure constant expressions can be evaluated exactly before conversion.
- An implicit integer conversion wraps at the destination width. Implicit floating-to-integer conversion truncates and clamps to the target range, with NaN converted to zero. Numeric conversions can produce diagnostics even when the result is well-defined.
- Use `u8(x)` for a checked conversion, `u8.tryFrom(x)` for a fallible conversion, `u8.wrap(x)` for a deliberate wrap or `u8.saturate(x)` to clamp. The same operations are available on other integer types.
- For shifts, the promoted left operand determines the result width. Comparisons of signed, unsigned and floating values follow the [numeric rules](plans/design/numeric/spec.md).

## Values across calls and storage

Numeric arguments and return values convert at their declared boundaries. Mutable containers retain their exact element types. An `i32[]` cannot be passed as a writable `u8[]`. Use an explicit copy when converting a collection.

Keep exact integers in their declared kinds when passing them to native code. For example, `u64('9007199254740993')` preserves a value that binary64 cannot represent exactly. See [packed memory](packed-memory-guide.md) and the [native calls example](../examples/native-numbers/main.ts). Target-sized native signatures must match the target.

## Compilation and example

```sh
node tools/typecheck.mjs --sdk-only
node tools/silicts.mjs build examples/primitives/main.ts --target desktop -o out/primitives.uvm
node tools/silicts.mjs run out/primitives.uvm --headless
```

## Validation

Set `numericWarnings` in the nearest `silicts.json` inside the project. The command line accepts `--warning integer-quotient=error` and `--warnings-as-errors`. Warning policy changes diagnostics only. A stricter policy can stop a build.

The [compiler](../compiler/types.mjs) and [Rust verifier](../runtime/src/typed/verify.rs) derive register facts independently. A source annotation alone never authorizes unchecked memory access. The [native parity check](../tests/numeric-machine-preview.mjs) compares the interpreter, LLVM and C++ bindings.
