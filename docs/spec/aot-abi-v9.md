# AOT ABI v9 for verified UVM38 programs

ABI v9 adds a typed registration to the [ABI v8](aot-abi-v8.md) native calling
convention. Fixed builds emit one native body per registered function. The
compiler can keep proven scalars in native locals and use checked operations
at the remaining dynamic boundaries. The simulator still executes the same
[`.uvm` package](package-v38.md).

## Selecting the ABI

| Input to AOT | Default | With `--legacy-lowering` |
| --- | --- | --- |
| Verified UVM38 | ABI v9 with `FEATURE_TYPED = 1` | ABI v8 |

Build the package once to compare the two firmware paths. Use separate output
directories so the native object, registration and stripped image stay together.

```sh
node tools/silicts.mjs build examples/buffer/main.ts --target uvm-esp32s3-reference -o out/buffer.uvm
node tools/silicts.mjs firmware out/buffer.uvm --mode aot -o out/buffer-v9
node tools/silicts.mjs firmware out/buffer.uvm --mode aot --legacy-lowering -o out/buffer-v8
```

The rollback switch changes AOT generation only. It also works with
`node tools/silicts.mjs aot` and the Rust `uvm-aot` CLI. Both paths verify
the package. Firmware `--mode vm` rejects the switch. Rebuild old packages from source with the current compiler.

## Registration and identity

- [Program::from_package](../../aot/src/ir.rs) obtains the typed fingerprint
  and per-register facts from the checked host loader. It can fold proven
  tag tests, unwraps and exact `UNBOX` checks. An opaque register retains its
  checks. A missing UVM38 proof table is an error. The public inspection view
  `Package::aot_ir()` stays at v8. `Program::from_legacy_package` lowers that
  view without scalar specialization from register proofs. Both paths retain
  the host's verified suspension masks.
- [Generated registration](../../aot/src/lib.rs) checks
  `TYPED_ABI_VERSION == 9` and `FEATURE_TYPED == 1` at compile time and calls
  `.with_typed_features(1)?` for scalar programs or `.with_typed_features(3)?`
  for programs using heap operations. The builder checks the matching HEAP
  marker and operation declarations. The corresponding UVM38 package masks
  are `0x101` and `0x103`. A heap fingerprint also covers the aligned
  layout sizes and field offsets. JSON schema constants contribute their
  complete encoded bytes to the fingerprint. Fixed loading borrows the
  immutable bytes, field names and string literals from the image. Schema
  validation and allocation of the local node table still happen at load time.
- The [runtime fingerprint](../../runtime/src/aot.rs) is a deterministic
  64-bit FNV-1a hash. The typed stream starts with version 9 and the feature
  word, each as a little-endian 64-bit integer. It includes each function's
  verified representation count and IDs after its register count, alongside
  executable metadata, literal values, instructions and handlers. The v8
  stream keeps its original prefix and omits the representation table. The
  checked loader recomputes the selected identity on attach. This comparison
  detects accidental mismatches and provides no authentication.
- The trusted build verifies one package snapshot before producing the
  [fixed image and descriptor](aot-abi-v5.md#fixed-execution-descriptor-version-3).
  The image omits instructions, exception records, packed layout bodies and
  the type suffix. `FixedExecution` supplies the fingerprint, exception
  metadata, [suspension masks](aot-abi-v5.md#suspension-masks) and immutable
  layout tables. The host compares the reconstructed
  constants with the original verified constants before publication.
  The MCU trusts the linked pair and cannot recompute the proof from stripped
  bytes. A UVM38 source image can serve either lowering. Keep the generated
  registration, image and object from the same build.

## Fixed firmware and desktop execution

Fixed firmware uses `.fast_only()` and rejects nonzero instruction budgets.
The [firmware verifier](../../tools/firmware-package-policy.mjs) checks
`aotAbiVersion`, `legacyLowering`, the LLVM header, registration and native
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

The source becomes empty after a successful transfer. Its byte charge remains
in the frame until exit. Any reachable suspension after the move prevents
the transfer. If the ordinary assignment checks fail, both slots retain their old values.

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

## Native clock reads

For the verified zero-argument `uvm.clock.microseconds` binding, the
compiler resolves the import once. The emitted call is
`int32_t uvm_aot_clock_us(Context *ctx, uint32_t destination, double *out)`.
It retains the original instruction charge, collection point, platform
clock and error path. Success writes the destination and exact binary64
result once. A failed read leaves the output untouched. The output must
be aligned and independent of the context. The SDK name alone cannot
enable this shortcut. Opcode 49 uses the same monotonic path. Opcode 48
uses `int32_t uvm_aot_wall_time_ms(Context *ctx, uint32_t destination, double *out)`
for wall-clock epoch milliseconds. Both preserve the platform's error semantics.
Only the verified zero-operand form receives this specialization.

## Scalar field loops

For `FIELD_GET` and `FIELD_SET`, [typed lowering](../../aot/src/ir.rs)
groups the packed layouts by field name and scalar kind. If every occurrence
of a pair has the same one-based position, it can place that position in the
high byte of the native operand.

| Bits of `c` | Meaning |
| --- | --- |
| 0–15 | Key string constant index. |
| 16–23 | Exact scalar kind 1–12. |
| 24–31 | Zero for ordinary lookup or a candidate field position 1–64. |

The package requires a zero high byte. A position conflict leaves it zero.
The [sealed record implementation](../../runtime/src/typed/heap.rs) checks
the candidate against the actual descriptor's bounds, name and kind. Only
the descriptor supplies a byte offset. An invalid candidate fails a checked
access or prevents a pointer lease. Ordinary objects use their own property
lookup and writability checks.

A read-only loop can cache multiple invariant own-field reads independently.
Each check runs at its first executed access. Reuse requires an unchanged
receiver and a single definition of the result in the loop. Writable loops
have stricter rules.

The first write to a stable own scalar field can obtain a pointer with
`uvm_aot_scalar_field_slot`. It remains valid only while the receiver stays
live and unchanged, without calls, suspension, re-entry or other heap effects.
If one matching read feeds local arithmetic only, subsequent iterations can
load the updated bits through the same pointer. Until a write succeeds,
including any path that never writes, reads keep their own checked semantics.
A second field, a possible alias operation or a managed consumer of an outdated
result prevents this optimization.

## Guarded sequence loops

A proven one-item numeric push uses `uvm_aot_seq_op` with
[`SEQ_OP` mode 1](package-v38.md#dense-number-lists). It reads the source
register directly and keeps allocation and quota checks. Growth can move the
backing storage, so a borrowed window cannot span this operation.

```c
const uint8_t *uvm_aot_byte_window(Context *ctx, uint32_t receiver, uint32_t *length);
uint8_t *uvm_aot_byte_store_window(Context *ctx, uint32_t receiver, uint32_t *length);
const uint8_t *uvm_aot_packed_window(Context *ctx, uint32_t receiver,
    uint32_t kind, uint32_t *length);
double *uvm_aot_number_window(Context *ctx, uint32_t receiver, uint32_t *length);
```

The [sequence pass](../../aot/src/seq.rs) recognizes a single access site
or a matched map read and store. Overlapping back edges, including nested loops,
form one region. The proof requires a stable receiver, no intervening calls
or other heap effects, and no handlers, suspension or re-entry. Dedicated
scalar temporaries must have no later managed consumer of stale data.
Non-reentrant checkpoints still charge the original instructions. The pass
limits a function to four sites and limits each region to 128 instructions.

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

## Suspended frame storage

The executor applies the [release masks](package-v38.md#releases-at-suspension)
after securing the awaited promise or yielded value. The remaining frame
owns all references needed by any continuation. This applies to dense and
sparse frames, including a settled await and repeated generator yields.

[SavedRegisters](../../runtime/src/async_state.rs) considers packing only
pending awaits and generator starts with 32–256 slots. It keeps a dense
frame for an already-ready await, a later generator yield or any case
where sparse storage would save less than half the slot bytes. A failed
reservation also keeps the dense frame. Failure to allocate the restored
register vector is a runtime trap.

Sparse storage omits uninitialized slots, records runs of explicit
`undefined` and groups adjacent canonical scalars of one tag into 8-, 16-,
32- or 64-bit lanes. The tag preserves distinctions such as Number, `f64`
and `u64`. Singletons, noncanonical values and managed roots keep their
ordinary representation. Packing preserves exact bits, object identity and
the logical charge of the surviving frame. Quota and collection scans visit
retained roots directly. The native restore masks described under
[scalar transfers](#scalar-transfers) separately select which inputs to
copy into native locals.

The [plain generator cursor](package-v38.md#plain-generator-cursors) uses
the same frame and cleanup paths. The optimization removes the transient
iterator result and method dispatch inside the loop. It preserves explicit
protocol calls and distinguishes a yielded `undefined` from exhaustion.

## Timing and diagnostics

Fixed code preserves the original instruction counts and diagnostic PCs.
It stores the PC before effects and settles deferred charges at checkpoints,
returns and other exits. Conditional checkpoint sites cover loops and bound
pending charges to 256 original instructions per invocation, including expanded
scalar calls. A failed argument or read assertion reports its own PC. A getter
that throws reaches its original handler. Resuming an async function does not
recharge its entry checks.

These are instruction bounds. Execution time, stack use, RAM and linked
firmware size require measurements on the selected board. See the
[S1c acceptance criteria](../plans/roadmap.md#64-s1c-one-guard-free-native-body-per-function).
