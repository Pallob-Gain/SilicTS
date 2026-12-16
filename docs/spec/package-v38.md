# UVM38 register representations and checked operations

Run `node tools/silicts.mjs build examples/buffer/main.ts -o out/buffer.uvm`. The CLI produces UVM38 for both GUI and headless applications. The optional `--package-version 38` pins that format. Rebuild earlier packages from source.

When calling the low-level compiler functions directly, pass `{ packageVersion: 38 }` for identical output. Without that option these functions still select a format by feature for internal fixtures. Earlier package formats have no compatibility guarantee.

This part of [S1b](../plans/roadmap.md#63-s1b-uvm38-skeleton-panic-and-option-opcodes-verifier-checked-mode) verifies what each register can hold after a successful write and adds explicit checks for non-null assertions, indexing and array resizing. Register representations can prove an unwrap safe or certain to fail. They cannot prove that every operand is valid for every use.

## Encoding

The 16-byte header uses magic `UVMc`, then two little-endian `u16` values of 38, then the existing length and CRC32 of the complete body. The [UVM37](package-v37.md) body is followed immediately after its audio section by this mandatory little-endian suffix.

| Field | Encoding | Constraint |
| --- | --- | --- |
| Features | `u32` | `0x101` (`TYPED` and `CONTRACTS`) or `0x103` when the verifier finds at least one heap operation (72–74) |
| Function count | `u16` | Matches the code section, 1–4,096 |
| Register count per function | `u16` | Matches that function's physical register count, 1–256 |
| Representations per function | `u16[register count]` | One ID per slot in ascending order |

Repeat the last two fields for each function in code order. Then append one signature per function in that same order.

| Signature field | Encoding | Constraint |
| --- | --- | --- |
| Arity | `u8` | Matches the callable table, otherwise zero |
| Flags | `u8` | Bit 0 async, bit 1 generator, bit 2 potentially fallible (always set). No other bits. |
| Return value | `u16` | Representation on successful direct return |
| Input values | `u16[arity]` | One representation per argument in calling order |

Rebuild earlier experimental UVM38 packages that carried feature word 1. Versions through 37 keep their own encoding. The suffix adds six bytes plus six per function, two per physical register and two per input. Omitted fields, extra bytes, out-of-range IDs, count mismatches and unrecognized feature bits invalidate the package.

| ID | Representation |
| --- | --- |
| 0 | `Dyn`, an opaque runtime value |
| 1–5 | `Number`, `Bool`, `String`, `Null`, `Undefined` |
| 6–15 | `u8`, `i8`, `u16`, `i16`, `u32`, `i32`, `u64`, `i64`, `f32`, `f64` |

Primitive IDs equal their UVM24 kind plus five. `Number` and `f64` remain distinct. `Dyn` describes an internal storage boundary and grants no permission to use `any` or `unknown` in source.

## Checked instructions

Instructions retain the eight-byte layout `opcode: u8, a: u8, b: u16, c: u32` in little-endian order. All operands below are register indices unless identified as a literal or an encoded register. Every new instruction and both new buffer selectors require version 38. Earlier versions retain their existing behavior.

| Opcode | Operation | Operands and effect |
| --- | --- | --- |
| 65 | `POLL` | All operands zero. Marks a checkpoint site. No register effects. |
| 66 | `PANIC` | `a` is the literal panic kind. Both `b` and `c` must be zero. Terminal, with no register reads or writes. |
| 67 | `UNWRAP` | Read `a` in place. Both `b` and `c` must be zero. Trap on null or undefined. Success leaves the value and its representation unchanged. |
| 68 | `TAG_TEST` | Write to `a` whether the actual tag of `b` belongs to the nonzero 16-bit mask in `c`. |
| 69 | `BOX` | Copy `b` into tagged slot `a`, discarding the static fact. Literal `c = 0`. No heap allocation. |
| 70 | `UNBOX` | Require the exact tag `c` (1–15) on `b`, then copy into `a`. A mismatch traps with `panic: typed violation`. No coercion. |
| 72 | `STRUCT_NEW` | Write to `a` using tag-8 layout constant `b` and register window `c`. Entry zero selects the prototype. The remaining 1–64 entries initialize fields in declaration order. |
| 73 | `FIELD_GET` | Read an own data field on `b` into `a`. In `c`, bits 0–15 select a key string, bits 16–23 hold the storage kind and bits 24–31 must be zero. |
| 74 | `FIELD_SET` | Write `a` to an own field on `b` using the same field operand as 73. No destination register. |
| 81 | `SEQ_GET` | Read sequence `b` at index `c` into `a`. Trap on an invalid or absent element. |
| 82 | `SEQ_SET` | Store value `c` at index `b` of array `a`. Reads all three registers and writes no result register. |
| 83 | `SEQ_AT` | Read sequence `b` at relative index `c` into `a`. Missing elements produce undefined. |
| 84 | `SEQ_OP` | With `c = 0`, read the length of `b`. Otherwise the low 16 bits of `c` encode a source register plus one. Mode `c >> 16` equal to 0 truncates to the requested length. Mode 1 appends one number to a proven dense list. Write the resulting length into `a`. |

The verifier checks every register bound, including the third read of `SEQ_SET` and the optional length operand of `SEQ_OP`. Reachable reads must be definitely initialized. Binding functions cannot use `SEQ_SET`, the mutating form of `SEQ_OP` or `BUFFER_OP`. Bounds and presence checks depend on live values. An invalid operation is a fatal runtime trap and bypasses application `catch` and `finally`. The failure records the function and instruction PC for host source mapping. Disabling repeated register checks leaves these traps in place.

### Construction and field operations

For `STRUCT_NEW`, bits 0–15 of `c` give the first register and bits 16–31
give the count. The count must equal the layout's field count plus one
(2–65 registers). The [loader](../../runtime/src/lib.rs) checks the full
window against the frame and includes every input in definite assignment
and lifetime analysis. Only this instruction reads the larger window
directly from the frame. Calls still accept at most 32 slots, including
any receiver and captures.

The first register holds a class prototype, `null` for an ordinary record
without a prototype, or `undefined` for a sealed scalar record. Sealing
requires proof of every initializer and alias use. An incompatible value
in a sealed initializer traps before publication. With an ordinary layout
hint, the runtime can materialize general properties from the same evaluated
inputs, preserving their values and evaluation order.

A tag-8 layout starts with a count byte. Bits 0–6 give the field count
(1–64). In UVM38, bit 7 indicates a nonzero little-endian `u16` class ID
immediately after the count and before the fields. A class layout requires
`undefined` for a sealed scalar initializer or `null` for an initializer
with traced fields. An invalid prototype or a scalar of the wrong kind
traps before publication. Only unbranded layout hints may fall back to
a general object during construction. The ID belongs
to the shared descriptor. It participates in layout identity, the fixed
image fingerprint and worker transfer. Two siblings with the same keys
and field types can therefore remain distinct. A generic store through an
alias may update an existing slot of a compatible kind. Attempts to
replace the descriptor, change its prototype or add a new key must fail
before a visible change can invalidate the ID. Firmware without identity
operations can omit the ID checks on generic writes.

Kind 13 marks a traced, managed slot in a tag-8 layout. Its offset
counts roots in declaration order, independently of numeric byte offsets.
The verifier accepts up to 64 fields, 512 numeric bytes and 4,096 key
bytes. A mixed layout needs at least one scalar. A sealed allocation cannot use kind 13.

Mixed records use the same complete window as scalar records. Small
payloads hold one or two roots. A mixed layout with more than two roots
or more than 32 numeric bytes selects `wide-records` alongside
`packed-records`. One allocation holds the aligned numeric prefix and the
initialized roots. The collector traces every managed slot. An ordinary
property write that changes a scalar's kind materializes general properties
on the same object, preserving aliases.

Both field operations use layout kinds 1–10 for primitives, 11 for
`number`, 12 for `boolean` and 13 for a traced field. Kind 13 reads produce
`Dyn` and stores take a complete managed value. Both operations check the
descriptor, name and kind. Stores account for any growth before replacing
the previous owner. A traced slot never supplies a raw scalar pointer.
A write requires a writable field. An invalid operation is a terminal
typed violation.

The package verifier rejects any nonzero high byte of the field operand.
After verification, [ABI v9 lowering](aot-abi-v9.md#scalar-field-loops)
can place a one-based field position (1–64) in that byte. The builder
uses the common position if all layouts containing the key and kind agree.
For conflicting positions, [the AOT builder](../../aot/src/ir.rs) can
trace a local receiver through copies to a known allocation. Ambiguous
origins retain position zero and checked lookup. The runtime validates
the candidate against the actual receiver. An ordinary object that has
changed shape can fall back to key lookup. The [object layout guide](../object-layout-guide.md)
covers the source proofs and storage choices.

### Class identity

`VALUE_OP 26` constructs a class from the initializer, prototype and base.
A fourth argument may assign a class ID to the prototype. Accept only an
integral Number from 1 through 4,294,967,295 and a fresh prototype with
an unused internal constructor slot. Invalid inputs fail before publication.
The hidden ID does not make the prototype callable or create an enumerable
property. An instance needs no additional storage.

`VALUE_OP 218` takes exactly one argument. It reads the shared layout ID of a
scalar or mixed class layout or the hidden ID of the immediate prototype. A missing ID traps as a typed violation.
The compiler and verifier independently derive a Number result.
The public `constructor` property cannot change the result. The compiler
assigns IDs in preorder within a package and emits subtree bounds as
constants. IDs are private to one build.

### Compiled JSON schemas

Constant tag 10 contains a little-endian `u32` length followed by a validated schema of at most 65,536 bytes. Its header contains the schema version and flags as single bytes and a little-endian `u16` node count. Flag 1 rejects undeclared fields. Nodes refer only to earlier nodes and the last node is the root. See the [encoder](../../compiler/json-schema.mjs) and [loader](../../runtime/src/typed/decode.rs).

`VALUE_OP` 209 and 210 take input and the schema constant in that order. Both accept text. Selector 210 also accepts raw UTF-8 bytes from a buffer or view. The decoder checks the byte limit before validating UTF-8. Selector 209 adds an exceptional edge to the innermost handler. A decode failure throws a SyntaxError before the destination is written. Selector 210 returns a discriminated result. Quota and execution failures remain fatal. The existing single-argument selector 129 retains its original untyped behavior.

Every node starts with a `u8` tag. Multibyte operands use little-endian byte order. Each child ID is a zero-based `u16`. A string contains a `u16` UTF-8 byte length followed by that many bytes. A schema may contain 1–256 nodes and at most 32 nodes on any path.

| Tag | Value | Payload after the tag |
| --- | --- | --- |
| 0–3 | Null, boolean, number, string | None |
| 4 | Fixed-width number | `u8` primitive kind 1–10 |
| 5 | Array | Element node ID |
| 6 | Declared object | `u16` field count, then key string, child ID and `u8` optional flag (0 or 1) per field |
| 7 | String-keyed record | Value node ID |
| 8 | String literal | String |
| 9 | Union | `u16` branch count followed by branch IDs |
| 10 | SDK `JsonValue` | None |
| 11 | Tuple | `u16` element count followed by element IDs |
| 12 | Boolean literal | `u8` flag (0 or 1) |
| 13 | Numeric literal | Finite IEEE 754 `f64` |
| 14 | SDK `Base64` | None. The input is a JSON string and the output is a mutable Buffer. |
| 15 | Object with a compiled field plan | `u16` count, followed by a key string, `u8` child, `u8` sorted ordinal and `u8` action for each field in declaration order. |

#### Literal input

The compiler can construct a fresh ordinary `STRUCT_NEW` for
`JSON.parse('{"x":1,"y":2}')` and its explicitly typed equivalent.
The input must be a proven constant string containing a nonempty flat
record with at most 31 distinct, unescaped keys and at most 4 KiB of UTF-8.
This includes immutable aliases and proven own fields of module constants.
The record must fit a scalar or bounded mixed layout. A typed record
must match every required key with no extras. Integer fields use the
original decimal digits, including 64-bit values, with no wrapping.
Floating-point fields require finite numbers. An uncertain f32 narrowing
keeps the decoder. Fresh records preserve ordinary data properties, wire
order and the usual enumeration of numeric keys.

Invalid, duplicate, optional, dynamic and unsupported inputs and the
result-returning `decode` API keep runtime decoding. Error order and input
limits stay on those paths. Each materialized record pays normal container,
property and live string charges. A private local repeatedly assigned the
same constant record in a loop may reuse it if all observations are
read-only and no identity or alias escapes. A null initializer remains null
until the first executed assignment. Key order, scalar kinds, exact bits and
signed zero must match. Source text and schema data omitted from the
executable no longer consume storage quota.

#### Selective typed parsing

Schema version 1 returns every declared input field. For a dynamic
`JSON.parse<T>(text)` with a closed use set, the compiler can emit
versions 2–5. Every version includes the complete validation node table.
The projected forms require an object root with 1–256 fields. A field mask
uses `ceil(fieldCount / 8)` bytes in declaration order. The low bit of byte
zero selects field zero. All masks and bitmaps have zero high padding bits.

Versions 2 and 3 append one root mask after the node table.

- Version 2 selects fewer than all fields. A zero mask validates the input
  and returns `undefined` when the result is discarded. Otherwise the result
  holds the selected fields present in the input.
- Version 3 selects one required Boolean, number, primitive or string and
  returns that value directly. Each proven read uses the scalar result.

Versions 4 and 5 insert a node bitmap of `ceil(nodeCount / 8)` bytes after
the four-byte schema header and before the node table. Bit `i` of byte
`j` marks node `8*j + i`. Append one field mask per marked object
in ascending node ID order after the table. Each marked object has 1–256
fields. Version 4 can also mark arrays and tuples along the path. These
nodes have no field masks and must lead to at least one marked child.
Mark the root and at least one descendant. Each marked descendant must
be reachable through a selected field or element of a marked parent.
Unmarked nodes cannot reference marked children.

- Version 4 retains nonempty field selections on nested objects. An
  all-ones mask is legal only to reach a marked child. Optional fields
  keep their original presence and selected keys retain input order.
- Version 5 forwards one required scalar through a chain of required
  object fields. Each mask selects exactly one field. It must lead to a
  marked child or a Boolean, number, primitive or string leaf. For
  `JSON.parse<Packet>(text).device.reading` the decoder can return the
  reading directly without creating either object.

The [compiler proof](../../compiler/json-projection.mjs) follows local
bindings, immutable aliases and named object destructuring. A single
required scalar without a binding default can use version 3 even when
renamed. Nested named reads are bounded to 16 path segments. Shared
descriptors use the union of requested fields. If one use needs a whole
child, every occurrence of that descriptor retains the complete child.
Literal array and tuple indices can continue through an element object.
Retain every position, the original bounds check and full validation of
every element. Unions, dynamic keys, defaults and escaping children stop
further narrowing. Rest bindings, root escapes, writes and captures keep
full decoding. Result-form and HTTP decoders use version 1. The firmware
builder includes `json-projection` only when a reachable schema requests it.

The [decoder](../../runtime/src/typed/projection.rs) validates discarded
values too, including duplicate and missing fields, scalar ranges, decoded
text and item limits, and trailing input. A discarded decimal without an
exponent needs only syntax validation up to 38 bytes for `f32` and 308
bytes for `f64` or `number`. Longer tokens and exponents still require
a finite range check. Fixed-width integer fields retain exact range checks.

Flat projections use the verified numeric runs and optional-key jumps
below. Extra keys in strip mode can be consumed in place. A complete
retained shape in declaration order can reuse its shape descriptor even
when the other keys arrive in a different order. Incomplete retained
shapes cannot populate this cache.

For a single required scalar, the loader can prove that neither the
selected path nor any discarded child creates a container. This saves a
registry scan. Assignment still charges the actual string result. A
dynamic value, dictionary or tagged union anywhere in the nested plan
keeps the ordinary ownership checks.

#### Compiled field plans

The compiler uses the spare high byte of a child index for a key permutation.
For each sorted position, its ordinal identifies the declared field with that
rank in UTF-8 byte order. All indices must be valid and the resulting key
sequence must be strictly increasing. This proves that every field occurs
exactly once. The runtime checks the next expected wire key first. With at
least eight fields it can binary-search out-of-order names. JSON property
enumeration still follows input order.

A general plan uses the entire action byte, 0 for required and 1 for optional.
A flat plan has 1–64 scalar fields and includes a string or at least one
optional field. Its keys must need no JSON escaping. Flat actions use these
bits in the existing byte.

| Bits | Meaning |
| --- | --- |
| 0–2 | Leaf kind, 2 for `number`, 3 for `string`, 4 for a primitive numeric kind or 5 for `boolean` |
| 3–6 | Lookahead count from 0 to 15. Zero disables lookahead. |
| 7 | Optional when set, required when clear |

For a required `number`, a nonzero count gives the number of **following**
consecutive required `number` fields to decode as one run with this field.
For any optional field at index `i`, a nonzero count `n` points to the
next required field at `i + n`. All fields from `i` through `i + n - 1`
must be optional. The decoder can skip them only when the incoming key
matches the target. It checks every key in a numeric run as well.

The loader rejects lookahead outside the object or on any other required
kind, invalid runs or skips, mixed general and flat actions, and leaf kinds
that disagree with their child nodes. All-required numeric records remain
eligible for packed layouts. Both encodings use the same number of bytes
as tag 6.

For an exact flat match the decoder builds the final value slots and charges
the full logical record once. A bounded permutation and 64-bit presence
mask preserve wire order for reordered inputs. An omitted optional key
occupies no slot and consumes no value or key charge. Only a complete
schema-order match populates the flat plan's shared shape cache. An
incomplete match leaves the decoder input and budgets untouched
for the ordinary validation path. Untyped input can reuse the last flat key
sequence only after validating every key and scalar again.

A required nested record can share its final shape while its children
decode. For a general plan of up to 64 fields with at least two leading
required keys, the decoder can share just that required prefix. Fields
from the first optional key onward append only when present. Each
populated slot is still charged before the next child. If a key arrives
out of order, the decoder preserves the populated prefix and resumes
ordinary insertion in wire order. Missing optionals add no keys or slots.

Object, tuple and union counts cannot exceed 256. Declared keys must be unique and at most 4,096 UTF-8 bytes each. A union needs at least two branches. Each branch must be selectable by token kind, distinct literal value or a shared required literal discriminator on object variants. A Base64 branch and another string branch would be ambiguous. An undeclared member is syntax-checked and skipped unless flag 1 requests rejection. Repeated declared keys fail. Optional fields may be absent, while explicit null requires a nullable schema.

Typed input is bounded to 65,536 UTF-8 bytes, 16 container levels, 256 decoded values including containers and 16,384 decoded bytes across strings, record keys and binary contents. A dynamic `JsonValue` root retains the SDK's `tryParse` limits of 16,384 input bytes, depth 8 and 256 values. It keeps the last duplicate key. Recoverable errors report a zero-based byte offset and a path capped at 128 UTF-8 bytes, with `...` marking truncation.

The host reports `json-base64` only for verified schemas containing tag 14. The decoder accepts the standard Base64 alphabet with canonical padding and JSON escapes such as `\/`. Invalid Base64 is a `range` error. Invalid JSON escapes are `syntax` errors. The decoder transfers decoded storage to the Buffer registry and drops a partial result on failure.

The wire encoding stays identical in [fixed images](aot-abi-v5.md#fixed-execution-descriptor-version-4). The fixed loader borrows the schema bytes, declared key text and string literals directly from the linked image. The build host validates the nodes. The generated registration supplies the field tables, packed layouts, projection actions and union choices. Each owner builds its local node array and caches from that plan. Ordinary package readers own the wire bytes. Both paths charge the same logical storage and return independent decoded values.

### Literal string switches

`VALUE_OP` 211 takes a discriminant and a `u16` index into the constant pool. The index selects a string containing a lookup table. The result is the zero-based `u8` case ordinal or 255 for a miss, including a non-string input. A statically verified branch tree maps ordinals to clause bodies. The table never supplies a program counter.

The first five bytes are version 1, slot count (4, 8, 16, 32 or 64), byte position, length multiplier and case count (4–32). Each slot holds four bytes for the one-based case ID, the low and high seven bits of its key offset, and the key length (0–127). An empty slot has four zero bytes. The concatenated UTF-8 keys follow the slots. Offsets start at the first key byte.

The slot is `(byte + multiplier * byteLength) & (slotCount - 1)`, using zero for a byte position past the end of the input. The selector bounds-checks the metadata it reads and compares the entire key before accepting a hit. The compiler uses ordered comparisons when cases have side effects, duplicate keys, mixed types or no collision-free table. The firmware build selects `string-switch` only when selector 211 occurs.

### Dense number lists

`VALUE_OP` 212 creates an owner-local dense list of ordinary binary64 numbers. With zero arguments it allocates an empty list. With one argument it accepts only an integral Number length from 0 to 65,536 and initializes every element to zero. The owner reserves 28 bytes plus eight bytes per element against its logical quota. Other counts and invalid lengths fail. The builder selects `number-lists` from the emitted selectors.

The compiler proves the element kind and allowed uses through every binding alias. Reads require a present index. Stores may replace an existing element or append at the current length. Truncation cannot introduce holes. The compiler keeps general storage if an alias escapes, a write is unproven, or a named property or reflective use can be observed.

For a proven dense list and a single proven Number argument, `list.push(item)` emits `SEQ_OP a, b, 0x10000 | (source + 1)`. For example, register 255 encodes as `0x10100`. The operation reads the list in `b` and the Number in `source` directly, without building an argument window. A mismatched receiver or item traps. The operation checks the 65,536-element limit, verifies quota for eight more bytes and reserves capacity before mutating the list. Each successful append adds eight logical bytes. The result in `a` is a Number. Other push forms keep ordinary array dispatch.

A literal numeric default on `list.pop() ?? defaultValue` can use `VALUE_OP` 213. Its two inputs are the list and the default. On an empty list it returns the default without mutation.

Eligible `for...of` loops reread length so additions during iteration remain visible. A capture-free arithmetic `map` over a proven dense list snapshots length once and computes a separate result. The result has compact storage only when its own use proof succeeds. A capture-free arithmetic `reduce` over the same proven storage requires a numeric initial accumulator and preserves left-to-right order. Other callbacks keep the ordinary implementation.

### Private built-in collection cursors

Synchronous consumers can use these `VALUE_OP` selectors. Each accepts one
built-in iterator register in `c = (1 << 16) | source` and writes to `a`.

| Selector in `b` | Result |
| --- | --- |
| 214 | Advance once and return the item, or `undefined` at exhaustion. |
| 215 | Read whether the iterator is exhausted without advancing. |
| 216 | Advance a Map or Set entry iterator and return its key, skipping the temporary pair array. |
| 217 | Read the current entry's value without advancing. Set entries repeat the key. |

After 214 or 216 the compiler checks 215 so a yielded `undefined` still runs
the body. A projected pair uses 216, 215 and then 217 only on the live branch.
The compiler reads both components before binding user variables or invoking
a callback. Selector 217 checks the source, mode and insertion identity and
traps if the iterator lacks a current entry. Direct two-element bindings
require a proven built-in source and no defaults, rest or nested bindings.
A visible pair remains a fresh array. Direct built-in `next().value` and
`next().done` projections can use 214 and 215. A visible `next()` result
uses 174 and remains a fresh object. Custom protocols and asynchronous loops keep
their own advancement and closing behavior.

### Plain generator cursors

The [compiler](../../compiler/control-flow.mjs) can avoid allocating an `IteratorResult` per iteration of a synchronous `for...of` when it traces the source to an eligible generator call with no `yield*`. Both UVM38 cursor modes of `GENERATOR_RESUME` (64) read one register using `c = (1 << 16) | source`. They operate on the same generator instance.

| Mode in `b` | Result written to `a` |
| --- | --- |
| 3 | Advance once with `undefined`. Return the yielded value or `undefined` on completion. Discard the generator's final return value. |
| 4 | Read the Boolean completed state without advancing. |

The loop tests mode 4 before consuming the value, so `yield undefined` still runs the body. Abrupt loop exits retain iterator closing. Explicit `next`, `return` and `throw` keep their two-register windows and observable result objects. Delegation and observable custom protocols use their full iterator methods.

### Private iteration

A direct, single-use call to a capture-free generator can become an ordinary
counting loop. Its body must contain just one `for` with a private numeric
counter, a literal start, a comparison against its sole number parameter,
a unit increment or decrement, and only `yield counter`. The compiler saves
the evaluated parameter once. Loop polls and per-iteration lexical bindings
remain. Aliased generators, added effects, sent values and cleanup code
prevent this transformation.

For `for await...of`, the compiler can prove that an unaliased object
literal defines the built-in `Symbol.asyncIterator` key and returns a fresh
object exposing exactly one method, `async next()`. The method must never
expose its receiver. Only in that case can the loop omit synchronous
fallback and an unobservable `return` lookup. Each step still invokes the
actual method and awaits its result, including completion and rejection.
A result proven to be an ordinary two-field literal with a Boolean
`done` needs no getter dispatch. More general results retain validation,
truthiness and getter ordering. Completed steps skip `value`, and yielded
Promises keep their identity.

### Type tests and checkpoints

Mask bit N selects representation N. Bit 0 selects values outside the listed scalars. An opaque slot can hold a scalar too, so the compiler cannot infer that bit 0 matches a `Dyn` slot. Nullish checks use `0x30`. A strict `typeof x === 'number'` checks `0xffc2`, including every fixed-width primitive. This does not establish ordinary `Number`. Categories sharing bit 0 keep the usual `typeof` implementation.

The [compiler](../../compiler/polls.mjs) inserts a poll at every backward branch destination, including self-loops, and every handler entry earlier than its protected end. No ordinary forward path may exceed 256 non-poll instructions between sites. Disconnected blocks also count. Exception transfer settles the deferred charge. Branch targets, half-open handler ranges and source positions move together. The verifier independently checks the resulting control flow. A poll contributes one budget unit. Native code can batch charges and use additional sites for inlined work.

### Non-null assertions and required keys

`PANIC` accepts precisely three kinds.

| Kind | Message |
| --- | --- |
| 1 | `panic: unwrap of null or undefined` |
| 2 | `panic: reached unreachable code` |
| 3 | `panic: missing required key` |

A source `x!` checks the evaluated value once. Zero, false and the empty string are present. An optional chain can short-circuit before reaching an assertion. The AOT backend may eliminate a check when the independently verified register representation proves presence. See [typed native lowering](aot-abi-v9.md).

For direct member reads through an index signature excluding undefined, the compiler tests the lookup result against undefined and emits kind 3 on absence. Null remains a valid result if allowed by the signature. Declared fields, optional chains and index signatures permitting undefined retain their ordinary lookup semantics. The diagnostic contains no key text.

### Sequence semantics

- [Direct source accesses](../../compiler/sequence-at.mjs) use these instructions for known arrays, tuples and strings with numeric indices or canonical decimal index literals. The compiler evaluates the receiver and index before the right-hand side. Internal lookups, optional chains and array-building helpers keep their existing operations.
- Bracket reads require an integer in `[0, length)`. A stored undefined value is present. A hole or an out-of-range index traps. A write at exactly `length` appends to a mutable ordinary array, subject to the 65,536-element limit and storage quota. Writing past the end traps before mutation. Length changes require an integer between zero and the current length inclusive. The source checker can reject provably unsafe operations before emission.
- `.at(i)` truncates toward zero and adds the current length to a negative result. Omitted indices and NaN select zero. Out-of-range indices, infinities and holes return undefined. Array reads include frozen thread arrays, which remain read-only. Strings use UTF-16 code units and preserve the existing error for a result containing an unpaired surrogate.
- Bounds diagnostics include the index and current length. Invalid truncation reports the requested and current lengths. Both use the [shared fatal diagnostics](../../runtime/src/typed/panic.rs).

### Binary views

Typed arrays, packed arrays and Buffer retain opcode 54 (`BUFFER_OP`). The destination is `a`, the selector is `b`, and `c` encodes the consecutive argument window as `(count << 16) | first`. Selector 36 reads `[view, index]`. Selector 37 writes `[view, index, value]` and returns the assignment value. The loader requires the exact arity and an in-bounds window. Both selectors trap on an invalid element index. View lengths are fixed, so an index equal to the length also traps. Existing view conversion rules, selector 30 for `.at()` and legacy selectors 7 and 8 remain available.

Selectors 38 through 46 and 47 through 55 carry the ordinary view kind for reads
and writes respectively, in the order Int8, Uint8, Uint8Clamped, Int16, Uint16,
Int32, Uint32, Float32 and Float64. Selector 57 covers Buffer writes. A selector
is a specialization hint. Only a successful checked operation followed by an
exact kind and subview check can produce a native window. A mismatched kind,
index or unsafe conversion follows the checked operation. Packed reads and
writes keep exact-width bits, including 64-bit values above the safe Number range.

## Verification

The [compiler](../../compiler/types.mjs) derives representations on virtual registers and allows disjoint live ranges to share a slot only if both the existing allocator constraints and the representation match. It recomputes the table on the final physical code.

When the evaluated arguments already occupy the last contiguous registers in order, the compiler passes that window directly to the call. The result gets a fresh register. Other argument orders still use copies, and canonical property helpers keep their exact instruction sequences. The compiler skips a trailing implicit return only after an unconditional return or throw, when there are no exception handlers and no branch into the epilogue. Both changes apply only to version 38.

The [host verifier](../../runtime/src/typed/verify.rs) derives the same facts from the decoded instructions and constants, independently of the supplied table. It runs after opcode, operand, handler and definite-assignment checks. A slot has one fact across **all** writes, including unreachable instructions. Different facts merge to `Dyn`. An unseeded cycle or unused slot becomes `Dyn`. Changes propagate through moves and arithmetic until stable. Each slot can change at most twice. A differing claim, even `Dyn` substituted for an exact result, is rejected.

| Source of a write | Fact for a successful result |
| --- | --- |
| Direct synchronous parameters and `CALL` results | Verified signature, widened on conflicting writes |
| Captures, receivers, catch slots, both generator resume destinations | `Dyn` |
| `TAG_TEST`, `BOX`, `UNBOX` | `Bool`, `Dyn`, exact requested representation respectively |
| `CONST` | Exact listed scalar representation, otherwise `Dyn` |
| `MOVE` | Source fact |
| `ADD`, `SUB`, `MUL`, `DIV`, `MOD`, `NEG` | `Number` for ordinary numeric inputs. Two strings with `ADD` give `String`. All other cases give `Dyn`. |
| `PRIMITIVE` | `Bool` for comparison operations 12–14, otherwise the selected primitive |
| `VALUE_OP` 64 (string length) | `Number` counting UTF-16 code units on success. The receiver can remain `Dyn`. |
| `VALUE_OP` 211 (literal string switch) | `u8` (representation 6), including the miss ordinal 255 |
| `VALUE_OP` 212 (dense number list) | `Dyn` reference to owner-local list storage |
| `VALUE_OP` 213 (pop with literal numeric default) | `Number` |
| `EQ`, `LT`, `LE`, `NOT`, `GPIO_READ`, `IS_ERROR` | `Bool` |
| `TEXT`, `ERROR_NAME`, `ERROR_MESSAGE`, `BUFFER_TEXT` | `String` |
| `BUFFER_GET`, `BUFFER_LENGTH`, `DATE_NOW`, `MONOTONIC_US`, `DATE_PARSE`, `DATE_UTC`, all forms of `SEQ_OP` | `Number` |
| `SEQ_GET`, `SEQ_AT`, `BUFFER_OP` including selectors 36 and 37 | `Dyn` |
| Remaining writers, including state and heap reads, indirect and native calls, and `AWAIT` | `Dyn` |

### Direct-call proof

Both implementations start with opaque inputs and results. Each of four simultaneous rounds derives register facts from the preceding signatures, merges every direct `CALL` argument by parameter position and merges all `RETURN` sources. Missing or conflicting evidence stays opaque. The final register table uses the fourth round. This bounds proof cost and prevents recursive code from supplying its own evidence. A longer call chain can stay conservative.

Startup, events, bindings, serial and GPIO callbacks, closures, functions taking a receiver or rest parameter, async functions and generators keep opaque user arguments and return types. In each round the compiler and verifier independently merge every `CLOSURE` window into the target's capture prefix. The loader requires the exact capture count at every producer and disallows direct calls to captured functions. At an event boundary captures and application arguments must independently match their expected counts. A proven immutable local scalar may occupy a capture slot directly. Cells, mixed inputs and missing evidence stay opaque. An async resume uses its existing frame.

For [known class instances](../../compiler/direct-methods.mjs) a shared inherited target needs one direct call. With two through eight distinct implementations, the compiler can preserve the original branch selection in a private register and dispatch to direct calls. A private helper whose every caller proves the receiver can receive a hidden selector in its ordinary argument window. It counts toward the 32-slot limit. The compiler preserves receiver and argument evaluation order. A base annotation alone, writable callback fields, open receiver sets, interfering writes and decorated targets retain ordinary dispatch.

A function or method, including an async one, can start with in-place `UNBOX r, r, tag` checks on required, explicitly typed `number` and `boolean` parameters. The compiler selects parameters with scalar consumers whose incoming representation remains opaque after the four proof rounds. It skips known text concatenations and limits added checks to keep eligible scalar call trees within the 128-instruction budget. Each call counts separately. A back edge to the original first instruction skips the entry checks. The interpreter executes these as ordinary checks. An optimized native body can fuse an ordered, single-entry prefix with its initial loads when every inferred kind matches exactly. A mismatch runs only the failed assertion at its original PC, accounting for the prefix through that instruction. For async functions, these checks execute only on fresh entry. The parameter window follows captures and the receiver. Resume uses the verified continuation and saved frame. This local proof leaves the async signature opaque. Generators, rest parameters, destructured parameters, optional parameters and nonliteral defaults disable the required-argument prefix. Captured parameters cannot receive an entry check.

A simple parameter with a numeric or boolean literal default and the matching ordinary scalar type can use a separate check at its binding site. The compiler tests only for `undefined` with `TAG_TEST` (mask `0x20`). A missing argument or explicit `undefined` takes the constant branch. A supplied value goes through `UNBOX` at the original binding, so `0` and `false` survive and `null` cannot select the default. Both paths define the same destination. This preserves initializer order and keeps the raw argument out of the required-argument prefix.

### Scalar reads

A required field, accessor or indexed read can have an immediate in-place `UNBOX` when its declared type and consumer justify an exact scalar check. The compiler uses the field declaration or index signature. This applies inside async functions and to declared fields and accessors read through `this`. Member resolution and overrides are unchanged. An earlier read of a getter cannot establish the result of a later read. A bare optional field or `.at()` may return `undefined`. It never gets an unconditional required-read check. A poll needed to stay within 256 instructions goes before the pair. Both instructions map to the original read.

AOT fuses a private read and check only when its independent analysis selects the exact same native kind. The pair may share a protected region. A getter that throws follows its own exception edge. A jump or exception handler entering the check separately, different handlers or an intervening suspension prevent fusion. If the read succeeds but its result fails the check, the failure belongs to the `UNBOX` PC. The original getter or index operation runs once. For mixed results with no such contract, fixed code can evaluate up to four simple operations on the stored values. It can rejoin a managed terminal path or a loop when no subsequent native instruction can observe an outdated input or output before the next definition. A nonterminal join also requires writeback of potentially managed temporary results at the next effect. A loop-carried value cannot silently reuse stale numeric bits.

### Nullable scalar defaults

In synchronous UVM38 code, `object.field ?? 3` can use a declared nullable or optional number field. A boolean field can use a boolean literal, and `numbers.at(index) ?? 0` can use a plain number array. The declaration must establish the non-null type independently of earlier getter calls. The expression reads its source once.

```text
CALL or SEQ_AT  source, ...
TAG_TEST        missing, source, 48
JUMP_FALSE      missing, present
CONST           result, default
JUMP            done
present:
UNBOX           result, source, expectedTag
done:
```

Mask 48 includes only null and undefined. Zero and false take the present arm. The fixed emitter uses the [producer status](aot-abi-v8.md#scalar-transfers-for-fixed-uvm38-code) for a private, single-entry span. A different non-null type traps at the present arm's original `UNBOX` PC with the test and branch charged. Overlapping live values, incompatible register reuse, intervening polls, additional entries or handlers prevent fusion. Other defaults, including expressions with side effects, retain ordinary short-circuit evaluation. No new package section or instruction is required.

### Local optimizations

Two compiler optimizations run before the final table is written. Straight-line scalar functions can drop redundant copies when each input or temporary is assigned exactly once. At a loop call site, a known synchronous function with a single numeric addition, subtraction or multiplication can be substituted directly, with at most two such sites per callee. Arguments are evaluated once in order. No rest arguments, default parameters, captured values, live receivers or fixed-width arithmetic qualify for this substitution. The interpreter and AOT see the same resulting instructions and budgets.

## Reference lifetimes

Inspect the proposed Rule L release table for a full, verified UVM38 package with the host AOT tool.

```sh
cargo run --quiet -p uvm-aot -- out/example.uvm --describe-lifetimes
```

The command writes JSON and does no code generation. `active: false` means the general Rule L release policy remains disabled. Only the diagnostic emits the full table. The default schedule activates final-use transfers, suspension cleanup and allocation-owner releases (`allocationOwners`). An experiment that released all temporary values individually slowed the ES3C28P benchmark.

The verifier follows fresh container, record, closure and asynchronous roots through assignments. The owner stays alive during calls, and a failed call preserves the old destination if its handler needs it. On normal return or catch entry, dead owners can be released together. The interpreter and LLVM consume the same schedule. Ordinary copies of live sources keep their overwrite or frame-exit lifetime. On speed builds a unique plain JSON object may donate its empty header and up to 256 bytes of empty field storage. Outstanding aliases or weak observers prevent reuse. Every parse still validates the input and receives a fresh logical object and quota charge.

Each function’s `stringMoves` array lists a narrower optimization in use today. The [host verifier](../../runtime/src/typed/liveness.rs) proves that a `MOVE` or `BOX` transfers an exact string into a distinct string or dynamic slot. No reachable continuation may read or overwrite the source or suspend the frame. This includes exceptional paths. The desktop interpreter and ABI v9 transfer the allocation into the destination. Both charge the source bytes until frame exit, including during nested calls, preserving the old quota trap points. Async and generator tails can qualify only after their final reachable suspension. ABI v8 and the ESP-IDF interpreter keep the copy path.

Each function’s `leafMoves` array lists eligible transfers between opaque slots. The same final-use proof applies. The destination must also have a single writer across all reachable edges, including catch and resume writes. This keeps the payload rooted until frame exit or return, even through a chain of transfers. The operation transfers only strings, immutable byte buffers, array buffers, byte views, dates, big integers, sealed scalar records and closed number lists. A view continues to own its backing. General objects, callbacks, promises, resource handles and other values keep normal copy semantics. Both slots retain their original values on an assignment failure.

Each function lists sparse rows. `pc` is the source instruction index. `kill` lists zero-based registers that may own a reference (`Dyn` or `String`) and are dead at that point. Each row applies only on its named path. Empty rows are omitted.

| Point | When a release would occur |
| --- | --- |
| `Entry` | Once on fresh entry, for unused parameters. A loop jumping to instruction zero skips this step. |
| `Normal`, `Jump` | After ordinary completion or a taken jump, respectively. Call arguments remain live through the call. |
| `Catch`, `Unwind` | On transfer to the innermost handler or propagation out of the frame. The success destination is unchanged on failure. |
| `Suspend` | Once the await or yield operand is secured. The frame keeps values needed on either continuation. |
| `Resume`, `Reject` | After writing resume destinations or the catch register for a rejected await. |
| `Exit` | On frame exit after securing the return value or uncaught explicit throw. |

Rows refer to the slots **after** the edge's writes. Assigning into a register already releases its previous value. An input that shares a live destination never causes the replacement to be released early.

### Releases at suspension

After verification, the [host analysis](../../runtime/src/typed/liveness.rs) computes one release mask per reachable `AWAIT` (42), `GENERATOR_START` (62) or `GENERATOR_YIELD` (63) that has dead slots. It covers the whole declared frame, including native scalars, managed references and stale values whose last use was earlier. The diagnostic `Suspend` rows above assume earlier releases and can therefore list fewer slots.

The executor first secures the awaited promise or yielded value. It clears a slot only if every possible continuation either overwrites it before reading or never reads it. Fulfillment writes the await destination. Rejection writes only the innermost handler's catch register, so a catch or finally path can keep the old destination alive. Generator start preserves live inputs. Resuming a yield supplies both the incoming value and its resume kind before branching through the generator's cleanup code.

The desktop interpreter and native executors use these masks with verified UVM38 input. The masks add no bytes to the package. A fixed registration supplies [static rows](aot-abi-v5.md#suspension-masks) for both ABI v9 and legacy lowering. ESP-IDF VM execution has no host proof and skips these releases. [Packing the remaining slots](aot-abi-v9.md#suspended-frame-storage) is a separate storage decision.

## Execution and scope

- The desktop interpreter checks computed writes against their representation by default. A mismatch reports the function, program counter, slot, expected type and observed type. `run --unchecked-types` skips these repeat checks for profiling. Load-time verification still runs.
- The host builder verifies the entire package before deriving an [SFXI fixed image](aot-abi-v5.md). It strips the complete suffix along with instructions and exception records. Fixed firmware omits the register representation table, repeated representation checks and host proof engine. The [ABI v9 typed registration](aot-abi-v9.md) binds the verified representations to the executable fingerprint. The [v4 fixed descriptor](aot-abi-v5.md#fixed-execution-descriptor-version-4) supplies pattern programs, packed layouts and suspension masks. Each tag 8 in the image consumes a table in order. `--legacy-lowering` selects ABI v8 from the same verified input.
- ESP-IDF VM builds consume the bounded suffix and validate its shape and IDs. They discard the claims and execute the checked operations directly. They do not link the host proof engine.
- Opcodes 71, 75–80 and 88, including `CAST_CLASS` (71) and its proof, remain reserved for S2a. The loader rejects these instructions. Broader branch-sensitive proofs, general typed heap access and removing remaining dynamic guards are later stages.

Targeted tests live in [typed-panic-aot.test.mjs](../../tests/typed-panic-aot.test.mjs), [unwrap-compiler.test.mjs](../../tests/unwrap-compiler.test.mjs), [typed-registers.test.mjs](../../tests/typed-registers.test.mjs), [verify_tests.rs](../../runtime/src/typed/verify_tests.rs) and [tests_fixed_aot.rs](../../runtime/src/tests_fixed_aot.rs).

### Static class identities

For a proven unconstructed class, UVM38 value operation 26 accepts a null
initializer in place of a closure. This preserves the class brand and the
prototype links used by static inheritance, `typeof` and `instanceof`.
Operation 27 returns that same marker for a brand check. It cannot be
invoked. A class reachable through construction of a descendant must retain
a callable initializer. The explicit null-prototype marker on an ordinary
object remains `undefined`.
