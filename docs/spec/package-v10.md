# Async execution, closures, timers, and clocks: package v10

Status: experimental implemented contract. UVM10 extends [UVM9](package-v9.md); earlier packages retain their byte encodings. The compiler selects this version for resumable functions, lexical closures, timers, and Date operations. The system microsecond clock can also use a UVM9 trusted native import.

## Encoding

The existing 16-byte header uses four-byte magic **`UVMA`**, numeric format and package ABI versions **10**, payload byte length, and CRC-32. `UVM10` is not a five-byte magic: header offsets stay unchanged.

The complete UVM9 payload is followed by a u16 function-metadata count, equal to the existing function count. Each function, in table order, has a u8 captured-variable count and u8 flags. Flags are 0 for synchronous or 1 for async; all other bits are rejected. The callable table's arity includes captures followed by explicit parameters, together at most 32. Capture count cannot exceed arity. Ordinary CALL targets must be synchronous with zero captures. Startup and registered UI/UART callbacks can be async; reactive binding roots cannot.

## Operations

Instructions retain the eight-byte `u8 opcode, u8 A, u16 B, u32 C` layout. Argument windows retain `(count << 16) | firstRegister`, with C=0 for an empty window.

| Opcode | Name | A | B | C |
| --- | --- | --- | --- | --- |
| 36 | CLOSURE | Result | Callable function | Capture argument window |
| 37 | CELL | Result | Initial value register, or 65535 for uninitialized | 0 |
| 38 | CELL_GET | Result | Cell register | 0 |
| 39 | CELL_SET | Cell register | Value register | 0 |
| 40 | INVOKE | Result | Function-value register | Explicit argument window |
| 41 | ASYNC_CALL | Promise result | Async function with no captures | Explicit argument window |
| 42 | AWAIT | Result after resumption | Awaited value | 0 |
| 43 | PROMISE_NEW | Promise result | Executor function register | 0 |
| 44 | PROMISE_RESOLVE | Promise result | Value register | 0 |
| 45 | PROMISE_REJECT | Promise result | Reason register | 0 |
| 46 | SET_TIMER | Numeric ID result | Callback register | Delay register in low 16 bits; bit 16 selects interval |
| 47 | CLEAR_TIMER | Timer identity register | 0 | 0 |
| 48 | DATE_NOW | Millisecond timestamp result | 0 | 0 |
| 49 | MONOTONIC_US | Microsecond timestamp result | 0 | 0 |
| 50 | DATE_NEW | Date result | Timestamp/value register | 0 |
| 51 | DATE_GET | Result | Date register | Getter selector |
| 52 | DATE_PARSE | Timestamp result | ISO string register | 0 |
| 53 | DATE_UTC | Timestamp result | 0 | Numeric calendar-component argument window |

Date getter selectors are 0 timestamp (`getTime`/`valueOf`), 1 ISO text, 2 UTC year, 3 UTC month, 4 UTC date, 5 UTC weekday, 6 UTC hours, 7 UTC minutes, 8 UTC seconds, 9 UTC milliseconds, 10 UTC timezone offset (zero), and 11 JSON value. UTC months are zero-based. See the [async guide](../async-guide.md) for source-level restrictions.

`uvm.clock.microseconds` version 1 is a zero-argument native import returning a number. The SDK resolves it through the ordinary trusted binding catalog. It is effectful, so a reactive binding cannot sample clock time without an application event updating state.

## Execution

Cells retain shared lexical bindings, including mutations observed by multiple closures. An uninitialized cell supports the lexical temporal dead zone; reading it is a fatal runtime error under the prototype's existing runtime-trap policy. Per-iteration `for (let ...)` bindings receive separate cells when captured.

An async call runs immediately until return, throw, or AWAIT and returns its completion Promise. AWAIT always suspends, retaining the current function, registers, resume instruction, result destination, await instruction, and completion Promise. A fulfilled continuation resumes after AWAIT. A rejected continuation uses the exception handler selected at the original AWAIT position, preserving compiler-generated catch/finally flow. An uncaught async throw rejects the completion Promise. Fatal traps still bypass application handlers and panic the runtime.

Promise executors run synchronously with resolve/reject function values. Only the first settlement wins; resolving to a Promise adopts its settlement. Awaiting or adopting a Promise marks that rejection as observed, while the resulting unobserved rejected Promise can still panic. Unhandled rejections are checked at microtask checkpoints, before starting another timer task.

Ready Promise continuations run before timer callbacks. Each poll handles at most one timer callback and its following Promise jobs, bounded to 1024 jobs to let the host regain control. A timer uses monotonic time and cannot interrupt running synchronous application code. Overdue intervals coalesce instead of allocating a backlog. Delay values are truncated milliseconds; nonfinite values and values outside 1..2147483647 use 1 ms. Clearing a stale ID has no effect and either clear function works for either timer kind.

## Bounds and lifecycle

At most 65,535 live Promises, captured cells, function values, suspended async tasks, and active timers are allowed in each category. The memory is usually the limit that a program meets first. Existing 32-frame, 32-argument/capture, 256-register, per-string, and 4 MiB managed-payload bounds remain enforced, including retained task values and closure graphs. These are runtime allocation bounds, not a complete native-process heap measurement. Reference-counted cycles are bounded and severed on disposal/reset; no tracing GC is added.

Reset/disposal/panic cancel all scheduled work and release its values. Frames belong exclusively to the runtime execution owner. The host calls `Runtime::poll_events()` between application commands; `has_pending_events()` indicates timers or ready continuations. An unresolved Promise alone is not a headless keepalive. Polling and clock reads do not feed watchdogs.

The snapshot shape is unchanged (now carried in binary frames; see [host protocol v1](host-protocol-v1.md)). Hosts may emit unsolicited snapshots for async turns, in addition to watchdog failure snapshots. Logs and UART output belong to the corresponding turn; platform output and reactive state changes are committed before its snapshot. Explicit `quit` cancels remaining work. Input EOF permits headless hosts to drain scheduled work before exiting.

## Verification and AOT

The loader checks metadata, flags, call target kinds, capture/argument windows, register initialization on normal and exceptional edges, and async-only AWAIT use. Binding verification rejects async roots and transitive effects, including closure creation and indirect invocation. Unknown opcodes and inconsistent metadata fail before startup.

LLVM emits real native functions with a resume-PC entry switch and native control-flow blocks. AWAIT returns the [AOT ABI v2](aot-abi-v2.md) suspension status; the runtime owns suspended registers. Resume jumps directly to the generated block and does not fetch or dispatch bytecode. Existing per-instruction accounting, exception status, native import verification, and compiled-program identity checks apply.
