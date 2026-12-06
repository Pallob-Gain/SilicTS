# Packed native numeric memory

`PackedArray<T>` is a global fixed-length array backed by contiguous bytes. Use
a concrete global numeric type as its type argument; no imports are needed.
Ordinary `Array<T>` retains its managed, potentially sparse representation.

```ts
const counters = new PackedArray<u64>(128); // 1,024 bytes of elements
counters[0] = u64('9007199254740993');
counters[0]++;                             // exact, width-preserving arithmetic
const samples = new PackedArray<f32>([0.25, 0.5, 0.75]);
```

All twelve native numeric types are supported. `usize`/`isize` use the package
target's size, including in the simulator. Current targets use little-endian
element storage. Index reads return the exact primitive type. Integer stores and
cross-kind copies perform checked conversions; arithmetic wraps at its declared
width. The existing JavaScript typed arrays keep their established conversion
rules.

Indexed reads and writes with `u8`, `i8`, `u16`, `i16`, `u32`, or `i32` indices
use integer bounds checks directly, avoiding a double-precision conversion on
the MCU. `usize`/`isize` use this path when the selected target lowers them to
32 bits. Negative and out-of-range behavior is unchanged. `number`, `f32`,
`f64`, `u64`, and `i64` indices retain the existing checked Number boundary,
including rejection of wide integers that cannot be represented exactly.

Construct from a length, supported numeric array/view, or an `ArrayBuffer` with
an aligned byte offset and optional element count. `subarray` aliases its backing;
`slice` copies. Properties include `length`, `byteLength`, `byteOffset`, `buffer`,
and `BYTES_PER_ELEMENT`. Supported operations are indexing, `at`, `set`, `fill`,
`copyWithin`, `reverse`, `join`, `toString`, and built-in iteration. Callback
methods on packed arrays are separate from ordinary `Array.map` support.

Buffers retain existing allocation bounds: one backing at most 1 MiB and combined
managed payload at most 4 MiB. A board may run out of physical memory earlier.
Aliases charge their backing once. Thread transfer copies bytes and element kind;
it does not share a mutable backing between execution owners.

## Exact 64-bit fields

```ts
const packet = Buffer.alloc(16);
packet.writeUInt64LE(u64('18446744073709551615'), 0);
packet.writeInt64BE(i64('-9223372036854775808'), 8);
const sequence: u64 = packet.readUInt64LE(0);
const offset: i64 = packet.readInt64BE(8);

const view = new DataView(new ArrayBuffer(8));
view.setU64(0, sequence, true); // little endian
const restored: u64 = view.getU64(0, true);
```

Buffer supplies `readUInt64LE/BE`, `readInt64LE/BE`, and matching `write` methods.
DataView supplies `getU64`, `getI64`, `setU64`, `setI64`; its optional endian flag
defaults to false (big endian). These are SilicTS primitive APIs, not JavaScript
BigInt methods. Bounds and conversion failures retain the runtime's fatal-error
policy. Values never round through `number`.

See [the example](../examples/packed-memory/main.ts),
[conformance tests](../tests/packed-memory.test.mjs), and
[package v25](spec/package-v25.md). Exact C/C++ calls use
[native-library ABI2](spec/native-library-abi-v2.md).


## Compiled callback methods

Typed arrays and `PackedArray<T>` support `map`, `filter`, and `reduce`.
`map` and `filter` return independent storage with the source element kind.
`PackedArray` stores remain checked and preserve exact 64-bit values; ordinary
JavaScript typed arrays retain their normal conversion and rounding rules.

```ts
const input = new PackedArray<f32>([1, 2, 3]);
const doubled = input.map(value => value * 2);
const selected = doubled.filter(value => value > 2);
const sum = selected.reduce((total, value) => total + value, f32(0));
```

The compiler emits bounded ordinary loops. Small expression-only numeric arrows
can be lowered directly into the loop. Other callbacks use the normal function
call path, including native specialization when its guards succeed. Captured
mutations, receiver binding, exceptions and explicit instruction budgets retain
the same execution semantics. The length is captured once; each source element
is read immediately before calling the callback, so changes to later elements
are observed. Async callbacks are not implicitly awaited.

Filtering uses a packed temporary with the source capacity, then copies only the
selected prefix into an exact-size result. If every element is retained, that
copy is skipped. Partial filtering can therefore briefly require both buffers;
all backing storage remains charged against the existing bounded memory quota.
Custom constructors/species and resizable or detached ArrayBuffers are unsupported.
