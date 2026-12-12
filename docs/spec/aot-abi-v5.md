# AOT ABI v5: bounded scalar calls

Historical contract. ABI v5 introduced bounded scalar calls; [v6](aot-abi-v6.md) retains them and adds guarded record-slot calls. [v7](aot-abi-v7.md) specializes guarded scalar field and packed-read results. Current native builds use [v8](aot-abi-v8.md).

ABI v5 native objects require version **5**. Rebuild native objects and generated registration together. The package fingerprint incorporates the AOT ABI version; attaching an older or mismatched function table fails validation. The `.uvm` package format and interpreter execution are unchanged by this ABI revision. Native third-party library ABI v2 is a separate contract.

ABI v5 retains the opaque `Context`, operation helpers, exact primitive bridges, and bounded checkpoints from [v4](aot-abi-v4.md). It adds optional scalar function descriptors alongside the ordinary compiled function table. `CompiledProgram::new` remains available and installs no scalar descriptors; trusted generated registration uses `new_with_scalar_kernels`.

## Eligible bodies

The backend proves eligibility from verified bytecode. TypeScript annotations and assertions are not proofs. A scalar kernel is a synchronous, capture-free, receiver-free function with no rest parameter or handler, and a straight-line prefix of at most **128 original instructions**, including its first return. Every read must have an initialized native scalar value. The prefix may contain scalar constants, moves, arithmetic, comparisons, and identity primitive conversions. No callbacks, allocations, calls, branches, observable effects, or potentially trapping operations are allowed. Integer division and remainder require a proven nonzero constant divisor. Wrapping integer operations and separately rounded IEEE floating operations retain their existing semantics.

Input guards describe a specialization, not a changed function contract. A mismatched kind, missing argument, unsupported body, or explicit instruction budget executes the existing generic compiled function. An ordinary `number` parameter is guarded as a Number, so string addition and checked conversions still use their original behavior. Unsupported callbacks remain supported through the generic path.

## Raw scalar adapter version 1

Each trusted descriptor contains `version = 1`, a static list of parameter tags, a result tag, the original instruction count, and an adapter pointer:

```c
// Each slot has size 16 and alignment 8 on every target.
struct RawScalar {
    uint64_t bits;
    uint32_t tag;
    uint32_t reserved;
};
int32_t adapter(const struct RawScalar *arguments, struct RawScalar *result);
```

`reserved` must be zero. Tags 1–10 are the primitive kinds defined by v4; tag 11 is an ordinary binary64 Number; tag 12 is Boolean, with bits 0 or 1. Integer and f32 upper bits must be canonical zero extension. Signed integers use their declared-width two's-complement bits. No Rust enum, object, reference count, pointer to application storage, or ownership crosses this interface.

The runtime checks input tags and copies scalars into bounded temporary slots. The adapter returns status 0 with one initialized result. Status 4 means **declined without effects or instruction charges** and selects the generic function; this lets module-size fallback retain tiny link-compatible adapter stubs. Other statuses or invalid output representations are fatal contract violations. The runtime checks result tag, reserved bits and canonical representation before constructing a managed scalar.

The generated descriptor table must match the original function table and fingerprint. Registration validates table length, descriptor version, parameter/result tags, arity, instruction bounds, terminating return and incompatible function metadata. As with ordinary native functions, adapter bodies are trusted executable code; the fingerprint detects build mistakes and does not authenticate arbitrary native code.

## Calls and accounting

A known `CALL` with proven matching native arguments can call a private LLVM-typed kernel directly; LLVM may inline it. Native locals remain private to the generated function. The active call depth is obtained through `uvm_aot_call_depth(Context*)` and checked before every such call. The existing 32-frame limit still applies even when the machine stack call is optimized away. A depth failure charges the original call instruction through `uvm_aot_call_depth_trap(Context*, function, pc)` and reports the original failure location.

A pure direct call counts as its original `CALL` plus all original callee-prefix instructions. It forms a bounded checkpoint group, with at most 256 completed instructions between checks. Effects and generic calls still flush dirty locals and checkpoint first. Explicit budgets disable these paths and preserve the precise per-instruction failure boundary.

Dynamic invocation checks the exact descriptor before allocating a managed callee frame. It preserves argument-count and depth limits, live-payload limits, and control/cancellation checks before and after at most 128 scalar instructions. It charges the full original prefix and produces no hidden managed references. Async functions never use these synchronous adapters; asynchronous callers may invoke eligible synchronous helpers normally.

Ordinary `Array.map` benefits through the same generic callback dispatch used by other call sites. There is no compiler helper-name match or special array storage assumption. The executable array helper continues to handle holes, length snapshots, mutations, `thisArg`, captures, exceptions, and allocation limits.

## Managed array storage checks

The runtime retains a conservative upper bound for owner-local container, binary, async and I/O payloads. Same-Machine call-frame transitions preserve that bound: they copy existing roots, and parameter strings remain separately charged. Operations that can increase retained payload invalidate it before execution. A potential quota rejection refreshes the bound so released storage cannot cause a spurious failure. Native completion queues, network service storage and real-thread transfer storage are read freshly at every combined check; producers can change those bytes without executing an application instruction.

An indexed array store can retain the bound only when the array slot already exists in its charged length and the new value is a primitive scalar, Boolean, null or undefined. Filling a hole preserves its presence semantics but adds no storage beyond the existing slot. Resizing and any managed/string payload use the ordinary checked path. Canonical numeric array reads and existence checks avoid an intermediate numeric-key string when that preserves the existing key spelling. These runtime optimizations apply equally to interpreter and native execution; they do not fuse callbacks or remove any original instruction charges.

Generic owned argument vectors transfer their used values into the callee registers instead of cloning them again. This removes an extra String allocation/copy and managed-reference increment at that boundary; borrowed caller registers are still copied when required. Unused argument values remain rooted until the original call scope ends, and suspended async frames/completions retain their transferred values. Register string accounting, aggregate quotas, scalar fast paths and execution-owner isolation are unchanged.

Ordinary arrays still use managed values, checked indexing, reference counting, property dispatch and allocation quotas. Scalar callback specialization removes one source of overhead; it does not turn `Array.map` into a packed C++ array loop. Use the device benchmark and optional function profiling to measure the remaining cost.

## Verification

`tests/native-calls.test.mjs` compares interpreter and LLVM snapshots, instruction counts, outputs and failures at O0 and O2, including exact u64 and f32 behavior, guard misses, sparse/mutating maps, captures, receiver callbacks, exceptions, every explicit-budget boundary, and call-depth failures. The emitted IR assertions check that proven direct calls use native scalar kernels without managed operation helpers. `examples/native-calls` provides device benchmarks; host results alone do not establish firmware performance.


## UVM38 operations under ABI v8

[ABI v9](aot-abi-v9.md) uses the same instruction semantics with typed registration for verified UVM38. Use `--legacy-lowering` to request the ABI v8 path.

The experimental [UVM38 instructions](package-v38.md#checked-instructions) add eight optional C entry points to [ABI v8](aot-abi-v8.md). Rebuild the runtime and generated code together for packages using them. The registration format, opaque context, status values and fixed descriptor v2 stay unchanged. The emitter declares and checks signatures for the additional operations used by the lowered program.

| Entry point | Opcode |
| --- | --- |
| `uvm_aot_panic` | 66 |
| `uvm_aot_unwrap` | 67 |
| `uvm_aot_tag_test` | 68 |
| `uvm_aot_unbox` | 70 |
| `uvm_aot_seq_get` | 81 |
| `uvm_aot_seq_set` | 82 |
| `uvm_aot_seq_at` | 83 |
| `uvm_aot_seq_op` | 84 |

Each has the existing operation signature `int32_t name(Context *ctx, uint32_t a, uint32_t b, uint32_t c)`. The three operands are the decoded instruction fields. Buffer selectors 36 and 37 use the existing `uvm_aot_buffer_op` entry point. A fatal panic returns `TRAP` (2) at the failing function and PC, bypassing application handlers. The native exit path preserves runtime cleanup.

During verified [package lowering](../../aot/src/ir.rs), an `UNWRAP` on a Number, Boolean, String or numeric primitive becomes a fallthrough with no unwrap call. A verified Null or Undefined becomes a kind-1 panic at the same PC. A `Dyn` operand retains the runtime check. These decisions use the host-verified representation across all writes to the slot. The original instruction still counts toward execution budgets. The host discards the proof table when it derives the fixed image.

A verified exact source tag can fold a `TAG_TEST` to a Boolean literal. `BOX` lowers to a move. A matching verified tag or an exclusive true edge from a singleton test on the same register can discharge `UNBOX`. A broader mask, competing entry or overwritten operand prevents that edge proof. Otherwise an explicit conversion retains its fatal check. `POLL` participates in the existing deferred checkpoint algorithm. No new registration fields are needed.

Sequence operations still use managed storage and checked operations. The scalar optimizer can specialize eligible checked indexed read results. General native array layouts, branch-sensitive presence proofs and guard-free typed execution remain future work.

## Fixed execution descriptor version 2

Fixed MCU AOT firmware no longer ships the `.uvm` package. The trusted builder
(`uvm-aot --fixed-firmware`) validates the package with the normal checked loader,
then derives a stripped **fixed image** from the same in-memory snapshot and
writes it next to the registration (`--emit-fixed-image FILE` selects another
path; the option alone derives only the image). It also emits immutable execution
metadata: the executable fingerprint, function instruction counts, original
exception records, and maximal nonoverlapping segments identifying the innermost
handler. Handler-free functions have empty exception tables. Version 2 covers the
image header and the descriptor together; it does not change AOT ABI 5 or any
`.uvm` format, and nothing on the device reads a version 1 descriptor.

The fixed image is little-endian:

| Bytes | Field |
| --- | --- |
| 0..4 | magic `SFXI` (no `.uvm` loader accepts it; it does not start with `UVM`) |
| 4..6 | source package version (1..38) |
| 6..8 | `FIXED_EXECUTION_VERSION` (2) |
| 8..12 | body length |
| 12..16 | CRC32 of the whole source `.uvm` file, for tools only; the device never checks it |
| 16.. | the source package body without each function's instruction bytes (`count * 8` after its name, register count and instruction count) and, from UVM4, without the exception table (its `u16` count and 16-byte records). [UVM38](package-v38.md) also omits the entire register representation suffix after host verification. |

Every other section, including embedded images, fonts and resources, is copied
unchanged, so their offsets simply move with the image. `firmware.json` records
the package SHA-256, length and CRC32 together with the image length and SHA-256
(`packageValidation` version 3, `executionMetadata: "precomputed-sparse-v2"`,
`imageIntegrity: "bootloader-sha256"`). `tools/verify-firmware.mjs` re-derives the
image from `application.uvm`, requires it byte for byte inside `firmware.bin` (and
the package header absent), checks that `application.rs` embeds
`application.fixed` behind the header assertion below with this image's length
and header, that the application image has `hash_appended = 1`, and that the
resolved sdkconfig keeps `BOOTLOADER_SKIP_VALIDATE_ALWAYS`, `_ON_POWER_ON` and
`_IN_DEEP_SLEEP` off. Before publishing, the builder also parses the derived
image once with the fixed loader and compares its embedded images and fonts with
the verified package, so a builder or format-version mistake fails the build, not
the boot.

The generated registration embeds the image as `const FIXED_IMAGE: &[u8] =
include_bytes!(...)` and calls the narrowly unsafe
`Package::from_fixed_aot_execution_with_registries(image, &FIXED_EXECUTION,
...)`. `const _: () = assert!(...)` items compare `aot::ABI_VERSION` and
`aot::FIXED_EXECUTION_VERSION` when the firmware compiles, and require the linked
file to have the length and 16-byte header (magic, versions, body length and
source package CRC32) of the image derived with the registration, so a stale or
replaced image fails to compile. None of this reaches the device, and the
descriptor carries no version fields. The device checks the magic, both
versions, the body length, bounded section parsing, function count and
per-function instruction counts against the descriptor (and zero handlers for
pre-UVM4 images), descriptor handler and segment bounds, and trailing bytes. It
runs no checksum pass: no whole-file CRC32, no body checksum, and no CRC of
embedded payloads when they are parsed or read; the payload parsers take that
choice as a const, so the embedded-payload checksum routine is not linked.
External assets, fonts and resources still check their length and CRC32, because
a separately flashed partition is not covered by the application hash. The unsafe contract requires the exact image the trusted builder
derived from a fully verified package, linked into the application image that the
ESP-IDF bootloader verifies against its appended SHA-256, never downloaded or
application data, plus matching native code, registries and descriptor. Hashes,
CRC32s and fingerprints detect accidental changes; they do not authenticate
inputs. Safe loaders, simulator and VM firmware continue to validate arbitrary
packages fully, and `Package::from_fixed_aot_bytes_with_registries` (the older
fixed hardware-only loader) keeps its complete-file identity and bytecode checks.

Fixed packages have no instruction bytes at all: the builder proves every
property the device used to read from them, including that each scalar kernel's
`return_pc` is its `RETURN` instruction. Original exception records and sparse
lookup segments live in the descriptor in flash; the per-instruction heap handler
map and handler preparation pass are omitted. Workers share the same static
backing. Normalized function metadata, managed values and live application state
remain owner-local. The full executable fingerprint scanner is reachable through
checked loaders; fixed native attachment uses the build-time fingerprint.
Inspection IR of a fixed package has empty instruction lists.

Native instruction/checkpoint bounds use the saved instruction count directly.
Synchronous exceptions keep their generated native catch branches. Only rejected
`await` continuations binary-search the sparse exception segments; no lookup is
added to successful instructions or redraws. Bounded checkpoints, cancellation,
watchdog observation, call-depth limits, quotas, live native checks,
exception/finally behavior and cleanup are unchanged. A fixed-execution package
cannot be mounted without its matching compiled registration. The fixed
registration also declares its native code fast-only
(`CompiledProgram::new_with_kernels(...).fast_only()`, emitted by
`emit_fixed_llvm`; see
[ABI v8](aot-abi-v8.md#fast-only-fixed-firmware)), so mounting it with an
explicit instruction budget is rejected; the descriptor itself is unchanged.

`runtime/src/tests_fixed_aot.rs` checks inspection/asset/resource parity against
the original verified package, the image layout, rejection of the image by every
package loader, bounded parsing without checksum passes, shared immutable
backing, exact budgets, nested async rejection and finally cleanup, cancellation,
reset/disposal, malformed segment bounds, and mismatch rejection.
`aot/tests/fixed_firmware.rs` checks that checked registration keeps dual-dispatch
LLVM while fixed registration emits fast-only LLVM and declares it, the emitted image and
its `include_bytes!`, compile-time version assertions, host validation, sparse
registration generation and embedded font offsets of a compiled GUI package.


Fixed ESP-IDF firmware also enables the runtime's `fixed-aot` Cargo feature.
Only the conjunction of that feature and `target_os = "espidf"` excludes the
interpreter dispatch body and rejects mounts without native registration. A
remaining internal attempt to fall back returns a fatal diagnostic; it cannot
execute bytecode or pull every opcode helper into the firmware link. Native
scalar guard misses still select the generic **compiled** (strict) copy of the
function. This feature
does not remove safe package validation. VM firmware leaves it disabled, and
host/simulator builds retain interpreter behavior even if it is requested.
