# SilicTS buffers and binary data

SilicTS supports fixed-size `ArrayBuffer` storage, numeric typed arrays, `DataView`, and a subset of Node's `Buffer` API. These are managed runtime values in both the bytecode interpreter and LLVM AOT, including reference ESP32-S3 firmware. Binary-memory operations were introduced in [UVM11](spec/package-v11.md); programs using the broader library values and distinct `undefined` semantics select [UVM13](spec/package-v13.md). Received `SerialBuffer` values keep their existing read-only interface.

## Run the example

[`examples/buffer/main.ts`](../examples/buffer/main.ts) demonstrates allocation, text encodings, copying and shared views, numeric conversion, overlapping array edits, and binary packet fields. It needs no display or physical peripherals.

```powershell
npm.cmd run build:buffer:package
node tools/silicts.mjs run out/buffer.uvm
# Optional simulator window with Console:
npm.cmd run sim:buffer
# Build reference ESP32-S3 AOT firmware without uploading:
npm.cmd run build:buffer
```

The example's conformance test compares its console output with Node.js. Desktop results and successful firmware linking do not establish physical performance or available board RAM.

## Storage and views

```ts
import { Buffer } from '@silicts/buffer'; // Buffer is also available globally.

const storage = new ArrayBuffer(8);
const bytes = new Uint8Array(storage);
const fields = new DataView(storage);
fields.setUint16(0, 0x1234); // Big-endian unless littleEndian is true.
console.log(bytes[0], bytes[1]); // 18 52
console.log(Buffer.from(storage).toString('hex')); // 1234000000000000
```

All views above refer to the same bytes. Allocation is zero-initialized. Views retain their backing storage while referenced; `.buffer` returns that same backing identity. Typed-array elements use little-endian storage on the supported desktop and ESP32-S3 targets; use `DataView` or explicit Buffer LE/BE methods for portable packet layouts.

| Operation | Ownership |
| --- | --- |
| `new TypedArray(arrayBuffer, byteOffset?, length?)` | Shares storage; length is in elements |
| `new DataView(arrayBuffer, byteOffset?, byteLength?)` | Shares storage; length is in bytes |
| `Buffer.from(arrayBuffer, byteOffset?, length?)` | Shares storage |
| Typed-array `subarray(start?, end?)` | Shares storage |
| Buffer `slice(start?, end?)` or `subarray(...)` | Shares storage |
| Typed-array `slice(start?, end?)` | Copies elements into independent storage |
| `arrayBuffer.slice(start, end?)` | Copies bytes into independent storage |
| `new TypedArray(otherTypedArray)` | Copies and converts elements |
| `Buffer.from(otherBufferOrTypedArray)` | Copies elements as bytes |
| `Buffer.concat([first, second], totalLength?)` | Copies into new storage |

Slice/subarray endpoints support negative positions. Typed-array offsets must satisfy the element size's alignment. Use `.byteOffset` and `.byteLength` when exposing a view's bytes to another API; its `.buffer` can include bytes outside the view.

## Implemented API

| Family | Operations |
| --- | --- |
| `ArrayBuffer` | Constructor with byte length, `byteLength`, `slice`, static `isView` |
| Numeric typed arrays | `Int8Array`, `Uint8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array` |
| Typed-array construction | Element count, existing ArrayBuffer with offset/length, another typed array, or a numeric array literal; static `from` and `of` without mapping callbacks |
| Typed-array access | Indexed reads/writes and compound updates; `length`, `byteLength`, `byteOffset`, `buffer`, `BYTES_PER_ELEMENT` |
| Typed-array edits | `set`, `fill`, `slice`, `subarray`, `copyWithin`, `reverse`, `at`, `join`, `toString`; overlapping copies preserve source values |
| `DataView` | Constructor, `buffer`, `byteLength`, `byteOffset`; `get`/`set` for Int8/Uint8, Int16/Uint16, Int32/Uint32, Float32/Float64 |
| `Buffer` creation | `alloc`, `from`, `concat`, `byteLength`, `isBuffer`, static `compare` |
| `Buffer` text and edits | `toString`, `write`, `fill`, `copy`, `equals`, `compare`, plus supported inherited typed-array operations |
| `Buffer` numbers | `read`/`write` for UInt/Uint8, Int8, UInt/Uint16LE/BE, Int16LE/BE, UInt/Uint32LE/BE, Int32LE/BE, FloatLE/BE, DoubleLE/BE |

Text encodings are UTF-8 (`utf8`, `utf-8`), `hex`, `base64`, Latin-1 (`latin1`, `binary`), `ascii`, and UTF-16LE (`utf16le`, `utf-16le`, `ucs2`, `ucs-2`). UTF-8 is the default. `Buffer.write` returns bytes written and does not write a partial UTF-8 character. Buffer numeric writes return the offset immediately after the written field; DataView setters return void.

Encoding variables with a supported string-literal union are allowed. For `Buffer.fill` and `Buffer.write`, choose an offset or encoding overload explicitly: a mixed `number | string` argument cannot determine the overload and is rejected at compilation.

Numeric typed-array writes convert to their element representation: integer values wrap, Float32 rounds, and Uint8Clamped clamps to 0..255 with ties-to-even rounding. Buffer integer write methods additionally validate their numeric range. The VM still uses f64 for ordinary numbers.

## UART and native libraries

Incoming `serial.onData` chunks remain immutable. Create a writable copy when needed:

```ts
serial.onData((received) => {
	const reply = Buffer.from(received);
	if (reply.length > 0) reply[0] = 0x42;
	serial.write(reply);
});
```

UART writes and native `buffer` arguments also accept ArrayBuffers and supported views. A view contributes only its byte range, including the raw bytes of multi-byte elements. `Buffer.from(typedArray)` instead converts each element to one byte. Native arguments are read-only for the duration of a synchronous call and cannot be retained or mutated by C/C++; the [native ABI](spec/native-library-abi-v1.md) and its copied immutable results remain unchanged.

Values can pass through ordinary helpers and supported closures/async continuations. Mutable storage is not a reactive state value: do not put a buffer in `state(...)`. Buffer operations are rejected in reactive bindings, including when reached through helpers; update scalar state from an event handler to refresh UI text.

## Bounds and unsupported forms

One backing allocation is limited to 1 MiB, with at most 256 live backing stores and 1024 live views. Backing bytes are charged once even when shared by several views, and count toward the runtime's combined 4 MiB managed-payload limit. These are maximum permitted allocations, not a promise that an embedded target has that much free heap. A small retained subarray keeps its entire backing allocation alive. Reset/disposal releases application memory, including values retained by scheduled work.

Invalid DataView/Buffer field offsets, alignment, numeric write ranges, oversized allocations, and unsupported runtime encodings cause fatal VM traps under the existing runtime policy. They bypass application catch/finally; explicit application `throw` remains catchable. In UVM13, out-of-range typed-array indexed reads return `undefined`, distinct from `null`; older packages retain their legacy null sentinel. Out-of-range indexed writes are ignored. Legacy immutable SerialBuffer indexing still traps. Check bounds before accessing untrusted packet fields.

The implemented surface is a subset, not a complete Node or ECMAScript library. UVM13 supports ordinary runtime arrays/objects and their supported spread forms, described in the [source modules guide](modules-guide.md). Binary APIs have narrower source rules: numeric array literals are accepted at supported constructors and `set`, but dynamic ordinary arrays and arbitrary `ArrayLike` objects are not. `Buffer.concat` takes a literal list of at most 31 inputs; binary argument lists and numeric literals do not accept spread.

Binary iterators and mapping callbacks, BigInt typed arrays, shared/resizable/detached buffers, subclasses of binary built-ins, unsafe allocation, and Buffer pooling remain unsupported. Unsupported source syntax is diagnosed at compilation. Standard TypeScript typed-array declarations include additional methods; their presence in editor completion does not mean SilicTS can compile them.

Copy/view behavior follows the [ECMAScript structured-data APIs](https://tc39.es/ecma262/multipage/structured-data.html) and [Node Buffer API](https://nodejs.org/api/buffer.html) for the supported forms, subject to the documented bounds and restrictions above.
