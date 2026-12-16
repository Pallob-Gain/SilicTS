# UVM39 numeric instruction contract (draft)

UVM39 is the internal format for the [N1 numeric rules](../plans/design/numeric/spec.md). Public builds still target [UVM38](package-v38.md). The switch requires agreement between the compiler, independent verifier, interpreter, AOT code, native interfaces and migrated SDK. Keep the compiler preview and the generated SDK separate from production builds until then.

## Version selection

The preview header uses magic `UVMd` and little-endian version 39 in both version fields. Retain the UVM38 instruction width, register table, signatures, feature bits, bounds, definite-assignment rules, checkpoints and exception handling. The package version selects the proof rules. Never apply a UVM39 result rule to an existing UVM38 instruction.

A compiler or verifier derives each register type independently across all writes, including exceptional entries. Direct call parameters and results use the same four rounds as UVM38. Check operand compatibility against the final facts. Serialized assertions and source annotations cannot establish a representation. A successful instruction produces the contracted result. A failed check traps at that instruction before assigning its destination.

## Scalar representations

| Meaning | Instruction kind K | Register representation |
| --- | --- | --- |
| Binary64 scalar (`f64`) | 0 | 1 (`Number`) |
| `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `f32` | 1–9 in this order | K + 5 |

Kinds and representation IDs are separate namespaces. Representation 0 still means `Dyn`. Kind 10 denotes binary64 in element and field storage only. Reading it produces representation 1. Kind 11 in a field layout retains the same Number result. Store a binary64 scalar constant using the Number encoding. Reject a primitive constant of kind 10 even when unused.

Representation 15 is invalid in tables, signatures and `UNBOX`. Reject bit 15 in a `TAG_TEST` mask. The mask for all native numeric tags and Number becomes `0x7fc2`. Continue rejecting empty masks.

## Primitive operations

Opcode 60 uses destination `a`, left register `b`, and a packed unsigned word `c`. Bits 0–7 hold K, bits 8–15 hold the selector, and bits 16–31 hold the right register. A unary operation requires zero in bits 16–31. Binary operations can read register zero. Reject an invalid register or an unsupported selector, including in unreachable code.

In this table, *numeric* includes Number and 1–9. *Integer* includes kinds 1–8. A concrete operand must meet the rule. A `Dyn` operand requires an equivalent check when consumed. This is how generic bodies can pass through values or explicitly convert them. Passing a dynamic value does not establish its kind.

| Selector | Meaning | K | Operand requirements | Result |
| --- | --- | --- | --- | --- |
| 0 | Checked conversion | Numeric | One numeric value or string | K |
| 1–5 | Add, subtract, multiply, divide, remainder | Numeric | Both K | K |
| 6 | Negate | Numeric | One K | K |
| 7–9 | Bitwise AND, OR, XOR | Integer | Both K | K |
| 10–11 | Left shift, right shift | Integer | Left K, right any integer | K |
| 12–14 | Equal, less, less or equal | Numeric | Both K | Bool |
| 15 | Bitwise NOT | Integer | One K | K |
| 16–18 | Wrap, checked truncation, saturate | Integer | One numeric value | K |
| 19 | Fits, the predicate for `tryFrom` | Integer | One numeric value | Bool |
| 20 | Absolute value | Numeric | One K | K |
| 21–22 | Minimum, maximum | Numeric | Both K | K |
| 23–25 | Exact equal, less, less or equal across kinds | Numeric | Left K, right any numeric kind | Bool |
| 26–30 | Floor, ceiling, floating truncation, round, sign | 0 or 9 | One K | K |
| 31–36 | Sine, cosine, tangent, square root, exponential, natural logarithm | 0 or 9 | One K | K |
| 37 | Power | 0 or 9 | Both K | K |

Selectors 26–30 keep their input precision, propagate NaN and preserve signed zero. Selector 28 drops the fraction and keeps the floating kind. Selector 29 rounds ties toward positive infinity, so the result for −0.5 is −0. Selector 30 maps nonzero values, including infinities, to −1 or +1 according to their sign.

For selectors 31–37 the compiler converts each operand to the selected precision and leaves the operation to the executor. Use a correctly rounded square root and a common portable implementation for the other functions. Power returns NaN for a base of +1 or −1 with a non-finite exponent. An exact integer constant power with a nonnegative integer exponent folds before this rule.

Integer conversions can also consume a BigInt held in dynamic storage under [section 6](../plans/design/numeric/spec.md#6-explicit-conversions). `fits` checks whether the checked conversion would succeed, without trapping on a numeric value outside the range. The integer shift count is masked by the width of K. Mixed comparisons preserve exact integer magnitude and handle unordered floating values. They never round a 64-bit integer through a float for comparison. For heterogeneous extrema, select using exact ordering before converting the winner. Preserve NaN propagation and the order of signed zeros.

Reject generic arithmetic opcodes 4–8, 10, 11 and 13 if either input is known to hold kind 1–9. Opcode 13 has only the input in `b`. Keep generic equality (9), including on dynamic registers. The compiler emits explicit conversions to the operation kind for ordinary arithmetic. No implicit common-type computation is required in firmware.

## Other successful results

The following table overrides the corresponding UVM38 rules.

| Opcode | Selector or mode | Register result |
| --- | --- | --- |
| 30, 84 | Serial-buffer length, all sequence length operations | `i32` |
| 31 | Serial-buffer indexed byte | `u8` |
| 46 | Timer identifier | `u32` |
| 48, 49 | Wall and monotonic clocks | `i64` |
| 51 | `c = 0` time value | Number |
| 51 | `c = 2..10` calendar fields and timezone offset | `i32` |
| 54 | `b = 3, 4, 5, 19` lengths and byte offsets | `i32` |
| 54 | `b = 78` view includes | Bool |
| 54 | `b = 79, 80` view indexOf, lastIndexOf | `i32` |
| 55 | `b = 6, 9, 12, 225` array push, unshift, indexOf, lastIndexOf | `i32` |
| 55 | `b = 13` array includes | Bool |
| 55 | `b = 64, 69` string length, indexOf | `i32` |
| 55 | `b = 66` charCodeAt | `u16` |
| 55 | `b = 110, 111` imul, clz32 | `i32` |
| 55 | `b = 166, 172, 201` Map and Set sizes, RegExp search | `i32` |
| 73 | Field storage kind 10 | Number |

An invalid date may produce NaN from a time-value read, `Date.parse` or `Date.UTC`. An integer calendar field from an invalid date must trap. An out-of-range `charCodeAt` read must also trap.

## Typed view loads

Opcode 54 keeps the existing argument-window encoding in `c`. The low 16 bits are the base register. The high 16 bits are the exact argument count. The entire contiguous window must be in bounds.

| Selector `b` | Arguments | Storage kind |
| --- | --- | --- |
| 58–67 | View, integer element index | `b - 57` |
| 68–77 | DataView or Buffer, `i32` byte offset, Bool little-endian flag | `b - 67` |

The receiver is dynamic. For indexed loads the runtime must match its element kind against the selector before using the result. This includes the `u8` element of a Buffer or clamped byte view. For byte-offset loads the selector specifies the requested decoding width and interpretation. These selectors return the corresponding scalar, with storage kind 10 returning Number. Use the complete mathematical index value for bounds checks. A `u64` index larger than the view must fail without truncation. Validate byte-offset reads against the view's length and offset before accessing memory.

Earlier load selectors 7, 26, 32, 36 and 38–46 remain dynamic. Their runtime operands or width hints alone cannot authorize a typed load. Selector 56 stays reserved.

## Dense lists

A closed list of `f64` uses `VALUE_OP 212`. Selector 219 constructs a list of one of the other nine kinds from a positive-zero exemplar of that kind and an optional preallocated length. The compiler supplies an `i32` count. The runtime checks the exemplar, length, allocation quota and element kind on writes. Each backing slot holds eight bytes, including the full bits of a 64-bit integer. An alias retains the same backing and element kind. Binary64-only AOT windows cannot borrow these other lists.

The compiler recognizes eligible local array literals, indexed reads and writes, push, for-of, selected callbacks, searches and synchronous copies into a view. Escaped arrays keep general storage.

### Search

`VALUE_OP` uses 12 for `indexOf`, 13 for `includes` and 225 for `lastIndexOf`. `BUFFER_OP` uses 78 for `includes`, 79 for `indexOf` and 80 for `lastIndexOf`. The view selectors take a receiver, a numeric needle and an optional `i32` start index. The verifier also allows opaque registers and explicit `undefined` for the index. Selector 225 likewise accepts two or three arguments. Omitting the start index for a reverse search starts at the end. Passing `undefined` starts at zero.

Search compares mathematical values. For example, `[44]` stored in a byte view does not contain 300. Homogeneous storage prepares one exact comparison key before scanning, including for integers above 2^53. Both signs of zero match. Only `includes` finds NaN or treats an array hole as `undefined`.

### Copies and stores

`BUFFER_OP` 2 and 31 construct typed and packed views. A buffer argument aliases the backing. An array or view argument copies values into new storage. Selector 12 copies into an existing view and 11 fills a range. Indexed stores use 8, 37, 47–55 and 57. The live destination determines the conversion. A literal initializes each element directly, so another floating element cannot round a wide integer through a common temporary type.

Equal byte encodings use a bulk copy. Overlapping views with different encodings reserve a bounded snapshot before any write. Dense lists expose their words to the copy under one borrow. Integer narrowing keeps the low bits. Float-to-integer conversion saturates after truncation. A clamped byte store rounds ties to even, clamps to 0–255 and returns the stored byte. This also applies to results of `Uint8ClampedArray.map`.

### Callback conversions

The [numeric adapter rules](../plans/design/numeric/spec.md#54-where-types-must-match-exactly) apply at direct arguments. The compiler reuses an adapter for a module function or static method with the same target signature. Built-in synchronous array callbacks may use a local adapter. A stateless module target can use a direct call. Captures keep their original callable and evaluation order. A clamped map keeps the callback result at its original width until the store. Stored function signatures and mutable array aliases must still agree.

### Numeric spreads

A spread into a fresh array or numeric rest parameter converts each copied element at the destination width. For example, `const bytes: u8[] = [...words]` copies the low bytes of an `i32[]` and leaves `words` unchanged. Assigning `words` directly to a `u8[]` would share incompatible storage and remains an error.

The compiler uses an `i32` counter for numeric array and view copies. A typed view load supplies the element kind. A dynamic slot needs a matching unbox before a width change. Eligible short literal spreads emit their elements in order without an intermediate list. Code using the custom iterator protocol keeps that protocol and converts each yielded item.

## Numeric bindings and collections

For a private, synchronous function with a closed set of direct calls, the
compiler can supply an omitted numeric literal default in the call window.
Supplied arguments must exclude `undefined`. An escaping function, a spread,
or an effectful default keeps its ordinary parameter initialization.

Eligible records and class instances use a fixed field layout. The stored
width includes conversions at the assignment site, including shorthand
properties. Direct member calls require a known receiver and a proven
descriptor in its inheritance chain. An override replaces the inherited
member. An own accessor shadows the entire inherited descriptor. Unknown
aliases, exposed receivers and dynamic keys retain general property access.

Scalar `state` literals use the same inferred or explicit kind as arithmetic.
An increment writes back at the original width, including wrapping integers.
Discarding a callback's result still evaluates the update. The
[host protocol](host-protocol-v1.md) carries the exact stored integer.

A fresh Map initializer converts keys and values independently. A fresh Set
initializer converts elements to its key type. Existing mutable collections
retain their element types. Small numeric literals can insert directly in
source order, preserving the first insertion position of duplicate keys.
Dense and sorted integer-key tables take exact integer indices. Other tables
share a hash for equal integer and floating keys and check equality on hits.
Private iteration can consume keys and values without a pair allocation.
Observable iterator results keep their ordinary identity. After a `done`
check, an SDK iterator's yielded tuple retains its concrete element widths.

## Native interfaces

The [native library ABI](native-library-abi-v2.md) keeps its existing wire tags. The caller converts arguments before calling, using the declared parameter to choose the precision of a Math expression. After the compiler checks the signature it emits a checked result conversion for an opaque numeric reply. The loader checks the independently inferred argument kinds and adjacent result checks against the resolved registry before startup. Dynamic arguments still require a checked boundary.

Field storage code 10 is normalized to the existing binary64 field tag 11 while reading the layout and field instructions. The instruction kind, field tag, register representation and foreign ABI tag are separate namespaces. Only UVM39 uses this normalization.

## Host AOT lowering

The range pass uses verified integer widths, constant bounds and control-flow
edges. A proven cast can narrow directly. A shift count below the operand
width needs no mask if it is also nonnegative. Division removes the signed
overflow case only when the minimum value and -1 cannot coincide. A zero
divisor still follows the checked path. Conflicting paths, wraparound or an
exhausted proof budget retain the required checks.

A checked length or typed read can deliver its scalar result directly to
the following arithmetic. Fixed-shape host code can reuse a read-only
window for a single-entry counted loop over a stable array. The first
read checks the receiver, index and element type at their original
instructions. A successful acquisition supplies the element count and
base address. Subsequent reads use an unsigned bounds check, which also
rejects negative indices. A miss runs the checked operation again.
A failed acquisition leaves the loop checked.

Typed views load little-endian bytes at the element width. Primitive
lists load a full 64-bit word before narrowing or reinterpreting it.
The optimizer rejects unsafe owner changes, alias writes, releases, calls,
suspension and alternative entries. Instruction accounting and scheduler
checkpoints remain active. These optimizations add no package fields.

## Implementation boundary

[Compiler numeric rules](../../compiler/numeric-bytecode.mjs) participate in [program representation derivation](../../compiler/types.mjs) only for internal version 39 inputs. [Numeric bytecode tests](../../tests/numeric-bytecode.test.mjs) cover the result rules and conflicting operand types. The [independent Rust verifier](../../runtime/src/typed/numeric_bytecode.rs) checks these rules separately. The [host arithmetic harness](../../runtime/src/numeric_math.rs) and [typed view reads](../../runtime/src/buffers/numeric.rs) exercise draft operations. The [expression emitter](../../compiler/numeric-emission.mjs) lowers floating selectors 26–37 at the checked width and folds literal arguments to 26–30 using the numeric rules. The host preview uses the pinned Rust libm crate for the transcendental functions. MCU cost and parity still require verification. Nullable equality evaluates both sides once in source order. Only two present values reach the numeric selector. If either is absent, strict equality compares tags and loose equality accepts any pair of nullish values. Unions with other nonnumeric members use the general equality path. The [emission tests](../../tests/numeric-emission.test.mjs) cover these cases.

The [host probe](../../tests/numeric-machine-preview.mjs) builds the opt-in Rust tools under `target/n1-preview`. Generate the preview SDK and run it from the project root.

```sh
node tools/numeric-codemod.mjs --sdk
node tests/numeric-machine-preview.mjs
```

It needs the host C++ and Rust tools, the pinned Clang and cached Cargo dependencies. It compares interpreter and LLVM output at O0 and O2 and fixed-shape host output at O2, including instruction counts, with a compiled C++ library. It also checks each target's pointer-sized signatures and rejects incompatible registry entries. It does not produce firmware.

Public builds still use UVM38. The draft requires `numerics: 'machine'`, the separate SDK and explicit package version 39. Only the host `machine-preview` feature accepts the draft. Keep firmware, the shipped SDK and the default package version unchanged until the remaining [migration gates](../plans/design/numeric/migration.md) pass.
