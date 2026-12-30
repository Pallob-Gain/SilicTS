# AOT ABI v10 target layouts

## Current boundary

The host and firmware builders use ABI 10 for verified UVM40. The
[application calling convention](aot-abi-v9.md) is unchanged. The typed feature
word requires TYPED (1) and STRINGS (4), plus HEAP (2) for typed heap operations.
The runtime accepts exactly 5 or 7 and checks them against the verified program.
Rebuild artifacts from earlier package formats, including UVM38 with ABI v10. The raw, unlinked IR API does not require the C prelude.

Compilation checks numeric payloads, empty slots, slot stride and invocation
offsets against the actual runtime. Direct string operations require a verified
representation or a successful tag test. The buffer and view rows remain reserved.

## Checked async scalar writeback

For a verified numeric or boolean destination, the fixed emitter may use
`uvm_aot_unbox_scalar(ctx, a, b, c, tag, out)` with the same calling
convention as `uvm_aot_primitive_scalar`. Operand `c` is the package
representation ID for opcode 70. The separate `tag` uses scalar ABI IDs.
The check runs once at the original PC. A type violation traps before
changing the destination or output. On success the caller consumes the
returned bits directly. The source and destination must be distinct.
In-place validation keeps the original opcode. Rebuild the native runtime
and the application together. No frame header or wire layout changes.

## Proven scalar Math

[UVM40](package-v40.md) selects numeric operations at the proven width.
For example, an eligible `Math.abs` call on `f32` can return a single-precision
value directly. An explicit `f64` context can select the binary64 path.
Preserve the required handling of signed zero, infinities and NaNs. Mixed
register use and unproven inputs retain checked operations.

## Fixed strings and invocation

SFXI v7 omits the board capability table, driver hashes and validation limits.
The host checks this policy in the full UVM40 package before deriving the
fixed image. The device keeps the selected buses, pins, touch connection,
orientation, display, storage and audio settings. Rebuild the fixed image
and its registration together. The public package format is unchanged.

The SFXI v7 image aligns each string record on a four-byte boundary after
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

The verifier proves a Boolean result of comparisons, NOT, truthiness and type
tests for every operand. A comparison with a proven `null` or `undefined` and a
type test read the live slot tag. For machine values they also read the kind in
the next byte. With any other unproven operand the helper runs once at its
original position, then the Boolean is loaded from its slot. The destination
stays native in both cases, so later joins, copies and branches need no helper.

### Writes and concatenation

For a constant store or a plain copy the compiler proves the destination
is fresh or restricted to strings. The owner is retained before the old
owner is released. Transfers and ambiguous overwrites still use the checked
operation. Only twelve inline bytes or the pointer word are copied.
A store of the record that the slot already holds changes nothing. Any other
text replaces the reference without a comparison. Only a longer text needs
the quota check.

A native join reads both operands before changing a slot. A complete match
keeps the previous destination. Results up to six bytes can live inline.
Reuse of an existing allocation requires a unique owner, sufficient capacity
and either disjoint input slots or a left-hand append with a separate suffix.
All other joins construct a fresh owner before retiring the old one.

A fixed synchronous loop may reuse the result of a verified string pair
after the first successful join. Track both input slots and the distinct
output. Invalidate on any possible write, transfer, release or catch binding.
A repeated join with these owners would take the identical-byte path
before the quota check. Keep the original charge, PC and poll. Never infer
that the result and either input are the same owner.

A frame charge increase must succeed before a write. A positive status traps
at the original PC without retrying. A declined join leaves the old slot and
charge unchanged. A unique append that outgrows inline storage can reserve
a small amount of extra capacity. On allocation failure it retries at the
exact size. This never increases the logical string quota.

Numeric joins preserve the source width. The [native formatter](../../aot/prelude/uvm_prelude.c)
handles small integral binary32 and binary64 values directly. It can also
print exact binary fractions with reduced denominator at most 64 when the
complete decimal fits its conservative digit limit. It uses a stack buffer.
All other cases keep the source-width shortest-roundtrip formatter.

A fixed body can store one pending native operand of a join straight into its
frame slot. The verifier must prove that this register only ever holds that
scalar, so no old value needs a release.

### Characters

A fixed body reads one character without a runtime call. Outside of the
[loops below](#texts-of-a-loop) `uvm_str_at` serves
an index and `charAt`, `uvm_str_code` serves `String.fromCharCode` with one
integer of at most 32 bits, and `uvm_str_next` is one step of a text loop.
`charCodeAt` reads its unit in place. An index is a UTF-16 position, so the
first two need a text whose byte and unit counts are equal, or a unit below
128. Every other input declines before a write, and the checked operation
repeats the read. The checked operation also reports each trap.

The result always fits inside of its slot. When the slot already holds one
inline byte, only that byte and the hash change. Its charge is the same and
it owns nothing. Every writer clears the unused inline bytes. All other old
values go through the ordinary replacement above.

A value operation, native call or buffer operation can have a verified scalar
result without a scalar entry point. If native code needs that kind, it loads the
result from the frame slot after the call has returned OK. The verified tag is not
tested again. Iterator steps and operations that can unwind or suspend are excluded.

A native scalar with a permanent frame slot is written there directly before
a helper that needs the frame. The verifier must prove that the register only
ever holds this scalar kind. Other slots use the setter, which releases an
old owner.

### Texts of a loop

A comparison with a literal needs no copy of it. `uvm_str_is` gets the length
and the first eight bytes as constants. It tests the length first. A literal
of more than eight bytes also compares the pointer, then all bytes.
`aot/src/scalar/texts.rs` plans these comparisons for the whole body and the
rest of this section for loops.

**Windows.** A loop that reads characters, code units or lengths opens the
text once. The locals `text_data`, `text_ascii`, `text_units`, `text_bytes`
and `text_open` of a register hold its address and its counts. `text_ascii` is
zero unless all characters are ASCII, so each other text takes the checked
operation, which also reports each trap. The address can lie in the frame or
in the record of the text. Both stay valid because the window ends

- at each write, release or transfer of that register,
- at each operation outside of `keeps_windows`. These are the ones that can
  move the frame or run code of the program: calls, suspensions, allocations
  of objects and unknown accessors,
- before another body runs in this frame.

No text changes in place while two slots or a slot and a window name it. The
append in place needs a register that owns the text alone, and it writes this
register. A body that resumes starts without a window.

A character that only comparisons, lengths and assignments read has its code
in the local `text_code`, or -1 for a text that is no single ASCII character.
Its slot is only written if another operation reads it.

**Rows.** The frame accounts for the bytes of each text slot, so a literal that
native code compares directly still changes this account. `uvm_text_rows` holds
up to eight registers whose text only native code reads. `held` is the length
of the text in the slot and `want` the length that the interpreter would
charge. `held` is -1 for a slot that owns something. Four rules keep this
exact:

- A row may differ from its slot only after the storage check has found free
  space for 64 bytes in every row (`UVM_TEXT_ROOM`). No row can wait with a
  longer text. The difference can therefore never hide a storage error.
- A waiting row owns nothing. Its slot has an inline text or an immortal
  record, and the literal is one of these as well. A literal with a counted
  record takes the ordinary store. `uvm_str_follow` can write the slots later
  without a count and without a check.
- Each operation that can use storage, read the account or the slot, suspend,
  leave the body or run other code first calls `uvm_str_follow`. Only
  operations in `keeps_room` do none of this. They work on scalars alone.
- The first literal that finds no known row takes `uvm_str_hold`. This is the
  ordinary store with its storage check, so a storage error has the position
  of the original instruction.

A checkpoint, a collection and each checked operation can change the known
free space. They clear `room`, and the next literal checks it again.

A captured variable that a loop reads and assigns stays in its cell.
`uvm_str_get` takes the place of `CELL_GET` when only comparisons and lengths
read the register and nothing can write the variable before them
(`Place::Variable`). They read the cell itself. `uvm_str_set` takes the place
of `CELL_SET` for a literal. The runtime keeps an upper bound of all retained
bytes and only checks a store that can raise it. `covered` is the length of
the longest text of this variable that the bound surely includes, because the
variable had it since `room` was set. A longer literal takes the checked store.

**Pieces and searches.** In a loop, `slice` and `substring` call `uvm_str_cut`,
`indexOf` and `includes` call `uvm_str_find`, and `startsWith` and `endsWith`
call `uvm_str_fits`. These functions take the addresses of the texts and native
places. Nothing stores or frees a text while they read. `uvm_str_cut` copies a
piece of at most six bytes into the slot and joins a longer one like `ADD`,
with the same storage check. If the slot of the result has the text itself, the
piece gets a record of its own before the old one is released. A search counts
UTF-16 units. A place inside of a text with other characters than ASCII takes
the checked operation, and so does each value that is no text. Both forms poll
the collector first.

`uvm_str_whole` reads the value of `parseInt` for a decimal integer with at most
nine digits. Every other text, also `-0` and a hexadecimal one, takes the checked
conversion. The radix has to be a literal ten or missing.

The `length` of a register without a proven type tests its tag first in a loop.
A text then needs no call.

**Switches.** A `switch` with a table reads a waiting character from its local.
Each one-character case is a case of the native `switch`, because the table has
one possible place for each such text. A copy of the character for the arguments
of the switch stays in a local as well. The switch reads a captured variable in
its cell, under the same rule as a comparison. An input without a proven type
tests its tag, and another value takes the default case.

If another lowering takes over an instruction of this plan, the emitter plans
the body again and leaves this instruction alone.

### Results without a register

A synchronous fixed body can end with
`uvm_aot_return_scalar_counted(ctx, kind, bits, executed)`. It has the same
accounting as `uvm_aot_return_counted`. The value never enters a managed
register, so all live roots stay in place until the frame exits. The emitter
uses it for a result that is a native local with a verified representation.
Kinds 1 through 12 are the scalar ABI IDs with canonical bits. Kind 13 with
zero bits is `undefined`, for a `RETURN` that only the `CONST` right before it
can reach. Every other pair traps.

## Retained scalar construction

In fixed firmware the emitter can pair an adjacent `STRUCT_NEW` and
`SEQ_SET` when the result is consumed once and the index is a private
signed integer. Any alternate entry, checkpoint, release or pending
read check between the two prevents the pairing. Both original PCs and
instruction charges remain visible.

`uvm_aot_try_emplace_scalar(ctx, dst, layout, array, index)` takes a context
pointer and four 32-bit words. A null result leaves the array untouched.
The emitter then runs the original allocation and indexed store. This
covers growth, invalid indices, a live destination, collection pressure
and unstable external storage.

On success, the slot owns a new identity. An alias of the old element
still sees its previous contents. The returned pointer is valid only
for immediate initialization of the new scalar payload. Complete every
field write before a call, trap, poll or other observable operation.
The emitter skips the already performed transfer. This optimization
uses ordinary reference counts and is independent of D7.

### Construction without a scan

`uvm_aot_alloc_scalar` compares the layout constant of the record with
the constants of the last two descriptors. If one matches, it takes a
body without reading the layout. The conditions are those of a
[record page](#record-pages). In every other state the checked
allocation runs, so a quota stops the same record as in the interpreter.

Bit 17 of the destination (`RETIRED_DESTINATION`) says that the old value
of the destination is dead. The call then replaces the
`uvm_aot_release` before it. The checked allocation releases the old
value before its first check, at the point where the interpreter does.

### Memory of a replaced record

A record that is overwritten can give its memory to the record that
replaces it. The runtime alone decides this, from the reference count:

- `uvm_aot_alloc_scalar` reuses the record in its own destination.
- `uvm_aot_place_scalar(ctx, dst, layout, owner, field)` reuses the
  record in a captured variable (`field` is `PLACE_IN_VARIABLE`) or in a
  managed field (`field` is the operand of the `FIELD_SET`). It stands for
  `STRUCT_NEW dst` and the store behind it. If the old record has another
  owner, it puts a new record there.
- `uvm_aot_place_record(ctx, dst, layout, inputs, owner, field)` does this
  for a class instance with a prototype, and for a record whose fields are
  in the frame. It writes the scalar fields itself and returns one.
  `uvm_aot_struct_new` reuses the record in its own destination.
- `uvm_aot_place_fields(ctx, dst, layout, prototype, owner, field)` does
  it if all fields are in native locals. `prototype` is the first input of
  the `STRUCT_NEW`, or `NO_PROTOTYPE` (all bits set) for the literal undefined.
  It returns the address of the fields, and native code writes each of them
  directly behind the call.

The old record needs a count of exactly one and the same layout. An
instance also needs the same prototype, only the weak reference of the
registry, and no private, symbol or constructor data. Null or zero
declines and changes nothing that the program can see. Both instructions
then run on their own.

`this.at = this.at.plus(v)` reads the old record into a register first, and that
register would count as an owner.
[replaced.rs](../../runtime/src/typed/replaced.rs) therefore plans a release of
each dead register that can hold the record of the same variable, field or
destination, directly before the `STRUCT_NEW`. If a loop around it never fills the
register again, the release stands in front of that loop. The interpreter follows the
same rows.

The interpreter holds the old and the new record for a moment. A helper
therefore declines unless there is room for both, by the conditions of a
[record page](#record-pages). Charges, positions and the instruction that
reaches a limit stay the same.

The emitter pairs the two instructions only if

- they are adjacent and no other path, release, checkpoint, read check or
  scalar writeback lies between them,
- the store takes the record from `dst` and `dst` is dead behind it, and
- `dst` is not one of the inputs that `uvm_aot_place_record` reads.

A destination that is written is never a lent argument, so its count is
complete. The address of `uvm_aot_place_scalar` has the rules of
`uvm_aot_try_emplace_scalar`.

A loop can keep the address of `uvm_aot_place_fields` and write the next record
without a call. The answer of the runtime depends on the owners of the record,
its layout and prototype, the storage in use and a requested collection. The
emitter keeps the address (`Constructors::keep` in
`aot/src/scalar/construct.rs`) only if no instruction of the loop can change
one of them. So the loop has nothing but native scalar work, jumps, `POLL`,
scalar field accesses, copies of null and undefined, such replacements, and
[records of captured variables](#records-of-captured-variables) without an
owner of their own. The prototype must be the literal null or undefined, because
an instance also counts as an allocation of the collector. A checkpoint only
charges instructions and looks for a stop request, so it changes nothing here
either. The address ends where one of the replacements or loans needs its
general form, and at each instruction outside of the loop.

### Adjacent scalar stores

`uvm_aot_try_emplace_run(ctx, dst, layout, array, index, stride)` accepts
five 32-bit arguments after the context. The stride is the complete
aligned payload size in bytes. Compiler and runtime share
`SCALAR_RUN_LENGTH` (eight). A null result resumes the current single
store with no change to any destination. Success installs eight fresh
identities with ordinary alias counts in eight occupied scalar slots.
Generated code initializes the adjacent bodies before any call, trap,
or observable boundary. The pointer expires after initialization.

The compiler proves a single-entry, ascending signed 32-bit loop with a
stable target and bound and a step of one. Everything else in the loop is
native scalar work which cannot trap. It may compute any scalar field
value, and it may carry a local from one record to the next. It may also
access [captured variables](#captured-variables) inline. The group
repeats this work for each record in its original order, so every local
has its ordinary value afterwards. Calls, managed reads, checked division,
checked conversions, inner branches, catches, extra releases and interior
checks exclude the group. So does a local which a skipped operation would
have written to the frame, unless the loop defines it again before the
next effect. Managed literals and copies are not repeated, because each
would assign the value that its register already holds.

At the first construction, R instructions remain in the iteration. For
loop width W the last skipped poll would observe the current count plus
R + 6W. The group may run only if that poll would also proceed without a
checkpoint, so W is at most 35. The emitter charges 1 + 7W and resumes at
the ordinary final increment. The runtime checks the stride,
quota, pressure, and each destination before the first replacement.
A proven complete run can start the first page even if all eight
destinations share one original identity. The runtime borrows every
destination before reserving the page and replaces only scalar bodies.
It still releases each old reference, including repeated aliases.
A full page has no unpublished slots and leaves any partial page intact.
Short tails, partial arrays, and unstable owners retain individual stores.
The package format and the budgeted executor are unchanged.

## Constant lists

With `uvm-aot --flash-lists` fast-only code keeps the elements of a list
literal in flash when four or more machine constants of one kind follow its
`VALUE_OP 219` directly and nothing in the program can change that list. The
list then borrows its elements from the image instead of copying them to RAM.
`f64[]` uses a different list and is built as before.

The runtime code for such lists costs a fixed amount of flash. The emitter
therefore builds every list as before if all these literals of the program
hold fewer than 64 elements together. The firmware option is off by default,
because reading the elements from flash has not been measured on a board.
`flashLists` in `firmware.json` records it, and `verify-firmware` re-emits the
package with the recorded value.

The proof covers the whole program and uses only verified IR. It follows
the list through registers, captured cells, closure captures, direct calls
and returns. Reading an element or the length keeps the proof. Every other
operation ends it: a store, a push, a comparison, a search, a property or
module slot, a native call, an exception, a suspension result, or a function
whose callers are not all known. Loops may then read the elements through
the ordinary list windows, because no store can use a window of this list.

`uvm_aot_list_table(ctx, table, list, value, length)` runs the complete
literal. `table` is an immutable `ListTable` record with the elements in
native order, the PCs of the `POLL` instructions inside the literal, the
element count, the constructor's PC and the element kind. `value` and
`length` are registers of the last push. They hold no storage and are dead
after the literal, like every other register that the literal writes.
Before the call, generated code writes back every native local that is still
read later and that an instruction of the literal would have written back.
Later code, such as a suspension, relies on those frame slots.

The list counts as one container and charges its ordinary 28 bytes plus
eight per element, although no element is in RAM. Identity, release and
quota decisions are the same as for a list that owns its elements. The
helper serves a pending collection first, as the constructor does. If the
new storage could then request a collection or exceed a limit, the helper
builds the list from the constants one push at a time. Collections and
traps thus occur at their original PCs. On success the caller settles its
earlier charges at a checkpoint and charges the literal's instructions. On
failure the helper has already charged those that ran.

The builder enables the runtime feature `flash-lists` only when the IR
declares this helper. The interpreter and budgeted code never use it.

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

All targets are little endian. The emitter takes the byte order from the target
triple and rejects any other target, whatever the compiling host. The common C
header has a 32-bit reference count at byte 0, a 16-bit kind at 4 and 16 bits of
flags at 6. String, bytes, backing
and view have kinds 1 through 4. Kinds 5 through 15 are reserved. Class IDs
start at 16. Only string allocation and final release are implemented here.

Bit 31 of the count marks immutable, immortal storage. Neither retain nor release
writes an immortal header. All other references belong to one execution owner.
Rust `KRef` uses raw pointer operations, cannot cross threads and transfers one
count when converted to or from a raw pointer. Each copy owns a count. The last
release frees once. A count of one only permits mutation after all borrowed
views have ended. Thread messages still transfer owned data. An exhausted
mortal count cannot become immortal. Retaining zero or overflowing the
31-bit count is a fatal ownership invariant violation. The final release
reads allocation metadata and frees without first storing zero.

For a fixed UI, registration emits `FixedWidgetLinks` from the checked binding
and event rows. Rust constructs the dispatch slices at compile time. Text
bindings precede reactive properties in their original order. Widget and
function IDs, duplicate event targets and property codes are checked during
construction. On the MCU the slices are borrowed across mounts. Visibility,
widget state and dependency bitsets remain private to each owner. The image
keeps its existing section offsets and identity.

D7 receiver borrowing is an opt-in host compiler transformation and adds
no ABI field or opcode. The checked package supplies liveness candidates.
The AOT verifier checks the actual receiver definition, physical slot
writes, incoming transfers, release masks and lifetime independently.
A fresh record can feed one or more checked scalar field reads within
nine instructions of the copy. Intervening instructions must be reads of
that same receiver or scalar setup in storage-free slots. Setup includes
constants, copies and total binary arithmetic (opcode 60 selectors 1–3
and integer selectors 7–9). Negation and integer complement (6 and 15)
also qualify when the unused upper operand is zero. Both proofs require
matching physical operand and arithmetic result kinds. Comparisons
(12–14) require matched operands and a boolean result. Kind zero denotes
binary64 only under the machine-number contract. A conversion,
division, unknown operand or reference invalidates the entire loan.
The original copy becomes a charged no-op and each read uses the live
owner directly. The audit checks every read at its own PC. Reconstruct each basic block from its incoming jump
targets and terminators. A loan and every receiver alias back to the fresh
allocation must lie in one block through physical expiry. A consuming
transfer may establish an alias only on its receiving side and only with
the matching release row. Outside the entry prefix a release mask must
also prove the prior destination empty at the copy. No outstanding previous
payload, unknown receiver, handler, join or suspension may cross a loan.
All original instruction positions and release rows survive.

The `ownership-audit` feature adds host interpreter shadow counts. The
[isolated Windows x64 audit](../../tools/check-ownership-asan.mjs) requires
mutation rejections and probes real field addresses in the selected LLVM
functions under AddressSanitizer. Both the generated application and its
Rust runtime use ASan. A second run adds width-matched probes of the
selected field addresses at their original read PCs. A separate ASan harness exercises scalar page allocation, sparse drops
and last-alias releases with the firmware reuse feature. Dependencies and the
shadow interpreter remain outside ASan. At each selected read the audit
compares the real native count and owner identity before and after the
field access and checks the count against the interpreter's shadow.

1. Run `node tools/check-ownership-asan.mjs --prepare` to produce an
   isolated trial emitter. It accepts only the exact bytes of the
   ES3C28P ownership benchmark for a fixed firmware trial.
2. Include `ownership` in the board kit's `controls` list. The kit
   validates the compiled package, the mixed, repeated, conditional and
   grouped read checksums for 27 rounds, the overall session and Display restore.
   Both emitters must select at least two distinct reads after scalar setup
   from a single verified receiver copy with the same owner.
   It saves local evidence only after a successful live run.
3. Run `node tools/check-ownership-asan.mjs --enable` after device parity.
   A separate production tool must reproduce the audited LLVM. Production
   use requires an explicit matching proof for typed, fixed LLVM emission.

`SILICTS_D7=1` selects that emitter for fixed-shape builds. Verification
rechecks the sources, host and ESP toolchains, emitter, sealed firmware,
device record, serial capture and local receipt. Ordinary builds leave
borrowing off.
A changed input requires fresh evidence. No sanitizer or shadow-count
instrumentation is linked into production firmware.

A string has the common header, then three 32-bit words at 8, 12 and 16 for
byte length, UTF-16 units and FNV-1a 32 of the UTF-8 bytes. Bytes begin at 20.
Flag bit 0 means the hash is pending. That word is opaque until the runtime
computes the complete hash. Long JSON strings may enter this state without
hashing any bytes during decoding. Bit 1 identifies a validated unescaped
JSON string body. Only the JSON decoder may set it on a newly owned
string. Rust and C clear it on every in-place payload change. A subsequent
decoder may share that string after checking both quotes, the byte budget
and exact payload equality. Flash and inline strings never carry this flag.
The flag participates in the layout fingerprint. Bits 2 through 15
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

### Releases of expanded methods

A return drops the references of a frame. A method body
[expanded in its caller](package-v40.md#expanded-methods) has no frame, so the
host plans extra release rows for the marked function in
[expansion.rs](../../runtime/src/typed/expansion.rs). The interpreter and the
native code use the same rows, and the storage quota sees the same values.

A row lists dead registers. It stands before the next instruction that can
allocate, charge text or run other code. An operation that the planner does not
list counts as one. A register needs no release if

- the value belongs to an input slot that is never written,
- a register that stays live after the instruction holds the same value,
- or the value was loaded from an object that is kept in one of these ways and
  no reference was stored since the load.

Text registers are charged one by one, so a copy does not count for them. New
text can reuse the storage of the text in its own destination, which is
therefore not released first. Constants of at most 64 bytes stay.

A dead value from before a loop is released once, in front of the loop. A loop
without an instruction of the kind above contains no added release. An `AWAIT`
counts as an instruction of that kind, because other jobs run there. Its
suspension mask already releases every register that is dead after it.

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
| 10 | P and 3P | body and block of a sealed record |
| 11, 12, 13, 14 | — | object, list of values, list of numbers, list of one kind |

Strides are 16 bytes on 32-bit targets without BigInt and 24 with BigInt
and 32 bytes on the 64-bit host. A closed heap object holds pointers to its
body, its owner count and its block, a total of three machine words before
the tag. Generated code reads the body and the block only for a
[borrowed element](#borrowed-elements), and the first word of the block names
the layout of the record.
Read primitive bits by value. Never form an unaligned
Rust reference to the inner word. Check the tag before reading a kind unless
the verifier proved definite assignment and representation. The target compiler checks that an empty slot has a readable first byte
outside tags 1–9. A primitive's representation code is 5 plus its kind.

For OP17 with an exact numeric source and a permanent string destination,
`uvm_str_integer` reads the lane at its verified width and uses the ordinary
string publication quota. Kind 0 reads a Number at byte 8. Primitive kinds
1 through 10 read from byte 4. Signed and unsigned integers use the full
width. Floats use the same exact short decimal cases as concatenation.
A decline preserves the original operation and its failure position.
The kind is a constant at every call and its selection is always inlined.
An image therefore links only the formatters of the kinds that it converts.

| Record | Fields and byte offsets |
| --- | --- |
| Invocation | function 0, PC 4, slots 8, base 8+P, control word pointer 8+2P, register string charge 8+3P, constants 8+4P, states 8+5P, read mask 8+6P, change mask 8+7P |
| Bytes | header 0, length 8, data 12 |
| Backing | header 0, length 8, borrow word 12, data pointer 16 |
| View | header 0, element 8, flags 9, byte offset 12, element count 16, backing pointer 20 or 24, data pointer 24 or 32 |

### Inline checkpoint poll

The control word pointer addresses the owner's 32-bit execution control
flags. It is set when the runtime publishes the Invocation and does not
change until that invocation ends. The runtime keeps one rule: the word is
nonzero whenever `uvm_aot_checkpoint` could fail. Cancellation and watchdog
expiry set their own bits. A fatal worker failure sets an attention bit in
the control word of every owner in the thread group, after it has published
the error. Reset clears the attention bit.

Countdown images (`--no-instruction-count`) load this word at each due
checkpoint site. Zero skips the helper, because it has no charge to settle
and could only succeed. Any other value calls the unchanged helper. The
helper stores the site's position, reads the reasons itself with acquire
order and traps. A set word with no reason left costs only the call. The
load is monotonic, so it is never moved out of a loop. Counted images always
call the helper. Every checkpoint branch, in both modes, carries a weight of
1 to 64 so its call stays out of the loop's straight-line path.

A skipped helper also leaves the position unchanged. No operation may
therefore take its position from a checkpoint before it. Generated code stores
the operation's own PC before any helper that reads the position, in both
modes. This includes a kernel call that takes the ordinary call path at the
depth limit, right after its checkpoint.

### Closed scalar states

The states pointer addresses the UI states of the application, in package
order, with the stride and the payload offsets of a register slot. The read
mask and the change mask are arrays of 64-bit words with one bit per state.
A mask is null when the invocation records nothing: only a binding has a read
mask, and only an event or an owner turn has a change mask. Startup has
neither. None of the three pointers changes while the invocation lives.
Generated code reads and writes a mask in little-endian 32-bit halves.

A state is closed if its initial constant is a Number, a Bool or a primitive
of kind 1 through 9. These are all writers of a state cell:

| Writer | Why the kind stays |
| --- | --- |
| Mount and reset | Clone the initial constant |
| `STORE_STATE` in the interpreter and in `uvm_aot_store_state` | Trap before a write of another type |
| Generated code | Writes only a native value of the verified kind, and never the tag |

Disposal clears the array and runs no application code after it. Widget input,
test-mode commands and controlled widgets only pass callback arguments.
Snapshots only read, and there is no restore. A new writer must keep this rule.

The fixed emitter reads and writes a closed cell inline when the register has
the same verified representation. This includes the 64-bit integers. A string,
a nullable state and an argument of unproven kind keep the helper.

- A load sets the state's bit in the read mask, like the helper.
- A store compares with SameValue. An equal value, including a second NaN,
  keeps the bits of the cell and the change mask. Zeros of different sign
  differ. Any other value is stored and sets the change bit.

Neither access can fail, allocate, collect or observe the position. It needs no
position store and keeps its instruction charge.

### Captured variables

A slot that holds a captured variable has a pointer at offset P. It addresses
the value of the variable, which has the layout of a register slot. The slot
owns the variable, so the pointer is valid until the slot changes. The
[verified type](package-v40.md#captured-variables) names every write of the
variable. These are all writers:

| Writer | Why the type stays |
| --- | --- |
| `CELL` and `CELL_SET` in the interpreter and in their helpers | Every stored value takes part in the proof |
| `CELL` without a value | Writes the verified type with a zero payload, see below |
| Generated code | Writes only a native value of the verified type, and never the tag |
| Thread start | Copies each captured variable into a new variable of the worker, with the same value and type, before the worker runs |
| The collector and the final cleanup | Clear only variables that no code can reach any more |

Two threads never share a variable. After the copy, each side reads and writes
its own. A new writer must keep the type.

`CELL` with source 65535 creates a variable that has no value yet. Its third
operand is 0 or the verified register type of a Number, a Bool or a primitive.
With a type, the variable starts as a zero of that type. The first native
write changes only the payload, so a later general read still finds the type.
The native lowering sets this operand from the verified cell type and accepts
no other value. Packages always contain 0.

The fixed emitter reads and writes the payload inline if the type is Number,
Bool or a primitive of kind 1 through 9, and no access in the program can come
before the first write. Code that can meet the unwritten variable keeps the
helper and its trap. Every access goes to memory. Calls, suspensions and other
closures therefore see the same values as with the helper. A function loads the
pointer of a captured parameter once at its entry if a loop uses it and no
instruction replaces the parameter.

`uvm_str_store` reads a string variable like a register slot.
`uvm_str_assign(value, source)` replaces the text of a string variable by one
that is not longer. The storage bounds of the owner cover the old text, so they
stay valid upper bounds. For a longer text it returns zero without any effect,
and the caller continues with `uvm_aot_cell_set`.

The host proves from the direct calls of the verified package which entries
reach a function. If all of them have the same mask, generated code uses it
without a test. Otherwise it selects a scratch word for a null mask. Closures
and suspended bodies always test. A worker owns no states, so a function that a
worker can enter keeps the helper, which traps there.

### Checked values

`UNBOX` compares the tag of an untyped register with one kind. Fixed code does
this inline: it loads the tag, for a primitive also its kind, and then the
payload. It writes the destination slot only if an operation can read the value
there, and only if that slot never owns a reference. If no native code reads the
value, it goes from one slot to the other. In every other case, and for a value of another kind, it calls `uvm_aot_unbox_scalar`. That helper
reports the trap at the same position. A body with a mixed read that can
continue in its strict copy always uses the helper.

The compiler also places an `UNBOX` where a variable gets the result of a direct
call or an `AWAIT` and all other values of the variable have one known kind. An
example is `r = clamp(r)`: the result has no type before the variable has one.
The check stays only if the result then has this kind in every case, so it never
stops a program (`checkResults` in `compiler/checked-operands.mjs`). That proof
uses the checks of parameters at the start of a function, so they stay as well.

The runtime must republish slots whenever the arena changes. All current
[helper contracts](../../aot/src/lib.rs) allow position reads and changes
to retained storage. Any future exception needs a separate proof for each
property. Discard cached quota answers at every checkpoint. Keep Rust buffer
borrows out of generated code, and keep view geometry immutable.

### Value windows

The [sequence pass](aot-abi-v9.md) gives some accesses of recognised
loops a private window. `aot/src/seq/shared.rs` serves the other element
accesses of a body, except generators. A window belongs to one
register that holds a view, buffer or list. The first successful checked
access opens it. All later accesses to that value use it, in the same loop, in
later loops and after calls. Copies that only stage a receiver count as their
source register.

The limits on fast forms bound the code and the native locals of one function.
Each limit is a number of shares (`Function::share` in `aot/src/ir.rs`). A
function has one share and one more for each full 32 of its instructions, at
most 64. One share is 24 such sites and 8 windows, 4 private windows, 720 lines
of loop strips and so on. So a function that contains the bodies of its callees
keeps their fast loops, and a very long one still has a firm bound.

| Window | Serves | Helper |
| --- | --- | --- |
| view of kind k | exact element reads (`BUFFER_OP` 58-67) | `uvm_aot_machine_view_window` |
| bytes | offset reads (`BUFFER_OP` 68-77) of every width | `uvm_aot_byte_window` |
| view store of kind k | element writes without conversion | `uvm_aot_numeric_window` |
| byte store | `BUFFER_OP` 27 with a literal kind and byte order, and a value of exactly that kind | `uvm_aot_byte_store_window` |
| list of kind k | list reads and in-place writes | `uvm_aot_lane_list_window`, `uvm_aot_number_window` |
| length | `.length` and `.byteLength` | none, the first checked result is kept |

A window is closed, and its length set to zero, before any operation that can
invalidate it:

- For every window: an assignment, an ownership-taking move or a release of the
  owning register, and an `AWAIT`. Other jobs run during a wait, and the resumed
  invocation starts with empty native locals.
- For lists and their lengths also: every operation that is not known to keep
  all lists in place, which includes each push, pop and property access that can
  run code, and each call without a [proof](#effects-of-direct-calls). The
  checked path of an indexed list write closes them too, because it can append
  through an alias. Map, Set, cursor, cell and record operations keep the
  windows open: they store or drop references to lists, and the owning register
  holds its own. Operators, conversions to text and property
  reads keep them open too, because they run no application code.
- A push or length write to another list keeps them open too. The planner proves
  this only for a list that the function made itself, with `VALUE_OP` 212 or 219.
  Every definition of the pushed register must lead back to such constructors
  through moves, and none of them to the owner. If the owner can also hold a
  value from elsewhere, only moves, accesses through the new list and `RETURN`
  may read a register that holds it.

An operation closes a window only if an access of that window can follow it
without another such operation between them. A register that holds a short copy
in one loop and the owner in a later one closes nothing in the first loop.

The storage of a byte view never moves or changes size while a view of it is
alive. Calls and writes through aliases therefore keep view windows open, and
each access reads the current bytes. A runtime change that resizes, detaches or
moves the storage of a live view must close these windows as well.

Every access makes one unsigned test against the window length. The limit of an
offset access is lower by the bytes that follow its first one. A hit needs no
position and charges one instruction. A miss runs the unchanged checked
operation at its own PC, which reports traps and opens a closed window once. A
declined window stays closed until the next operation that would close it. A hit
leaves its operands in native locals only. If another checked operation reads
one of them from the frame, that operation writes it back itself. An index or a
stored or pushed value may come from a checked element read, as in
`v[j + 1] = v[j]`, from a scalar field, as in `v[p.at]`, or from a direct call,
as in `list[j] = f(j)`. An index of 8 or 16
bits is extended by its own type. A negative one is then above every length, so
the checked operation reports it.

### Element reads

```c
typedef struct { uint8_t *address; uint32_t length; } OpenElement;
int32_t uvm_aot_seq_get_open(Context *ctx, uint32_t destination, uint32_t receiver,
                             uint32_t index, uint32_t want, OpenElement *out);
int32_t uvm_aot_field_get_open(Context *ctx, uint32_t destination, uint32_t receiver,
                               uint32_t operand, uint32_t want, OpenElement *out);
```

A `SEQ_GET` or `SEQ_AT` whose result is managed uses this helper if its index is a
native integer of at most 32 bits. Bit 31 of `destination` marks a `u32` and bit 30 a `SEQ_AT`,
which never opens a view or a window. The helper stores the element in the
destination register and reports the traps of the operation. The index does not
reach the frame. If the register already refers to a record or list and the element
has the same representation, only the reference changes. A text over a text also
changes the string charge of the frame. A scalar over a scalar changes neither.
`want` asks for what the following operations need from the element:

- zero for nothing;
- bit 31 and a lane kind for the window of a compact list, as in `a[i][j]`. The
  window belongs to the destination register, and its rules are the ones above;
- bit 30 and an element kind for the window of a byte view that is only read, or
  bits 30 and 8 and a view kind for one that is also written. These are the
  windows of `uvm_aot_machine_view_window` and `uvm_aot_numeric_window`;
- otherwise a layout and field count as for a [record view](#record-views), as in
  `v[i].x`.

`out` holds a null address and zero length if the element does not match. The
later accesses then run their checked operations. A `FIELD_GET` of a reference
that is no text uses `uvm_aot_field_get_open` in the same way, with its
unchanged `operand`, if `want` is not zero. This serves `row.view[i]` where the
field cannot be read in front of the loop.

A loop that replaces the owner of a window only by such reads may keep the
window, because each read opens it again without another call. An access also
uses the window if every path to it opens the window and nothing closes it on
the way. One read opens at most one window with elements, and the window that can
write comes first. It also serves the reads of the same element kind.

An access to a view often reads it from an argument slot that only this access
uses. The copy into this slot then belongs to the checked operation, and a hit
leaves it out.

### Borrowed elements

```c
const uint8_t *uvm_aot_value_window(Context *ctx, uint32_t receiver, uint32_t *length);
uint8_t *uvm_aot_slot_view(Context *ctx, const uint8_t *element, uint32_t want);
void uvm_aot_slot_open(Context *ctx, const uint8_t *element, uint32_t want, OpenElement *out);
uint32_t uvm_aot_slot_class(const uint8_t *element);
void uvm_aot_hold(Context *ctx, uint32_t destination, const uint8_t *element);
```

A loop such as `for (const p of list) if (p.on) sum += p.id` needs each element
only for a moment, and the list already owns it. `aot/src/scalar/borrows.rs`
therefore reads the slot of the list in place. The frame slot of the register
stays empty, and a native local has the address of the element. No reference is
counted.

`uvm_aot_value_window` returns the slots of a list that stores values. Any other
list, also a compact or frozen one, returns null and zero and keeps the ordinary
read. An element can be borrowed if its tag is a scalar, null, undefined or one
of the objects 8 to 14. A hole and a Buffer keep the checked read, because the
frame has a charge for a Buffer.

The frame also has a charge for a text. Native code therefore copies a text into
the register as `LOAD_STATE` does, with `uvm_str_store` of the
prelude (see [writes](#writes-and-concatenation)). A list does not name the type of its elements, so
the tag selects the way while the program runs. If the register can also hold an
object, the copy releases the old one first. The length of a copied text (opcode
84 with selector 0) comes from the frame slot and is written there as well.

These operations read a borrowed element in place: a field access through a
[record view](#record-views), a test of its kind, its truth or null, the check
of a number (`UNBOX`) and a plain copy. For a record, `uvm_aot_slot_view` answers
like `uvm_aot_record_view`. The block of a sealed record names its layout. If it
is the layout of the last answer, native code takes the body without a call.
The class test in front of a method (`VALUE_OP` 218) asks `uvm_aot_slot_class`,
if only native comparisons use its result. This function runs no collection
check. Zero selects the checked operation, which reports the trap.

A row of numbers, as in `m[y][x]`, can be borrowed as well. `uvm_aot_slot_open`
then fills `out` like [`uvm_aot_seq_get_open`](#element-reads), and the accesses
to the row use that window. Such an access can read the row through a copy that
only its checked form makes. The row therefore always gets a reference of its
own at the end of a loan, also if no later instruction names its register. This
does not apply to a release of that register, which closes the window as well.

A loan ends before each of these operations:

- an operation that is not known to keep all lists as they are, and an indexed
  store that leaves its fast path. This is the rule for list windows. A
  `STRUCT_NEW` in front of a `SEQ_SET` counts as the store, because the new
  record can take the place of the element at once;
- an assignment, a move or a release of the register that owns the list, also by
  a repeated load that runs again;
- an operation that reads the register from the frame: a call, a store, a
  closure, a `RETURN` or an `AWAIT`;
- in the checked form of an operation that could read the element in place.

If something still needs the element there, `uvm_aot_hold` first gives the frame
slot a reference of its own. Otherwise the loan is dropped. The register that
owns a list never holds a borrowed element itself, so in `m[y][x]` only the
inner element can be borrowed.

Exactly one of the two places has the value. If a rule were missing, the
operation would find an empty slot and stop the program. It would not read an
old value. Another local tells whether the frame slot can own something. The
next element or a release then calls `uvm_aot_release` only if it does. The old
value goes at the same instruction as in the interpreter. The charges, the
position of each error and the order of releases do not change.

A field read that opens a window on the view that it finds is no such access. It
reads its receiver from the frame.

Generators, functions with more than 256 registers and the D7 trial build keep
the ordinary read. One share of a function has 8 such reads and 4 lists.

### Repeated loads

A body that is no generator can skip a load of a reference in a loop while the
register still holds the value and the place has not changed. This serves
`CELL_GET` of a captured variable, `FIELD_GET` of a reference and `SEQ_GET` of a
managed element, as in `buffer[i]` where the loop also calls a function that can
replace `buffer`. A native flag tells whether the last run of the load still
counts. The skipped load charges its instruction, and the windows and record
views of its register stay open. Texts have a form of their own.

The flag is cleared by

- each write, ownership-taking move, release or catch binding of the result
  register and of the registers that the load reads. Copies in front of the load
  count as their source;
- for a variable, each `CELL_SET` whose variable is not proven to hold scalars only;
- for a field, each `FIELD_SET` with the same key;
- for an element, each store or length change of a list. A store of a number
  counts only if it misses its compact list, because such a list holds no
  reference;
- an `AWAIT`, a call without a [proof](#effects-of-direct-calls) and every
  operation that `keeps_lists` or `keeps_bodies` does not list.

A load that really runs closes the windows of its register first. A failed load
ends the frame together with the flag, so it reports its trap at the first use.
`load` and `Place` in `aot/src/scalar/refs.rs` hold these rules. One function has
at most 12 such loads. `compiler/held-loads.mjs` gives the first 8 of them
registers of their own, since two loads in one register would replace each
other.

### Effects of direct calls

`aot/src/scalar/keeps.rs` finds out for each function of a verified package what
a direct `CALL` of it leaves alone, together with everything that it calls:

- all lists, if each operation is one that `keeps_lists` lists;
- the form of all objects, if each one is listed by `keeps_bodies`;
- the captured variables with references, if no `CELL_SET` can store one;
- the fields of other keys than those of its `FIELD_SET` operations.

Such a call closes no window, view or skipped load that depends only on these.
Recursive functions start with everything and lose it with the first operation
that is not listed. An async function, a generator, a call whose function is not
known and a native library have no proof. The same holds for a program that was
not read from a verified package.

### Primitive list construction and numeric maps

```c
int32_t uvm_aot_primitive_list_new(Context *ctx, uint32_t destination,
                                   uint32_t exemplar, uint32_t length);
```

For a verified `VALUE_OP 219`, the compiler passes the exemplar register
and either zero (no size argument) or the next register (the exact length).
The destination accepts the usual collection hint. The constructor checks
the length, quota and element kind in the same order as the general operation
and publishes the new owner only on success. Inputs can overlap the destination.

A bounded scalar map can open its two primitive list windows after successful
construction, before the first element. The proof requires a fresh sized
destination, stable owners, one entry and a side-effect-free scalar body.
Both windows must have the requested widths, equal lengths and distinct
addresses. A failed check leaves a zero bound and retains checked accesses.
Neither window owns its storage. The compiler keeps both owners alive.

### Pushes of native values

```c
int32_t uvm_aot_seq_push_bits(Context *ctx, uint32_t receiver, uint32_t kind, uint64_t bits);
```

A `SEQ_OP` push uses this helper if its value is a native local and no
instruction reads the new length. `kind` is the machine kind of the value, with
10 for a Number, and `bits` holds it as in the other scalar helpers. The helper
collects, charges storage and reports traps like `SEQ_OP`, including the trap
for a list of another kind. Neither the value nor the length reaches the frame.
A function with a fused push and pop pair keeps `SEQ_OP`. The runtime has the
helper with its other compact list operations.

### Checked number operations

`PRIMITIVE_OP` 0 (exact) and 17 (truncating) trap for a value that the integer
type cannot hold. Operations 4 and 5 trap for a zero integer divisor. Without a
proof that this cannot happen, fixed code tests the operand and then computes
the result in place (`aot/src/scalar/checked.rs`). The test of a conversion
covers the range, and for an exact conversion of a floating value also that it
is whole. The quotient of the lowest value and -1 wraps. Every other operand
runs the unchanged operation, which reports the trap or handles the cases that
the test declines, such as a truncated value just below the lower limit.

The general form follows the position store, the write-backs and the charge. It
writes the frame slot of the result only if an operation can read it there, and
only if that slot never owns a reference. In a body that may have value windows
the operation can run before all of these. Its operands must then be in native
locals. Every checked reader of an operand or of the result must be a scalar
access or another such operation, which writes the value back itself.

### Loop strips

`aot/src/scalar/strips.rs` lets the fast body run several iterations of one
innermost loop at a time and charge them together. The ordinary loop stays in
place and still makes the first acquisition of every window, every trap, every
checkpoint and every exit. Behind the loop head's checkpoint a gate computes
the largest n for which all of the following hold in the next n iterations:

- every counted exit test (`i < limit` or `i <= limit` for a growing i32 or
  u32 counter, the mirrored form for a falling one) stays true;
- every window access whose index is a linear function of loop counters stays
  inside that window;
- every pinned Map read with such a u32 or i32 key stays inside the table
  (`uvm_aot_dense_window`). A pinned `has` has no such limit, because each
  iteration tests its key. Both need at least one pinned row;
- every operand copy, length and field that the ordinary loop reuses is already
  cached and stays cached;
- no value of other code still waits for its writeback, if a group of the loop
  writes that register back. The first ordinary iteration does this. The loop
  itself must not use such a register, and at most 32 are allowed;
- the pending charge plus the longest path of n-1 iterations stays within the
  thresholds of all checkpoint sites in the loop, so the ordinary loop would
  not poll either.

If n is zero or a condition fails, the ordinary iteration runs. A step must be
a constant, or an unchanging register that the gate finds in 1 to 65536. The
gate uses wrapping 32-bit arithmetic on the distance to the limit, so an end
value next to the integer limits is exact. Where the element width needs it,
the gate also proves the alignment of the first access and of every step.

The strip repeats the emitted text of the ordinary loop on the same native
locals. It leaves out the proven tests, position stores and charges. At its end
it adds n times the cost of the longest path to the pending count. A shorter
path gives its difference back on the edge where it branches off. An early exit
(a `break`, a failed data test or a window miss) adds the exact charge of the
completed iterations and of the finished part of this one, then continues in
the ordinary group that comes next. This transfer is only allowed at a group
boundary, where locals, frame and counters are equal to those of the ordinary
loop. No operation is repeated.

A [borrowed element](#borrowed-elements) and the accesses to its fields can run
in a strip as well. The gate checks that the frame slot of its register owns
nothing. `uvm_aot_slot_view` and `uvm_aot_slot_class` are the only runtime
functions that a strip can call, and they have no effect. In such a loop, another group that a strip cannot run
becomes an exit to the ordinary group.

A loop has no strip if any other operation in it can call the runtime, allocate,
suspend, release a register, throw, trap or change a cached window. Two traps
are the exception, because their test leaves the strip first: a window access
and a checked integer conversion. A window access whose bound is not proven
keeps its own test. Its miss goes to the ordinary access, which then stores the
position and reports the exact trap. A conversion always keeps its test. Only
recorded native text and scalar kernels may appear in a strip, and the emitter
checks this on the text itself. Budgeted bodies and loops replaced by an integer
version have no strips. The same holds for a loop that contains an `AWAIT`.

### Record views

```c
uint8_t *uvm_aot_record_view(Context *ctx, uint32_t receiver, uint32_t layout);
```

The call returns the scalar words of a record or null. It has no effect. The
low 16 bits of `layout` name a record layout constant and the next eight bits
count its leading fields. The record matches when it has this layout, or when
its own leading fields agree in name, kind and offset. Generated code then
loads and stores the scalar fields among them directly at their compile-time
offsets, with at most four-byte alignment. A reference is never part of the
scalar words.

The references of a record follow its scalar words, one value slot for each. Bit
25 (`RECORD_VIEW_ROOTS`) asks for them. If the record has all fields of the
layout and no other scalar words, its first reference lies directly behind the
words of the layout. For any other record the answer has bit 0 set, and only
the scalar fields can be read in place. A `FIELD_GET` of a text then copies the text from
its slot. Every other tag there runs the checked operation. A view with
references follows the same rules as one without them, and a store of a text
into a field uses the checked operation.

The frame slot of the receiver owns the record. A sealed body never moves and
its layout never changes. The address is valid until the slot is assigned,
released, moved out or read by an operation other than a field access or a
plain copy. An `AWAIT` and a return end it too.

An ordinary object can hold its fields in the same packed form. A new, deleted
or redefined property replaces that body, through any alias. Bit 24
(`RECORD_VIEW_OPEN`) admits such an object if its declared leading fields are
initialized in their packed form. With this bit the address also ends at every
operation that is not known to leave all objects in their present form. The
known operations are native scalar work, `POLL`, copies, state and captured
variable access, field and element access, typed-array operations, record
construction and the property reads, array and Map operations that
`keeps_bodies` in `aot/src/scalar/views.rs` lists. Each property write, native
library and call without a [proof](#effects-of-direct-calls) ends it. A new
operation stays outside this list until its effect on objects is known. The
emitter uses the bit only for a receiver whose
layout the program also builds with a prototype. Without the bit the call
admits sealed records only, so a missing bit costs speed and never safety.

Generated code never keeps a field value across an effect. Each access retains
its charge, position and place in the effect order. A null view selects the
checked operation, which reports the original failure. The D7 trial build does
not use views, because a loaned receiver does not own its record.

A value loaded through a view can stay out of the frame only while each of its
consumers reads the native copy. A store consumes that copy when it has a view
or a loop lease of its own. A store without either reads the frame, so the load
writes its slot first.

The expected layout comes from the constants which declare every accessed
field. It is a hint. Only the runtime comparison permits an access.

Accesses that can share a pointer normally expect one layout. Code can also
read a field of every class and then, behind a class test, the fields of one
class. No single layout has them all. The emitter then divides the accesses.
Those in one straight run of code expect one layout, and runs with the same
expectation share a pointer. Every pointer of a register ends together with
the others, because one slot owns the record. For such a register, the choice
between a sealed and an ordinary record belongs to each group of accesses.
All of its views end like open ones.

### Records of captured variables

```c
uint8_t *uvm_aot_cell_view(Context *ctx, uint32_t cell, uint32_t layout);
```

This is `uvm_aot_record_view` for the record in a captured variable. A
`CELL_GET` normally makes its register another owner of the record. Fixed code
leaves this out if only the scalar field accesses directly behind the `CELL_GET`
use the register ([variable_records.rs](../../aot/src/scalar/variable_records.rs)):

- Only such `CELL_GET`s write the register, and each read of it is the receiver
  of an access behind one of them. The accesses behind one `CELL_GET` share its
  view.
- Only one way leads from a `CELL_GET` to its last access, without a jump
  target or a suspension.
- Only native scalar work, constants, copies, other reads of captured variables
  and scalar field accesses lie on this way. None of them stores in a variable
  that holds references, runs application code or changes the form of a record.
  The register of the variable stays the same and is not released.

So the variable owns the record for the whole time. After null the `CELL_GET`
runs as usual, and the register owns the record. A flag in the native frame
tells the later release of the register which of both happened. If a `CELL_GET`
can follow another one without a release of the register, a second flag says that
the register can still own the earlier record. The later `CELL_GET` releases that
one first.

### Record pages

Bit 16 of the destination of `uvm_aot_alloc_scalar` (`ARRAY_CONSTRUCTION`)
asks for a body on a shared page. The compiler sets it if a later operation
in the same straight run of code stores the new record in an array or pushes
it. The bit selects only the place of the body. It proves nothing about the
owner, so a store may still set `ARRAY_MOVE_SOURCE` only under its own rule.

With `reuse-scalar-block`, a page holds eight bodies of one layout. While it
has a free slot, a construction which names the same layout constant takes it
without reading the layout or the allocator. This path reads every quota
input again: the active strings, the owner's storage bound, external storage,
the container count and a due collection. It declines without an effect if

* a collection is due, or this record would request one,
* the record would reach three quarters of the storage quota,
* a parser holds an exact storage bound, or
* the destination register holds a value that is not a scalar record.

The checked allocation then makes the decision and reports the error.

### Borrowed table traversals

`aot/src/scalar/rows.rs` runs `for (const x of table)` without an iterator when
nothing can observe the iterator and the body can neither change a table nor
leave native code. Verified IR has to show the following:

- the loop is the exact sequence of iterator creation, poll, step, exhausted
  test, projection and optional exact `UNBOX` checks, with no other entry into
  that sequence;
- no path from the body or the exit reads the cursor, its flag or the raw
  projected slots before the next step writes them;
- no checkpoint site lies between the poll and the exit, and no release lies in
  the step. A release at the poll, which retires the argument copy, waits for
  the end of the traversal;
- every operation of the body is allowed in a strip and needs no window, field
  or lookup that an ordinary iteration would have to acquire first.

The creation then asks `uvm_aot_table_rows` for the rows. The helper reads the
mode and the table from the frame and requires that every projected column has
exactly the lane that its `UNBOX` checks. It refuses a table with general
entries, a set with holes, any other source, and any state in which creating an
iterator would need a prune, a collection or an exact quota test. After a
refusal the ordinary creation runs with its own checks and errors. After
success the helper counts one allocation, polls the collector and empties the
named scratch slots.

The strip of the loop reads the rows. Its gate also limits n by the number of
rows left. There is no ordinary first iteration. When no rows are left, the
gate charges the four instructions of the final step, performs the pending
writebacks and the delayed release, and continues at the exit. An early exit
from the body does the same before it continues. Charges, checkpoints and their
thresholds are those of the ordinary loop. The ordinary loop and its iterator
stay in the function for every refusal.

The ordinary step uses one call where the first three points hold, whatever the
body does. `uvm_aot_cursor_row` finds the live row again on every step, checks
the kinds, writes the checked columns to their slots and returns their bits.
The generated code charges the whole step after that call. On a refusal, which
includes the last step, the separate operations run from the original PC.

A column that the body or the exit reads from its raw slot, such as text or an
object, can use this step as well. The helper writes the value to that slot and
adjusts the text charge of the frame. The same applies to a column that nothing
reads if its raw slot outlives the step, because the ordinary step keeps the
value there until the next row. The generated code then clears every cached
pointer that the skipped operations would have cleared.

## Machine table reads

Typed collection selectors 160–179 have individual native entries. Reads
preserve machine-sized counts, live iterator results and ordered mutation.
Creating a public next result still checks the storage budget. A frozen
receiver retains the thread-specific validation path.

The PC must be current before every effectful helper, including register
writeback. A closed reduction advances on its private word span without
a helper, so it publishes the PC on acquisition and exhaustion. Dense
lookup and counted cursor probes publish before checking the receiver.
When a register may need flushing, publish before the flush too. The
cached read itself has no trap or PC reader. All paths preserve the
original charge and back-edge poll.

Homogeneous primitive key and value columns of up to 32 bits use 16-byte
rows. When either column needs 64 bits, both use 64-bit words in a 24-byte
row. An eight-byte insertion sequence precedes the key and value words.
Mixed writes widen to general storage before publishing the change.
The runtime charges full logical rows throughout. Numeric keys retain
SameValueZero equality, including across different integer widths.

* `uvm_aot_map_get_word`, `uvm_aot_map_has_word` and
  `uvm_aot_set_has_word` consume a private key temporary. The high 16 bits
  of the flags identify its primitive kind (1–6 or 9). The low 16 bits
  identify the expected result and optional flag. Pass the low word of
  the payload without converting it to floating point.
* For a fresh scalar record consumed by `SEQ_SET`, operand C bit 16
  allows moving its owner. With bit 17 also set, B contains the bits
  of a private i32 subscript. A checked append then retires the source
  on success too. A trap retains it. Only a single-predecessor successor
  may omit the corresponding release bit. Other callers pass a slot index.
* `uvm_aot_lane_list_window` lends a byte pointer into a single-kind
  list. Derive the stride from the verified lane width in bytes. Use
  alignment at most four and at most the stride. Reacquire after possible
  reallocation or release. The new symbol prevents older fixed-stride
  code from linking to a packed list.
* Selector 213 implements `list.pop() ?? literal` on closed numeric lists.
  The fallback operand determines the verified numeric lane. The receiver
  must match it even when empty. A mismatched request traps before the
  pop. A closed balanced push/pop loop may forward the pushed bits after
  a checked iteration, a successful quota probe and a fresh checkpoint.
* `uvm_aot_dense_window` accepts the lookup selector in the low half.
  The high half requests a specific primitive result kind or zero for
  binary64. A successful first checked step and exact storage validation
  precede direct loads. Integer induction uses the actual index on every
  trip, including after wraparound. For i32 or u32 induction a single
  enclosing loop may retain that window across repeated passes if all
  extra work is scalar, the source, receiver and result survive, and
  no release, mutation, reentry or alternative entry can intervene.
  Reset the window on the enclosing exit. Binary64 positions still
  reset on each inner exit. For primitive Map values, check the
  returned stride at acquisition. Use 16 or 24 only on a match.
  A dense hit can deliver bits directly to the private native result.
  A strip contains no fallback lookup. One range check at its gate covers
  all Map reads, and a read outside the table runs the ordinary iteration.
  A pinned table holds exactly the keys below its length, so `has` compares
  the key with that length and also answers a miss.
  A miss must still set the optional status and select the missing arm.
* `uvm_aot_map_set_i32(ctx, dst, source, key, value, hint)` and
  `uvm_aot_set_add_i32(ctx, dst, source, key, hint)` consume the exact
  32-bit words for proven i32 arguments. The receiver remains in its
  source slot. Each omitted slot must have one pure adjacent definition
  and one use, with no alternative entry, catch or suspension. Preserve
  the mutation's original collection point, budget, error PC and result.
  Thread snapshots reconstruct the argument window before conversion.
  These entry points accept the same reservation hints as ordinary writes.
  A successful write returns the same receiver. A retained copy of that
  owner may survive the write. Never infer a cached value from identity.
  On these two i32 calls only, destination bit 30 means that both slots
  already own the same receiver on every incoming edge after releases.
  It is independent of the bit 31 GC flag. Fixed firmware may omit the
  second owner comparison. Checked hosts still compare the two owners.
  Keep the original source for the thread snapshot fallback.
  When both slots already own that table and a dense i32 row fits in the
  existing layout, a write can publish directly after accounting for
  live owners, current external charges and logical capacity growth.
  Check pressure before mutation. A refusal leaves the row and accounting
  untouched for the ordinary checked operation.
* `uvm_aot_private_i32_run(ctx, slots, count, stride)` may follow the
  successful checked insertion of key zero. Bits 0–9, 10–19 and 20–29
  identify the source, result and original table. Bit 30 selects Set.
  The runtime verifies all three identities and requires that distinct
  slots account for every owner. A Set requires stride zero. The table
  must contain just its first dense i32 row, have the full physical
  reservation for 2–256 rows and remain below pressure after charging
  the original logical capacity steps. External producers and a pending
  collection prevent admission. On success, populate the private rows
  with consecutive keys and wrapping i32 values starting at the checked
  first value. Return one. Zero leaves the first insertion intact, with
  subsequent insertions checked individually.

  Generated code probes only for 32–256 rows to amortize setup. Literal
  bounds outside that range omit the probe. Dynamic bounds use one
  unsigned range check after the first success.
  The host proves a single-entry counted loop, no escape, release, catch
  or suspension, and an exact affine progression over i32 words. Copies
  of the receiver can only restore identical owners. No read of the
  table is possible until exit. Only terminal control checks can abort
  the private interval. Keep the original instructions, PCs, polls and
  charges. Discard the admission flag on every loop exit.
* The last argument of `uvm_aot_map_set` and `uvm_aot_set_add` is a
  physical reserve hint for a zero-based, unit-step insertion loop. Zero
  disables it. A literal supplies up to 65,535 rows. Native code that has the
  limit of the loop in a local passes its value, at most 65,535. A direct call
  does not write its arguments to the frame, so the runtime cannot read them
  there. Other code sets bit 16 and names an unwritten argument register in
  the low half. Only a fresh numeric table
  uses this hint at its first insertion, bounded to 32 KiB. Physical growth
  on the system heap doubles through 32 KiB, then grows by half, adding at
  most 32 KiB per step. ESP-IDF checks headroom before speculative growth.
  Failure retries the original reservation, then the exact minimum.
  Each write checks quotas at the original logical capacity and insertion
  sequence. Widening copies only live entries. For a hinted run of
  2–32 consecutive i32/u32 keys with undefined payload, a live bitmap can
  stand in for the first rows. The key is also the insertion sequence.
  A deletion clears a bit. A nonconsecutive or mixed insertion builds
  the replacement in order before publication. Private dense cursors can
  read these keys at the same 16-byte stride from immutable data.
* `uvm_aot_table_rows(ctx, flags, scratch, shape)` lends the rows of a Map or
  Set to a for-of loop that creates no iterator ([borrowed
  traversals](#borrowed-table-traversals)). Bits 0–3 and 4–7 of `flags` are
  the lanes of the projected columns: primitive kinds 1–9, 10 for binary64 and
  zero for a column that the loop does not read. Bit 8 selects key and value
  pairs. Bits 16–23 name the first of the two iterator arguments, the source
  and the mode. The low byte of `scratch` counts the slot numbers in the next
  bytes. `shape` receives the row count and the row size in bytes. A count of
  −1 refuses and has no effect. Success returns the address of the first
  column. The second column follows after half of the row size less 8. An empty
  table has count zero and any address.
* `uvm_aot_cursor_row(ctx, flags, slots, bits)` performs a whole step of a
  for-of iterator. Bits 0–8 of `flags` are those of `uvm_aot_table_rows`, bits
  9–11 count the slot numbers in `slots`, bits 16–23 name the iterator and bit
  31 is the usual GC hint. The first two slots are the destinations, or any
  scratch slot for lane zero: a column that is not projected, or whose slot the
  step itself reuses. Lane 15 accepts any value. Lane 14 names a raw slot that
  nothing reads but that outlives the step. Text or an object is written there
  and a plain value may be omitted. Both destinations may hold an owner. Every
  other named slot must hold a plain value. `bits` receives one word per numeric
  column. A row is refused if its text, also that of an unread column, reaches
  three quarters of the storage limit, where the ordinary step requests a
  collection. Zero refuses and leaves the iterator and all slots unchanged.
* `uvm_aot_cursor_window(ctx, slots, count, alias)` takes the cursor slot in
  bits 15–0 and the destination slot in bits 31–16. The last argument
  suggests a second slot. It can replace an owner scan only if there
  are exactly two strong references and the slots are distinct and hold
  the same cursor. Rebuild the native registration and runtime together.
  On the first
  projection of a closed zero-based signed loop with at least two
  trips, pass the entire trip count **including the first read**.
  There must be exactly one unconditional projection per trip.
  Admission checks the scratch slot (empty or i32), active and retained
  storage, GC state, frame-local ownership, compact column type and
  the entire range. Success puts the first i32 in the scratch slot
  and returns a pointer to that same word. Load exactly `count` i32
  words at a 16-byte stride. The proof excludes further managed reads
  of the scratch value. The cursor advances once for the span and
  retains its source and insertion sequence for later appends.
  A null result leaves the scratch slot and cursor unchanged. Run
  `uvm_aot_value_scalar` with its original operands and GC flag for
  that step and every later step. Only terminal control checks can
  interrupt a borrowed span. Keep the original polls, instruction
  charges and exhaustion behavior. Rebuild emitter and runtime together.

For public and private cursor borrows, a pending native operation, an
external host provider, an active worker or a pending thread prevents
admission. Those producers could raise external storage between two polls.
Retain checked per-item iteration in that case.

## Fixed metadata after the constant prefix

The checked loader records both native import and raw resource section
offsets, subtracting the earlier stripped image ranges. Registration
passes those offsets, the verified row counts and the target registries to
`FixedMetadata<I, R>`. Rust resolves names and versions during compilation
with the same resolver as the checked loader. An unavailable binding fails
compilation. The import slice in flash contains target descriptors only.
On fixed ESP-IDF builds the owner and workers borrow that slice. Mount
still validates registry contracts and checks both positions before the
bounded seeks. The two sections can have unrelated rows between them.

Fixed resource rows borrow route, MIME, external path or embedded bytes
directly from the linked image. A mount retains one verification byte per
file. The first external read still checks the complete size and CRC.
Changing providers clears verification for that owner. Checked packages
retain their owned tables and full validation. Other configuration and
hardware sections keep their existing bounded readers.

## Host-side helper report

Fixed typed firmware writes `application.helpers.json` alongside the ELF.
The `nativeAudit` object in `firmware.json` records counts and the report
hash. `verify-firmware` rebuilds the report from the LLVM module and ELF.
For each generated body, `pcs` lists emitted helper references. Null marks
internal code with no source PC. For generic value operations, each entry in
`selectors` matches the PC at the same index. A null selector is unknown.

With `--hardware-loops on` the report and `firmware.json` also contain
`hardwareLoops`, the hardware loops of each linked application function.
The analysis follows the implicit branch at a loop end. It rejects a loop
whose first instruction crosses a four-byte fetch, whose body can reach the
end through a call or a write to the loop registers, whose end no path falls
into, whose count may be overwritten, or that is not recorded. The builder may
add a `nop` before a loop end and change the block order of the application
assembly to place a loop body inside its range. After a new order it compares
the control flow of the function before and after, instruction by instruction.
A function whose loop count LLVM may overwrite is compiled with ordinary loops.
See the [firmware guide](../firmware-guide.md).

`linkedOffsets` lists resolved transfers relative to the linked body.
The Xtensa analysis follows literal loads and register copies through
branches and backedges. It attributes an indirect call only when the
incoming paths agree on a unique symbol after register clobbers. Ambiguous
aliases, uncertain jumps and unknown targets appear in `unresolvedOffsets`.
Inlining can change which calls survive. The host rejects identified
managed helper references from scalar kernels and adapters. Retained
helper and Rust runtime sizes count distinct symbol ranges per category.
Stage and reason labels identify work to review. They cannot establish
call frequency or whether a guard can be removed.

Before each body the emitter writes `; silicts-registers`, one character
per register from the host verifier: a hexadecimal scalar or string tag,
`r` for a checked record and `.` without a proof. A second word has `n` for
each register that the body keeps in a native local and `a` for any other
argument. The audit derives a
reason for every helper call to review from its constant operands and these
facts (`tools/firmware-gap-reasons.mjs`). `reasons` on a function and helper
pair counts its IR calls by reason. `irReasons` totals the IR calls of the
module by code:

| Code | Why the call remains |
| --- | --- |
| `allocates` | It creates managed storage. |
| `ownership` | It retains or releases a value proven to own storage. |
| `traps` | It reports a trap or an application exception. |
| `polls` | It is a bounded checkpoint, account, storage allowance or depth check. |
| `resolves` | It finds the storage of a proven record once for the inline accesses that follow. |
| `checked-access` | It is the checked path behind an inline access, for a record that left its compact layout, or the one read whose value a loop reuses. |
| `checked-number` | It checks a conversion or a divisor that no proof covers. |
| `suspends` | It changes suspension, scheduling or resumption state. |
| `text` | It searches or reads proven text where the inline read of an ASCII character does not apply. |
| `frame` | It enters or leaves a frame, or works on a proven scalar whose only copy is in one. |
| `shared-state` | It moves a proven value through a captured cell or module slot. |
| `runtime-structure` | It works on a Map, Set, iterator or date, which has no register fact. |
| `open-target` | The call target is a value. |
| `native-import` | It is a platform call or native binding. |
| `shared-native` | It is shared native code without managed operands. |
| `unproven-kind rN` | The named registers have no proven kind. |
| `unproven-layout rN` | Nothing proves the layout or extent behind the named registers. |

A helper name selects a rule. An operand without a proof that the rule needs
gives an `unproven` code. This includes a sequence or record receiver, the
value that an access to a proven record reads or stores, and the key of a
Map or Set operation. No register fact can prove a Map, Set, iterator or
date, so `runtime-structure` does not say whether the receiver is proven. A
call that no rule explains counts in `unexplained`. This includes calls whose
operands are proven scalars that generated code could handle, a scalar field
of a proven record, and the runtime check of a proven record's storage.
Verification re-emits the facts and derives the reasons again.

The report counts in two units. `irGapSites` counts the helper calls to
review in the LLVM module. It equals the sum of `irReasons` plus
`unexplainedIrSites`. `linkedGapSites` counts the resolved calls in the ELF.
The two differ because linking removes, copies and adds calls. The top-level
`unexplained` lists linked calls without a reason by function and helper, and
`unexplainedGapSites` is their number. Linked copies of one IR call are
indistinguishable, so one unexplained IR call leaves all linked calls of that
function and helper unexplained. A linked call that the module does not show
has only the reason that its helper name gives.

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

### Code between two awaits

Only an `AWAIT` or a generator operation can leave a body and enter it again. An
async function without one is generated like an ordinary function. Only its
return and an uncaught throw use the async entry points.

In a function with an `AWAIT`, all code between two of them uses the same
windows, views, native locals and loop versions as an ordinary function. The
`AWAIT` itself is the boundary:

- It reads every register that the code after it can read, on the normal and on
  the exceptional edge. A native local that is newer than its slot is written
  back there, not earlier. The suspension mask names the registers that are dead.
- It closes all windows, views, cursors, cached lengths and freshness facts.
- After a wait the invocation begins again. It loads the native locals that the
  following code needs from the frame. A ready `AWAIT` keeps them.
- With a [verified result](package-v40.md#scalar-await-results) and a Promise as
  its operand, the runtime writes the value to the frame, and the native local is
  loaded from there. An `AWAIT` of a scalar copies the native operand.

Generators keep the earlier plan: they write every live local back and hold no
window.

### Code in `try` blocks

A `try` block alone selects no slower path. Only an instruction that can raise an
error has an edge to its handler: `THROW`, a call, an `AWAIT` whose operand can
reject, an iterator step, a typed parse. A trap, a panic, cancellation and a failed
limit never enter a handler. All other code in the block is generated like the code
outside of it.

On an error edge, the instruction has not written its result. The handler sees the
values from before it:

- `block.catch` holds the handler only for an instruction that an error can leave.
  `values::successors` does not contain that edge, so a proof that follows control
  flow must add it. `Function::protection` names the protected range of an
  instruction, for the few rules that need the range itself.
- `Block::defines` lists the registers that an instruction writes, with the catch
  register of its handler. `Block::enters` tells whether a jump or an error can
  lead from an instruction to a given block.
- A range of a number, a length, an open window and an owner stay valid along the
  edge if the instruction itself does not end them. A call ends them on both edges.
- A native local that the handler reads is written back before the instruction.
- An [integer loop version](aot-abi-v9.md#integer-loop-versions) can be left by an
  error, and a handler can lie inside the nest. The exit for an error converts the
  kept integers like every other exit, from their values before the instruction.

`compiler/idle-handlers.mjs` removes each handler that no error can reach and the
code behind it. A call can fail only if an error can leave its target. This runs
before the first removal of dead code, so the function then compiles like one
without `try`. The handler can hold the only store of a value. Then a variable can
be proven to hold only `null`, although code behind a test still uses it as a number
or a record. `compiler/absent-operands.mjs` gives such an operand a general copy.
That code never runs. If the types still do not fit, the compiler builds the program
again and keeps all handlers.

A `finally` block of at most 64 instructions gets a copy for each way out of its
`try` block: the normal end, an error, `return`, and each `break` or `continue`. All
copies together have at most 192 instructions. No state then tells the ways apart,
and the value of a `return` keeps its type. A larger block of at most 192
instructions, or one that contains a loop, has one copy for the normal end and one
for all other ways. Only the second one needs a number for the way out, and a
returned value then needs a general register. A still larger block, one that itself
jumps to an enclosing loop, and one in a generator are shared by all ways.

Each copy has its own registers, as if the source contained it several times. A
register with two definitions would stop the passes that join a text in place or
remove a copy. Only the register of a caught error is the same in all copies. The
allocator puts several values of the copy for an error in one slot, so the frame
stays small. The copy for a `return` keeps the slots of its numbers, because it runs
in ordinary calls. The copies never refuse a program: if they reach a limit of
registers, instructions, handlers or package bytes, the compiler builds the program
again with shared blocks.

A handler can leave a reference in a register that the normal path never fills, for
example the caught error. `runtime/src/typed/error_paths.rs` releases such a value
where the code of the handler joins the normal code again. Without this rule, the
release would lie on the normal path, and each `AWAIT` after it would list the
register among its owners. An instruction cannot release what it reads itself, and
a release inside a loop would run in every pass. `compiler/error-exits.mjs` therefore
gives every way from code that only an error reaches back to the other code a jump of
its own, behind all loops. The release lies on this jump.

The same pass looks at each loop that contains an `AWAIT`. References that the code
before the loop left in registers, and that nothing reads or writes again in the loop,
are released once where the loop is entered. Otherwise each `AWAIT` in the loop would
clear them in every pass. This holds for all code, with or without a `try` block. The
instruction before the loop can read such a value itself, or it can be the test of
another loop. The compiler therefore puts a jump in front of each loop with an
`AWAIT`, and only the entry of the loop passes it. The creation of an iterator stays
next to its loop, because native code can run the two without an iterator. The
release then lies on the instruction before the creation. No release for a loop may
lie inside of another loop that does not contain it.

The copies of all [integer loop versions](aot-abi-v9.md#integer-loop-versions) of a
function share one size limit. Loops outside of a `try` block come first and loops
that only an error can enter come last.

[tests/async-parity.test.mjs](../../tests/async-parity.test.mjs) compiles each case
also with the body of every function in a `try` block that passes the error on. The
loops must then contain the same operations. The native test compares the calls of
runtime helpers in the same way.

### Calls of async functions

`uvm_aot_async_call` receives two marks beside the function. Bit 31 says that the
next instruction awaits the result and that nothing else reads it. Bit 30
(`PLAIN_ASYNC_CALL`) says that the body of the callee contains no `AWAIT`. Such a
body cannot wait. It runs in an ordinary frame, with the argument window that a
direct call lends, and no scheduler state is made for it. Its return or its
uncaught throw settles the Promise. The Promise is made at the end of the body, but
its slot counts from the start (`plain_calls`), so the body reaches the limit of live
Promises at the same instruction as in the interpreter. With 240 or more live
Promises and waiting tasks, the call takes the general path, which makes each Promise
where the interpreter does. The order of all jobs stays
the same, because the caller's `AWAIT` still takes its turn. A body with an `AWAIT` receives its own
arguments, since it can outlive the call. If the frame or its texts do not fit,
nothing has moved, and the call fails as in the interpreter.

`compiler/method-inlining.mjs` also expands a small async function in its caller.
The next instruction must await the call and be the only reader of its Promise. The
body must hold no `AWAIT`, and its result must never be a Promise. The `AWAIT` stays,
now with the plain result as its operand, and takes the same turn. An error that
leaves the body enters a handler of its own: `PROMISE_REJECT`, `AWAIT`, `THROW`. The
error then reaches the handler around the call after the same turn. These steps
stand in front of that handler or behind the function, so the normal code does not
pass them.

An async body starts one frame below its caller. When it continues after a wait,
it stands at depth 1, or at depth 2 during the turn of its caller. The host
therefore bounds its depth by its direct callers, like that of an ordinary
function. A body that a closure or a generator can enter has no bound.

### Direct native calls

A `CALL` between two functions of a fixed program does not go through the
managed entry of the callee. The emitter gives each function that such a call
reaches a private body, `uvm_aot_fn_N_body`. Async functions, generators and
functions with a rest list have none, and a scalar kernel keeps its own form.

The body has these arguments: the context, the position record of the thread
and one native argument for each parameter with a verified scalar kind. If it
returns a scalar, or managed results from several registers, one more pointer
names storage of the caller for the canonical bits or the register number.
A parameter that a managed operation reads is also stored in the frame.
`Analysis::arrivals` lists the others, which exist only in a native local.

The caller makes the call in four steps:

1. `uvm_aot_open_call` checks the depth, the frame and the text quota, makes
   the frame record and stores plain copies of the lent arguments. It fails
   before any change, exactly where the general call fails.
2. The caller copies scalar arguments without a native form itself.
   `uvm_aot_own_arguments` gives the others an owner of their own.
3. The body runs. Its result word holds the status in the low byte and its
   deferred charges above it. Status 0 means that the result, if any, is in the
   storage of the caller. `RETURN_SLOT` (0x40) means that it is still in a
   register of the callee. Every other status has no charges and continues in
   the general code after a call.
4. `uvm_aot_close_call`, or `uvm_aot_close_value` for a managed result, ends
   the frame. It releases only registers that can own something. The constant
   lists `@uvm_owned_N` and `@uvm_locals_N` name them; the second one leaves out
   the parameters, for a caller that kept all owners.

The new frame is not cleared. Registers of a frame can hold numbers of an
earlier call, so a managed operation reads a register only after a write that
the verifier has proven. References are cleared, because a release reads them.

The exported function `uvm_aot_fn_N` remains for hosts, workers and every general
call. [Function values](#calls-of-function-values) can enter the body as well. It reads the arguments from the frame, calls the body and
hands the result to the runtime. A function that only direct calls reach has no
such entry in fixed firmware.

A new way to end a body must go through `deliver`, `settle` or `leave` in
[calls.rs](../../aot/src/scalar/calls.rs), and `countdown.rs` must know its text.
A native form that reads its arguments from the frame of the caller must publish
them in `Analysis::late`.

### Calls without a frame

```c
int32_t uvm_aot_attend(Context *ctx, uint32_t function, uint32_t pc, uint32_t deep);
```

Some functions work on scalars and captured scalar variables alone and have no
loop. Nothing can observe the frame of such a function, so a direct call can
leave it out. `aot/src/scalar/bare.rs` proves this for each function:

* It is synchronous, has no rest list, handler or suspension, and at most 256
  instructions, including those of the scalar kernels that it calls.
* Each instruction is native scalar work, a direct access of a closed captured
  variable, a copy of the address of one, a scalar kernel of depth one, or a
  call of another function of this kind. The function can call itself.
* It returns undefined on each path, or a scalar of one kind.
  In `return walk(n - 1)` the value comes from the last call of the chain. So
  such an end has the kind that all other ends share.

Only three things can then end the function early: the depth limit, a stop
request, and one of these in a function that it calls. All of them are fatal.

The private form `uvm_aot_fn_N_bare` gets the context, the control word, the
depth of its call and one native argument for each parameter in use. A captured
variable arrives as the address of its cell. A register of a caller owns the
cell, and no instruction of these functions releases or moves anything, so the
address stays valid for the whole call. The form returns its status, together
with the value if it has one. A call compares the depth with the limit
before it enters the callee. At its first instruction the form reads the control
word, as `uvm_aot_open_call` does. It hands its charges to the runtime at each end.

`uvm_aot_attend` serves both cold cases. It names the function and the
instruction in the position record. With `deep` it reports the depth limit.
Otherwise it checks the request and succeeds if nothing has to stop. The record
then names the function of the current frame again.

A parameter without a verified kind can still have the same check in front of
each use. The caller can enter this form only if it holds the value in a native
local of that kind. Every other call uses the frame. A function that all its
callers enter without a frame has no other native form in the module.

### Known functions of a callback

`FUNCTION_TEST` and `CLOSURE_CAPTURE` ([package rules](package-v40.md#known-functions-of-a-callback))
have these helpers:

```c
uint32_t uvm_aot_closure_function(Context *ctx, uint32_t value);
int32_t uvm_aot_function_test(Context *ctx, uint32_t destination, uint32_t value, uint32_t function);
int32_t uvm_aot_closure_capture(Context *ctx, uint32_t destination, uint32_t value, uint32_t capture);
```

`uvm_aot_closure_function` returns the function whose closure the slot holds, and
0xFFFFFFFF for every other value. It changes nothing and cannot fail. A verified body
compares the answer with the function and branches on it. The next test of the same
value uses the same answer if a failed test is the only way to it, because nothing
runs between the two. `uvm_aot_function_test` stores the same
answer in the frame for a body without native registers. `uvm_aot_closure_capture`
stores the captured value or cell as an owned value in the destination slot. Bits 16
to 31 of its last operand hold the index and bits 0 to 15 the function. It traps for a
value that is no closure of that function. Verified code reads a captured scalar back
from the slot.

A list such as `handlers[state](x)` owns its functions, so the tests need no owner of
their own. Two more helpers ask the list itself:

```c
uint32_t uvm_aot_list_function(Context *ctx, uint32_t value, uint32_t list, int32_t index);
int32_t uvm_aot_list_capture(Context *ctx, uint32_t destination, uint32_t list, int32_t index, uint32_t capture);
```

`uvm_aot_list_function` stands for the `SEQ_GET` that reads the function into the slot
`value`. It returns the function of the closure at the index and empties the slot. For
a missing element, a value that is no closure and every other kind of list it returns
0xFFFFFFFF and changes nothing. The `SEQ_GET` then runs as usual, with its own trap.
`uvm_aot_list_capture` is the `CLOSURE_CAPTURE` of the same element. It checks the list,
the index and the function again, so a wrong index can only trap.

`aot/src/scalar/function_loans.rs` proves where a body can use them. No address leaves
the helpers. The proof only has to show that the list still has the same element at the
same index:

* No use can read another value of the slot. The body keeps the index in a local of its own.
* Between the read and each later use of the slot there are only native scalar work,
  jumps, constants, plain copies, reads of variables and scalar fields, tests and
  captures. None of them stores in a list or runs application code. An `AWAIT`, a call,
  an exceptional edge and a release or a new value of the register of the list end the
  loan. A checkpoint does not, because it frees only values that nothing holds.
* A use that is no test or capture first takes the element from the list into the slot
  and ends the loan. This is the general call, or a copy of the function.

If a use can follow the end of the loan without such a step, the read stays as it is.

The direct call after a test is an ordinary `CALL` or `ASYNC_CALL`. It can use a
scalar kernel, a lent argument window or an expanded body like any other. The
function also stays reachable through its closure, so its parameters keep the types
of an entry from outside.

### Calls of function values

`INVOKE` and `INVOKE_METHOD` do not name their target. The general helpers
`uvm_aot_invoke` and `uvm_aot_invoke_method` run it in a child Machine. Fixed code
first asks for the native body of the target and runs it in the frame arena of the
caller, like the body of a direct call.

A fixed module with a `CLOSURE` and one of these calls exports `uvm_aot_closures`, a
`ClosureTable` in read-only data. It has one `ClosureEntry` for each function that a
`CLOSURE` names, except async functions, generators, functions with a rest parameter and
scalar kernels. The index gives the entry of a function id. `CompiledProgram::with_closures`
attaches the table in the registration, and mounting compares the shape of each entry with
the package. A module without entries has null pointers and no such call.

A call has three steps:

1. `uvm_aot_open_closure(ctx, callable, window, destination)` opens the frame and returns
   the body. The destination has bit 8 (`CLOSURE_METHOD`) for `INVOKE_METHOD`. Null
   declines the call. No register, frame, position or charge has changed then, and the
   general helper follows with the same operands. The call declines an unknown target, an
   explicit budget, a stop request, the depth limit, more than 32 values, an unset
   argument and texts above the storage limit. So each of these errors has one place.
2. The generated code calls the body with `(ctx, position, result)`. A function that only
   function values enter reads its scalar parameters from the frame. Where a direct call
   passes them as native arguments, a small function `uvm_aot_fn_N_closure` reads them
   first.
3. `uvm_aot_close_closure(ctx, status, result, pc)` ends the frame after every end of the
   body. It stores the result, or gives an exception the position of the call. A trap keeps
   the position of its own instruction.

The frame holds the captured variables, then `this` if the function reads it, then the
arguments. Missing arguments are `undefined`, and surplus ones are dropped. The captured
variables get owners of their own. `ClosureEntry::lend` marks the first seven slots that
the function only reads. The caller keeps the owner of such an argument, and the callee has
a plain copy, also when it returns the argument. A captured variable has no register in the
caller and never has this bit. The first argument can therefore belong to a register before
the frame of the caller, and `Caller::source` counts in one byte.

A direct call clears what the scheduler has recorded about the last await of its caller. A
child Machine does not. If the caller can wait, `uvm_aot_save_turn` and
`uvm_aot_restore_turn` keep this record around the body.

The stack planner takes the larger of both forms for the space between two frames and
requires the target frame of every `uvm_aot_fn_N_closure`.

### Async scalar entries

Bit 8 of a scalar kernel version is `SCALAR_ASYNC`. The remaining bits
select version 2 (fixed charge) or 3 (counted). Attachment checks the async
flag against the registered function. This flag is valid only for a scalar
body that cannot suspend or reject. A synchronous native caller cannot
select that body as an ordinary scalar-returning function. The async entry
reserves the completion slot before the adapter runs and settles it once.
Escaping promises retain their identity.

The compiler gives a body with scalar work only the ordinary convention before
registration. Such a body holds arithmetic, conversions, branches and calls of
functions with the same property, so it cannot throw. A trap ends the program at
the same instruction in both conventions. Every call of the body must be awaited
at once with proven argument kinds. The caller still executes `AWAIT` with the
private slot and ordering charge.

A nested callee can execute in a suffix of the caller's register arena.
On suspension only the child suffix moves to the scheduler. Publish the
restored register base after every transfer and before any native access.

In a fixed native call to opcode 41, bit 31 of the function operand
marks an immediately awaited async result. The actual target index
occupies the low 31 bits. The emitter requires the verified suspension
mask to kill the result at that await, including paths back through a
loop. Both instructions may have a handler. The call of an async function
never throws. If the child rejects, it gets a real Promise and the await
delivers its error to the handler. The bit is internal to
the generated code. It never appears in a package. A callee need not
have a suspension mask of its own. The caller's mask proves exclusive
use even if the callee returns synchronously. The stored scalar bits
survive handoff. Numeric comparison still follows the ordinary floating
rules, including unequal NaNs and equal positive and negative zero.

A joined child of any width can return in its caller's turn. It extends
the caller's register arena if the arena has room or stays within the
2 KiB limit for an arena that one job may leave to the next. A larger
child that can suspend gets a right-sized frame of its own. A child that
parks moves only its live slots out of a shared arena. Vacant parent
storage may pass to a child only if the entire allocation fits the same
limit. Placement never changes a suspension, release or scheduler check.

The owner can reserve a single private completion when its own pending
Promise is the sole registry entry and no other job can observe the
child. The child starts eagerly. On a real suspension the caller parks
at the next instruction. The parent entry stays blocked until the child
settles, even if the child resumes several times. A scalar return sets
the parent's ready order at settlement and stores the scalar inline.
A synchronous scalar return records its settlement tick before the
adjacent await. That await takes its own registration tick and consumes
one owner job. If the child queued a peer, the caller parks at its
registration order behind that peer. Only the verified caller can
read the bits. Rejection, adoption and managed results materialize
the Promise at its original registry position. Charge one Promise slot
throughout. The link is not a managed node. Count its allocation only
if the Promise materializes. Clear the link on teardown.

A joined child can run its first resumption without parking. This needs
an operand that is already settled and carries no string charge, no
runnable microtask, an unbudgeted native frame, a remaining owner job and
room for both registrations. In queue order the child would then park,
the caller would park at its verified next instruction, and the child
would be the next job. The child instead takes the caller's remaining
jobs and continues in place. The first job boundary releases the dead
slots of the child, then those of the caller by its suspension mask, then
a timer callback, before the platform and control checks. The caller
counts as one parked task until its own await registers. The child
returns the remaining jobs with its result. Only the tick of the caller's
registration moves. Its ready order still follows the child's settlement,
and no other job can share either order. A trap charges the caller's await,
which queue order had already executed. Depth restarts at the child, so
the stack planner adds one native frame for the caller. A child takes one
turn at most, and its own async callees park as before. Any failed
condition leaves both frames on the queued path.

A child with at most 256 registers can save a single surviving scalar
with its index and the frame length. Mixed sparse frames reserve their
live lanes before transferring any ownership. A dense mix of canonical
scalar values up to 32 bits may use one aligned word per slot and four
tag bits per slot, including distinct tags for holes and undefined.
This layout requires at least 50% storage savings and contains no
managed roots. A failed reservation keeps the ordinary register storage. The fixed repeat
path may reuse the owner's byte bound at the same proven scalar site
when native async and threads are absent. Every iteration still checks
the turn limit, clock stability, collection pressure, cancellation and
the platform deadline.

The per-turn microtask FIFO merges runs of resumptions, reactions and
Promise adoptions. Each of its 16 entries stores a two-bit job kind.
The owner queues retain all roots. A run can begin after blocked waiters
because new settlements always sort after unsaturated ready orders.
The Promise registry can compact between jobs. Reuse adoption indices
only while the last adopter in that run keeps its unique order at the
same index. Otherwise discard the batch and select again. Unordered
and saturated keys require stable selection. Equal keys prefer tasks,
then reactions, then adoptions, each in owner order.

Publishing an await adds every saved direct byte and any separate wrapper
to the retained owner bound. A suspended callee may return that bound to
its caller. Within a checkpoint it can also pass to the immediately dequeued
resumption. Drop it on any intervening job. Refresh on collection and quota
pressure, and read external queue charges separately. A turn owner waiting
on the only queued child's private ready task may retain its dense frame
up to 32 slots. The child can suspend again, so this is a size bound, not
a guarantee of immediate settlement.

After a private ready task leaves the queue, the scheduler can establish
an idle checkpoint if its only peer is the blocked parent waiting on
this exact child. The registry holds either the two completions or
one completion with an exclusive private link. The child must be
pending on the same unsaturated scheduler clock. The parent task
keeps both logical completions live, so a sweep would release nothing.
Reactions, adoptions and further registrations prevent reuse. The next
verified repeat still checks the turn, GC pressure, memory, cancellation
and platform deadlines before consuming a job.

A resumed poll owner may have multiple blocked observers. They cannot
run until its still-pending completion settles. This does not authorize
bypassing a runnable peer. Any earlier job, handler-visible rejection,
turn boundary or control request continues to use the ordinary ordering.
The two-observer fixture registers both observers before the first
resumption and inserts a peer before the last await.

Ready-await mode 5 uses the same scheduler checks as discard mode 2.
It can omit a cleanup scan only when dataflow excludes roots from the
drop set and the overwritten destination, and register strings are clear.
A first suspension or scheduler decline still spills every live local.
Mode 4 permits scalar-only cross-site admission. Fixed suspension
records may shift and merge adjacent masks in ascending slot order.

Single-site repeats run before decoding a paired site.
A fixed discard can also encode `0x10000 | prior` in `c`, where
`prior` is the exact nonzero 16-bit resume PC of another ready discard.
Both destinations must exclude owners, both cleanup windows must release
the same possible owners and every intervening path must be scalar and
free of releases, calls, handlers and other suspensions. A match can
reuse the previous sweep under the mode 4 scheduler checks. An unmatched
PC or a failed repeat probe executes the complete mode 2 admission with
the original cleanup window. Bit 31 remains clear. Rebuild paired
generated code and its runtime together.

A site can have several such predecessors, for example after an `if` with
an await in one branch. Each of them stores its resume PC in a local of
the native body when it continues, and the probe adds this local to
`0x10000`. The runtime compares the PC as before. A match also counts as a
repeat of the site for the sweep of the Promise registry, so one sweep
serves both sites even while other Promises are alive.

Other work can lie between two runs of the same site, for example if an
outer loop makes a call around the inner loop with the await. The resume
PC then no longer proves that the frame is clean. The probe adds bit 28 of
`c` (`AWAIT_READY_FRESH`, with bits 31-29 clear), which selects the full
admission and cleanup. If a pure path from the site back to itself also
exists, a local of the native body holds this bit. It is set at the entry
of the body and by the first instruction of each path that is not pure or
that releases a register, and cleared when the site continues. The fast
form of a loop leaves out its instructions, so the entry of that form sets
it for them. Only the first pass of the inner loop then pays for the
cleanup. Bit 28 takes precedence over the predecessor in a paired probe.

A sole admitted completion with zero register string charge can release
a compact single slot directly before storing the discarded result. The
timer callback still drops before the post-job control check. A queued
job, real suspension, due platform work or collection request keeps its
ordinary ordering. Profiling builds sample the original phases.

A sparse scalar entry may select a smaller restoration list from the
verified resume PC before the single entry checkpoint. Its loads must use
that same list and order. Catch entries have their own live inputs. An
invalid PC traps before reading any resumed values. The saved frame and
the entry ABI are unchanged.

Fixed, unbudgeted code can restore up to eight native values directly
from one verified continuation. This requires an exact representation,
a reaching definition on every path and a live saved slot. The entry
checkpoint and resume-PC check precede the arena load. The await result,
exception handlers, generator entries and native arguments exclude this
shortcut. A field write cannot consume the only physical copy of a
local needed after suspension. A cached read whose result must cross
the boundary keeps the checked writeback path.

For a sole ready owner, the post-job check may admit the first repeat.
This only covers verified scalar paths and never precharges a job. A child that still owes its caller a return enqueues
its continuation. With one independently held Promise and no tasks,
the registry has nothing to reclaim, but registering the child must
still invalidate the idle checkpoint. The order counter saturates.

A private wait creates no managed node or reference edge, consumed in
place or parked. It advances the order counter only and never brings a
collection closer. The managed allocation count covers registered
Promises, cells and closures. A scalar-only edge may therefore carry its
admission to another verified scalar-only site in the same frame until
the turn ends. Control, due deadlines, job capacity, external storage
and queue order still apply on each edge. Admission checks collection
pressure, and no operation on an admitted path can raise it. Fresh
admission revokes the earlier one. A repeat consumes two order ticks. A
saturated order cannot establish an idle checkpoint.

After a probe in mode 1–5 or a paired probe returns `SCALAR_DECLINED`,
the spill edge calls `uvm_aot_await` with `c = 6`. Only scalar writebacks
to the managed frame may separate the two calls. The lock check, the
collector poll and the reason for the decline then still hold, so this
call parks the frame without repeating them. The operand, the destination,
the full release mask, the job accounting and every limit are those of
mode 0. The package encoding itself still requires `c = 0`.

A fully spilled fixed `uvm_aot_await` may use bit 31 of `c` to select an
immediate cleanup window. The source slot is in bits 7–0 of `b`. Bits
15–8 of `b` give the first slot. Bits 30–0 of `c`, then bits 31–16 of
`b`, mark up to 47 consecutive positions in ascending slot order, most
significant bit first. The compiler intersects the suspension dead set
with a conservative union of all possible owner slots on incoming paths.
Only the ready continuation may omit dead scalars. A real suspension
uses the original operand and the full physical mask. This permission
does not bypass admission, result assignment, storage, GC or turn checks.
For a mode 2 probe the result is dead and the scalar operand can still
be in a native register. If bit 31 of `b` is set, the same cleanup
window occupies `(a, b)` instead of `(b, c)`. Bits 7–0 of `a` identify
the destination. Decode this form only on admission at a new site.
If bit 30 of `b` is clear and bits 31-16 of `a` are nonzero, the first
owner is implicit. Reconstruct bit 30 of `b` and clear the second mask
word. That word encodes one plus the exclusive upper bound for rescanning
direct storage after release and assignment of Undefined. Compute the
bound from the union of possible incoming roots minus the dead set and
the overwritten result. An empty mask has both fields clear. Releases
that use the second word retain the ordinary format and full scan.
If the owners do not fit in one window, bit 29 of `b` (`AWAIT_READY_OWNERS`)
selects a list instead. Bits 15-0 of `c` give its start and bits 23-16 its length
in the `owners` table of the function descriptor. The table holds ascending slot
numbers, and attachment checks each against the number of registers. As with a
window, only the ready continuation uses the list. A real suspension uses the
original operand and the full physical mask.

A mode 2 probe names its list in `b` instead of `c`, because its result is dead
and it does not read the operand. Modes 1 and 3 read their operand from bits 7-0
of `b`. Bits 23-8 hold one more than the start of the list and bits 31-24 its
length. If bits 23-8 are zero, no list exists and the full mask applies. An
empty list with a start means that no owner is possible. Checked hosts have no
`owners` table and use the full mask. A runtime with debug assertions compares
every shortened release with the full mask: afterwards no dead slot may hold an
object, a text or another managed value.

These proofs also hold inside a `try` block. Only the operations that the
verifier connects to a handler can enter one: `THROW`, the calls, `AWAIT` and
the checked managed operations. The `AWAIT` of a verified scalar cannot reject,
so it has no edge to the handler. The value that a handler binds counts as a
possible owner on every path from that handler. If a rejected `AWAIT` can resume
at the instruction after a site, the resume PC does not identify that site and
the emitter uses the general probe. A scalar kernel between two sites counts as
scalar work.
A repeat uses the existing clean backedge proof. On decline the
generated code spills the original operand and calls mode 0 with the
original register indices. Rebuild the emitter and runtime together.

After a ready probe declines, a linked fast-only body can reacquire the
current slot window once and write its pending scalars directly before
the mode 0 retry. Every slot in this set must be outside the argument
window and have an exact, matching scalar representation across all
physical definitions. This excludes earlier owners and string charges.
Write only dirty locals, using the target layout and canonical bits.
No helper may intervene between acquiring this window and completing
the stores. If any proof is missing, keep the ordered checked setters
for the whole set. The retry keeps the probe's original PC and charge.

The package itself retains zero in the third operand of opcode 42.
The package retains aligned logical masks.

### Linked widget prefix

After host verification, the emitter supplies the immutable widget bytes
and one byte of style length per widget. Constant evaluation derives the
end of the variable rows and slices the two four-byte binding and event
tables. A widget header is one kind byte and little-endian parent and
text constant indices. The linked reader starts the next section at the
end of the event rows. There are no native references into a host buffer.

The owner borrows constant label text and style bytes. Writes acquire
private storage on the first change. A second owner starts from the same
immutable image. Charge logical bytes independently of physical storage.
The checked package reader still verifies full records.
