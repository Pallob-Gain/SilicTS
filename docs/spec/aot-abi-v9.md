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
  view without importing register proofs.
- [Generated registration](../../aot/src/lib.rs) checks
  `TYPED_ABI_VERSION == 9` and `FEATURE_TYPED == 1` at compile time and calls
  `.with_typed_features(1)?`. This setter rejects zero and unknown feature bits.
  Legacy registrations omit it. The UVM38 package suffix uses its own
  feature word, `0x101` (`TYPED` and `CONTRACTS`).
- The [runtime fingerprint](../../runtime/src/aot.rs) is a deterministic
  64-bit FNV-1a hash. The typed stream starts with version 9 and the feature
  word, each as a little-endian 64-bit integer. It includes each function's
  verified representation count and IDs after its register count, alongside
  executable metadata, literal values, instructions and handlers. The v8
  stream keeps its original prefix and omits the representation table. The
  checked loader recomputes the selected identity on attach. This comparison
  detects accidental mismatches and provides no authentication.
- The trusted build verifies one package snapshot before producing the
  [fixed image and descriptor](aot-abi-v5.md#fixed-execution-descriptor-version-2).
  The image omits instructions, exception records and the type suffix.
  `FixedExecution` supplies the host-derived fingerprint and exception metadata.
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
  floating-point rounding. `uvm_aot_buffer_get_scalar` accepts selector 7
  (missing elements follow the function's null or undefined convention) and
  selector 36 (invalid index traps). The same completion rules apply to
  `uvm_aot_seq_get_scalar`, `uvm_aot_seq_at_scalar` and `uvm_aot_finish_call_scalar`.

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
