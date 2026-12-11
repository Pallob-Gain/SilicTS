# In-memory objects and native field access

SilicTS interfaces describe source types. An interface annotation does not cause
JSON encoding, and passing an ordinary object to a function does not copy it into
a JSON string. Objects have reference identity: assignment, parameters and return
values can refer to the same object. Async suspension retains those references.

`JSON.parse(text)` constructs values from text. `JSON.stringify(value)` produces
text when requested. Those explicit operations remain separate from object
storage and function calls. Versioned native metadata replies now construct
bounded owned records directly; older JSON-text binding versions remain
compatible. SSR deliberately makes an isolated data snapshot in memory before
rendering. Neither boundary changes ordinary argument passing or network wire
formats. See [native replies](native-async-guide.md#typed-metadata-replies) and
[SSR snapshots](ssr-guide.md).

## Packed scalar records

UVM34 can carry a checked layout hint for an eligible plain object literal.
Its fields use actual-width native storage: u8/i8, u16/i16, u32/i32, u64/i64,
f32/f64, binary64 `number`, and Boolean. Each object owns one naturally aligned
scalar block, with no tagged `Value` stored per field. Immutable names, kinds and
offsets are shared by all instances constructed from that layout.

```ts
interface Sample { count: u32; gain: f32; active: boolean }
const sample: Sample = { count: u32(0), gain: f32(1), active: true };
const alias = sample;
alias.count = sample.count + u32(1);
```

An annotation or assertion supplies a candidate, never permission to coerce an
actual value. Construction checks each field's runtime kind and insertion order.
Fields become visible only when their ordinary assignment executes. Missing
fields are still missing. A mismatched kind, additional field, accessor,
descriptor change or deletion falls back to general property storage in place.
Aliases retain the same object identity and see the actual value. Changing a
field back to a scalar does not repeatedly repack and unpack the object.

One layout has 1–64 unique nonempty field names, at most 4096 UTF-8 name bytes,
and at most 512 bytes of derived aligned scalar storage. A package has a separate
64 KiB static layout-metadata limit. Runtime application storage quotas retain
the previous object and per-initialized-field charges; static layout descriptors
are not repeatedly charged as managed register payloads. Reserving the bounded
scalar block does not make not-yet-initialized properties observable.

This is a private runtime representation, not a C ABI declaration. No native
library may reinterpret an application object as a struct pointer. Native struct
bindings need their own explicit ABI contract. JSON parsing, classes and dynamic
objects continue using safe general storage rather than speculative conversion.

## General compact records

Objects without an eligible packed hint may still share immutable property names
and keep contiguous tagged slots. Getters, setters and descriptor behavior use
general properties. Their shared shape cache remains bounded at 64 fields per
layout, 512 layouts, 64 KiB of tracked metadata and 64 recently used references.
Exhausting an optimization cache falls back to general storage.

Class instances and `Object.create` results start with shared layouts too. An
own plain data slot shadows every prototype property, so a slot hit returns what
the prototype walk would. Defining an accessor or a non-default descriptor,
deleting a property or changing the prototype moves the object to general
storage; prototype accessors and read-only prototype properties still reject
ordinary stores. The empty layout keeps up to eight recent first-key
transitions. When the cache is full of live layouts, failed pruning backs off
exponentially, up to 1,024 appends, so new objects fall back to general storage
without rescanning the cache each time; once layouts are released, a later
prune reclaims them.

The owner-local access cache is allocated lazily and holds 16 entries. It caches
layout identity and a slot index, checks the current key and initialized prefix,
and never retains an application object. Exact-kind checks guard native reads
and writes. A layout identity cannot bypass field validation, including if a
previously freed metadata allocation's address is reused.

## Native property calls and numeric helpers

The LLVM compiler recognizes verified ordinary property helpers. Eligible own
scalar access avoids constructing their managed call frames. Packed fields can
move exact bits directly into native locals, and same-kind stores update native
storage. Failed guards select the original compiled helper before effects.

[AOT ABI v8](spec/aot-abi-v8.md) keeps successful scalar read results native until
the next effect boundary. It clears the old managed destination to release old
roots, then marks the native result dirty. Every subsequent effect, return or
strict continuation materializes the necessary dirty values. A failed getter
never publishes a result, and a failed post-read kind guard never repeats that
getter. Ordinary `number` remains binary64.

Pure numeric helper chains can also specialize as bounded acyclic call graphs.
Their exact expanded instruction count is at most 128 and virtual depth at most
8. Arithmetic remains native across the helper boundaries and LLVM can inline
small functions. A guard failure or insufficient remaining call depth resumes
the original native calls before any work; recursive or effectful helpers keep
the general path. Cancellation checkpoints remain bounded at 256 completed
instructions. Explicit instruction budgets select strict execution.

UVM34 adds immutable record metadata and its construction selector; ordinary
operations and aliases retain their behavior. The simulator interprets the same
package. Native artifacts must be rebuilt for ABI8. Simulator audio backends
are independent of this object representation.

## Ownership boundaries

Ordinary same-owner calls share references rather than serializing objects.
Real threads have separate owners: copying a message or sharing synchronized
scalar/byte storage is deliberate and must not become unsafe cross-thread `Rc`
sharing. Native calls retain their declared borrowed/owned ABI contracts. Passing
a struct-like object does not authorize a driver to retain an application pointer.

## Deferred: typed JSON parsing and enforced fixed records

This is a future-phase design note, not an implemented API or a change to current
TypeScript behavior. An interface annotation or an `as T` assertion does not
validate JSON input or guarantee a native layout. Removing `any` alone would not
prove that aliases, dynamic writes or external values preserve field kinds.

Investigate a compiler-supported typed parsing boundary that validates required
fields, numeric ranges and supported shapes once, then constructs an enforced
fixed-layout record directly. Field values may remain mutable, but their kinds
and offsets must stay fixed across every alias and write. Missing/extra fields,
optional fields, nulls, exact 64-bit values, conversion policy and failure
behavior need an explicit design before implementation. API spelling is undecided;
do not assume ordinary `JSON.parse(text) as T` provides this contract.

Within a region where the compiler proves the representation and all writes,
emit direct typed field loads/stores and native call arguments, eliminating
redundant kind guards. Validate again at genuinely untrusted or dynamic entry
points when that proof is unavailable. Retain bounds, ownership, lifetime and
resource-limit checks where required. Serialization remains explicit at
`JSON.stringify` and external text boundaries; ordinary calls should not add it.

Also evaluate an opt-in strict native subset that restricts `any` and dynamic
shape changes, with explicit conversion to general objects. This is not a decision
to remove `any`, break existing programs, or change the current packed-record
fallback behavior. Native C struct bindings require a separate ABI contract.

Acceptance requires measured MCU speed improvements without lost safety or
semantic surprises. Compare execution time and responsiveness first, peak RAM
and stack second, and firmware plus assets third. No speedup is assumed before
measurement. Implementation is explicitly deferred at the user's request.

## Measuring the result

For the subsequent ABI7 field/packed-read, SSR and native metadata milestone,
see [native data-path optimization](native-pipeline-optimization.md). The
measurements below remain the earlier compact-layout comparison.

Measure repeated field reads/writes, object construction, complete application
latency, RAM and flash separately. A faster field lookup alone does not establish
faster startup or UI response. Device measurements and remaining limitations are
recorded below. Earlier arithmetic benchmarks are in
[native performance](native-performance.md).

### Historical ABI6 ESP32-S3 measurement, 2026-12-05

These measurements cover the ABI6 compact-record implementation, before the
ABI7 scalar-result bridge and subsequent SDK snapshot/native-reply changes.
The [reproducible fixture](../tests/fixtures/native-record-benchmark/README.md)
ran on ES3C28P at 240 MHz, LLVM `-O2`, info logging and USB console. Baseline source
was commit `831543aa1`; both executions used the identical 3,554-byte `.uvm`
package, SHA-256 `471233aad335ef034bed1bb82bc0413c0623b2ae23f42f306b3316e9ddb3025a`.
Both produced the expected checksums on all three rounds.

| Work | Baseline microseconds | Compact records + native field calls | Median change |
| --- | --- | --- | --- |
| 2,000 field-update iterations | 3,019,767 / 3,019,394 / 3,018,474 | 738,682 / 736,905 / 737,870 | 4.09× faster |
| 400 four-field constructions | 507,259 / 507,416 / 508,366 | 408,817 / 411,991 / 409,964 | 19.2% less time |
| Application image bytes | 784,160 | 793,456 | +9,296 bytes (1.19%) |

These measurements include the fixture's scheduling pauses and one field-result
console log. They isolate neither raw CPU load/store cost nor C++ parity, and they
do not promise the same speedup for every application. The firmware omitted GUI,
networking, filesystem and audio. PC audio dependencies were not part of either
MCU build. Local serial evidence is `out/record-baseline-device.log` and
`out/record-optimized-device.log`.

The full Music package was also identical before and after, SHA-256
`5ff6f59dfde29c20fa47b9352287bad16fdb5d4b6586ee4006cee6cbe0a6965e`.
The rebuilt normal Music firmware passed playback, playlist controls, pause and
reset on COM46. Its application image increased from 4,560,832 to 4,635,840 bytes
(+75,008 bytes, 1.64%). External assets stayed at 1,905,768 bytes. This increase
comes from the object/AOT work, not the simulator audio backend.

| Physical free memory sample | Baseline | Updated |
| --- | ---: | ---: |
| Idle internal RAM | 111,407 bytes | 111,315 bytes |
| Idle PSRAM | 7,771,744 bytes | 7,765,832 bytes |
| Playback internal RAM | 4,895 bytes | 4,931 bytes |
| Playback PSRAM | 7,639,196 bytes | 7,638,676 bytes |

These are single matched lifecycle samples, not heap-leak or acoustic-quality
proofs. They demonstrate no meaningful active-playback RAM saving; idle layout
metadata uses about 5.8 KiB more PSRAM. Physical touch latency and end-to-end Music
frame-rate gains were not measured in this check. Evidence is
`out/music-record-baseline.log` and `out/music-record-optimized.log`.

### Historical ABI6 regression validation

The final `npm.cmd test` run for that implementation with `UVM_REQUIRE_LLVM=1` passed TypeScript checking,
the workspace build, 649 Rust tests and all 919 JavaScript/integration tests.
The JavaScript run had no failures or skips. Two optional OS-audio probes were
ignored by the automatic Rust run; those probes and the compiled-SDK device
probe passed separately. The Music GTK smoke test also passed. The complete
local log is `out/audio-record-full-tests.log`.

At the end of that validation, COM46 was left with the rebuilt normal Music
firmware, profiling disabled, reset to its ready/paused state. This is a
historical test record, not a statement about the current board image.
