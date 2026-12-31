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
element storage. The payload of a `PackedArray<u16>(100)` uses 200 consecutive
bytes. A view and its backing also have a fixed management cost. A packed
element carries no per-element type tag. The compiler knows its stride from
the element type.

UVM40 keeps all integer index bits until the bounds check. A negative or
out-of-range bracket access traps. Use `.at(-1)` for the last element and
`.at(i)` when a missing element should give `undefined`. Reads, including
iterator values, preserve the element type. Keys and byte counts are `int`.

Implicit integer stores wrap to the destination width. Floating inputs to
integer storage truncate toward zero and clamp to the range, with NaN
becoming zero. An explicit conversion such as `u8(x)` checks the range.
`Uint8ClampedArray` uses its own nearest-even rounding. See the
[numeric conversion guide](numeric-types.md).

Construct from a length, supported numeric array/view, or an `ArrayBuffer` with
an aligned byte offset and optional element count. `subarray` aliases its backing;
`slice` copies. Properties include `length`, `byteLength`, `byteOffset`, `buffer`,
and `BYTES_PER_ELEMENT`. Supported operations are indexing, `at`, `set`, `fill`,
`copyWithin`, `reverse`, `join`, `toString`, `includes`, `indexOf`,
`lastIndexOf`, built-in iteration and the callback methods below.

One backing can hold up to 1 MiB, with up to 4 MiB of combined managed
payload. A board may run out of physical memory earlier. Aliases charge the
backing once. Sending a packed array across a thread boundary copies its
bytes and preserves the element kind. The receiver owns its mutable copy.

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
DataView supplies `getU64`, `getI64`, `setU64` and `setI64`. Its optional
endian flag defaults to false (big endian). These APIs preserve the full
64 bits. Buffer writes return the next byte offset as an `int`. DataView
setters return `void`.

See [the example](../examples/packed-memory/src/main.ts),
[conformance tests](../tests/packed-memory.test.mjs), and
[package v39](spec/package-v40.md). Exact C/C++ calls use
[native-library ABI2](spec/native-library-abi-v2.md).


## Compiled callback methods

Typed arrays and `PackedArray<T>` support `map`, `filter`, and `reduce`.
`map` and `filter` return independent storage with the source element kind.
A mapped result uses the destination's numeric conversions. Explicit
64-bit operations preserve all integer bits.

```ts
const input = new PackedArray<f32>([1, 2, 3]);
const doubled = input.map(value => value * 2);
const selected = doubled.filter(value => value > 2);
const sum = selected.reduce((total, value) => total + value, f32(0));
```

The compiler emits bounded ordinary loops. Small numeric arrows, including
short blocks with read-only local variables and eligible named mappers,
can run directly inside the loop. Other callbacks use the normal function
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
