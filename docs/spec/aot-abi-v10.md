# AOT ABI v10 target layouts

## Current boundary

The host and firmware builders use ABI 10 for verified UVM39. The
[application calling convention](aot-abi-v9.md) is unchanged. The typed feature
word requires TYPED (1) and STRINGS (4), plus HEAP (2) for typed heap operations.
The runtime accepts exactly 5 or 7 and checks them against the verified program.
Rebuild artifacts from earlier package formats, including UVM38 with ABI v10. The raw, unlinked IR API does not require the C prelude.

Compilation checks numeric payloads, empty slots, slot stride and invocation
offsets against the actual runtime. Direct string operations require a verified
representation or a successful tag test. The buffer and view rows remain reserved.

## Proven scalar Math

[UVM39](package-v39.md) selects numeric operations at the proven width.
For example, an eligible `Math.abs` call on `f32` can return a single-precision
value directly. An explicit `f64` context can select the binary64 path.
Preserve the required handling of signed zero, infinities and NaNs. Mixed
register use and unproven inputs retain checked operations.

## Fixed strings and invocation

The SFXI v5 image aligns each string record on a four-byte boundary after
its tag. One read-only allocation owns both the header and UTF-8 bytes. Const
evaluation validates the length, UTF-8, UTF-16 count, hash and immortal header
before placing its address in a typed constant slot. The checked package loader
still validates the source package, including in the desktop comparison.

The invocation begins with the source position. A frame change publishes the
current slot base, register window and constant table. Reacquire the window
after any operation that may reallocate or rebind it. Never retain an inline
view across a slot overwrite. The generated equality, length and switch paths
preserve the original position, charge and collection points. Switches compare
bytes even after matching a hash. UTF-16 length counts an astral character twice.

### Writes and concatenation

For a constant store or a plain copy the compiler proves the destination
is fresh or restricted to strings. The owner is retained before the old
owner is released. Transfers and ambiguous overwrites still use the checked
operation. Only twelve inline bytes or the pointer word are copied.

A native join reads both operands before changing a slot. A complete match
keeps the previous destination. Results up to six bytes can live inline.
Reuse of an existing allocation requires a unique owner, sufficient capacity
and either disjoint input slots or a left-hand append with a separate suffix.
All other joins construct a fresh owner before retiring the old one.

A frame charge increase must succeed before a write. A positive status traps
at the original PC without retrying. A declined join leaves the old slot and
charge unchanged. Integral binary64 inputs below 2^53 in magnitude format
directly from their bits. Other inputs retain the general formatter.

## Build and verification

[The layout definition](../../runtime/src/kernel/layout.rs) computes byte offsets
from the target pointer width and feature bits. It never uses host pointer size
for a cross build. The numeric kind encoding follows the
[slot decision](../plans/design/numeric/slot-encoding.md).

* `uvm-aot --emit-llvm app.ll --emit-layout uvm_abi10_layout.h` emits the
  C constants and LLVM types. With host or registration output it also emits a
  Rust constant assertion for the selected layout.
* The layout identity is FNV-1a 64 over the listed fields in declaration order,
  each an unsigned little-endian 32-bit word. The typed program fingerprint
  includes the three supported layout identities in order, covering ordinary
  Xtensa, Xtensa with BigInt, and 64-bit desktop. Checked package identity is
  computed before target selection. The target assertion then rejects an
  incorrect pointer width or Cargo feature selection. ABI 8 is unchanged.
* Clang builds the [freestanding prelude](../../aot/prelude/uvm_prelude.c)
  with the same target and CPU as the application. Linking with
  `-mlink-builtin-bitcode` imports referenced definitions before optimization.
  No layout discovery or prelude lookup runs on the device.
* The manifest field `nativeLayout` contains the layout ABI, target fingerprint
  and SHA-256 of the prelude header and source. Each name and file content is
  followed by a zero byte. Firmware verification regenerates the target header
  and IR, compares them to the build, checks the manifest and rejects exported
  prelude functions. Rebuild old typed native artifacts from the package.
  The package format and interpreter stay unchanged.

## Object ownership

All targets are little endian. The common C header has a 32-bit reference count
at byte 0, a 16-bit kind at 4 and 16 bits of flags at 6. String, bytes, backing
and view have kinds 1 through 4. Kinds 5 through 15 are reserved. Class IDs
start at 16. Only string allocation and final release are implemented here.

Bit 31 of the count marks immutable, immortal storage. Neither retain nor release
writes an immortal header. All other references belong to one execution owner.
Rust `KRef` uses raw pointer operations, cannot cross threads and transfers one
count when converted to or from a raw pointer. Each copy owns a count. The last
release frees once. A count of one only permits mutation after all borrowed
views have ended. Thread messages still transfer owned data.

A string has the common header, then three 32-bit words at 8, 12 and 16 for
byte length, UTF-16 units and FNV-1a 32 of the UTF-8 bytes. Bytes begin at 20.
Flag bit 0 means the hash is pending. Bit 1 is reserved. Bits 2 through 15
store the **entire allocation** in units of eight bytes so that shortening
the text never changes the layout used to free it. The runtime uses the
system heap. Flash records require four-byte alignment, heap records eight.

* `uvm_kernel_alloc_str(ctx, len, spare_hint)` returns a private builder
  or null. The caller checks the logical quota. Payloads over 65,536 bytes
  fail. Extra capacity is bounded and a failed growth request retries the
  exact rounded allocation. Initialize UTF-8, units and hash before publication.
* `uvm_kernel_free(ptr, kind, flags)` receives the original allocation base and
  metadata on the last release. The prelude never chooses a deallocator.
* The prelude supplies header and string reference retain/release, borrowed
  views, string equality including literal comparisons, UTF-16 length, FNV-1a
  and decimal formatting for signed and unsigned 32- and 64-bit values.
  A matching hash still requires a byte comparison. The borrowed view of
  inline text expires as soon as the slot moves or changes.

## Direct-access layouts

Let P be pointer bytes. A string reference has a pointer-sized word and
eight extra bytes. An even word points to a string header. An odd first byte
contains the inline marker, byte length in bits 1–3 and UTF-16 length in the
high nibble. Bytes 1–6 hold at most six UTF-8 bytes. Byte 7 is zero and the
hash starts at byte 8.

| Slot tag at byte 0 | Payload offset | Representation |
| --- | ---: | --- |
| 1 | 8 | binary64 |
| 2 | 1 | boolean byte |
| 3 | P | string reference |
| 4, 5 | — | null, undefined |
| 6 | 1 and 4 | kind byte and 64 bits with four-byte alignment |
| 7, 8, 9 | P | buffer, backing or view pointer |

Strides are 16 bytes on 32-bit targets without BigInt and 24 with BigInt
and 32 bytes on the 64-bit host. A closed heap object holds a slice pointer
and a descriptor pointer, a total of three machine words before the tag.
Read primitive bits by value. Never form an unaligned
Rust reference to the inner word. Check the tag before reading a kind unless
the verifier proved definite assignment and representation. The target compiler checks that an empty slot has a readable first byte
outside tags 1–9. A primitive's representation code is 5 plus its kind.

| Record | Fields and byte offsets |
| --- | --- |
| Invocation | function 0, PC 4, slots 8, base 8+P, reserved 12+P, register string charge 16+P, constants 16+2P |
| Bytes | header 0, length 8, data 12 |
| Backing | header 0, length 8, borrow word 12, data pointer 16 |
| View | header 0, element 8, flags 9, byte offset 12, element count 16, backing pointer 20 or 24, data pointer 24 or 32 |

The runtime must republish slots whenever the arena changes. All current
[helper contracts](../../aot/src/lib.rs) allow position reads and changes
to retained storage. Any future exception needs a separate proof for each
property. Discard cached quota answers at every checkpoint. Keep Rust buffer
borrows out of generated code, and keep view geometry immutable.

## Focused checks

`cargo test -p uvm-runtime --lib -- kernel::` checks allocation limits, final
release, immortal records and profile identities. The layout test uses a debug
`uvm-aot` binary. Run `node --test tests/abi-v10-layout.test.mjs tests/abi-v10-prelude.test.mjs`
for target consistency, stale headers, leaked symbols, embedded NUL, Unicode,
hash collisions, integer extrema and optimized inlining.

## Ordered numeric view transforms

A read channel of `uvm_aot_packed_windows` or `uvm_aot_packed_mix` may set
bit `0x40` with a machine element kind (1 through 10) in the low bits. The
runtime verifies that exact type on the live view before exposing its span.
The flag is read-only. A destination must specify the actual packed or
typed view kind because ordinary and clamped byte writes differ. The first
iteration performs checked operations. Later iterations preserve source
order even when subviews overlap. The shortest span limits the direct path.
Rebuild the paired emitter and runtime together.
