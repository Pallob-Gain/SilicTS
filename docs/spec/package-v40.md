# UVM40 numeric and record contract

UVM40 is the default package format for [SilicTS numeric types](../numeric-types.md). Both the desktop simulator and native firmware build use the same package. Rebuild older packages from source. The scalar operations follow [UVM39](package-v39.md). Recompile all inputs and regenerate fixed images for this contract.

## Version selection

The package header uses magic `UVMe` and little-endian version 40 in both version fields. Retain the UVM38 instruction width, register table, signatures, feature bits, bounds, definite-assignment rules, checkpoints and exception handling. The package version selects the proof rules. Never apply a UVM40 result rule to an existing UVM38 instruction.

A compiler or verifier derives each register type independently across all writes, including exceptional entries. Direct call parameters and results use the same four rounds as UVM38. Check operand compatibility against the final facts. Serialized assertions and source annotations cannot establish a representation. A successful instruction produces the contracted result. A failed check traps at that instruction before assigning its destination.

## Record layout provenance

In the existing little-endian 16-bit register and signature tables,
bit 15 marks a record. The low 15 bits name the exact record layout
constant. The result of a verified `STRUCT_NEW` can carry this identity.
Moves and direct calls may preserve it only on agreement across all
definitions. Higher constant indices, mixed origins and opaque inputs use
the dynamic representation. Ordinary `BOX` discards the fact.

A descriptor is a fact about the allocation site. It gives no ownership
rights and cannot guarantee that a mutable object is still packed at
a later access. Keep the live field and layout checks until a separate
proof discharges them. The table is re-derived in Rust and compared to
the package before native generation. Neither `UNBOX` nor `TAG_TEST` may
introduce a layout fact. No descriptor indices are interpreted as
scalar tags or scalar mask shifts.

### Private numeric field updates

A synchronous helper or method that updates a field and immediately
returns that field can use the caller's own slot. All uses must resolve
to a known data layout. Arguments finish in source order before the
first field snapshot. Arithmetic keeps the declared storage width,
including the narrowing step of a compound assignment. A retained
receiver uses the checked field store. A wrapper that takes a mutable
receiver cannot substitute a by-value copy of its fields.

The compiler limits this expansion to at most two sites per closed
group and three arithmetic operations per update. A different return
field, a conditional write or an unproved receiver retains ordinary
call semantics. The optimization uses existing instructions and adds
no new address or ownership authority to the package.

## Discarded direct-call results

Only synchronous `CALL` (opcode 33) reserves bit 31 of `c` for a discarded
result. Clear it before interpreting the argument window. The remaining
bits keep the ordinary count and base encoding. No AOT window hint can
originate from a wire flag.

The destination remains a bounded register with the ordinary inferred
return representation. It must be a dedicated sink in a caller that is no
generator. No parameter, catch, resume, source operand or
ordinary destination can use the slot. The independent verifier checks
the full function, including implicit argument reads and unreachable
instructions. All calls to the sink must have proven immediate results
(numeric, Boolean, null or undefined). This keeps reference lifetime,
string quotas and ownership transfers intact.

The interpreter checks the result normally. Native code can omit
publication and reloading of the result. Arguments, effects, call depth,
instruction accounting, exceptions and completion still run in order.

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

Reject generic arithmetic opcodes 4–8 and 13 if either input is known to hold kind 1–9. The one exception is ADD (4) with a proven String operand and a proven integer of kind 1–8 in either order. This operation concatenates the exact decimal representation of the integer and returns a String. A dynamic peer does not satisfy the proof. Opcode 13 has only the input in `b`. Generic ordering (10 and 11) follows the same rule unless either operand is dynamic. A union containing BigInt can use this path. Compare the actual numeric operands at the original instruction and trap on an unsupported tag. Two known machine operands still require an explicit comparison at the verified widths. Keep generic equality (9), including on dynamic registers. The compiler emits explicit conversions to the operation kind for ordinary arithmetic. No implicit common-type computation is required in firmware.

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
| 55 | `b = 3, 28, 29, 33, 47, 48` in, class, object, nullish, array and own-property tests | Bool |
| 55 | `b = 70, 71, 72, 112, 113` text includes, startsWith, endsWith, isFinite, isNaN | Bool |
| 55 | `b = 164, 170, 175, 176, 177` Map and Set delete, collection type tests | Bool |
| 55 | `b = 14, 34, 36` array join, typeof, String conversion | String |
| 55 | `b = 65, 67, 68, 73, 74, 75, 77, 78, 79` charAt, slice, substring, trim, case changes, replace, repeat, fromCharCode | String |
| 55 | `b = 64, 69, 236` string length, indexOf, UTF-8 length | `i32` |
| 55 | `b = 237` character at a UTF-8 offset | String |
| 81 | Direct index of a register proven to be a String | String |
| 55 | `b = 66` charCodeAt | `u16` |
| 55 | `b = 110, 111` imul, clz32 | `i32` |
| 55 | `b = 35, 96..109, 114, 115` Number conversion, the other Math functions, parseInt, parseFloat | Number |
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

Selector 30 takes an `i32` relative index and returns the view's element
or `undefined`. Its optional result stays dynamic. Built-in iterator keys
and Buffer byte counts, offsets and comparison results use `i32`. DataView
setters do not return a byte offset.

Earlier load selectors 7, 26, 32, 36 and 38–46 remain dynamic. Their runtime operands or width hints alone cannot authorize a typed load. Selector 56 stays reserved.

## Dense lists

A closed list of `f64` uses `VALUE_OP 212`. Selector 219 constructs a list of one of the other nine kinds from a positive-zero exemplar of that kind and an optional preallocated length. The compiler supplies an `i32` count. The runtime checks the exemplar, length, allocation quota and element kind on writes. A slot stores the element's native 1, 2, 4 or 8 bytes. Managed quotas still charge 28 bytes per list plus eight per element. An alias retains the same backing and element kind. Binary64-only AOT windows cannot borrow these other lists.

The compiler decides this for the whole program. All variables, parameters, results, captures and fields that can hold the same array form one set. The set is compact if every producer makes elements of one machine kind and every use is an indexed read or write, length, push, pop, truncation, for-of, a callback method, a search, a synchronous copy into a view or a [numeric spread](#numeric-spreads). Any other use keeps general storage for the whole set. The package does not record the proof. A loader checks the element kind of each write, and an indexed read keeps its exact check in the bytecode.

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

The compiler uses an `i32` counter for numeric array and view copies. A typed view load supplies the element kind. A dynamic slot needs a matching unbox before a width change. Eligible short literal spreads emit their elements in order without an intermediate list. A source with an iterator of its own keeps it, and the compiler converts each yielded item.

## Numeric bindings and collections

For a private, synchronous function with a closed set of direct calls, the
compiler can supply an omitted numeric literal default in the call window.
Supplied arguments must exclude `undefined`. An escaping function, a spread,
or an effectful default keeps its ordinary parameter initialization.

A required scalar parameter without a proven type is checked once, before the
body. The `UNBOX` loads it into its local, which has that exact type if every
other write agrees. The argument slot itself stays opaque.

A direct call of a function, method or accessor passes the captures of its
callee as the leading arguments of `CALL`. A variable that can change is
passed as its cell, so argument evaluation and the callee see one storage.
Captures, the receiver and the parameters share the limit of 32 slots. A
function that is also stored, compared or handed on has a closure too, and
other calls use this closure. Then the types of its parameters stay opaque.
A call without room for the captures uses the closure as well, and so do the
calls in a function which would otherwise need more than 256 registers.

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

A nonempty layout may consist entirely of kind 13 fields. It has zero
scalar bytes and the same checked root ordinals as a mixed layout. Such
objects always use a traced owner, including when the constructor omits
an optional argument. The field still exists with value `undefined`.
Sealed scalar allocation and scalar address leases exclude all root slots.
A field position is a hint only. Generated access verifies the actual key
and kind before accessing a root.

## Native interfaces

The [native library ABI](native-library-abi-v2.md) keeps its existing wire tags. The caller converts arguments before calling, using the declared parameter to choose the precision of a Math expression. After the compiler checks the signature it emits a checked result conversion for an opaque numeric reply. The loader checks the independently inferred argument kinds and adjacent result checks against the resolved registry before startup. Dynamic arguments still require a checked boundary.

Field storage code 10 is normalized to the existing binary64 field tag 11 while reading the layout and field instructions. The instruction kind, field tag, register representation and foreign ABI tag are separate namespaces. Only UVM40 uses this normalization.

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
lists use the same lane widths, preserving float bits and signedness.
The optimizer rejects unsafe owner changes, alias writes, releases, calls,
suspension and alternative entries. Instruction accounting and scheduler
checkpoints remain active. These optimizations add no package fields.

## Scalar await results

For UVM40, a successful `AWAIT` of a bare Number, Bool or numeric
primitive of kind 1 through 9 preserves that exact representation.
Both the compiler and verifier track the source as a dependency through
moves, loop edges, overlapping writes and catch destinations. Pending
evidence must propagate before either side commits the final table.
A missing proof, a Promise or an incompatible write requires `Dyn`.
An annotation on a Promise cannot prove the representation of its payload.

The Promise of a direct call has such a proof. If every value that reaches the
operand of an `AWAIT` is the result of an `ASYNC_CALL`, or a `MOVE` of one, and
all these functions return the same known representation, the `AWAIT` delivers
it. Null and undefined count as unknown. The signature result of an async
function stays `Dyn`, because its caller receives a Promise. The type rounds
keep the delivered representation beside the signature, and a `RETURN` of
another async call gives none.

`ASYNC_CALL` passes its argument window like `CALL`. The parameters of an async
function therefore have the joined representation of all their arguments, as
long as no closure, host callback or generator can enter the function.

This rule supersedes the older unconditional dynamic result for this
opcode. The wire format stays the same. Rebuild affected packages and
their native images together because the verifier checks exact claims.

## State loads

A `STORE_STATE` whose value has another type than the state traps before it
writes. The type of a state is therefore the type of its initial constant for
the whole life of an application, and a reset stores that constant again.

For UVM40, a `LOAD_STATE` has the exact representation of the initial
constant: Number, Bool, String or a numeric primitive with its width. A state
that starts as null or undefined keeps `Dyn`. The compiler and the verifier
both derive the fact from the state table and the constant pool, never from
the declared type. This rule supersedes the older dynamic result for this
opcode. The wire format stays the same. Rebuild affected packages, because the
verifier checks exact claims.

## Captured variables

A `CELL` holds one captured variable. The compiler and the verifier find the
registers that can hold the same cell: `MOVE` copies it, and direct calls,
async calls, generators and closures pass it in a window. All registers that
these steps connect form one class. A class is closed if its cells are only
created by `CELL`, copied, passed, read by `CELL_GET` and written by
`CELL_SET`. An argument from the host, a caught error, an indirect call and a
missing argument leave the class open.

All writes of a closed class are known. A `CELL_GET` from it has the join of
the types that `CELL` and `CELL_SET` store. A variable that can hold null or
undefined keeps `Dyn`, and so does an open class. The result is the least
solution over the whole program, inside each of the four rounds of the
signature proof. A register that holds a cell shares its slot only with cells
of the same type.

A read before the first write still traps. The type describes the value of a
successful read.

The compiler passes the value itself, without a cell, if every use of the
variable follows its only assignment. Such a capture has the type of its value.

This rule supersedes the older dynamic result of `CELL_GET`. The wire format
stays the same. Rebuild affected packages, because the verifier checks exact
claims.

### Known functions of a callback

Two instructions let a program call a callback directly. Both name a function `K`
of the package.

| Opcode | Operands | Result |
| --- | --- | --- |
| 85 `FUNCTION_TEST` | `a = (b is a closure of K)`, `c = K` | Bool |
| 86 `CLOSURE_CAPTURE` | `a = capture i of b`, `c = i << 16 \| K` | the type of parameter `i` of `K` |

`FUNCTION_TEST` never traps. It is false for every other value: null, undefined, a
closure of another function and a function of the runtime such as the `resolve` of a
Promise. `CLOSURE_CAPTURE` traps with "closure capture count mismatch" if `b` is no
closure of `K`. So the instruction proves its own claim, and no rule asks for a test
before it. A package is refused if `K` is no callable function or if `i` is not one of
its captures.

A closure of `K` can only come from a `CLOSURE K`, and the `i`-th value of that
instruction is parameter `i` of `K`. The result of `CLOSURE_CAPTURE` therefore has the
type that parameter `i` had in the previous round of the signature proof. The proof
of cells joins the result with that parameter: both hold the same variable. A captured
variable keeps its closed class and its type.

A `CALL` or `ASYNC_CALL` of `K` can pass such a capture back at slot `i`. This
adds no new value to the parameter, so the signature proof ignores that argument. It
does so only if the last write of the window slot before the call is `CLOSURE_CAPTURE`
with the same `i` and `K`, in the same stretch of code without a jump target or the
start of a handler. Every other argument counts as before.

The compiler uses both in [callback-targets.mjs](../../compiler/callback-targets.mjs).
It asks the type flow which functions a call can reach. In code that runs in a loop it
emits a test and a direct call for up to four functions, elsewhere for a single one.
The original `INVOKE` or `INVOKE_METHOD` stays as the last choice:

```text
FUNCTION_TEST t, h, K ; JUMP_FALSE t, next
CLOSURE_CAPTURE window, h, 0 << 16 | K ; MOVE and CONST undefined for the parameters
CALL result, K, window ; JUMP done
next: INVOKE result, h, arguments
done:
```

The flow is only a hint. The test decides while the program runs, so a wrong or
missing function changes the speed and nothing else. The direct call passes undefined
for missing arguments and drops further ones, as `INVOKE` does. Functions with a rest
parameter, generators and calls with a spread argument keep the general call.

### Expanded methods

The compiler can [expand a small method](../classes-guide.md) at its call. The
references which the method held then stay in registers of the caller. Bit 3 of
the signature flags marks a function that contains such a body. A call that
selects one of several functions by its class or closure can have an argument window
for each of them. The bit marks such a function too, because the windows that did not
run would keep old arguments. It is invalid together with the generator bit. The mark changes no type and proves
nothing. It asks for [early releases](aot-abi-v10.md#releases-of-expanded-methods),
which both executors derive from the verified code.

## Implementation boundary

The [compiler](../../compiler/types.mjs) and [Rust verifier](../../runtime/src/typed/verify.rs) derive the register table independently. Both check the final operand facts after signature propagation. An `UNWRAP` on a register proven always null or undefined has no successful result. Both proofs conservatively mark that register dynamic and propagate again. This retains the assertion trap at its original location and leaves consumers checked. The [bytecode tests](../../tests/numeric-bytecode.test.mjs) also cover contradictory unguarded operands.

The [expression emitter](../../compiler/numeric-emission.mjs) selects floating operations at the checked width. Nullable equality evaluates both operands once in source order. If either operand is absent, strict equality compares tags and loose equality accepts any pair of nullish values.

Run `node tests/numeric-machine-preview.mjs` from the project root with the host C++ and Rust tools, pinned Clang and cached Cargo dependencies. Despite its historical filename, the probe uses the default SDK and runtime. It compares the interpreter, LLVM O0 and O2, and fixed-shape O2 with C++ bindings, including instruction counts. It also checks pointer-sized signatures for both target widths. This host check does not establish MCU timing.

### Fallible machine parsing

`VALUE_OP` (55) selectors 226 through 235 parse a complete string. Subtract
225 to obtain the storage kind, in order `u8`, `i8`, `u16`, `i16`, `u32`,
`i32`, `u64`, `i64`, `f32`, `f64`. Pointer-sized aliases use the selected
target's storage kind. Selectors 226 through 233 accept one extra argument,
an `i32` radix or `undefined`. Floating selectors take only the input string.
An invalid spelling, invalid radix or integer outside the destination range
produces `undefined`. Malformed operands trap. The verifier must preserve
the optional result until a successful presence check. See the
[numeric guide](../numeric-types.md) for the supported input syntax.

The source compiler can replace pure literal inputs with the exact constant.
Dynamic inputs select the numeric parser at link time. The integer path never
uses a binary64 intermediate. The binary32 path rounds directly to its target.

### Text cursors

Selectors 236 and 237 step through the characters of a string. The compiler
emits them for `for (const c of text)` when the source has the type `string`.
No application call names them. The loop holds the string, a byte offset and
the byte length, so it creates no iterator. It keeps the string it started
with when the body assigns the variable.

236 takes a string and returns its UTF-8 length as an `i32`. 237 takes a
string and an `i32` byte offset. It returns the character that starts at this
offset. An offset outside of the string or inside of a character traps. The
next offset adds the UTF-8 length of the returned character. Firmware links
both only with the `text-cursor` feature, which reachable instructions select.
