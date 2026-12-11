# Native performance and library implementation milestones

The execution paths remain TypeScript/TSX → `.uvm` → either the interpreter
simulator or LLVM firmware. Native improvements must preserve supported language
semantics, bounded allocations, cancellation, exception cleanup and explicit
instruction budgets. Host LLVM comparisons are correctness checks; hardware
performance claims require measurements on the ESP32-S3.

| Milestone | Status | Required result |
| --- | --- | --- |
| Global native numeric scalars | Implemented and device-checked | All twelve types, wrapping integer arithmetic, checked conversions, exact bits through async/threads, and native f32 arithmetic. ESP32 tests include rounding, subnormals, signed zero and exact wide values. See [numeric types](numeric-types.md). |
| Native memory and C/C++ boundaries | Implemented and device-checked | Packed numeric arrays, shared/copy views and exact 64-bit fields pass interpreter/LLVM and ESP32 checks. ABI2 C++ calls preserve integer widths and f32; ABI1 remains compatible. See [packed memory](packed-memory-guide.md). |
| Native calls and array callbacks | Implemented; further optimization possible | Proven scalar leaf kernels, bounded inlining and guarded raw callback adapters avoid managed call frames. Array indexing/storage optimizations retain sparse slots, mutation, evaluation order, exceptions and quotas. Device `map` improved 3.21× in the measured workload, but still costs 1.40× its managed-loop equivalent. See [measurements](../examples/native-calls/README.md) and [ABI5](spec/aot-abi-v5.md). |
| Object layouts and field calls | Partial; ABI7 device checked | Shared layouts and contiguous tagged slots preserve object identity without JSON conversion. ABI7 guards scalar field/checked packed-read results into LLVM locals; measured field, packed u32 and packed f32 workloads take 8.9%, 28.4% and 32.8% less time than the previous ABI6 build. Unboxed records and direct typed offsets remain future work. See [object layouts](object-layout-guide.md), [ABI7](spec/aot-abi-v7.md) and [device evidence](native-pipeline-optimization.md). |
| Bounded data construction | Implemented and device checked | SSR copies isolated props in memory without a whole JSON string, preserving normalization and limits. Versioned native metadata replies construct owner-local records from bounded owned data; legacy JSON-text bindings remain available. Builders and ordinary growth decide from a conservative storage bound that only overstates live storage, with exact rescans near the pressure threshold or quota, so collection requests and failures match an exact scan. See [SSR](ssr-guide.md), [native replies](native-async-guide.md#typed-metadata-replies) and [SSR/audio measurements](native-pipeline-optimization.md). |
| Map/Set iteration | Implemented; focused correctness checked | Next-entry lookup uses binary search over monotonic sequence IDs, preserving deletion/reinsertion and live iteration. Key lookup remains linear; no hash index is added. See [collections](collections-guide.md). |
| Debugging and profiling | Implemented within documented scope | Package-bound TS source maps, LLVM debug locations, verified firmware address decoding, memory/main-task stack reporting and opt-in function timing. Worker profiles are not aggregated; inlined time belongs to the caller. See [debugging and profiling](debugging-and-profiling.md). |
| Source-library compatibility | Implemented within documented subset | Numeric/string/merged and const enums, `do...while`, block-hoisted nested declarations, object rest and destructuring assignment. Interpreter/LLVM comparisons include Node reference behavior. Custom iterators and runtime namespaces remain unsupported. See [library guide](libraries-guide.md). |
| Long-running memory stability | Implemented and stress-tested | Bounded owner-thread cycle collection preserves awaits, timers, native completions and thread joins. Lifecycle tests and a physical 20,000 callback-cycle stress pass; deferred graphs remain charged. This is not an incremental real-time collector or an unlimited heap. See [managed memory](memory-stability.md). |
| Possible missed UI clicks | Regression checks passed; physical cause unconfirmed | Rapid clicks, held presses across updates, scroll suppression and queue recovery pass LVGL tests. Optional FT6336 profiling measures read gaps and observed contacts without changing touch behavior. Entire short contacts between reads can be missed; no physical missed-tap rate has been measured. See [touch diagnostics](debugging-and-profiling.md#physical-touch-sampling). |

Complete each milestone with focused interpreter/LLVM tests and applicable device
checks. Leave commits to the maintainer. Run the repository's required full regression suite
for compiler/runtime changes. Update this table and the
[feature tracker](feature-status.md) from evidence, not from a planned API.

The first packed layout is an explicit `PackedArray<T>`; ordinary `Array<T>` and
standard JavaScript typed arrays retain their own contracts. Exact C bindings use
a separate ABI version rather than rounding wide integers through `number`.
Real threads continue to own independent managed heaps and async schedulers.

Native specialization is deliberately evidence-based: unsupported call shapes
retain the general managed path. Ordinary `number` remains binary64; it is not
silently narrowed to `i32` or `f32`. Native-library ABI2 and LLVM AOT ABI7 are
different contracts. Old packages remain readable, while native objects must be
rebuilt for the current [AOT ABI](spec/aot-abi-v7.md). SDK implementation changes
such as native snapshots and typed metadata require recompiling source; an old
package retains the SDK code and binding versions already compiled into it.

Synchronous call-frame reuse, shared immutable string storage, unboxed interface
records, and incremental collection remain separate future work. The scoped
builder accounting does not remove global quotas or cache heap state across
callbacks, suspension, mutation, or concurrent completion delivery.

## Historical validation record

The 2026-11-30 validation ran `npm.cmd test` with `UVM_REQUIRE_LLVM=1`:
TypeScript checking, workspace build, all 473 Rust tests and 742 JavaScript tests.
The JavaScript run initially passed 728 and failed 14, with no skips. Twelve
failures exposed a native-resource descriptor without a parameter signature;
two were stale asset-test expectations for the new source-map sidecar. Both
issues were corrected. Complete reruns of the affected bus, encoder and external
asset suites passed all 32 tests, including the added descriptor regression and
required LLVM comparisons. The full 742-test run was not repeated after those
narrow fixes. Profiling-enabled runtime tests were also checked separately.

Physical COM46 checks covered numeric edge cases, packed storage, exact C++
bindings, native-call/array timings, 20,000 callback-cycle iterations, source
address decoding and widgets diagnostics. The board was left running the normal
widgets firmware with profiling disabled. Physical missed-tap behavior remains
unconfirmed; console injection verifies dispatch, not sensor recognition.
