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
| Object layouts and field calls | Partial; device-measured | Shared field layouts, contiguous tagged slots and ABI6 guarded own-scalar calls preserve object identity without JSON conversion. The measured field workload improved 4.09× and construction took 19.2% less time, with documented flash/RAM costs. Unboxed numeric records and direct typed offsets remain future work. See [object layouts](object-layout-guide.md). |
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
silently narrowed to `i32` or `f32`. Native-library ABI2 and LLVM AOT ABI6 are
different contracts. Old packages remain readable, while native objects must be
rebuilt for the current AOT ABI.

## Validation record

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
