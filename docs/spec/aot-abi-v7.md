# AOT ABI v7: guarded scalar field results

ABI v7 retains the scalar kernels, compact records and own-data property kernels
of [ABI v6](aot-abi-v6.md). Native artifacts must be rebuilt together; portable
`.uvm` packages and simulator bytecode execution are unchanged.

The compiler may infer a scalar candidate for a verified property GET result
from its arithmetic or Boolean uses. This is a guarded specialization, never a
proof supplied by an interface or assertion. A successful bridge establishes
the exact kind before subsequent arithmetic executes in native scalar locals.
An ordinary `number` remains binary64; native primitive kinds retain their exact
bits and rounding. The record itself still stores tagged `Value` slots.

Checked indexed `PackedArray` and binary-view reads can likewise establish a
guarded scalar result. Their original checked read executes first; the compiler
then keeps following arithmetic in native locals. Bounds, element conversion,
backing ownership and alias visibility remain checked per access. A failed kind
guard continues after the read in strict code. This is not a raw-pointer loop,
and no mutable backing borrow spans a callback or suspension.

```c
int32_t uvm_aot_try_property_scalar(Context *, uint32_t callee,
    uint32_t destination, uint32_t arguments, uint32_t tag, uint64_t *out);
int32_t uvm_aot_enter_strict(Context *, uint32_t next_pc);
```

The first call accepts only a registered, completely proven own-data GET helper.
Tags use the ABI v5 `RawScalar` numbering: primitive kinds 1–10, Number 11 and
Boolean 12. Caller-owned output storage receives canonical bits only on success.
The managed destination is updated as well, retaining ordinary ownership and
quota semantics. No Rust layout or application pointer crosses the interface.

Status 4 declines before observable effects or instruction charging, leaving
output untouched. The caller then runs the original native helper. Accessors,
prototype reads and other dynamic cases keep their ordinary behavior. After a
successful generic call, another exact-kind guard may establish the native local.
If that guard fails, the caller continues its strict native body at the next
unexecuted PC using `uvm_aot_enter_strict`. It must not restart the function or
repeat a getter, callback, log, or prior `await`.

Entering strict code charges no instruction and validates the PC against the
current function. All native locals must already be materialized. Exception
edges remain ordinary catch/finally edges; a thrown getter never takes the
successful-result bridge. Strict continuation executes generated native code,
not the interpreter.

Property helpers retain their original instruction counts, call-depth, storage,
GC and cancellation checks. Explicit instruction budgets select the original
strict path. Native arithmetic regions still permit at most 256 completed pure
instructions between checkpoints. When every incoming edge to an effect comes
from another effect, no pure instructions are pending: the emitter omits that
redundant zero-count checkpoint. The effect still executes its normal tick with
cancellation, original-PC validation and instruction charging. Pure branches and
backedges require accounting even when they do not write a scalar register;
catch and async-resume edges begin with no pending pure work.

This revision does not batch mutable accesses
across callbacks, remove runtime guards, or unbox entire objects.

Validation covers exact u64/f32/Number bits, failed guards without mutation,
accessor effects, changing aliases, resumed async execution, instruction budgets,
and LLVM O0/O2 agreement with the interpreter in `tests/native-records.test.mjs`.
Performance results are separate from the ABI contract and require device
measurements before claiming a speedup.
