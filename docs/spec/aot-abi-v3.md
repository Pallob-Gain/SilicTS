# LLVM AOT runtime ABI v3

Historical contract. Current native builds use [ABI v7](aot-abi-v7.md), retaining
the scalar/checkpoint guarantees described here.

ABI v3 adds native scalar execution and bounded cancellation checkpoints to the
[v2 native ABI](aot-abi-v2.md). The TypeScript/TSX → `.uvm` → interpreter/simulator
and `.uvm` → LLVM → native firmware paths are unchanged. This is a native ABI
change, not a package format change: rebuild existing native executables and
firmware; older portable packages remain readable.

## Native scalar regions

The verified program inspection snapshot now includes constants. The AOT
compiler analyzes register definitions and emits direct LLVM arithmetic,
comparisons and local scalar storage where the operand types are established.
Unknown values and managed operations retain the existing checked helpers.

Native arithmetic preserves binary64 number behavior, including signed zero,
NaN, infinities and operation order. No floating-point fast-math flags are
permitted. Integer specialization additionally requires a proof that the
integer operations preserve the original number results. A source assertion
alone is not a proof.

The opaque context and the v2 status values remain unchanged. No generated code
depends on the layout of Rust `Value`, `Rc`, `RefCell`, or the managed register
vector. Scalar boundary helpers expose only `double` and fixed-width integers:

```c
int32_t uvm_aot_fast_enabled(UvmAotContext *);
int32_t uvm_aot_register_initialized(UvmAotContext *, uint32_t reg);
int32_t uvm_aot_get_number(UvmAotContext *, uint32_t reg, double *out);
int32_t uvm_aot_set_number(UvmAotContext *, uint32_t reg, double value);
int32_t uvm_aot_get_bool(UvmAotContext *, uint32_t reg);
int32_t uvm_aot_set_bool(UvmAotContext *, uint32_t reg, uint32_t value);
int32_t uvm_aot_try_get_number(UvmAotContext *, uint32_t reg, double *out);
int32_t uvm_aot_try_get_bool(UvmAotContext *, uint32_t reg, uint32_t *out);
```

Number get/set and Boolean set return normal `OK`/`TRAP` status. Boolean get
returns 0 for false, 1 for true, or 2 for a trap. The nontrapping `try_get` forms
return 1 for a match, 0 otherwise, leave outputs untouched on mismatch, and do
not charge instructions or change the current exception. They permit guards
before effects; a failed guard may take the general path but must never replay
already executed effects.

`register_initialized` returns 1 for an occupied managed slot (including explicit
undefined or null), or 0 for a missing slot. It is nontrapping and changes neither
values, instruction metrics nor pending exceptions. A resumed optimized frame
must distinguish an uninitialized local from an initialized value of the wrong
type; a failed type guard on an occupied slot requires the general path.

Materialize modified scalar values before helpers that consume managed registers,
calls, returns and exceptions. Preserve managed lifetime/accounting rules at the
boundary. The emitter computes a forward **may-dirty** set for each boundary:
pure native writes add their destination, control-flow joins take the union,
and every generic operation flushes the incoming set before clearing it for
both normal and exception successors. Only registers in that set need emitted
stores. Per-register runtime dirty flags remain necessary: at a join, a register
may have been written on only one path and may be uninitialized on another.

Await flushes modified locals before suspension. Resumption restores initialized
scalar slots through nontrapping guards and starts with clean dirty flags,
because the managed frame already contains those values. A failed restore guard
selects strict native execution at the original saved PC, before any effects or
instruction charges. Suspended execution must never retain pointers into a
returned native stack frame. Unsupported optimization regions use the general
implementation.

## Bounded code generation

Scalar specialization is optional and must not cause unbounded IR expansion.
The current emitter accepts at most 4,096 scalar bridge slots per function:
the sum of possible register stores across generic boundaries, plus one restore
slot per selected scalar register when the function contains an await. Above
that threshold, it emits the strict native implementation for that function.
This is a code-generation limit, not a runtime register, iteration or allocation
limit.

Generated LLVM module text remains capped at 128 MiB. If specialized emission
exceeds that cap, generation retries the whole module with strict native
lowering and the same cap. If strict emission also exceeds it, compilation
reports the size error. This retry preserves package identity, native control
flow, operation semantics and per-instruction checks; it does not introduce a
bytecode dispatch loop or change simulator execution. It may change performance
because scalar operations again use checked runtime helpers. These emission
policies do not alter the ABI or portable package encoding.

## Execution checks and budgets

The interpreter and native invocations with a nonzero instruction budget retain
the v2 rule: charge/check each original instruction before executing it. Exact
budget failure locations and prior side effects are unchanged. The generated
function selects this path when `uvm_aot_fast_enabled` returns 0.

Unlimited native execution may use:

```c
int32_t uvm_aot_checkpoint(UvmAotContext *, uint32_t function,
                           uint32_t next_pc, uint32_t completed);
```

`completed` accounts for pure instructions already executed since the previous
check. It is bounded by `MAX_CHECKPOINT_INSTRUCTIONS = 256`. The helper records
the next original instruction location, updates the saturating instruction
metric, and checks cancellation, explicit watchdog expiry and fatal worker
failures. A failure stops execution before the next operation. Calling it with
a finite instruction budget, excessive count, or invalid function/PC traps.

Loops and straight-line regions must never exceed this bound. Generic operations
still enter through their checked ABI; pending pure work is accounted for first.
Consequently normal completed instruction metrics remain comparable, while
asynchronous cancellation in optimized regions is observed at the next bounded
checkpoint instead of necessarily the next original instruction. This is a
work bound, not a hard wall-clock deadline for arbitrary native library calls.

Checkpoints do not yield to the scheduler, execute callbacks, or feed a watchdog.
Explicit `scheduler.yield()` and `Thread.yield()` retain their separate policies.
Fatal cancellation/watchdog failures bypass application catch/finally as before;
resource cleanup and reset remain host responsibilities. PSRAM-safe atomic
operations and synchronization of real shared data remain required.

## Identity and compatibility

The compiled-program fingerprint includes ABI version 3 and the existing verified
constant/instruction metadata. Native functions must be generated from the same
verified package used at runtime. Version 2 objects cannot attach to version 3
runtime contexts. Changing an inspection snapshot does not authenticate newly
generated code or bypass package verification.

The simulator continues interpreting `.uvm`. Native host executables remain
useful for differential tests; this change does not replace the GTK simulator
with a desktop-native execution engine.
