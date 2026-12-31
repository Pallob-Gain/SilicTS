# AOT ABI v9 for verified UVM38 programs

ABI v9 adds a typed registration to the [ABI v8](aot-abi-v8.md) native calling
convention. Fixed builds emit one native body per registered function. The
compiler can keep proven scalars in native locals and use checked operations
at the remaining dynamic boundaries. The simulator still executes the same
[`.uvm` package](package-v38.md).

## Selecting the ABI

Every verified package uses typed registration. Keep the native object,
registration and stripped image of one build in the same directory.

```sh
node tools/silicts.mjs build examples/buffer/src/main.ts --target uvm-esp32s3-reference -o out/buffer.uvm
node tools/silicts.mjs firmware out/buffer.uvm --mode aot -o out/buffer-v9
```

ABI v8 cannot represent machine numbers, so there is no switch back to it.
Rebuild old packages from source with the current compiler.

## Registration and identity

Typed identities include the [native layout fingerprints](aot-abi-v10.md).
The host and firmware builders request the target header and assert its
identity in the registration. Active application calls remain ABI v9.

- [Program::from_package](../../aot/src/ir.rs) obtains the typed fingerprint
  and per-register facts from the checked host loader. It can fold proven
  tag tests, unwraps and exact `UNBOX` checks. An opaque register retains its
  checks. A missing UVM38 proof table is an error. The public inspection view
  `Package::aot_ir()` stays at v8. `Program::lower` accepts that view for
  inspection and raw IR tests.
- [Generated registration](../../aot/src/lib.rs) checks
  `TYPED_ABI_VERSION == 9` and `FEATURE_TYPED == 1` at compile time and calls
  `.with_typed_features(1)?` for scalar programs or `.with_typed_features(3)?`
  for programs using heap operations. The builder checks the matching HEAP
  marker and operation declarations. The corresponding UVM38 package masks
  are `0x101` and `0x103`. A heap fingerprint also covers the aligned
  layout sizes and field offsets. JSON schema constants contribute their
  complete encoded bytes to the fingerprint. Fixed loading borrows the
  immutable bytes, field names and string literals from the image. The
  builder validates each schema and emits the [decode plan](../../runtime/src/typed/linked_json.rs).
  Rust checks the plan's feature requirements during compilation. Each
  owner initializes its node table and mutable caches independently.
- The [runtime fingerprint](../../runtime/src/aot.rs) is a deterministic
  64-bit FNV-1a hash. The typed stream starts with version 9 and the feature
  word, each as a little-endian 64-bit integer. It includes each function's
  verified representation count and IDs after its register count, alongside
  executable metadata, literal values, instructions and handlers. The v8
  stream keeps its original prefix and omits the representation table. The
  checked loader recomputes the selected identity on attach. This comparison
  detects accidental mismatches and provides no authentication.
- The trusted build verifies one package snapshot before producing the
  [fixed image and descriptor](aot-abi-v5.md#fixed-execution-descriptor-version-4).
  The image omits instructions, exception records, packed layout bodies,
  pattern programs and the type suffix. `FixedExecution` supplies the fingerprint, exception
  metadata, [suspension masks](aot-abi-v5.md#suspension-masks) and immutable
  layout and pattern tables. The host compares the reconstructed
  constants with the original verified constants before publication.
  The MCU trusts the linked pair and cannot recompute the proof from stripped
  bytes. A UVM38 source image can serve either lowering. Keep the generated
  registration, image and object from the same build.

## Fixed firmware and desktop execution

Fixed firmware uses `.fast_only()` and rejects nonzero instruction budgets.
The registration uses `CompiledProgram::new_with_fixed_kernels`. The native
function table and the nullable scalar adapter pointers are static. An
omitted suffix of the adapter table represents functions without adapters.
The immutable tables stay shared when the runtime creates worker threads.

For a checked fixed pair, a synchronous CALL target without an indirect
entry may use the shared `uvm_direct_only` trap at its original ID. The
host intersects the CALL targets with the complement of the external
roots, closure targets, async calls and generator calls. A fallback CALL
still uses the direct symbol. No dynamic dispatch may target these slots.
The compiler drops their table adapters and leaves the body eligible for
section collection without renumbering diagnostics or changing the package.
The checked desktop registration keeps all entries.

A verified UVM38 pool can use a `FixedConstants<N>` table for tags 0
through 10, including BigInts up to 4,096 bits. The checked host
validates the original bytes and layouts. Rust evaluates the prefix,
including exact numeric bits, UTF-8 spans, pattern programs, record
layouts and schema handles, at compile time. Tags 7 and 8 consume the
corresponding descriptors in order. A tag 10 holds an immutable plan
and a dense slot into the current owner's JSON cache. Compile-time
evaluation checks its wire span and computes the target's storage charge.

The fixed pool contains borrowed slices of the state and function headers
immediately following the constants. The rows are byte-aligned and
occupy four and eight bytes respectively. The loader skips all three
tables in one seek and applies the checked reader's logical quota. It
reads names and initial values from the rows, reserves space for the
exact counts, and checks the register limits and function metadata.
Widgets and later sections still use the reader.

A worker reads the same immutable table without copying each constant. Each owner has separate decoded values, schema caches
and matcher state. Signed 64-bit BigInts stay inline. Larger literals
borrow canonical little-endian magnitudes from the image. The sign and
length accompany the slice. Map and Set can hash and compare it directly.
Arithmetic and formatting can still require temporary storage.
The [firmware verifier](../../tools/firmware-package-policy.mjs) checks
`aotAbiVersion`, the LLVM header, registration and native
dispatch. Fixed v9 requires one exported `uvm_aot_fn_N` for each function ID.
There is no budget dispatch, per-instruction tick, duplicate strict body,
`uvm_aot_enter_strict` transfer or standalone `uvm_aot_try_get_*` call.

If a speculative specialization would need a second body, the emitter analyzes
the function again using verified contracts. It can use managed operations
for uncertain values, or lower the original operations without specialization
if an earlier fusion becomes invalid. Emission fails if a strict continuation
is still needed. Scalar kernels and their callback adapters can still be emitted.
Field access, indexing and calls may still use managed values, bounds checks
and runtime services.

Regular desktop AOT selects the same unlimited body or a separate
`_budgeted` body. The latter ticks **before** every original instruction.
It can keep nontrapping arithmetic in native locals within straight-line
regions when doing so saves frame accesses. Branches, resumes, effects and
exception targets split these regions. Live outputs reach the frame before
control leaves a region. If the LLVM module would exceed the size limit,
the desktop can emit only the per-instruction version.

Use `aot --fixed-shape` for a desktop comparison of the firmware code path.
It uses the fast-only emitter and the checked package loader and rejects
nonzero instruction budgets. The interpreter's `run --unchecked-types`
profiling option has no effect on either native build.

## Final-use transfers

Only the [host proof](package-v38.md#reference-lifetimes) can set the final
operand of `uvm_aot_move(ctx, destination, source, mode)` when lowering a
`MOVE` or `BOX` for ABI v9.

| Mode | Behavior |
| --- | --- |
| 0 | Ordinary copy. Raw package and inspection MOVEs require this value. |
| 1 | Transfer an exact string to a string or opaque destination. |
| 2 | Between opaque slots, transfer eligible leaf storage into a single-writer destination. Other values retain copy behavior. |
| 3 | Move a proven dead allocation owner to its destination and remove its source byte charge. |

All transfers leave the source empty and preserve both slots on failed assignment.
Modes 1 and 2 keep the old byte charge until exit and require a suspension-free tail.
Mode 3 uses the verifier's actual successor liveness. At a join, each incoming
edge can still need a different cleanup. The compiler removes a redundant release
after a mode 3 transfer only when no edge can bypass it. `uvm_aot_release`
takes the first register and a constant 32-bit mask, with no firmware liveness table.

## Native typed JSON results

For a typed parse immediately followed by a matching in-place scalar
check, the fixed emitter can use `uvm_aot_json_parse_typed_scalar`.
The decoder consumes the text and schema once, validates all fields and
publishes the result to the frame. The caller reads the exact bits only
on success. A tag mismatch continues at the check with the managed value
still present. A syntax error follows the parse's original catch edge.
Branch targets and changes of protected region prevent fusion.

## Borrowing a synchronous argument window

The host can set bit 31 of the `uvm_aot_prepare_call` window to lend
unchanged arguments to a synchronous callee. Both functions need verified
register facts. Every callee path must leave the parameter slots intact.
Writes, early releases, transfers that consume a parameter, catch
destinations that overlap arguments and suspension exclude borrowing.

With bit 31 clear, bits 24–30 can lend individual read-only owners
among the first seven arguments. Unselected arguments are copied.
With bit 31 set the whole window is lent, and those seven bits instead
identify returned owners the caller can transfer after success. A transfer
needs the same destination or a release on the normal successor. It cannot
consume an ancestor's loan. With partial loans the mask grants transfer
only when prepare-call bit 23 is set. Every loan that could actually
be returned must be eligible for transfer. The caller can keep unrelated
loans live if all returns, including handler returns, name only eligible
loans or ordinary owned locals. For a terminal selector that can replace
a physical return, the compiler checks the union of reachable argument
roots through copies and nested calls. Publishing to the original slot
leaves its owner in place.
Otherwise all partial loans are restored without consuming their owners.
Bit 23 is invalid with bit 31 or an empty loan mask. This encoding is
private to prepare-call. A throw that escapes the frame can transfer
its own source with operand bit 31. Local catches and lent sources retain
their owners. Both normal and exceptional exits restore borrowed slots.

A suffix can overlap the callee's parameter prefix. The arena moves a
middle window temporarily and restores it on return or unwind. The frame
stores indices so arena growth cannot invalidate a borrowed address.
The arguments stay rooted and both logical string windows count toward
the quota. A borrowed argument that escapes the callee needs a new owner.

For both prepared and projected fixed calls, the host can set window bit
22 to provide a storage scan mask in bits 8–15. Bit 8 selects the first
physical argument, bit 9 the second, and so on. The base register fits in
bits 0–7 and the argument count in bits 16–21. The verifier must prove
that every unmarked slot is initialized and contains a number, Boolean,
null, undefined or a fixed-width primitive. Strings and every opaque slot
remain in the scan, including buffers, handles and BigInts. An all-zero
mask skips the scan entirely. If a potentially charged argument sits beyond
the eighth slot, use the ordinary full scan. Depth checks and frame bounds
still cover the whole window. These bits exist only in generated calls.

A synchronous loop can reuse a managed argument copy or a string or
schema constant. Execute the first assignment in place to establish an
owner and charge its storage. A path back to the copy can reuse it while
both slots still own the same value. Writing or consuming either slot,
releasing it early or binding an exception to it clears the corresponding
SSA validity bit. In a chain of copies, only a writer that actually
executes invalidates the next copy. A catch that leaves both owners intact
can retry directly. This never caches the contents of a referenced object
or a parse result.

### Redundant copies at control-flow joins

The compiler can omit a managed `MOVE` or a repeated string or schema load
when the destination already holds the same owner on every incoming path.
It intersects the relationships between live registers at each join, including
loop entry and exceptional edges. Distinct temporary registers can establish
the same relationship. A write, transfer, release or catch binding removes
the affected register. The original charge and checkpoint remain in place.

The proof applies to synchronous and resumable functions with verified
layouts. For a suspension it drops facts involving a register outside
the saved mask on either exit. Resume inputs, completion kinds and
caught errors invalidate the registers they replace. It skips projected cursor
scratch space and abandons the entire optimization if the analysis exceeds
its work or memory budget. No alias table survives into the firmware.

After a successful call the result can inherit an argument's identity
if every return traces through reaching copies to parameters on every
incoming path, including loop and handler edges, and all possible
parameters designate the same owner. A callee may save a copy before
overwriting an input. This proves the copy's identity even when the
original slot cannot be lent. Transfer still requires a separate proof.
The proof checks up to 64 blocks and 64 release rows per function,
eight nested levels and 512 visited blocks overall. A consuming move needs a surviving owner
or an immutable constant to establish a subsequent redundant copy.
The call and any consuming move still execute. Only the normal exit
publishes the result. A failed call preserves its previous destination
until a catch assignment or release overwrites it. A local throw copies
its operand into the binding. When both exits join, a later copy can
disappear only if the identities agree on both paths.

## Projecting a borrowed return

`uvm_aot_forward_ref` can return an original argument without a callee
frame. For a direct return or up to seven verified Boolean branches AOT
uses native selects, adjusting each longer edge by the difference from
the shortest entry path. For larger forward graphs, copies, jumps and
reassigned parameters, a live join uses an LLVM phi to select the actual
argument index and the executed instruction count. Distinct origins can
meet. Every incoming value must still be a live argument, and every
possible origin of a branch condition must be verified Boolean. When all
origins have current native values, a parallel `i1` phi carries the selected
predicate. A synchronous function can also reuse a Boolean omitted from
native liveness when every reaching writer stores its shadow directly.
A missing shadow, including one unavailable after resume, keeps a checked
read of the selected frame slot.

Separate field and length returns can use different source registers,
operation PCs and executed instruction counts. The selected exit supplies
all three, including the PC for a failing access.

An alternate path that needs an effect or a throw executes the original
callee from its entry. Selection only inspected materialized Boolean
arguments, so no effect has to be replayed. A back edge, protected
instruction or unverified condition on one arm can force just that arm
to retry from the original entry. A wrapper retries before either of
its two logical calls. The projected path stays strictly forward and
cannot cross suspension or a handler.
General projections are bounded at 64 instructions
and 64 alias joins each, with a 256-instruction expansion budget per caller.

| Operand bits | Meaning |
| --- | --- |
| 0–7 | Selected argument index |
| 8–11, 25–26 | Low four and high two bits of the selected return PC |
| 12 | Transfer a source released at the next PC, unless borrowed from the parent |
| 13–18 | Executed instructions before the return on this path |
| 19–24 | Upper bound on extra copies that could own string bytes |

A wrapper can use the original parameter window for a forwarding call.
The compiler maps reordered and duplicate arguments to physical indices.
It can trim unused scalar parameters from either end if the complete
window would exceed the callee's register count. Every forwarded argument
and every potentially charged root stays in the window. The projected
argument number is relative to the trimmed base. Its absolute slot is also
the destination, so the callee returns without copying the owner.

After the call, the compiler follows copies, forward jumps and up to seven
expanded Boolean branches. Every predicate must be verified at entry.
Every path must supply a live owner for each operand. A path can return
its selected owner directly. Alternatively, all paths may converge on
the same strict equality, checked scalar field read or sequence length
followed by a return. The operation runs once on the selected slots.
A failed check reports the original read PC and excludes the return
from the charge. A write through a reference, another call, an early
release, a checkpoint or an unproved owner keeps the original code.

For these wrappers only, bits 24–31 hold the skipped copies before and
after the call plus the logical callee arity minus one. The physical
window already accounts for one copy. Preserve the executed instruction
count of each path and charge post-call work only after success.

Check call depth and argument quota before entry. For possible temporary
string owners, bound each copy by the total string bytes in the physical
window. Each join takes the maximum copy count of its predecessors.
Mutually exclusive arms cannot both charge storage. A verified number,
Boolean, primitive, null or undefined value contributes no string bytes.
Opaque operands still count. The emitter uses a single conservative bound
for every projected return. If it would exceed quota, `SCALAR_DECLINED` resumes the
original call or wrapper before charging the skipped instructions, taking
ownership or entering the profiler. That path executes copies and releases
in order, preserving the exact failing PC even if a copy precedes a call
depth failure. Otherwise check control and charge the selected path plus
one return. These hints are private to paired generated code and its
runtime. Rebuild both together.

A terminal projection may chain up to eight selectors, including an
entry at PC zero. Window bit 23 keeps the root argument window available
across the chain. The first call checks the peak temporary storage for
the entire chain. Later selectors cannot decline after that check.
A proven scalar read consumes the exact field width immediately after
obtaining its address. A missing address takes the ordinary checked
read at the same PC. No pointer crosses another call.

A length wrapper with one selector can also project both frames at the
caller. Preflight verifies the maximum depth and live storage before
either logical entry. Both entries still observe cancellation. The
selected branch determines the instruction count and owner. A failed
read reports the wrapper's original PC and omits its return charge.

For a scalar field wrapper, `uvm_aot_try_field_call` applies the same
two-entry checks and reads from the selected argument in the caller.
It uses the original read PC and descriptor. A null output requests
a frame result. For a proven native destination a successful read
returns raw scalar bits through a writable `u64` pointer. A decline
leaves the original call available without having consumed either entry.

`uvm_aot_class_id(ctx, source)` returns a nonzero unsigned class ID.
Zero signals a recorded trap. AOT can compare the integer directly
when all consumers are proven numeric comparisons and there is no
conflicting write or suspension. Other consumers keep the Number result
of `uvm_aot_class_tag`. A fixed build can omit both when no class ID
read is reachable, independently of class construction.

For repeated calls with one boolean and literal strings, the
[compiler](../../compiler/literal-length.mjs) can instead prove both
UTF-16 lengths before emitting the package. It follows simple local
assignments, branches and private selectors with bounded depth and work.
Each literal must pass the usual encoding and length checks. The boolean
expression runs once at the call site, even when both lengths agree.
Dynamic text, unknown effects or a failed proof keep the original call.

On Windows x64 with MSVC and the project LLVM installation, run
`node tools/check-reference-asan.mjs` from the repository root to check
the [projected reads](../../tests/fixtures/borrowed-loads.mjs). The tool
requires sanitizer instrumentation before each native load of a boolean,
u8, f32, number and u64. Two processes each perform ten resets. This
instruments the generated LLVM. Rust code and MCU firmware use their
ordinary builds.

## Direct control flow and initialization

For calls to scalar kernels the builder propagates conservative maximum
entry depths from the verified call graph. Entry points start at depth
one. Indirect, async and generator targets start at the maximum depth.
Cycles and their descendants saturate at 32. Only a path whose entry
bound plus its entire kernel depth fits in 32 frames can omit the check.
All other paths retain the original call-depth trap.

A verified `CLASS_TAG` can deliver a Number and an unsigned native ID
from one prototype read. Comparisons with proven ID bounds use LLVM
integer comparisons. No application cast or field named `constructor`
can establish that proof.

Pure scalar functions with forward branches can call other proven scalar
functions. Every predecessor must define each input, all returns must agree
and every operation must be nontrapping. The compiler rejects recursion and
bounds the expanded call graph at 8 levels and 128 instructions. Each
executed block contributes its actual cost, including the path taken inside a
nested call. Checkpoint placement reserves the conservative upper bound.
A direct kernel can contain one backedge to a poll if the integer pass
proves every entry, the positive step and the exact stopping point. Every
intermediate used in that proof must remain an exactly representable integer.
A reverse pass over the branches and nested calls counts the most expensive
path for each iteration, including the last false test. Both the body and
the worst execution must fit the limit. The output retains a loop and the
block counter charges the path actually taken. Unknown bounds, repeated
backedges, rounding risks and excessive work retain the regular checkpoints.
A leaf whose work bound exceeds its static length stays private to direct calls.

The version 2 callback adapter keeps its fixed instruction cost. A branchy
kernel with a single return PC can use a version 3 adapter. It starts a
private work counter at zero and returns the executed cost in
`RawScalar.reserved`. The runtime requires a cost between one and the
declared upper bound and charges only that cost. Multiple return PCs
retain the ordinary callback path for precise error locations. Direct calls
can still use their native kernels.

An eligible, private local arrow can take immutable captures as leading
scalar arguments. Repeated sites can call the same native body. The call
graph proof does not force inlining.

For integer range inference a growing recurrence widens to unknown when
the normal iteration bound expires. The compiler propagates this loss of
precision to all dependent slots and requires convergence before narrowing
any independent slot. Parameters and exceptional bindings keep their
conservative entry types.

For a sealed `STRUCT_NEW`, an exact input and layout proof lets LLVM store fields
at verified byte offsets. `uvm_aot_alloc_scalar` reserves storage and enforces
quota before the first store. No callback or scheduler step can observe a
partially initialized body. References, class prototypes and ambiguous field
definitions use the checked constructor. Field operations alone still
select the HEAP feature. The registration references the packed allocator
only when the program can construct a record with opcode 72.

## Scalar transfers

The opaque context, invocation-owned position record and raw bit encoding
follow [ABI v8 scalar transfers](aot-abi-v8.md#scalar-transfers-for-fixed-uvm38-code).
The fixed emitter can also use these C entry points.

```c
UvmAotPosition *uvm_aot_enter_slots(UvmAotContext *ctx, uint32_t function,
    const uint8_t *registers, uint32_t count, uint64_t *bits, uint8_t *tags);
int32_t uvm_aot_primitive_scalar(UvmAotContext *ctx, uint32_t a, uint32_t b,
    uint32_t c, uint32_t tag, uint64_t *bits);
```

- `uvm_aot_enter_scalars` packs a 32-bit register mask in ascending order.
  `uvm_aot_enter_slots` takes up to 256 register IDs in caller-specified order,
  including registers above 31. Both perform one zero-charge checkpoint at
  the fresh or saved PC. A null return signals failure. Read outputs only on
  success. Supply aligned arrays with space for every selected slot, disjoint
  from each other, the input list and the context. A zero count needs no arrays.
- Tags 1–10 are primitive kinds, 11 is Number and 12 is Boolean. Tag zero
  covers missing, uninitialized and non-scalar slots. A literal parameter
  default checks for actual `undefined` before choosing the default. A supplied
  value must satisfy its own assertion. A nullable `??` read can instead accept
  either null or undefined.
- A leading argument assertion may write a fresh local instead of its own slot.
  The entry then loads the argument once and the assertion becomes a native
  copy. Its position, charge and failure do not change.
- The saved PC selects the live native inputs after fulfillment or rejection.
  Verified direct inputs and saved native locals use their established
  representation without checking their tags again. An explicit assertion
  still checks its input in the original order. Sparse transfers can copy
  unused slots as zeros because no reachable native read uses an uninitialized
  slot. A literal can be reconstructed
  when every definition reaching a live resume agrees. Narrowing a Number to
  unsigned 32-bit storage requires a range proof. Restored numeric bits are
  checked for range, integrality and negative zero before narrowing.
- `uvm_aot_primitive_scalar` executes opcode 60 once with its original operands.
  It preserves conversion errors, operand order, exact integer widths and
  floating-point rounding. `uvm_aot_buffer_get_scalar` accepts selector 3
  (checked length), 7 (missing elements follow the function's null or undefined
  convention), 26 (numeric DataView or Buffer read) and 36 (invalid index
  traps). The same completion rules apply to
  `uvm_aot_seq_get_scalar`, `uvm_aot_seq_at_scalar` and `uvm_aot_finish_call_scalar`.
- `uvm_aot_value_scalar` runs a verified VALUE_OP once at its original
  collection point. Selector 211 checks its table and produces a `u8` ordinal
  (255 on a miss). Selector 213 pops a dense list with a literal default and
  produces a binary64 number. Neither operation is retried after mutation.

| Producer status | Required caller behavior |
| --- | --- |
| 0 | The managed destination is assigned. Read the exact bits from aligned, disjoint caller storage. |
| 4 | The result has a different representation. Use the assigned managed value or fail its assertion. Leave the output unread. |
| 5 with request bit `0x100` | The managed value is null or undefined. Take the nullish path and leave the output unread. |
| Throw or trap | Follow the original error path without consuming scalar bits. |

Property reads and writes have their own entries. `uvm_aot_property_get` and
`uvm_aot_property_set` take the context, a destination and a `VALUE_OP`
argument window with a fourth zero operand. `uvm_aot_property_get_scalar`
adds the tag and output pointer of a scalar producer. They perform selectors
1 and 2 exactly. A hit on an own data field uses the cache entry of the
instruction. Every other receiver, key, descriptor and error takes the shared
operation. The compiler selects these operations in place of its accessor
helpers only when no live instruction can install an accessor under the key.

A completed producer must never be replayed. The existing
`uvm_aot_try_property_scalar` has its own convention. Status 4 there declines
*before* effects, allowing normal dispatch. A successful property fast path
leaves the native local dirty until its value must be visible in the frame.
Producer status 5 stays local to the optional read. Generator yield separately
uses status 5 at the function boundary.

The emitter can retain a scalar across unrelated operations when it proves
that every managed consumer receives a current copy. The proof includes
exception edges. A later managed read, dirty successor or resumable frame
can still force a writeback. A compiler proof never licenses replaying
an earlier side effect.

## Compiled JSON calls

When selector 129, 209 or 210 is reachable, verified UVM38 LLVM binds
`uvm_aot_json_parse`, `uvm_aot_json_parse_typed` or `uvm_aot_json_decode`
respectively. Their four parameters are the execution context and three
`u32` register numbers for destination, input and schema. The raw parser
ignores the schema operand, which is zero. Both budgeted and fixed paths
select these entries at compile time. The typed parser keeps its exception
edge, while the recoverable decoder produces a result value. See the
[compiled field plans](package-v38.md#compiled-field-plans).

If the next instruction is an owned MOVE of that result, fixed code passes
both destinations in one call. Bit 31 of the destination operand marks this
form. Bits 15-0 then hold the variable's register and bits 30-16 the
temporary. The helper clears the temporary and stores the result in the
variable. The emitter requires a MOVE with no other entry and no release
before it. It keeps the MOVE's position and charge but makes no second call.
A failed parse changes neither register. A text result still takes both
quota checks, the second one at the position of the MOVE. Bodies with an
instruction budget keep the two calls.

Selector 128 binds `uvm_aot_json_stringify` with the same parameters. The
schema operand is zero. All encoders write one growing string allocation
and hand it over as the result.

An object literal whose only reader is the next instruction, a
`JSON.stringify`, uses two paired calls. `uvm_aot_json_literal` takes the
operands of STRUCT_NEW at its PC. While the quota and container limits
are far away it leaves the record out and stores `undefined` in the
record's slot. In every other state it builds the record.
`uvm_aot_json_record` follows at the PC of the `JSON.stringify`. Its
first operand holds the result register in bits 15-0 and the record's
register in bits 31-16. The other two repeat the STRUCT_NEW operands. It
encodes the initializer window, or the record if there is one. The
emitter pairs them only if:

- the two instructions are adjacent and the second has no other entry
- no path reads the record's register before writing it again
- neither the record's register nor a release overlaps the window

Charges, positions, collection points and errors stay on their own
instructions. A module with an unpaired first half is rejected.

A private one-argument wrapper that returns a scalar field of
`JSON.parse<T>(text)` can emit the same projection directly at up to two
loop call sites. The compiler keeps the source location of the parse,
the scalar consumer check and full validation of discarded fields.
Up to four unannotated local constants can split a property chain if every
declaration belongs to that path and the final read is the selected leaf.
Optional chains, computed keys with effects and wider return contracts
keep the wrapper. A result that escapes as an object still has identity.

A verified synchronous flat schema can reserve the object, key and
payload charge with an upper bound. For untyped input a per-byte bound
covers transient containers, properties, list elements and text.
Charges include the active frames and concurrent producers. Near pressure
the ordinary exact checks still run. A loop can keep its first successful
argument copy and schema reference if no entry, write or release can
invalidate either. Each parse still reads the input and creates a distinct
observable object. Reuse is limited to a unique, unobserved, retired root.

## Compiled collection reads

Verified UVM38 selects `uvm_aot_map_get`, `uvm_aot_map_has`,
`uvm_aot_set_has`, `uvm_aot_cursor_next`, `uvm_aot_cursor_done`,
`uvm_aot_cursor_key` and `uvm_aot_cursor_value` for selectors
161, 163, 169 and [214 through 217](package-v38.md#private-built-in-collection-cursors).
Each has the signature
`int32_t(Context *ctx, uint32_t dst, uint32_t source, uint32_t key)`.
Operands name registers. Unary cursor calls pass zero in the unused key
slot. Calls preserve collection points, destination quotas and the usual
status convention. Only selected symbols enter the module's declarations
and signature checks. Public iterator results keep their existing ABI.

UVM38 also binds `uvm_aot_map_new`, `uvm_aot_map_set`, `uvm_aot_set_new`,
`uvm_aot_set_add` and `uvm_aot_iterator_new` directly. The source names
the start of a verified zero-, two- or three-register window. The final
operand is ignored. Dense writes and iterator creation carry a conservative
byte bound into subsequent operations. Each operation still includes
concurrent queues in its budget and falls back to exact accounting near
collection pressure. A sparse key invalidates the cached owner bound.

Checked scalar consumers may instead use `uvm_aot_value_scalar` with the
original two-argument window and selectors 161, 163 or 169. The producer
publishes the managed result once. Optional `Map.get` reads distinguish
a missing or nullish value from a present scalar and a type mismatch.
A mismatch resumes at the original check with the delivered value.
The compiler must preserve the branch targets, source liveness and
exception boundaries required by the other scalar producers.

The numeric lookup entries accept an unboxed key. On a proven dense
loop, the first checked lookup can establish a bounded window while its
receiver stays rooted and unchanged. An invalid shape declines before a
direct read. A private cursor can use `uvm_aot_cursor_numbers` to consume
one numeric step and perform arithmetic locally. It can only overwrite an
existing numeric result and cannot increase retained storage. It preserves
the cycle poll and leaves the next exact storage check to the operation
that grows storage or delivers external bytes. A failed projection has
not advanced the cursor. Mutations between steps retain insertion order,
and exhaustion still uses the ordinary completion path.

For a single arithmetic operation the compiler can also forward the
running total and reuse a cursor already in its argument slot. Every
incoming path must establish the same non-consuming copy without an
intervening write or release. The skipped sum temporary must be dead
afterwards and pass the numeric scratch check. A failed preflight runs
the copies and retains the ordinary numeric projection. This handles a
first iteration that must release a previously managed temporary.
Both paths charge the original number of instructions.

## Native clock reads

For the verified zero-argument `uvm.clock.microseconds` binding and the
verified zero-operand forms of opcodes 48 and 49, generated code calls
`int32_t uvm_aot_clock_i64(Context *ctx, uint32_t flags, int64_t *out)`.
The compiler checks the resolved SDK import before using this entry.

| Flag | Meaning |
| --- | --- |
| Bit 0, `CLOCK_WALL` | Opcode 48 reads wall-clock epoch milliseconds. With the bit clear, opcode 49 and the SDK binding read monotonic microseconds. |
| Bit 1, `CLOCK_POLL` | Check collection pressure before sampling. Clearing this bit requires the same proof as `GC_FRESH`. |

All other bits are reserved and must be zero. The output must be aligned,
writable and independent of the context. Success publishes one signed integer
sample to that output. The caller uses `sitofp` when a binary64 value is needed
and materializes a managed register when required. Failure leaves the output
untouched and reports the original instruction position. The original
instruction charge and platform errors are preserved.

Both executors require integral samples. Monotonic time is in [0, 2^53)
and wall time is within ±8,640,000,000,000,000 ms. Values outside those
limits, non-finite values and fractional samples trap with
`platform clock returned an out-of-range value`. Every allowed sample is
exactly representable as binary64.

## Scalar field loops

For `FIELD_GET` and `FIELD_SET`, [typed lowering](../../aot/src/ir.rs)
groups the packed layouts by field name and storage kind. If every occurrence
of a pair has the same one-based position, it can place that position in the
high byte of the native operand.

| Bits of `c` | Meaning |
| --- | --- |
| 0–15 | Key string constant index. |
| 16–23 | Exact scalar kind 1–12 or traced slot 13. |
| 24–31 | Zero for ordinary lookup or a candidate field position 1–64. |

The package requires a zero high byte. A position conflict leaves it zero.
The [sealed record implementation](../../runtime/src/typed/heap.rs) checks
the candidate against the actual descriptor's bounds, name and kind. Only
the descriptor supplies a byte offset. An invalid candidate fails a checked
access or prevents a pointer lease. Ordinary objects use their own property
lookup and writability checks.

Kind 13 selects `rooted-fields` in a fixed image. A direct read returns
an owned value from the traced slot. A write checks the new storage
charge before replacing its owner and preserves the collection point.
The compiler cannot lease this slot as a scalar pointer, reuse its value
across writes or assume that every reference stored there is acyclic.

A read-only loop can cache multiple invariant own-field reads independently.
Each check runs at its first executed access. Reuse requires an unchanged
receiver and a single definition of the result in the loop. Writable loops
have stricter rules.

The first write to a stable own scalar field can obtain a pointer with
`uvm_aot_scalar_field_slot`. It remains valid only while the receiver stays
live and unchanged, without calls, suspension, re-entry or other heap effects.
Every matching read that feeds only local arithmetic can load the updated
bits through the same pointer. Multiple conditional stores to this exact slot
share the pointer. The first store executed on any path acquires it. An
owner release anywhere in the loop rules out sharing. Until a write succeeds,
including any path that never writes, reads keep their own checked semantics.
A second field, a possible alias operation or a managed consumer of an outdated
result prevents this optimization.

## Guarded sequence loops

For a balanced numeric push/pop pair in a single-entry loop, the first
iteration runs both operations. This establishes type, capacity and
receiver identity. The push length must be dead and no user code can
observe the intermediate list. The next probe uses
`uvm_aot_list_pair_room2(ctx, poll)` to check transient space, collection
pressure and external storage. A successful result can be reused in the
same checkpoint interval. The next actual checkpoint invalidates that
result. A refresh always observes external storage and may skip only a
provably redundant cycle poll. A failed probe executes the ordinary
checked pair with its original positions. Loop exit clears the proof.
Forwarding keeps both instruction charges and leaves the list unchanged.

A proven one-item numeric push uses `uvm_aot_seq_op` with
[`SEQ_OP` mode 1](package-v38.md#dense-number-lists). It reads the source
register directly and keeps allocation and quota checks. Growth can move the
backing storage, so a borrowed window cannot span this operation.

```c
const uint8_t *uvm_aot_byte_window(Context *ctx, uint32_t receiver, uint32_t *length);
uint8_t *uvm_aot_byte_store_window(Context *ctx, uint32_t receiver, uint32_t *length);
const uint8_t *uvm_aot_packed_window(Context *ctx, uint32_t receiver,
    uint32_t kind, uint32_t *length);
typedef struct {
    uint8_t *input, *output;
    uint32_t input_len, output_len;
} PackedWindows;
void uvm_aot_packed_windows(Context *ctx, uint32_t src, uint32_t dst,
    uint32_t kinds, PackedWindows *windows);
typedef struct {
    uint8_t *addresses[3];
    uint32_t lengths[3];
} PackedMix;
void uvm_aot_packed_mix(Context *ctx, uint32_t left, uint32_t right,
    uint32_t dst, uint32_t kinds, PackedMix *windows);
uint8_t *uvm_aot_numeric_window(Context *ctx, uint32_t receiver, uint32_t kind, uint32_t *length);
double *uvm_aot_number_window(Context *ctx, uint32_t receiver, uint32_t *length);
```

The [sequence pass](../../aot/src/seq.rs) recognizes a single access site
or up to two packed reads followed by a store. Overlapping back edges, including nested loops,
form one region. The proof requires a stable receiver, no intervening calls
or other heap effects, and no handlers, suspension or re-entry. Dedicated
scalar temporaries must have no later managed consumer of stale data.
Non-reentrant checkpoints still charge the original instructions. The pass
limits each region to 128 instructions. Four sites are one
[share](aot-abi-v10.md#value-windows) of a function.

The first access uses the original checked operation at its original PC.
A successful read or write can request a window while its receiver stays
live. The length output must be writable, aligned and disjoint from the
context. A null pointer and zero length decline the optimization. The byte
window starts at the exact view offset for Uint8Array, Uint8ClampedArray,
Buffer or a numeric DataView access. The number window exposes contiguous
writable `f64` elements of a dense number list. The read-only packed window
counts elements from the exact subview offset. It requires an exact match
between the requested scalar ABI kind (1–10) and the backing view.
An ordinary `Uint32Array` cannot supply a `PackedArray<u32>` window. Generated
loads use native byte order and assume only byte alignment. Integer values
keep all bits, including the high bits of i64 and u64.

Each direct access requires an unsigned index strictly below the window
length. The original loop comparison proves this for a stable receiver
when the read uses the same unchanged counter and control flow cannot bypass
the test. In that case the read checks only that acquisition returned a
nonempty window. A different index or an independent bound retains its
element comparison. Unsupported representations keep the checked path.
Every successful checked store reacquires the window because the operation
can grow the list and move its storage. Direct stores only replace existing
numeric slots, preserving length, quota and ownership.

For a dense numeric `map`, the emitter requires a checked length snapshot,
a fresh `VALUE_OP 212(length)` destination and a straight-line scalar callback.
The source and destination use the same private index. Their receivers and
the snapshot stay live without reassignment. No branch may bypass setup or
enter the loop body. The proof rejects other effects and bounds the back
edge to a span of 32 instructions. Both windows are acquired together after
the first successful checked store. Equal lengths and distinct addresses
enable the pair. Both bounds stay zero on a mismatch, so each iteration uses
either both direct accesses or both checked operations. A zero-trip map
never requests a pointer.

A dense numeric `reduce` with an explicit numeric initial accumulator can
reuse one checked immutable source window. The proof requires the same
snapshot, private monotonic index and absence of resize, calls and other
effects. The seed remains the result when the loop makes no trips.

For typed views and packed arrays the fixed-size backing permits separate
windows. A simple `map` allocates a fresh matching view and uses the same
zero-based, strictly bounded index for both sites. The discarded store
result can become the result binding only when a dominating overwrite at
the unique exit precedes every later read. A seeded `reduce` can narrow
its private counter and snapshot without changing accumulator width or
operation order. An empty input returns the seed without pinning memory.

An explicit `u32` transform with one packed read and one packed write
can take independent windows for a [fresh result](../../tests/view-map-aot.test.mjs).
For [possibly overlapping subviews](../../tests/view-overlap-aot.test.mjs)
acquire the pair together after the first successful checked write. The
low byte of `kinds` holds the source kind and the next byte holds the
destination kind. The output structure must be writable, aligned and
disjoint from the context and the views. A decline clears both pointers
and lengths. Each length counts elements of its own kind.

A [two-input transform](../../tests/view-mix-aot.test.mjs) can acquire
three views together after its first checked store. The low three bytes
of `kinds`, the addresses and the element counts use left, right, output
order. Declining one view clears all three pointers and lengths. The same
alignment and ownership rules apply as for `PackedWindows`. A map callback
may read a captured packed channel using its current index. The capture
is first evaluated at the original read, so an empty map skips it.

Each distinct backing supplies one mutable base. Loads and stores use
byte alignment and preserve source order even if all three views overlap.
If the compiler proves all three indices copy the same loop-head value,
one unsigned comparison against the minimum element count guards the
iteration. Different indices keep independent checks. A miss preserves
the original checked access order and fault PC. A checked access invalidates
the whole group. No pointer survives a receiver change, heap effect,
reentry or suspension.

A private counter can use `i32` when it starts at zero, advances by exactly
one and has a strict upper bound within `u32`. The proof rejects alternate
entries into the update and initialization sequence. A read-only traversal
can reuse its checked length. Invariant numeric Buffer and DataView reads
with literal offset, numeric kind and byte order can reuse the first
successful result. The checked operation retains all endian, offset and
error handling. Arithmetic on the returned Number retains binary64 semantics.

A changing offset with a constant kind and byte order may also reuse a byte
window after the first checked read. Every load must fit completely inside the
view. Byte-aligned loads reconstruct integers or floating-point bits in the
requested order. Fractional, non-finite and out-of-range offsets return to
the original Buffer or DataView operation at its own PC.

A single numeric Buffer or DataView writer can acquire a **mutable** window
after a checked write succeeds. The emitter proves that the result is
discarded, the receiver stays rooted and the operand setup cannot be entered
midway through. The loop may perform pure arithmetic and non-reentrant
checkpoints. No other access to the backing can overlap the lease. Each
fallback expires that lease and reacquires it only upon success.

The emitter checks the complete byte span before writing in the requested
order, even at unaligned offsets. Integer narrowing is permitted only on
the range shared by Buffer and DataView. Else the original operation
applies Buffer range errors or DataView wrapping. Float32 NaN conversion
also uses the original implementation. Observable return values such as the
next Buffer offset keep their checked operation.

## Scalar closure entry

An eligible scalar adapter receives verified immutable captures before the
ordinary invocation arguments. The compiler requires a native scalar tag
for every captured slot and the same bounded, nontrapping body proof used
for scalar calls. The caller keeps the closure rooted and copies exact bits
to the generated adapter. A tag mismatch or explicit instruction budget
takes the ordinary callable path before executing any part of the adapter.

The ordinary path reads fixed arguments from the caller's register window
or a stack slice for owner-delivered events. Captures, an optional receiver
and user arguments populate the child frame in order. Timer, animation
and Promise delivery preserve the logical parent depth without allocating
startup registers. Spread arguments and rest arrays retain their separate
materialization and quota checks.

A successful synchronous owner event or UI binding may recycle its
register and caller vectors. The owner stores at most one empty pair
with at most 2 KiB of capacity. Slots release their roots before the pair
becomes available. Startup, async and generator entries do not use the
spare. Disposal and reset drop it.

## Xtensa arithmetic and retained frames

In numeric loops on Xtensa, a binary64 multiply or divide by an adjacent
constant positive power of two can use an exponent adjustment. The input and
result must both be normal. The guarded fallback uses constrained arithmetic
so LLVM cannot move the software floating-point call onto the ordinary path.
Subnormals, signed zeros, overflow, infinities and NaNs take that fallback.

UVM38 call operands name an ordered range of at most 32 slots. The
compiler evaluates every argument before selecting that range. An existing
contiguous range can be read anywhere in the caller. If only a prefix is
contiguous and ends at the current allocation frontier, the compiler copies
the remaining arguments into fresh slots after that prefix. Otherwise it
allocates the entire range. The register allocator preserves the range as a
unit. Fixed-register helpers retain their original copies. No input is
overwritten to assemble a call. The receiver and captures count toward the
limit when present in the range.

Synchronous calls on a single execution machine use a
[register arena](../../runtime/src/frame_arena.rs). A caller keeps its roots
at stable indices while the vector grows. Returning or unwinding drops the
callee's slots. A nested async invocation or generator runs with its own
storage. Only the root of that machine can suspend.

Synchronous managed callbacks can reserve a disjoint slice of the same
register arena. The caller remains rooted and its window is restored on
success, throw and trap. New asynchronous and generator activations keep
separate storage. If the contiguous reservation fails, the ordinary
independent allocation remains available.

## Integer loop versions

An unlimited-budget fast body may lower a counted loop nest with exact
integer locals (`i32` or `i64`) in place of binary64 locals: the fast-only
body of fixed firmware and `--fixed-shape` hosts, and the fast body of dual
desktop builds. This is decision D1 of
[the native gap analysis](../plans/native-gap-analysis.md):

- The integer version and the binary64 version belong to the same
  registered function body. The version is selected once, at the nest's
  preheader. Nothing transfers between versions in the middle of the loop,
  nothing resumes or replays, and no read is speculative. An integer
  version is not a strict continuation and never dispatches to the
  interpreter.
- When every fact is proven at compile time (a *static* nest), only the
  integer version is emitted, in place of the binary64 lowering.
- Otherwise (a *guarded* nest) a preheader guard over values available at
  nest entry chooses one version before the nest's first instruction runs.
  The choice holds until the nest exits. A failed guard runs the binary64
  loop that the body would contain without integer versions, unchanged.
- The guard charges nothing, stores no position and calls no helper except
  the read-only `uvm_aot_byte_window(ctx, r, &len)` query, at most once per
  `window(r, kinds)` leaf (byte views 1, 2, 9 and 10 only; packed kinds are
  rejected as `window-kind`). The query changes neither the frame, the trap
  position nor the backing, and the guard never loads through the returned
  pointer: a non-null result only proves the receiver's view kind, and so
  the element range, for the nest. Its other leaves are computed from the
  IEEE bits of binary64 locals: `integer(r)` (finite, integral, not -0,
  magnitude at most 2^53 - 1), `ceil(r)` or `floor(r)` of a bound that is
  only compared (-0 becomes 0; NaN, infinities and magnitudes from 2^53
  fail) and `u32(r)` (a UInt32 local, never fails). An invariant Number
  compared with a kept integer (`i === n`, `bytes[i] === value`) is an
  `integer(r)` leaf. Conditions are evaluated in checked `i64` arithmetic,
  and any overflow fails the guard rather than wrapping.
- The compiler emits no test for a condition that the leaves' domains
  decide (`-(2^53 - 1) <= integer(r)` always holds). A condition that
  never holds rejects the nest or selects a wider local. It also drops a
  condition that the guard's other conditions imply, and omits the
  overflow check of an operation whose operands those conditions bound so
  that the result fits `i64` (if the guard passes, the operands are exact).
  The guard still checks every leaf that a folded or dropped condition
  names, so view kinds and integral values remain proven.

Every kept value is an exact integer without -0, within +-(2^53 - 1) and
within its width. The proof covers:

- trip counts: `distance = bound + inclusive - offset - begin` and
  `iterations = ceil(distance / step)`, at most 2^31 - 1 per loop, with the
  product of the trip counts of a nest checked rather than assumed;
- inclusive and descending bounds, and the final update of the induction
  variable. For example, `i <= 2147483647` ends with `i` at 2^31, so `i`
  needs an `i64` local or the nest is rejected;
- conditional and monotone increments, with each increment's interval;
- every other write of a counted variable inside its own loops: a value
  stored before `break` or `return`, a temporary value that a later write
  restores, and an update that runs before the test that ends the loop
  (`while (--i > n)`);
- an enclosing counter that an inner loop reads, at the value it holds
  when the inner loop starts, which may be past the enclosing test;
- `!==` tests, only when the bound is reachable from the start by the step;
- every arithmetic intermediate, accumulators included:
  `|acc0| + T * max(|lo|, |hi|) <= 2^53 - 1`;
- register steps, which must be at least 1 (or at most -1 for descending
  loops). A zero, negative-for-ascending, fractional or NaN step fails the
  guard.

Each version executes the same instructions with the same charges at the
same PCs. It also keeps the same checkpoints (every loop, at most 256
instructions apart, with the same function ID and PC), the same position
stores before effectful helpers, the same polls at back-edge destinations,
the same helper calls, and the same traps and error order. The invocation's
position record and native instruction counter are shared, so
`uvm_aot_checkpoint`, `uvm_aot_account` and `uvm_aot_return_counted`
settle the same counts. `metrics.instructions` therefore matches the
interpreter. In an integer version, the branch that decides whether a
checkpoint is due carries branch weights that mark it unlikely; they are
metadata and change no value, charge or site. A panic, a fatal native trap,
cancellation or watchdog expiry
inside an integer nest reports the same function and PC and bypasses
application `catch` and `finally` as before.

On every normal exit edge, the kept values live at the destination are
converted with exact `sitofp` into their binary64 locals. A binary64 use
inside the nest (the report's `conversions`) converts at that use. Since
the kept value is an exact integer within +-(2^53 - 1), each conversion
gives the binary64 value the original loop would hold, never -0. A helper
result that the nest keeps as an integer (an element read whose view kind
the guard proved) is converted with `fptosi`, which is exact for the same
reason. An error that leaves the nest for a handler is such an exit too. Its
kept values are those from before the instruction that failed. A handler inside
the nest belongs to the version. A version is rejected (`binary64-remains`) when any binary64
addition, subtraction or comparison, `===` included, would remain in an
iteration, when an iteration would convert more values than the
`conversions`, or when its other binary64 work would not be smaller than the
loop's. An iteration consists of the instructions on a cycle inside the nest. The
code of a `return`, `break` or `throw` that leaves the nest runs once and
does not count. A `THROW` with a handler in the nest adds the kept values
that this handler can read to the `conversions`.

Integer versions apply only to the fast bodies of ABI v9. A body with a
strict continuation is rejected (`strict-continuation`), and the strict
per-instruction path of desktop builds with an explicit budget never uses
them. LLVM may still outline a version into an internal function of the
same body. Such a function is never exported or registered, and only its
registered body calls it. Guarded nests are limited to 512 instructions. One
[share](aot-abi-v10.md#value-windows) of the limits of a function is 1,024
duplicated instructions and 24 KiB of duplicated IR text (`byte-cap`). If the
module still exceeds the emitter's size limit, it is emitted again without
integer versions.

`uvm-aot --no-integer-loops` emits only the binary64 lowering (the board
A/B control), and `--emit-loop-report` (fast-only IR) writes the
`silicts-loop-coverage-v1` report. It lists, per function, each static and
guarded nest with its loops, integer locals, guard and duplicated
instructions, and each rejected nest with its first reason.
`silicts aot --fixed-shape` and `silicts firmware` always write the report
(firmware: `application.loops.json`) and record its summary as
`integerLoops` in the manifest; dual `silicts aot` builds record only
`integerLoops.enabled`. All of them accept `--integer-loops on|off`; with no
option, `UVM_AOT_INTEGER_LOOPS=0` selects off. `verify-firmware` re-derives the `--no-integer-loops` control from the
verified package and checks the following:

- the report matches the IR's fingerprint and the manifest;
- functions without versions are unchanged;
- versioned bodies call no helper that their binary64 code does not call,
  except the guard's `uvm_aot_byte_window` query (only in the preheader
  block, once per window leaf), and use no tick, budget dispatch, strict
  copy or speculative read;
- the two argument forms of a [fixed indexed read](#fixed-indexed-reads)
  count as the same operation only at matching result sites, with the same
  receiver, flags and output. The i64 operand must come from the original
  index register's reported integer shadow. A 32-bit shadow requires sign
  extension. The binary64 fallback retains the original call;
- checkpoints, position stores and charges appear once per version;
- per iteration, the integer versions perform no binary64 addition,
  subtraction or ordered comparison (`__adddf3`, `__subdf3`, `__ltdf2`,
  `__ledf2`, `__gtdf2` or `__gedf2` on Xtensa), convert to binary64
  (`__floatsidf`) only for the reported uses, and perform fewer binary64
  operations in total than the loops they replace.

## Fixed native call sites

Code generated from a verified import can call a dedicated
`uvm_aot_abi2_<id>` shim. The registration resolves the exact library, name,
version, argument types and result type at build time. The argument count
and the number of buffer borrows are constants. The shim receives the
frame, destination and start register. Widths, buffer alias checks, error
routing and the lifetime of each borrow follow the ordinary binding ABI.
No entry is inferred from an import number alone.

A fixed scalar allocation immediately followed by an array store can set
bit 16 of the allocation destination (`ARRAY_CONSTRUCTION`). With block
reuse enabled, up to four sealed bodies share one backing allocation.
Each has its own identity, references and quota charge. The first word of
each slot holds its alias count. A store may set bit 16 on its source
(`ARRAY_MOVE_SOURCE`) only when that temporary is released at the following
PC. The checked store validates the array, index, source and budget before
taking ownership. A failed guard leaves the original operands available.
Neither hint is part of a package operand.

## Suspended frame storage

An ordinary async call returns to its caller at the first await. A timer
callback already executing as the owner can consume its first ready
checkpoint if no other job is ahead of it. During an owner turn the current
frame may continue across an immediately ready scalar or a fulfilled
zero-charge value if no earlier Promise job is ready. Every continuation
consumes a job from the same turn limit, cooperates with the host and
checks cancellation and retained storage. It cannot poll external I/O
or run a timer ahead of the Promise queue.

A private await can hold the original object, class record, array, numeric
list, Map, Set, built-in iterator, ArrayBuffer or view in the resume slot.
The backing registry still owns its storage charge. An old managed
destination prevents early replacement. Strings and immutable buffers
can occupy a queued slot with their payload charged there. Each private
wait still consumes a logical Promise slot and follows settlement order.
An actual Promise retains its identity, handlers and adoption steps.

For verified scalar awaits in loops outside a handler, fixed code may
publish the operand and call `uvm_aot_await` with the private operand
`c = AWAIT_READY_ONLY`. Success keeps live native locals and their dirty
flags. Only `SCALAR_DECLINED` may retry. This status precedes any enqueue,
settlement or job count change. The slow edge spills the other live locals
before calling the ordinary await. The instruction is charged once and a
trap is terminal. The package still requires `c = 0`. The operand is always
available even if it dies on both continuation edges.

With `c = AWAIT_READY_DISCARD`, the operand is a verified scalar and
the managed destination is dead. No slot needs to hold the discarded
result on success.
A decline spills the operand along with the other live locals before the
ordinary await. This proof never skips job accounting or Promise ordering.
With `c = AWAIT_READY_REPEAT`, the result is live. The scheduler checks
the same ordering, capacity, cancellation and owner conditions. The first
visit releases dead roots. A repeat at the same resume PC can skip
another sweep only when all paths back to that site without an intervening
await consist of pure scalar work. The runtime
still updates the managed destination. After immediate success the compiler
can forward independently verified scalar bits into the native destination
without a second managed read. A genuine suspension reloads the result from
its own continuation. Catching awaits and unknown inputs keep the normal
result transfer.

The compiled entry can consume a stable repeat directly in a resumed
owner frame. It first proves the queue idle, checks the job and promise
limits, and verifies that both collector polls fall within the quiet
window, including the new allocation. A pending checkpoint, cancellation,
held lock, fatal worker error or missing storage bound takes the general
path before any mutation. A successful repeat advances the scheduler
clock twice, consumes one job and one logical allocation, and publishes
the resume PC. Profiling records a job boundary.

For a repeated await with a live native scalar consumer, the compiler
can use the discard checkpoint and retain the result in a native slot.
The previous value's release mask never applies to that new result, even
when the input and output share a register. A later managed read or
suspension receives a writeback. A decline spills the original operand
before the ordinary await.

The proof tracks paths that cross a different non-catching await
separately. Immediate success and queued resumption both establish
that other site's resume PC. A return to the first site therefore runs
full cleanup, even if the intervening work created managed roots. A
shortcut that bypasses the second await must still be pure. A different
await whose rejection handler could share the first resume PC rules out
this optimization.

A frame whose arguments and every reaching write are scalar has no
managed roots to release. For a discarded or native-only ready result,
`AWAIT_READY_SCALAR_FRAME` skips the empty release sweep even across
different sites. A complete promise scan must establish that no entries
were released before the scheduler reuses that result across sites.
Reclaiming a cycle invalidates the proof even if the collection occurred
before the next instruction. Each immediate transition records the new
resume PC and spends a job. A catch binding, an opaque input or a
potentially managed write disables the whole-frame proof.

A straight sequence of scalar awaits still suspends at the first ordinary
call boundary. The compiler can recover the normal scalar result of a
bare await from its operand, even when the package conservatively marks
the result dynamic. This requires a closed sequence of scalar producers
with verified inputs, consistent kinds at every write, and no calls,
handler edges, generator inputs or guarded reads. Later awaits can forward
their results directly on success. The decline edge spills all live inputs
before trying the ordinary operation once.

An async iterator adapted from a synchronous iterator still observes both
checkpoints. The compiler may omit a release only for a slot proven empty
on every incoming path.

The fixed compiler can skip an otherwise redundant write of a scalar
local between effects. Every managed reader needs its own existing
writeback. At each await either the verifier marks the slot dead for
both continuations or the exact await has a writeback. The ready edge
keeps the native value, and the slow edge retains that writeback.
An await operand remains an explicit input, even if dead afterwards.
A missing proof, managed write, catch destination, generator or mixed
continuation prevents this optimization.

In a verified synchronous generator each start or yield continuation
begins a separate native region. The compiler restores live numeric
locals and spills the yielded operand before suspension. It treats the
injected payload as dynamic and accounts for the implicit write to the
resume reason. A pre-yield integer range cannot narrow a later reason.
The driver retains control over next, throw and return.

A native continuation can rematerialize a local literal when all definitions
reaching its live resumes provide identical bits of the same kind. This
covers Boolean, Number and fixed-width primitives, including signed zero
and NaN payloads. The compiler excludes these literals from resume masks
and sparse transfers. Entry arguments, catch bindings and differing bit
patterns keep their ordinary restores. The managed frame and its root
lifetimes stay unchanged.

The executor applies the [release masks](package-v38.md#releases-at-suspension)
after securing the awaited promise or yielded value. The remaining frame
owns all references needed by any continuation. This applies to dense and
sparse frames, including a settled await and repeated generator yields.

[SavedRegisters](../../runtime/src/async_state.rs) considers packing only
pending awaits and generator starts with 16–256 slots. It keeps a dense
frame for an already-ready await, a later generator yield or any case
where sparse storage would save less than half the slot bytes. A failed
reservation also keeps the dense frame. Failure to allocate the restored
register vector is a runtime trap.

The sparse header stores the inclusive last register index in one byte.
It caches direct payload bytes during packing in the same space as the
dense byte count. Counts of 65,535 bytes or more request an exact scan.
Root lanes retain their independent charges. Resume subtracts the old
charge before accounting for each overwritten slot.

Sparse storage omits uninitialized slots, records runs of explicit
`undefined` and groups adjacent canonical scalars of one tag into 8-, 16-,
32- or 64-bit lanes. The tag preserves distinctions such as Number, `f64`
and `u64`. Adjacent references of the same kind use pointer lanes for cells,
objects, arrays, closures and promises. Each alias retains its own strong
reference. Singletons, noncanonical values and other roots keep their
ordinary representation. Quota accounting still charges the original
payload and cycle collection visits every retained edge. The native restore masks described under
[scalar transfers](#scalar-transfers) separately select which inputs to
copy into native locals.

The [plain generator cursor](package-v38.md#plain-generator-cursors) uses
the same frame and cleanup paths. The optimization removes the transient
iterator result and method dispatch inside the loop. It preserves explicit
protocol calls and distinguishes a yielded `undefined` from exhaustion.

Fulfilled promises store numbers, booleans, fixed primitives, null,
undefined, strings, immutable buffers, objects and arrays directly in the
settlement state. The common cases share the same allocation and footprint
as the generic payload. Object and array results preserve identity through
adoption and remain visible to the cycle collector. Rejections retain the
full thrown value. Reset severs pending clocks and drops suspended roots.

## Timing and diagnostics

Fixed code preserves the original instruction counts and diagnostic PCs.
It stores the PC before effects and settles deferred charges at checkpoints,
returns and other exits. Firmware that reads no console input discards the
settled counts, and fixed checkpoints omit the budget, size and PC traps that
mount and the builder already exclude (see [ABI v8](aot-abi-v8.md)).
Conditional checkpoint sites cover loops and bound
pending charges to 256 original instructions per invocation, including expanded
scalar calls. A failed argument or read assertion reports its own PC. A getter
that throws reaches its original handler. Resuming an async function does not
recharge its entry checks.

These are instruction bounds. Execution time, stack use, RAM and linked
firmware size require measurements on the selected board. See the
[S1c acceptance criteria](../plans/roadmap.md#64-s1c-one-guard-free-native-body-per-function).

## Native arithmetic, position stores and cycle polls

Arithmetic uses LLVM's default rounding without fast-math flags. The [IEEE
lowering rules](../plans/design/ng3-ieee.md) keep separate binary32 rounding,
protect widening and prevent identity folds that change signaling NaNs.

The invocation position has a dedicated LLVM alias scope. Only its stores
carry that scope. Loads and stores through disjoint register, heap and cursor
windows may exclude it. Two windows can overlap. Every runtime call remains
free to read or change the position. Branch weights favor success while
preserving the original failure edge, source location and instruction count.

Typed native code can set bit 31 (`GC_FRESH`) in the first register operand
of the specialized class ID and tag, collection, cursor, numeric lookup
and scalar buffer entries. The numeric cursor uses the packed slots operand.
[Clock reads](#native-clock-reads) encode the same proof by clearing `CLOCK_POLL` in
a separate flags argument.
These flags are private to generated calls and have no package encoding.
The callee strips `GC_FRESH` before register checks. The compiler needs a successful earlier poll
on every incoming path with no intervening effect that could change the
collection decision. A window that bypasses the earlier helper cannot establish
this fact. Calls, mutation, unclassified operations, resumes and handler entries
must reestablish freshness. The hint never skips a quota check, scheduler
checkpoint, cancellation observation, argument check or assignment.

## Fixed Math calls

Typed applications use a separate entry for each of selectors 99,
103–111 and 114–115. The verified selector fixes the argument count.
`imul` and `parseInt` take two source registers. The other entries take one
and ignore the second register field. Poll before fetching inputs, fetch
both before conversion and assign only after success. The interpreter and
native entry use the same conversion and arithmetic definitions. A frozen
receiver retains its error path. The builder's existing feature gates
still exclude unselected math groups from firmware.

## Fixed indexed reads

Fixed typed code can name a selected buffer or value reader directly. The
register-window forms retain the original collection point, argument order,
destination and failure position. The generic forms remain for other reads.

The by-value entries `uvm_aot_view_read`, `uvm_aot_dataview_get` and
`uvm_aot_sequence_read` take the context, receiver register, an i64 index,
a u32 flag word and a writable u64 output pointer. The `_number` forms
accept a binary64 index instead. Signed narrow indices sign-extend, unsigned
narrow indices zero-extend. Source kinds 7 and 8 preserve all original bits.
A high-bit u64 is out of range even for a relative read.

Flags use bits 0–8 for the scalar tag and optional bit, 10–13 for DataView
kind, 14 for little endian, 16–23 for destination and 24–31 for wide index
kind (zero otherwise). Unused bits are zero. DataView mode requires verified
literal kind and byte order. An integer loop may pass a proven integer shadow
in place of a binary64 index. The original conversion and bounds rules apply.

The proof requires a private argument temporary with one reaching definition
and one use, a private destination, and no suspension or exception handler.
On success only the native consumer sees the returned bits. On mismatch the
reader assigns the actual value before transferring to the original check.
A failing read or an absent optional result never publishes scalar bits.
No operation runs twice.

## Synchronous scalar writeback

For verified synchronous bodies, the compiler tracks possibly dirty locals
through branches and loop back edges. A managed instruction reads its named
operands and any implicit argument, receiver or capture window before the
operation. It flushes those dirty inputs. A handler inherits the state before
a throwing operation publishes its result, except for its own catch binding.
A return reads its result. An explicit throw materializes the live inputs.
The proof excludes parameters, managed definitions, suspension, mixed strict
continuations and unclassified operations. Frame slots that might hold a
managed reference always retain their normal ownership and release behavior.

## Production checkpoint cadence

A fixed typed image without a console reader can use
`--no-instruction-count`. The builder selects the matching Cargo feature
`fixed-no-instruction-count`. The generated registration compares the
expected mode with `uvm_runtime::aot::INSTRUCTION_COUNT` at compile time.
The verifier checks both the emitted IR and this assertion. Test and
profiling images retain accounting. An inspection-only fixed-shape IR
can use the option, but a desktop executable cannot. Host tests link such IR
through `buildAot`'s `checkpointCountdown` and compare results, not counts.

The producer keeps a single remaining allowance per invocation. It starts at
256 and drops by each executed group cost. A branching kernel receives its
caller's allowance by address. A site with maximum next run R checks
`left < R`, equivalent to `pending > 256 - R` in the counted image.
A successful checkpoint resets the allowance. The same sites still check
cancellation, watchdog expiry and worker failure. Checkpoint and return
helpers receive zero executed instructions. Exit-only accounting calls
disappear. A compiler charge pattern the finalizer cannot classify fails
the build.
