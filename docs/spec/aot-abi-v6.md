# AOT ABI version 6: guarded record slots

Historical contract, retained and extended by [ABI v7](aot-abi-v7.md). Current
native objects and generated registration must be rebuilt together for v7.

ABI 6 retains the opaque context, exact numeric scalar representation and bounded
checkpoint contract from [ABI 5](aot-abi-v5.md). Rebuild native objects and firmware
when moving from ABI 5. The `.uvm` format and interpreter execution path are unchanged.

Plain records can share immutable ordered property metadata and retain one managed
`Value` slot per field. They keep their original reference-counted object identity;
aliases see the same writes. Accessors, unusual descriptors, deletion and unsupported
layout changes use the ordinary dictionary representation. This is an internal storage
choice, not a new sealed-object or C-struct language type. An interface or type assertion
does not prove that a field has a fixed numeric representation.

## Trusted property-helper metadata

The trusted host compiler recognizes the complete canonical getter/setter helper
control flow, register operands and undefined literal, including the accessor fallback.
Recognition does not depend on a function name or source annotation. Helpers with
captures, receivers, rest parameters, async execution, handlers or altered instructions
do not qualify. Metadata is emitted only for a verified, matching immutable package.

`CompiledProgram::new_with_kernels` accepts the existing scalar table and a sparse,
sorted `&'static [(u32, PropertyKernel)]` property table. The latter is shared read-only
flash data; it does not allocate an entry for each application function. A descriptor
contains:

| Field | Getter | Setter |
| --- | ---: | ---: |
| `version` | 1 | 1 |
| `operation` | 1 | 2 |
| `instructions` on the data branch | 10 | 11 |
| `operation_pc` | 8 | 9 |
| `return_pc` | 9 | 10 |
| `key_copies` at peak helper storage | 3 | 3 |

Native attachment validates IDs, ordering, version, function shape and descriptor
bounds. The unsafe constructor requires the full semantic proof on the build host;
it does not add arbitrary helper-bytecode analysis to the MCU startup path.

## Native call contract

```c
int32_t uvm_aot_try_property_call(
    Context *ctx, uint32_t callee, uint32_t destination, uint32_t argument_window);
```

The caller charges its original `CALL`, flushes native scalar locals, then invokes
this helper. Return `0` means the data operation completed, `4` means the guard
declined without an application-visible effect, and `2` means a fatal runtime trap.
The accepted path cannot execute an accessor or throw an application exception.
On decline the caller executes the original compiled function through
`prepare_call`/`finish_call`, including ordinary catch handling.

The first specialization accepts own default-data properties with scalar values:
undefined, null, Boolean, ordinary Number or explicit numeric primitives. It uses
a bounded owner-local slot cache, checking the current shape identity, slot bounds
and actual property key before accessing a slot. Cache entries hold no managed
object pointers or reference-counted owners. A miss resolves a slot normally;
the same site with a different computed key must never reuse the wrong slot.

Strings, managed references, missing or inherited fields, dictionary layouts and
accessors retain generic calls. The generated code sees neither Rust `Value` layout
nor an application object address. Ordinary `number` remains binary64; explicit
`f32` and fixed-width integers retain their exact tags and bits.

## Accounting and fallback

Explicit instruction budgets always use the original helper, retaining each failure
boundary. Unlimited execution preserves the original call-depth limit, charges the
10 or 11 helper instructions, observes cancellation around effects, and keeps normal
GC boundaries. The guard includes the skipped helper's temporary key-string roots
in its quota proof. Near quota, it declines so the original helper determines the
exact failure location. Scalar stores cannot add retained payload or managed references.

Both ordinary native functions and scalar-specialized callers emit the guarded path.
The backend's internal specialization-disabled fallback omits it entirely; LLVM
`--opt 0` alone does not disable the SilicTS semantic specialization.

Validation includes complete helper-pattern mutation tests, actual TypeScript-to-LLVM
interpreter parity at LLVM O0/O2, aliases, exact numeric bits, computed keys, descriptor
and prototype fallback, enumeration/deletion, JSON records, async captures, every
budget boundary of a small fixture and the original call-depth limit. See
[`tests/native-records.test.mjs`](../../tests/native-records.test.mjs).

Measured ESP32-S3 timings, image-size changes and Music RAM samples are recorded
separately in the [object-layout guide](../object-layout-guide.md#esp32-s3-measurement-2026-12-05).
Those workload-specific results are not additional ABI guarantees.
