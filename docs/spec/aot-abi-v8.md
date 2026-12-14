# AOT ABI v8: native record fields and bounded scalar call graphs

ABI8 requires rebuilding generated native objects, registration and runtime
together. It retains the opaque context and RawScalar bit contracts from
[ABI7](aot-abi-v7.md); generated LLVM never knows a Rust `Value` or object layout.
UVM34 separately adds checked packed-record metadata. Other v34 language
operations use the same ordinary checked native boundary.

## Native field result ownership

`uvm_aot_try_property_scalar` retains its arguments and status codes. On success
it writes exact bits to caller-owned output storage and clears the managed
destination to `Undefined`, releasing its previous roots with the same storage
charge as assigning a scalar. The caller stores the result in its typed local
and marks it dirty. It must flush dirty values before an effect, return, throw,
suspension, or strict continuation can observe them. Only scalar bits may be
deferred; managed references remain rooted by the runtime.

Packed records use checked own-field slots and actual kind guards. Internal
cache identities and offsets do not cross the ABI. Status4 declines before
charging or mutation and leaves output untouched. Ordinary own data properties
remain supported; accessors and inherited values retain the generic native
helper. A completed generic read whose kind guard fails resumes at the next
unexecuted instruction, never repeats the read, and retains its thrown effects.

## Synchronous generator continuations

Generator suspension returns status 5 (YIELDED), separate from Promise
suspension status 3 and specialization-declined status 4. The native helpers
uvm_aot_generator_call/start/yield/resume take the opaque context followed by
three u32 instruction operands and return an i32 status. They retain the
ordinary checked operation boundary, instruction charging and GC behavior.

For the yield helper (opcode 63), a is the resume-value destination, b is the
yielded register, and c packs the resume-kind destination in bits 0-15 plus
the raw delegated-result flag in bit 16. Other high bits are invalid. A raw
delegated result is returned by identity without copying its properties or
reading its value accessor; an ordinary yield creates a fresh result object.
The saved continuation starts after the suspension instruction. Subsequent
next/return/throw resumes generated native code on the same owner; it neither
starts a thread nor enters the interpreter. See [package v34](package-v34.md)
for instruction validation and [generator semantics](../iterators-and-generators.md).

## Scalar kernel descriptor version2

The trusted `ScalarKernel` registration contains:

- `version: 2` and exact parameter/result RawScalar tags.
- `instructions`: expanded original instruction cost including nested call
  instructions, every called body and every return; range1–128.
- `return_pc`: the outer function's original return instruction.
- `depth`: maximum simultaneously entered functions including the outer callee;
  range1–8.
- `invoke`: the bounded raw scalar adapter for this exact verified package.

Proof proceeds bottom-up over known callees. Recursive components have no leaf
proof and are rejected. Every input and definition must have a compatible
native kind; all reads must be initialized. Captures, receivers, rest parameters,
async/generator bodies, catch regions, branches and observable effects are
excluded from kernels. Integer division with an unproven nonzero divisor keeps
its checked helper. Source annotations cannot establish these facts.

Private typed functions use `alwaysinline` and retain strict floating-point
operations. Ordinary number arithmetic remains binary64; f32 and integer widths
retain their existing rounding/wrapping rules. Native calls retain exact expanded
instruction charges. The 128-instruction graph bound fits inside the existing
256-instruction deferred-charge and cancellation checkpoint bound.

Before invoking a graph, the runtime/generated caller checks its full virtual
depth against the32-frame language limit. Insufficient depth declines before
work and resumes the original call at its existing PC. That original call owns
any eventual deepest-frame error. All native dirty locals are flushed before
this strict continuation. An explicit instruction budget disables fused kernel
execution and preserves instruction-by-instruction failure PCs.

## Unlimited-budget execution: stored positions and deferred charges

ABI8 adds three helpers and one plain record, all additions to the opaque
context contract (`ABI_VERSION` stays 8; generated code referencing them fails
to link against an older runtime):

```c
typedef struct { uint32_t function; uint32_t pc; } UvmAotPosition; // Rust #[repr(C)] aot::Position
UvmAotPosition *uvm_aot_enter(UvmAotContext *, uint32_t function, uint32_t pc);
void uvm_aot_account(UvmAotContext *, uint32_t executed);
int32_t uvm_aot_return_counted(UvmAotContext *, uint32_t register_id, uint32_t executed);
```

Every native function has an unlimited-budget (fast) body. The strict body,
used for explicit instruction budgets, keeps one `uvm_aot_tick` per original
instruction and the exact budget-exhaustion PC. Fast bodies never call
`uvm_aot_tick`:

- Entry calls `uvm_aot_enter` (or the fixed scalar variant below) once,
  at PC 0 or at the verified continuation PC
  of a resumed async function or generator. It is a zero-instruction checkpoint:
  it records the position, observes thread failure, cancellation and an expired
  application watchdog, and returns the address of the invocation's position
  record, or null after a trap (the function then returns status 2). The record
  holds the diagnostic position of the most recently charged instruction. It is
  the only runtime storage generated code writes directly, stays owned by this
  invocation until it returns, and exposes no managed-value layout.
- Before every effectful helper (any instruction that is not a verified pure
  scalar operation, including dynamic branches, calls, returns and throws), fast
  code stores the instruction's PC in the record with one plain store. It never
  stores its function ID: `uvm_aot_enter` set it, and the runtime keeps it
  naming the frame whenever control returns to the frame's native code. Only
  frames on the same Machine and kernels move the record to another function:
  a call (`uvm_aot_finish_call` with an OK result), a property kernel
  (completed `uvm_aot_try_property_call`/`uvm_aot_try_property_scalar`) and an
  exception caught in this frame (`uvm_aot_catch`) give the function back, and
  a callback scalar kernel (the raw adapter, entered from helpers such as
  `Array.map`) restores the caller's whole position, as the child Machine that
  runs the callback without a kernel leaves it. A failed completion keeps the
  callee's position, which is the one the interpreter reports. Child Machines
  (callbacks, async calls, generators) keep their own record and copy it to the
  caller only to report a trap or a generator's throw, which reach the frame as
  a non-OK status (an uncaught one leaves the frame; a caught one gives the
  function back). Traps, await continuations (`await_pc`), generator
  continuations and inline-cache site keys therefore read exactly the position
  a tick would have recorded, including for traps raised inside helpers and
  callees.
- Instruction charges accumulate in a native counter, incremented per pure
  group and per effect, and are charged to the runtime exactly once by one of:
  `uvm_aot_checkpoint` (at check sites, then the counter restarts at zero),
  `uvm_aot_return_counted` (at `RETURN`, including the return itself), or
  `uvm_aot_account` on every other exit: each non-OK status (traps, uncaught
  throws, `SUSPENDED` 3, `YIELDED` 5, declined helpers) and before continuing in
  the strict body after a completed effect. `uvm_aot_account` observes nothing
  and cannot fail. Charges are therefore deferred only inside one native
  invocation and settled before it returns, so `metrics.instructions` equals the
  interpreter's count whenever the host can observe it.
- Check sites are placed by the compiler: on every group targeted by a backward
  edge (every loop, including catch edges), and wherever a forward path would
  otherwise accumulate more than 256 charges. Each site has a threshold equal to
  256 minus the longest forward run to the next site or exit, and checkpoints
  when the counter exceeds it. On every path the counter never exceeds 256, and
  every loop iteration, including an infinite loop without effects, reaches a
  checkpoint at least once per 256 instructions. Thread failure, cancellation
  and watchdog expiry are observed at entry and at checkpoints. Calls and awaits
  observe them at the callee's or resumed frame's entry.

`uvm_aot_checkpoint` and `uvm_aot_return_counted` trap with a nonzero budget or
more than 256 charges; `uvm_aot_enter` traps with a nonzero budget or an invalid
function/PC. A failed checkpoint or counted return has settled its own charges
before observing control.

Fixed ESP-IDF firmware (`fixed-aot`) omits those three traps: its mount rejects
every nonzero budget before native code runs, and the trusted builder verified
each emitted function, PC and charge bound. Its checkpoints still store the
position, charge the instructions and observe thread failure, watchdog expiry and
cancellation (watchdog first), reading cancellation and expiry from one control
word with a single inline load. Fixed firmware that reads no console input (no
`--test-mode`, `--profile` or touch profiling) has no reader of
`metrics.instructions`, so it keeps no count: the builder selects
`fixed-no-instruction-count` and records `ownerTurn.instructionCount: false` in
`firmware.json`.

Desktop and test native code keeps dual dispatch: the exported `uvm_aot_fn_N`
calls `uvm_aot_fast_enabled` and enters `uvm_aot_fn_N_fast` (budget 0) or
`uvm_aot_fn_N_strict`. A module whose specialized text would exceed the LLVM
size limit keeps strict bodies only.

### Fast-only fixed firmware

`uvm-aot --fixed-firmware` emits fast-only code (`emit_fixed_llvm`): each
exported `uvm_aot_fn_N` is the fast body itself, `uvm_aot_fast_enabled` is
neither declared nor called, and an internal `uvm_aot_fn_N_strict` copy is
emitted only when the fast body can continue in it: a failed parameter guard,
or a failed register guard when a suspended async or generator frame resumes
(both before any charge, entering the strict copy at PC 0 or at the resume PC),
a completed effect whose native result guard fails (continuing at the next
unexecuted PC after `uvm_aot_account`), or a pure scalar call at the call-depth
limit. The size fallback keeps unspecialized fast
bodies. The generated registration declares `CompiledProgram::fast_only()`;
mounting such a program with a nonzero instruction budget is rejected before
startup with an error, and threads inherit their owner's budget, so no
fast-only code ever runs with a budget. Explicit budgets require the
interpreter or a desktop/test AOT build. `verify-firmware` checks a manifest
declaring `nativeDispatch: "fast-only"`: no `uvm_aot_fast_enabled` in
`application.ll` or the linked ELF, no `uvm_aot_tick` call in an exported body,
every strict copy internal and referenced, and the `.fast_only()` registration.

### Scalar transfers for fixed UVM38 code

This section records the scalar transfers introduced during the v8 transition.
The current [ABI v9 emitter](aot-abi-v9.md) uses them for verified UVM38
and removes speculative restarts. The v8 rollback path uses legacy lowering.
Rebuild the emitter and runtime together.

- `uvm_aot_enter_scalars(ctx, function, mask, bits, tags)` performs the
  checkpoint at the saved PC (zero on fresh entry) and delivers scalars in
  ascending register order. The two caller-owned arrays must each hold at
  least the population count of the selected 32-bit mask. Read only those
  slots after a non-null return. The tags are kernel tags (1–10 for primitives,
  11 for Number, 12 for Boolean). Tag 0 means absent or non-scalar. The caller
  checks the arguments in source order so the first failed assertion owns its
  original PC and charge. A speculative mismatch can still enter strict code.
- Fresh and resumed paths share storage sized to the largest individual
  transfer. The fresh mask names eligible arguments. For one or two nonzero
  continuation PCs, each resume mask selects the live scalar slots for that
  PC. If the packed position of a shared value differs, one selection chooses
  its slot for both the tag and the bits. With more continuations, only slots
  live on every resume are batched. A slot live at just one PC or all except
  one uses a PC comparison. Irregular subsets and inconclusive liveness retain
  the frame presence check. AWAIT defines its result on success and the catch
  register on rejection. The verifier proves initialization on the respective
  paths. Representation checks remain independent of this proof.
- A fresh argument assertion covers a saved input only if no write anywhere
  in the function can change that register. This includes await destinations
  and catch bindings. An impossible tag on that restore fails closed. A
  reassigned argument needs an independent proof or the checked path. The
  prefix is never charged again on resume.
- Resume loads and copies following managed primitive conversions depend on
  whether a native instruction can read the register before its next write.
  Managed consumers already have the frame value. The analysis follows loops
  and exception edges. If it cannot converge, keep the checked load.
- `uvm_aot_finish_call_scalar`, `uvm_aot_seq_get_scalar`,
  `uvm_aot_seq_at_scalar` and `uvm_aot_buffer_get_scalar` complete the operation and assign the managed
  result once. Status 0 also delivers the requested representation through an
  aligned 64-bit output. Status 4 here means the operation **already completed**
  with a different representation. Only the managed result is valid. Continue
  from it or fail the consuming assertion. Never repeat the read or getter.
  The older optional property adapter uses 4 for a decline *before* effects.
  Throws and traps preserve their existing status and position.
- A request with bit `0x100` set also distinguishes a null or undefined
  result with status 5. The managed result is available, and the scalar
  output remains untouched. Only a verified [literal default](package-v38.md#nullable-scalar-defaults)
  selects this mode. The emitter consumes the status locally. The ordinary
  getter fast path continues to request the base scalar tag and can decline
  before effects. Optional `.at()` preserves negative indices and holes.
- A fixed synchronous body can leave a scalar local in native storage across
  unrelated operations if all writes are native and at most one instruction
  consumes it through the managed frame. That instruction must already have
  a writeback site. Parameters, managed writes, exception handlers, suspensions
  and possible mixed-read continuations keep the conservative behavior.
- Small scalar callbacks pack just their declared zero, one or two arguments.
  The larger argument buffer is confined to the separate large-arity path.
  Argument validation, instruction charges and depth limits still apply.

## Specialization guards: per-value requirements and default parameters

Fast bodies specialize a parameter, a completed property read or an indexed
binary read only when one of its uses requires a native kind, and guard it with
an exact runtime-kind check. Requirements belong to values, not registers: a
value is the set of definitions of one register that reach a common read while
the register is live (`aot/src/values.rs`), using the verifier's operand roles
and exceptional edges, so a register reused for unrelated values (class setup
temporaries, or registers shared by `compiler/registers.mjs`) never passes one
value's requirement to another, and allocation cannot change any requirement.

A value never holds a Number when every definition is a non-number literal
(undefined, null, Boolean, string, BigInt, RegExp, symbol, record layout), a
Boolean result (EQ, LT, LE, NOT, primitive comparison), TEXT, an ADD with such
an operand, or a MOVE of such a value. A value is speculated to be a Number when
every definition is a number literal, a SUB/MUL/DIV/MOD/NEG result, an ADD with
a speculated operand and no never-number operand, a number-result scalar kernel
call that will run natively (each Number argument is one the callee requires,
see below, or is itself speculated or required to be a Number), a MOVE of such
a value, a parameter of a recognized default-parameter prologue with a number
literal, or a parameter or read that is itself required to be a Number.
Requirements are the least fixed point of:

- SUB, MUL, DIV, MOD and NEG operands: Number.
- LT and LE operands: Number, unless an operand never holds a Number. The VM
  orders only numbers, native primitives and BigInts and traps on any other kind.
- ADD and EQ operands in a function's fast body: Number on both only when
  neither operand never holds a Number and one operand is speculated or
  required to be a Number (for ADD, also when its result is required to be a
  Number). So `'x' + a`, `a === null`, `a === undefined`, `a + b` and `a === b`
  of unknown values guard nothing there.
- ADD and EQ operands in a scalar kernel proof: Number on both unless an
  operand never holds a Number. A kernel's arguments are checked exactly before
  any charge or effect (a native caller inlines it only for matching native
  arguments, and the raw adapter declines a mismatch, which keeps the ordinary
  call), so this speculation never restarts strict code. `add(a, b) { return
  a + b; }`, `a + b + c` and `a === b` helpers therefore remain kernels.
- Scalar kernel call arguments in a function: the callee's exact parameter
  kinds for each parameter the callee requires under the function rules above
  (arithmetic, NOT, primitive operations, an ADD or EQ with numeric evidence).
  A parameter that is a Number only by the kernel ADD/EQ rule requires its
  argument only when the call has the ADD rule's evidence: no Number argument
  never holds a Number, and a Number argument is speculated or required to be
  a Number, or the call's Number result is required to be a Number. Without
  evidence the call stays an ordinary managed call, so `add(name, 'x')` and
  `add(x, y)` of unknown values guard nothing, while `add(i, 1)` with a numeric
  loop counter is inlined natively. In a kernel proof, every argument requires
  its parameter kind.
- NOT operands and branch conditions: Bool; PRIMITIVE operands: their exact
  kinds; a MOVE passes its destination value's requirement to its source value.

A specialization never changes semantics: a value with no requirement stays a
managed value and its operations use the ordinary helpers.

The compiler's default-parameter prologue with a scalar literal initializer
(`defaultValue` in `compiler/library.mjs`):

```text
pc:   MOVE r, p              pc+3: JUMP_FALSE m -> pc+6
pc+1: CONST u, undefined     pc+4: CONST d, literal
pc+2: EQ m, p, u             pc+5: MOVE r, d
```

is recognized when `p` is a parameter that no instruction or handler writes,
its entry value is read only at `pc` and `pc+2`, and its requirement is the
literal's native kind. Its entry (and async restore) guard accepts that kind or
`undefined`:

```c
int32_t uvm_aot_is_undefined(UvmAotContext *, uint32_t reg); // 1 = Undefined, 0 = otherwise
```

On `undefined` the native local takes the literal while the managed argument is
left unchanged (`p` is never flushed), and when the comparison at `pc+2` is a
native Boolean it reads an omitted flag the guard recorded. The prologue still
executes and charges every instruction, so an explicit `undefined` or an
argument padded by the caller takes the default exactly as in the interpreter.
Any other kind, and an absent register (a direct call that left the parameter
uninitialized), restarts in the strict body, which reproduces the interpreter.
`uvm_aot_is_undefined` is an addition to the ABI8 opaque context contract
(`ABI_VERSION` stays 8); it is nontrapping and changes neither runtime error
state nor instruction accounting. Scalar kernels never recognize the prologue.

## Validation and measurements

Runtime unit tests cover exact field bits, partial construction, aliases,
descriptor/deletion fallback, quota timing, GC after fallback, scalar destination
root release, metadata validation and depth/cancellation guards, entry and
counted-return helpers, the position record given back to the caller after
completed calls, kernels and caught exceptions (and kept after failures), and
rejection of explicit budgets for fast-only registrations. AOT emitter tests
cover check-site placement (every loop, at most 256 deferred charges on every
path), fast bodies without ticks or function-ID stores and fast-only dispatch.
AOT proof tests cover acyclic chains, recursive rejection, maximum depth/cost
and deferred-field normal/exception edges. Guard tests cover never-number
operands, reused registers, default-parameter prologues, the strict restart of
real non-numbers, ADD/EQ helpers that stay kernels inlined by numeric callers,
and kernel arguments guarded only with numeric evidence;
`tests/native-calls.test.mjs` compares such helpers with the interpreter for
number and string callers. `tests/native-records.test.mjs` compares LLVM O0/O2
with the interpreter, including typed chains, dynamic kinds, async resumption,
every explicit budget boundary and the original depth-limit failure.

`tests/fixtures/native-record-v34-benchmark/main.ts` separates repeated field
access, construction and numeric call chains on the MCU. Device results must be
recorded separately; native compilation alone does not establish a speedup.
