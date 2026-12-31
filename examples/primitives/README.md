# Global native numeric types

This ESP32-S3 example uses all twelve global numeric types without importing
them: `u8`, `u16`, `u32`, `u64`, `i8`, `i16`, `i32`, `i64`, `f32`, `f64`,
`usize`, and `isize`.

```ts
let count: u32 = 0;
let gain: f32 = 0.5;
const exact: u64 = u64('9007199254740993');
```

Fixed-width integer arithmetic wraps. Explicit conversions and typed initializers
must be within range; `u8(300)` is an error. Use decimal strings for exact large
64-bit constants. Ordinary `number` keeps its existing double-precision semantics.

The example prints unsigned/signed wrap results, exact wide addition, and the
difference between single and double precision. Its final loop accumulates an
exactly representable runtime-selected `f32` step 100,000 times. The result is
6,250 or 12,500. Timings are illustrative, not a matched C++ benchmark.

Build for the connected Hosyond board:

```sh
node tools/silicts.mjs build examples/primitives/src/main.ts --target hosyond-esp32s3-2.8cap -o out/primitives.uvm
node tools/silicts.mjs firmware out/primitives.uvm -o out/primitives-device --console usb
npm run upload:binary -- --directory out/primitives-device --port COM46
```

To simulate the same target-width behavior:

```sh
node tools/silicts.mjs run out/primitives.uvm --headless
```

See the [numeric types guide](../../docs/numeric-types.md) for conversions,
arithmetic rules, target widths, and native-binding boundaries.
