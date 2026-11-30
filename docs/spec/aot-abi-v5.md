# AOT ABI v5: bounded scalar calls

SilicTS native objects now require AOT ABI version **5**. Rebuild native objects and generated registration together. The package fingerprint incorporates the AOT ABI version; attaching an older or mismatched function table fails validation. The `.uvm` package format and interpreter execution are unchanged by this ABI revision. Native third-party library ABI v2 is a separate contract.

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

## Verification

`tests/native-calls.test.mjs` compares interpreter and LLVM snapshots, instruction counts, outputs and failures at O0 and O2, including exact u64 and f32 behavior, guard misses, sparse/mutating maps, captures, receiver callbacks, exceptions, every explicit-budget boundary, and call-depth failures. The emitted IR assertions check that proven direct calls use native scalar kernels without managed operation helpers. `examples/native-calls` provides device benchmarks; host results alone do not establish firmware performance.
