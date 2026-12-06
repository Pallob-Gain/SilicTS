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
256-instruction cancellation checkpoint bound.

Before invoking a graph, the runtime/generated caller checks its full virtual
depth against the32-frame language limit. Insufficient depth declines before
work and resumes the original call at its existing PC. That original call owns
any eventual deepest-frame error. All native dirty locals are flushed before
this strict continuation. An explicit instruction budget disables fused kernel
execution and preserves instruction-by-instruction failure PCs.

## Validation and measurements

Runtime unit tests cover exact field bits, partial construction, aliases,
descriptor/deletion fallback, quota timing, GC after fallback, scalar destination
root release, metadata validation and depth/cancellation guards. AOT proof tests
cover acyclic chains, recursive rejection, maximum depth/cost and deferred-field
normal/exception edges. `tests/native-records.test.mjs` compares LLVM O0/O2 with
the interpreter, including typed chains, dynamic kinds, async resumption, every
explicit budget boundary and the original depth-limit failure.

`tests/fixtures/native-record-v34-benchmark/main.ts` separates repeated field
access, construction and numeric call chains on the MCU. Device results must be
recorded separately; native compilation alone does not establish a speedup.
