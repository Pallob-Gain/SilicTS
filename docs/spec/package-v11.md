# Binary memory: package v11

Status: experimental implemented uVM contract. UVM11 extends [UVM10](package-v10.md) without changing its payload tables. Packages using managed binary-memory instructions select this version; older feature sets retain their existing encodings. The source subset is documented in the [buffer guide](../buffer-guide.md).

## Encoding

The existing 16-byte header uses four-byte magic **`UVMB`**, numeric format and package ABI versions **11**, payload length, and CRC-32. Function captures/flags use the UVM10 metadata table even when the application contains no async code. No byte data is executed as instructions, and no source-code evaluation is introduced.

Opcode **54 BUFFER_OP** uses the unchanged eight-byte instruction layout: `u8 opcode, u8 A, u16 B, u32 C`. A is the result register, B is the suboperation below, and C is an argument window `(count << 16) | firstRegister`. Arguments are evaluated by preceding instructions and read before assigning A. A may overlap the argument window. Void operations produce the existing null/undefined value.

Optional argument positions still occupy registers; null denotes an omitted argument. Kind selectors are 0 Int8Array, 1 Uint8Array, 2 Uint8ClampedArray, 3 Int16Array, 4 Uint16Array, 5 Int32Array, 6 Uint32Array, 7 Float32Array, 8 Float64Array, 9 DataView, and 10 Buffer. Selector 11 denotes ArrayBuffer only for kind testing. Numeric field operations accept kinds 0, 1, 3, 4, 5, 6, 7, 8.

| B | Operation | Argument window in order |
| --- | --- | --- |
| 0 | Allocate ArrayBuffer | byteLength |
| 1 | Copy ArrayBuffer range | storage, start, end |
| 2 | Construct view | kind, elementCount/sourceStorage/sourceView, byteOffset, length |
| 3 | Element length | view |
| 4 | Byte length | storage/view/immutableSerialBuffer |
| 5 | Byte offset | view |
| 6 | Backing identity | view |
| 7 | Indexed read | view, index |
| 8 | Indexed write | view, index, value |
| 9 | Slice | view, start, end |
| 10 | Subarray | view, start, end |
| 11 | Fill | view, value/pattern, start, end, encoding |
| 12 | Set elements | target, sourceView/immutableSerialBuffer, elementOffset |
| 13 | Copy within | view, targetIndex, start, end |
| 14 | Reverse | view |
| 15 | Buffer to text | buffer, encoding, start, end |
| 16 | Buffer from | string/storage/view/immutableSerialBuffer, encodingOrByteOffset, length |
| 17 | Allocate Buffer | size, fill, encoding |
| 18 | Concatenate | totalLength, followed by 0..31 Buffer/Uint8Array inputs |
| 19 | Buffer byte length | string/storage/view/immutableSerialBuffer, encoding |
| 20 | Is Buffer | value |
| 21 | Is binary view | value |
| 22 | Buffer write text | buffer, text, offset, length, encoding |
| 23 | Buffer copy | sourceBuffer, targetByteView, targetStart, sourceStart, sourceEnd |
| 24 | Equals | firstByteView, secondByteView |
| 25 | Compare | firstByteView, secondByteView |
| 26 | Numeric read | DataView/Buffer, numericKind, offset, littleEndian |
| 27 | Numeric write | DataView/Buffer, numericKind, offset, value, littleEndian |
| 28 | Join elements | indexedView, separator |
| 29 | Is kind | value, kind |
| 30 | Relative indexed read (`at`) | indexedView, index |

All arities are exact except concatenation, which takes 1..32 arguments. The verifier rejects unknown suboperations, malformed windows, uninitialized arguments, invalid result registers, and opcode 54 in earlier versions. Dynamic types, selectors, lengths, encodings, offsets, and numeric ranges are validated by the shared execution service. A forged package cannot create unchecked pointers or bypass allocation checks. Reactive binding verification rejects this instruction directly and through ordinary calls.

## Memory and behavior

ArrayBuffer owns reference-counted, fixed-size, zero-initialized bytes. Each view owns a reference to that backing storage, a kind, byte offset, and element count. View identity is distinct from backing identity: two views over the same bytes are unequal, while their `.buffer` identities compare equal. ArrayBuffers, views, and Buffer values cannot enter scalar state.

Typed-array indexing performs element conversion; typed `slice` copies and `subarray` shares. Buffer `slice` and `subarray` both share. Buffer.from(view) copies and converts elements to bytes, whereas Buffer.from(ArrayBuffer) shares its selected range. DataView fields default to big-endian; its setters produce null/undefined. Buffer LE/BE writes return the offset following the field. Overlapping writes preserve the specified source values, with bounded scratch memory only where required.

Out-of-range typed-array reads produce null/undefined and indexed writes are ignored. Relative `at` additionally accepts negative positions. DataView/Buffer field accesses outside their byte range are fatal traps. Invalid sizes, alignment, encodings, numeric Buffer write ranges, and exhausted allocation limits also trap, bypassing application catch/finally under the existing runtime policy. Existing immutable SerialBuffer indexing retains its fatal out-of-bounds behavior.

The limits are 1 MiB per backing, 65,535 live backing stores, and 65,535 live view identities. All backing payloads count once across aliases toward the combined 4 MiB live managed-payload bound, alongside active/suspended frame and scheduler values. Retaining a small view retains the complete backing store. Temporary overlapping-copy storage is bounded and checked against the aggregate budget. Existing produced-string, log, UART, call-stack, and optional instruction bounds remain in force. These bounds are not a complete native heap measurement or a guarantee of free RAM on hardware.

Read-only UART and native byte arguments accept managed storage/views in addition to legacy SerialBuffers. A view exposes only its own byte range. Native ABI v1 holds a synchronous read borrow; native code cannot mutate, retain, or reenter the VM through those arguments. Native results stay copied immutable buffers. Reference counting releases unreferenced storage, and reset/disposal/panic releases application-held values and scheduled work.

## LLVM AOT and host protocol

AOT ABI version 2 adds `uvm_aot_buffer_op` without changing its opaque context or status representation. LLVM emits a direct call using the verified constant suboperation and register window. The helper shares interpreter semantics; it does not dispatch application bytecode. The instruction charges one tick in both backends; bounded byte-copy loops are internal work rather than separately charged VM instructions.

The existing snapshot and serial protocols are unchanged. Buffer examples can run headlessly or use the simulator Console. Host and firmware transport bytes without interpreting application source.
