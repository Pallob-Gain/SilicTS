# AOT ABI v4: exact native numeric values

Historical contract. Current native builds use [ABI v7](aot-abi-v7.md), retaining
the exact numeric boundaries described here.

ABI v4 extends [ABI v3](aot-abi-v3.md) with exact native numeric values. Existing
status codes, opaque contexts, call ownership, guarded scalar restoration,
instruction budgets and bounded checkpoints keep the v3 contract. Rebuild older
native objects and firmware; portable packages remain compatible and UVM24 adds
the numeric constants/instructions described in its package specification.

The generated module must not read Rust `Value` layouts. Primitive payloads cross
the C ABI as a numeric-kind ID plus raw `uint64_t` bits:

```c
int32_t uvm_aot_try_get_primitive(void *ctx, uint32_t reg,
    uint32_t kind, uint64_t *bits);
int32_t uvm_aot_set_primitive(void *ctx, uint32_t reg,
    uint32_t kind, uint64_t bits);
```

The nontrapping getter returns one on an exact kind match and zero on a guard
mismatch; it neither charges an instruction nor changes application state. The
setter uses normal status codes and validates the kind/payload. `f32` and `f64`
use IEEE bit patterns, avoiding a dependency on the target's floating argument
calling convention. Integer values never pass through double precision.

The generic `uvm_aot_primitive` operation applies the checked instruction semantics
from [UVM24](package-v24.md). A generic conversion that establishes a native kind
must reload its result into the native local before subsequent native arithmetic.
These reload sites count toward the bounded scalar-bridge expansion policy.

Verified primitive arithmetic lowers to `i8`, `i16`, `i32`, `i64`, `float` or
`double` LLVM operations. Use no `nsw`, `nuw` or floating fast-math flags that
would invalidate defined wrapping or IEEE behavior. Mask shift counts. Handle
signed minimum divided by -1 explicitly so LLVM division cannot produce poison.
Dynamic integer division/remainder retains a checked boundary unless a nonzero
divisor is proven, preserving the original zero-divisor trap position.

Async suspension materializes modified locals and restores their kind/bits with
guards at the saved continuation. Type failures select the general native path
before effects. Explicit budgets continue selecting strict per-instruction code;
unlimited execution retains the bounded cancellation/watchdog checkpoints.

This version is independent of the external C-library ABI. Existing external
numeric signatures remain binary64 and must reject lossy implicit conversion
from exact native integers.
