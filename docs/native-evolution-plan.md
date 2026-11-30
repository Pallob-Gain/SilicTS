# Native performance and library implementation milestones

The execution paths remain TypeScript/TSX → `.uvm` → either the interpreter
simulator or LLVM firmware. Native improvements must preserve supported language
semantics, bounded allocations, cancellation, exception cleanup and explicit
instruction budgets. Host LLVM comparisons are correctness checks; hardware
performance claims require measurements on the ESP32-S3.

| Milestone | Status | Required result |
| --- | --- | --- |
| Global native numeric scalars | Implemented; regression validation in progress | All twelve types, wrapping integer arithmetic, checked conversions, exact bits through async/threads, and native f32 arithmetic. See [numeric types](numeric-types.md). |
| Native memory and C/C++ boundaries | Implemented; device validation in progress | Packed numeric arrays and exact 64-bit fields pass interpreter/LLVM comparisons. ABI2 C++ exact-value calls pass host and ESP32-S3 checks; ABI1 remains compatible. See [packed memory](packed-memory-guide.md). |
| Native calls and array callbacks | Pending | Specialize proven typed calls, inline eligible small helpers, reduce boxing and per-element callback costs, and measure `array.map` against equivalent loops. Preserve sparse-array, mutation, evaluation-order and exception behavior with a general fallback. |
| Debugging and profiling | Pending | TS source positions for firmware failures, memory and stack reporting, and optional per-function timing. Profiling must report its instrumentation overhead and be removable from normal builds. |
| Source-library compatibility | Pending | `enum`/`const enum`, `do...while`, nested declarations with lexical hoisting, object rest and destructuring assignment, checked against Node where semantics overlap. |
| Long-running memory stability | Pending | Detect unreachable reference cycles and reclaim them at safe runtime boundaries. Preserve live values across awaits, timers, native completions and thread joins; never traverse another thread's heap. |
| Possible missed UI clicks | Under investigation | Rapid clicks, held presses across updates, scroll suppression and bounded queue recovery pass host LVGL tests. Physical sensor sampling and actual missed taps are not yet established. |

Complete each milestone with focused interpreter/LLVM tests, applicable device
checks and a separate commit. Run the repository's required full regression suite
for compiler/runtime changes. Update this table and the
[feature tracker](feature-status.md) from evidence, not from a planned API.

The first packed layout is an explicit `PackedArray<T>`; ordinary `Array<T>` and
standard JavaScript typed arrays retain their own contracts. Exact C bindings use
a separate ABI version rather than rounding wide integers through `number`.
Real threads continue to own independent managed heaps and async schedulers.
