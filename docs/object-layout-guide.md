# In-memory objects and native field access

SilicTS interfaces describe source types. An interface annotation does not cause
JSON encoding, and passing an ordinary object to a function does not copy it into
a JSON string. Objects have reference identity: assignment, parameters and return
values can refer to the same object. Async suspension retains those references.

`JSON.parse(text)` constructs values from text. `JSON.stringify(value)` produces
text when requested. Those explicit operations remain separate from object
storage and function calls. Some existing SDK/native API contracts explicitly
exchange JSON text; the object optimization does not silently change those
contracts or network wire formats.

## Compact records

Ordinary data fields can share an immutable field layout. Each object then holds
its own contiguous value slots rather than a full property name and descriptor
for every field of every instance. The layout comes from actual construction and
mutation, not a TypeScript assertion. Two objects with the same field order can
share a layout even if their source interface names differ.

Aliases continue to refer to the same object when its storage changes. Properties
that need getters, setters or other descriptor behavior use the general object
path. Missing and inherited properties, deletion, enumeration and JSON behavior
must remain compatible. Layout metadata is bounded; exhausting the optimization
cache falls back to ordinary storage.

The current limits are 64 fields per compact layout, 512 interned nonempty layouts,
a 64 KiB tracked layout/key payload budget and 64 recently used metadata references.
The native access cache is allocated lazily and holds 16 entries (256 bytes of
payload per execution owner). Allocator, reference-count and hash-table overhead
is additional bounded storage; the 64 KiB figure is not a total physical-RAM cap.
Existing logical application quotas remain unchanged.

Values in these slots are still tagged managed values. This is **not yet an
unboxed C struct**, a packed native ABI record, or permission to reinterpret the
object as a C pointer. Exact numeric values retain their declared kind and bits.
Use [packed numeric arrays and buffers](packed-memory-guide.md) when a contiguous
numeric or external byte layout is required.

## Native property calls

The LLVM compiler recognizes the verified control flow of ordinary property
helpers. Eligible calls can access an existing own data field without constructing
the helper's managed call frame. A guarded field cache records layout identity
and slot index, never an object pointer. A failed guard selects the existing
compiled helper before making a change.

Source assertions cannot bypass checks. Accessor calls, property changes and
unsupported value cases retain normal semantics. Explicit instruction budgets
keep the original instruction-by-instruction execution path. Call depth, memory
quotas, cancellation and error locations remain part of the contract. See
[AOT ABI v6](spec/aot-abi-v6.md) for proof and accounting details.

The `.uvm` format and bytecode remain unchanged. The simulator still interprets
that bytecode. Native objects and firmware must be rebuilt for the new AOT ABI.
The simulator's optional computer-audio backend is an independent host feature;
it is not needed by this optimization.

## Ownership boundaries

Ordinary same-owner calls share references rather than serializing objects.
Real threads have separate owners: copying a message or sharing synchronized
scalar/byte storage is deliberate and must not become unsafe cross-thread `Rc`
sharing. Native calls retain their declared borrowed/owned ABI contracts. Passing
a struct-like object does not authorize a driver to retain an application pointer.

## Measuring the result

Measure repeated field reads/writes, object construction, complete application
latency, RAM and flash separately. A faster field lookup alone does not establish
faster startup or UI response. Device measurements and remaining limitations are
recorded below. Earlier arithmetic benchmarks are in
[native performance](native-performance.md).

### ESP32-S3 measurement, 2026-12-05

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

### Regression validation

The final `npm.cmd test` run with `UVM_REQUIRE_LLVM=1` passed TypeScript checking,
the workspace build, 649 Rust tests and all 919 JavaScript/integration tests.
The JavaScript run had no failures or skips. Two optional OS-audio probes were
ignored by the automatic Rust run; those probes and the compiled-SDK device
probe passed separately. The Music GTK smoke test also passed. The complete
local log is `out/audio-record-full-tests.log`.

COM46 was left with the rebuilt normal Music firmware, profiling disabled,
reset to its ready/paused state. These changes were left uncommitted.
