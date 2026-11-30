# LLVM AOT runtime ABI v2

Historical native contract. New native builds use [ABI v3](aot-abi-v3.md), which
retains this strict path for explicit instruction budgets and introduces bounded
checkpoints for optimized unlimited execution. Rebuild older native artifacts;
portable `.uvm` packages remain compatible.

Status: experimental desktop and ESP32-S3 native-execution contract. This ABI is implemented by `runtime/src/aot.rs`, shared execution services in `runtime/src/execution.rs`, and the LLVM emitter in `aot/`. It describes generated application code calling the runtime; it is separate from the package-native import names described in [UVM9](package-v9.md).

The existing [UVM1](package-v1.md) through [UVM9](package-v9.md) encodings are unchanged. [UVM10](package-v10.md) adds closures and resumable execution; [UVM11](package-v11.md) adds managed binary storage/views through the additive `uvm_aot_buffer_op` export without changing ABI version 2. [UVM12](package-v12.md) uses existing native-call instructions for peripheral operations and adds hardware/callback metadata to compiled-program identity. AOT accepts a package only after the package verifier succeeds. The LLVM compiler emits native functions and explicit control flow, then links those functions with runtime services. Application instructions are not fetched or dispatched at native execution time. Keeping the package as immutable executable metadata also preserves assets, hardware descriptions, widget descriptions, and package inspection.

## ABI values and calling convention

`uvm_runtime::aot::ABI_VERSION` is `2`. Rebuild native code produced for ABI v1 before attaching it to the current runtime. Portable UVM1–9 packages remain compatible and can be recompiled without changing their bytes. The native interface uses the target's ordinary C calling convention. LLVM opaque `ptr` values represent a pointer to an invocation-scoped runtime context; operand arguments are unsigned 32-bit integers and statuses are signed 32-bit integers. The resume-PC query returns an unsigned 32-bit index. The generated LLVM module has an explicit target triple, and the compiler/linker must use the matching architecture and native ABI.

The equivalent declarations are:

```c
typedef struct UvmAotContext UvmAotContext;
typedef int32_t (*UvmAotFunction)(UvmAotContext *context);

enum {
    UVM_AOT_OK = 0,
    UVM_AOT_THROWN = 1,
    UVM_AOT_TRAP = 2,
    UVM_AOT_SUSPENDED = 3
};
```

These declarations describe the ABI; they do not require generating a C application. Rust defines the corresponding function pointer as `unsafe extern "C" fn(*mut Context) -> i32`.

`Context` is opaque. Compiled code must not allocate, copy, inspect, free, retain, or share it with another thread. The runtime supplies an exclusive pointer for the duration of one synchronous invocation. Helpers do not retain that pointer. Rust enums, `String`, `Rc`, `Result`, buffers, GPIO identities, and register-array layouts do not cross the interface. Application code cannot construct a context or obtain managed object addresses.

## Compiled function registration

The emitter creates `uvm_aot_fn_0`, `uvm_aot_fn_1`, and so on in verified function-table order. Each function has the signature above. Entry functions are selected by the runtime for startup, reactive bindings, UI events, and UART events. Ordinary source calls use direct calls to their generated function symbol.

The generated Rust host loads the embedded package with `Package::from_reader`, builds the function-pointer table, checks the emitted ABI version, and constructs `CompiledProgram`. `Runtime::new_aot(package, budget, compiled)` checks the function count and executable fingerprint before mounting the application. The normal `Runtime::new` path remains interpreted. Reset keeps the compiled program while recreating application state and native resource identities.

`CompiledProgram::new(fingerprint, functions)` is unsafe. Its caller guarantees that:

- Every pointer remains valid for the runtime's lifetime and implements this ABI.
- Table order and every emitted operation match the verified package from which the fingerprint was derived.
- Generated code obeys register/frame ownership, tick ordering, handler routing, and result-status rules.
- Only the matching generated functions and runtime are linked into the executable.

The fingerprint is a stable, architecture-independent 64-bit FNV-1a hash. It covers the ABI version, constants, scalar-state definitions, function names/register counts/instructions/handlers, native-import names, versions, arities, library identifiers and type signatures, and callable signatures. It is an accidental-mismatch check, not authentication, a cryptographic signature, or proof that arbitrary machine code implements those instructions. Widget and asset contents are not a native-code authenticity boundary.

`Package::aot_ir()` returns an owned inspection snapshot. Modifying it cannot mutate the verified package, but a copied fingerprint does not authenticate modified instructions. The public AOT emitters produce source text and apply structural bounds; they do not execute that text or repeat full package verification. A trusted build must derive both IR and host output from an unmodified `Program::from_package` result and the identical package. The CLI follows that path. Linking caller-modified LLVM or Rust source is native code execution outside the bytecode validation guarantee.

## Instruction accounting and locations

```c
int32_t uvm_aot_tick(UvmAotContext *, uint32_t function, uint32_t pc);
```

Every original instruction calls `tick` exactly once, before any operation or side effect. This includes jumps, returns, throws, and calls. The helper records the original function/PC for diagnostics, checks the shared command budget and current function/PC bounds, and increments the instruction count on success. It returns `OK` or `TRAP`.

A failed tick immediately leaves the generated function. It must not run the instruction, enter a catch block, or execute application `finally`. Native bookkeeping helpers below do not charge additional ticks. A call shares its caller's budget; neither function entry nor exception handling resets it. Charging a whole block before execution would change observable behavior at the budget boundary and does not implement this ABI.

The LLVM optimizer sees the runtime calls as effectful operations. The emitter does not add floating-point fast-math flags or attributes that allow it to discard or reorder observable budget checks. Numeric operations retain the shared runtime's `f64`, NaN, signed-zero, and strict type semantics.

## Register operations

Every operation in this table has the same native signature:

```c
int32_t uvm_aot_NAME(UvmAotContext *, uint32_t a, uint32_t b, uint32_t c);
```

Operands are the corresponding verified bytecode operands, widened to 32 bits. Unused operands remain zero. The helpers operate on the current managed frame and return `OK` or `TRAP`. They retain/release or move values as required internally. No operand is an application-supplied native pointer.

| Bytecode opcode | Exported symbol |
| --- | --- |
| 0 CONST | `uvm_aot_const` |
| 1 LOAD_STATE | `uvm_aot_load_state` |
| 2 STORE_STATE | `uvm_aot_store_state` |
| 3 MOVE | `uvm_aot_move` |
| 4 ADD | `uvm_aot_add` |
| 5 SUB | `uvm_aot_sub` |
| 6 MUL | `uvm_aot_mul` |
| 7 DIV | `uvm_aot_div` |
| 8 MOD | `uvm_aot_mod` |
| 9 EQ | `uvm_aot_eq` |
| 10 LT | `uvm_aot_lt` |
| 11 LE | `uvm_aot_le` |
| 12 NOT | `uvm_aot_not` |
| 13 NEG | `uvm_aot_neg` |
| 17 TEXT | `uvm_aot_text` |
| 18 LOG | `uvm_aot_log` |
| 19 GPIO_WRITE | `uvm_aot_gpio_write` |
| 20 GPIO_READ | `uvm_aot_gpio_read` |
| 21 SERIAL_READ | `uvm_aot_serial_read` |
| 22 SERIAL_WRITE | `uvm_aot_serial_write` |
| 23 NEW_ERROR | `uvm_aot_new_error` |
| 24 ERROR_MESSAGE | `uvm_aot_error_message` |
| 25 ERROR_NAME | `uvm_aot_error_name` |
| 26 IS_ERROR | `uvm_aot_is_error` |
| 28 LOG_ERROR | `uvm_aot_log_error` |
| 29 SERIAL_DATA | `uvm_aot_serial_data` |
| 30 BUFFER_LENGTH | `uvm_aot_buffer_length` |
| 31 BUFFER_GET | `uvm_aot_buffer_get` |
| 32 BUFFER_TEXT | `uvm_aot_buffer_text` |
| 34 GPIO_HANDLE | `uvm_aot_gpio_handle` |
| 35 NATIVE_CALL | `uvm_aot_native_call` |
| 36 CLOSURE | `uvm_aot_closure` |
| 37 CELL | `uvm_aot_cell` |
| 38 CELL_GET | `uvm_aot_cell_get` |
| 39 CELL_SET | `uvm_aot_cell_set` |
| 40 INVOKE | `uvm_aot_invoke` |
| 41 ASYNC_CALL | `uvm_aot_async_call` |
| 42 AWAIT | `uvm_aot_await` |
| 43 PROMISE_NEW | `uvm_aot_promise_new` |
| 44 PROMISE_RESOLVE | `uvm_aot_promise_resolve` |
| 45 PROMISE_REJECT | `uvm_aot_promise_reject` |
| 46 SET_TIMER | `uvm_aot_set_timer` |
| 47 CLEAR_TIMER | `uvm_aot_clear_timer` |
| 48 DATE_NOW | `uvm_aot_date_now` |
| 49 MONOTONIC_US | `uvm_aot_monotonic_us` |
| 50 DATE_NEW | `uvm_aot_date_new` |
| 51 DATE_GET | `uvm_aot_date_get` |
| 52 DATE_PARSE | `uvm_aot_date_parse` |
| 53 DATE_UTC | `uvm_aot_date_utc` |
| 54 BUFFER_OP | `uvm_aot_buffer_op` |
| 55 VALUE_OP | `uvm_aot_value_op` |
| 56 INVOKE_ARRAY | `uvm_aot_invoke_array` |
| 57 INVOKE_METHOD | `uvm_aot_invoke_method` |
| 58 INVOKE_METHOD_ARRAY | `uvm_aot_invoke_method_array` |
| 59 PROMISE_OP | `uvm_aot_promise_op` |

Each export uses a compile-time operation specialization of the same Rust service that the interpreter calls. There is no runtime opcode argument in this ABI. Native-call import indices still resolve through the verified package registry; they are not pointers or global operation IDs. Function invocation and Promise construction can also return THROWN. AWAIT returns SUSPENDED after moving the current frame into the scheduler; fatal failures return TRAP.

[UVM13](package-v13.md) adds ordinary values, receiver/rest-aware invocation, and Promise reactions through these additive exports. Its receiver/rest metadata participates in compiled-program identity. `PROMISE_OP` registers jobs and returns normally; handlers execute later through the attached native function table, with explicit throws rejecting their completion Promise. An invocation's context is never retained by a queued job.

[UVM14](package-v14.md) adds Map/Set/iterator suboperations through the existing `value_op` export. Asynchronous native imports use the existing native-call instruction and return a managed Promise; the trusted import kind participates in compiled-program identity. Owned provider completions settle on the runtime owner thread, then resume through the native function table. No AOT ABI version bump or bytecode dispatch is introduced. The [native async guide](../native-async-guide.md) describes registry generation and provider ownership.

## Resumable functions

`uint32_t uvm_aot_resume_pc(UvmAotContext *)` returns the entry position for the current invocation. Each generated function begins with a switch to its native instruction blocks. A fresh frame enters at zero; a resumed async frame enters after AWAIT, or at the existing catch target when awaiting a rejected Promise. The resume switch does not charge an instruction. The suspended AWAIT has already charged its tick and must not be charged again on resumption.

SUSPENDED propagates directly out of the generated function. It is neither a throw nor a trap and must not run a catch block or finalizer prematurely. The scheduler owns the retained values, resume PC, await site, and completion Promise. The opaque context pointer remains invocation-scoped and is not retained; each resumed segment gets a new exclusive context. Async calls and indirect function invocation use verified function identities to select actual native function pointers from the attached compiled program.

Ordinary synchronous CALL cannot suspend. Async functions use ASYNC_CALL or INVOKE and return a managed Promise; their suspension does not retain a native C/Rust/LLVM stack. This keeps synchronous calls, pending finalizers, and native resource ownership distinct from the stored async frame. Function capture counts and async flags participate in the compiled-program fingerprint.

## Branches, calls, returns, and exceptions

| Export | Arguments after context | Result and effect |
| --- | --- | --- |
| `uvm_aot_condition` | `uint32_t register` | **0=false, 1=true, 2=trap**; requires a Boolean value. This is a condition result, not the ordinary status interpretation. |
| `uvm_aot_return` | `uint32_t register` | Moves the register into the managed return slot; `OK` or `TRAP`. |
| `uvm_aot_throw` | `uint32_t register` | Stores an explicit application exception; `THROWN` or `TRAP`. |
| `uvm_aot_catch` | `uint32_t register` | Transfers the pending exception into the selected catch register and clears it; `OK` or `TRAP`. |
| `uvm_aot_prepare_call` | `uint32_t callee, uint32_t destination, uint32_t window` | Validates limits, copies arguments, suspends the caller, and installs a callee frame; `OK` or `TRAP`. |
| `uvm_aot_finish_call` | `int32_t status` | Releases the callee frame, restores the caller, and transfers its result or propagates the pending error; `OK`, `THROWN`, or `TRAP`. |

JUMP emits an LLVM branch after its tick. JUMP_FALSE calls `condition` and emits branches for false, true, and trap. A condition result of `1` must not be interpreted as an application throw.

The CALL sequence is:

1. Tick the caller's CALL instruction.
2. Call `prepare_call` with the target, destination register, and packed argument window. On failure, return its trap status without calling `finish_call`.
3. Call the generated callee directly. The callee charges its own original instructions.
4. Call `finish_call` exactly once with the callee's result, including when that result is `THROWN` or `TRAP`.
5. On `OK`, continue after CALL. On `THROWN`, use the statically selected handler at the caller's CALL position, or propagate the exception. On `TRAP`, leave immediately.

The argument window retains UVM9 encoding: `(count << 16) | firstRegister`, with exactly zero for a zero-argument call. Arguments are read before the result is written, so the result may overlap the argument window. The generated code does not access the managed frame arrays directly.

RETURN calls `return` and immediately returns its status. The callee's other registers are released during `finish_call`; root invocation storage is released when execution completes. Values such as Error identities, immutable buffers, and GPIO identities retain their existing reference-counted identity semantics. Strings and other scalar values keep their current managed representation. This ABI does not add general objects or tracing garbage collection.

THROW calls `throw`. A `THROWN` result branches to its verified static handler if one exists, calls `catch`, then branches to that handler's bytecode position. Otherwise it returns `THROWN`. The same routing applies after a thrown CALL. Existing compiler lowering already encodes the appropriate `finally` paths, so native execution preserves normal-return, catch, rethrow, and cross-call ordering without foreign stack unwinding.

Fatal type errors, allocation/resource limits, invalid native contracts, and instruction exhaustion return `TRAP`. They bypass application catch/finally. Runtime panic snapshots, resource release, and reset remain available. No Rust or C++ language exception may unwind across the interface. Native code that violates the unsafe ABI contract is not converted into a safely catchable application exception.

## Bounds and lifecycle

Both backends share the current limits: 32 active frames including the root, at most 32 arguments, at most 256 registers per function, a 65,536-byte individual produced-string limit, and a 4 MiB live managed-payload limit. There is no instruction cap by default (`budget = 0`); an explicit positive budget limits total charged instructions per command. Instruction accounting remains identical between backends. Existing log, UART, asset, and package limits remain in force. UVM11 binary backing stores are charged once across aliases, limited to 1 MiB each, 256 live stores, and 1024 live views. The payload bound still conservatively charges legacy immutable buffer and Error aliases; it is not a measurement or quota for total native process memory.

The shared tick also observes host cancellation and desktop application-watchdog expiry. These are fatal traps, bypassing application catch/finally. The watchdog deadline advances on an independent monitor thread; hardware firmware delegates expiry to ESP-IDF. Wall-clock timeouts may occur at different instruction counts in interpreter and AOT. `uvm.scheduler.yield` is a synchronous native capability that cooperatively blocks the execution worker/task and resumes its existing call stack; no AOT coroutine rewriting or interpreter dispatch is introduced. Hosts keep their UI/transport work separate, and do not reenter an active VM callback.

The current managed frame remains owned by the runtime throughout a native function. Calls check depth and argument payload bounds before allocating or copying arguments. Successful results and catch values are assigned with the same per-value and aggregate checks as interpreter execution. Errors drop invocation storage, and the surrounding runtime handles faulted application cleanup. Reset/disposal must not leave active resource identities from the previous mount accessible.

The AOT text emitter additionally bounds aggregate instructions to the executable-package limit, functions to 4096, handlers to 4096 when lowering the inspection view, individual function instructions to 65,536, generated LLVM text to 128 MiB, and function-name storage to the package string limits. Public edited IR is checked again for sequential instruction positions, register/window bounds, targets, and reachable fallthrough before emission. Full package validation remains responsible for literal/resource references, callable signatures, definite initialization, and transitive reactive purity.

## Native libraries and current scope

The AOT operation ABI is a boundary between generated code and uVM execution services. The package-native registry includes `uvm.gpio.read` and `uvm.gpio.write` version 1; UART operations retain their existing instructions. The trusted build can supply additional static bindings through `Package::from_reader_with_registry` before validation. A package cannot load libraries or provide function pointers. The separate [native-library ABI](native-library-abi-v1.md) defines borrowed arguments, copied results, types and per-mount disposal.

The emitter's `--emit-registration` output provides a reusable `compiled_package()` factory for firmware. `Runtime::new_platform` mounts either interpreted or AOT functions with a physical GPIO/UART backend. Native library state is released before hardware shutdown on reset, panic and disposal. UART output commits to the platform queue only after a successful application command; physical GPIO effects occur when invoked. LVGL rendering and platform I/O remain outside the AOT instruction ABI.

For build commands, supported host tooling, probes, and performance measurements, see the [AOT guide](../aot-guide.md).
