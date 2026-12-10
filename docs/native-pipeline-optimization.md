# Native data-path optimization, December 2026

Performance takes priority, followed by RAM, then flash. These changes retain
runtime type checks, instruction budgets, cancellation, ownership and resource
limits. The `.uvm` format and interpreter simulator remain supported; native
objects and firmware must be rebuilt for [AOT ABI7](spec/aot-abi-v7.md).

## Implemented scope

- Verified scalar field and packed-read results can remain in LLVM scalar locals
  for subsequent arithmetic. A failed type guard continues strict native code
  after completed effects, without replaying getters or callbacks.
- Checkpoints with a provably zero pending instruction count are omitted. The
  operation tick, cancellation check, failure position and exact charge remain.
- Checked 8/16/32-bit integer array indices use integer comparisons. Floating and
  64-bit indices retain their existing conversion/error behavior.
- Decoder, network and filesystem metadata use versioned typed replies. The
  decoder status is a fixed scalar C record; variable metadata uses bounded
  native descriptors and fresh owner-thread records. The older JSON bindings were
  removed with UVM37.
- SSR creates isolated in-memory snapshots before any asynchronous writes.
  JSON-compatible normalization and equivalent byte/depth/value limits remain;
  it no longer constructs and reparses a whole JSON document. Explicit user
  JSON operations and HTTP JSON bodies retain their meaning.
- Bounded snapshot/metadata construction avoids repeated heap-accounting scans.
  Map/Set iterator continuation uses binary search over insertion sequence IDs;
  key lookup remains linear and no hash index was added.
- Completed touch acquisition, native audio/network/filesystem/video work,
  worker threads, GPIO edges and application UART input (and console input in
  test and profiling builds) signal an owner wakeup. The
  owner sleeps until its next runtime timer, LVGL timer or animation frame, or
  until such a wakeup (`uvm_owner_sleep`, `uvm_owner_events.h`); sources without
  a notification retry after 1 ms, and idle sleeps are capped at 1 s. It still
  blocks for one tick after 20 ms without sleeping across one, so the idle task
  runs. This does not preempt synchronous application code or execute callbacks
  on hardware workers.
- MCU snapshot/metadata engines are selected only for their users. Unrelated
  arithmetic firmware omits those engines.

Objects still contain contiguous **tagged values**, not unboxed C structs. Raw
buffer pointers do not span callbacks or suspension. Arbitrary call specialization,
whole-loop unchecked access, frame pooling and global cached allocation totals
were not introduced without a stronger safety proof and measurements.

## ES3C28P measurements

Baseline source is commit `0ed90fcac63ee7be993a28fc2ffe943943ed4bd3`.
Measurements use COM46, 240 MHz, LLVM O2, info logging and USB console, with
function profiling disabled. Host results are not used as MCU timings.

The [numeric fixture](../tests/fixtures/native-pipeline-benchmark/README.md)
uses the identical 4,382-byte package for both builds. Values below are medians
of three rounds after one warm-up; checksums match in every round. Timing includes
bounded scheduling pauses and array initialization, and excludes console output.

| Work, 1,024 iterations | Baseline | Updated | Time reduction |
| --- | ---: | ---: | ---: |
| Record field updates | 265,553 us | 241,997 us | 8.9% |
| Packed u32 arithmetic | 116,364 us | 83,309 us | 28.4% |
| Packed f32 arithmetic | 123,406 us | 82,951 us | 32.8% |
| Firmware application image | 831,696 bytes | 830,288 bytes | 1,408 bytes smaller |

Both images have no assets, GUI, networking, filesystem or audio. Post-run free
internal RAM was 294,519 versus 294,547 bytes; minimum free internal RAM was
286,563 versus 286,471 bytes. Free PSRAM was 8,386,192 bytes and minimum free main
stack was 49,144 bytes in both runs. These differences do not establish a RAM
saving. ELF inspection confirmed the unused snapshot and metadata construction
engines and owner-wakeup functions were absent from the updated image.

The [SSR fixture](../tests/fixtures/ssr-snapshot-benchmark/README.md) recompiles
the same application against each SDK, because old bytecode intentionally retains
the old snapshot implementation. It uses a minimal writer, no network or display,
and checks copied-data isolation and identical output counts/checksums.

| Work | Baseline | Updated |
| --- | ---: | ---: |
| 60 small dashboard renders | 3,660,072 us | 962,144 us |
| 15 nested snapshots with a 16,000-byte string | 5,641,443 us | 463,426 us |
| Application image, no assets | 916,048 bytes | 860,880 bytes |

This measured 3.80x and 12.17x faster respectively, with a 55,168-byte smaller
image. Physical free-memory minima were 93,899 versus 94,247 internal bytes;
main stack and free PSRAM matched. These isolated workloads do not imply the same speedup for an
HTTP page, complete UI frame or arbitrary application.

The [offline audio fixture](../tests/fixtures/audio-metadata-benchmark/README.md)
feeds the same synthetic MP3/AAC frames to the native decoder while requesting
paired decoder/output status. This exercises queueing, owner wakeups and managed
continuations as well as status construction; it is not an isolated decoder CPU
benchmark. There is no GUI or network in this fixture.

| Audio measurement | Baseline | Updated |
| --- | ---: | ---: |
| MP3 mean paired status latency | 23,727.6 us | 16,531.9 us |
| AAC mean paired status latency | 24,747.5 us | 16,991.3 us |
| MP3 decoded and played frames | 294,912 | 294,912 |
| AAC decoded and played frames | 262,144 | 262,144 |
| Decoder input-starvation events / errors | 0 / none | 0 / none |
| Application image, embedded test audio | 1,259,280 bytes | 1,246,064 bytes |

Mean paired status latency fell by 30.3% for MP3 and 31.3% for AAC. The same work
finished in comparable wall time; the updated build serviced more status calls.
Minimum free internal RAM was 171,483 versus 172,891 bytes. Minimum free decoder
stack increased from 5,456 to 5,568 bytes; minimum free main stack was effectively
unchanged (48,776 versus 48,768 bytes). Free PSRAM after cleanup matched. These
counters do not measure electrical DMA continuity or acoustic output quality.

The complete Music example also passed device control checks: local PCM playback,
volume, seeking, MP3 radio playback, pause/resume, track changes and reset. Serial
commands exercised the normal widget callbacks; they do not establish physical
touch latency. There were no unexpected runtime faults or watchdog warnings.

| Complete Music size | Baseline | Updated |
| --- | ---: | ---: |
| Application firmware | 4,635,840 bytes | 4,394,432 bytes |
| External assets | 1,905,768 bytes | 1,905,768 bytes |
| Application plus assets | 6,541,608 bytes | 6,300,200 bytes |

This saves 241,408 bytes without reducing the asset set. Both builds have tight
internal RAM during simultaneous GUI, Wi-Fi and audio use. In one matched local
playback probe, free internal RAM was 5,667 versus 4,859 bytes and the historical
minimum was 851 versus 363 bytes. These snapshots are sensitive to network timing
and are not evidence of a RAM improvement. Idle free internal RAM was 109,431
versus 109,075 bytes; minimum free main stack was 36,180 versus 36,108 bytes.
Further headroom measurements are needed before treating Music as a long-running
memory stress test. ELF inspection attributes 88 bytes exactly to the static
owner signal, with no allocation per notification. The new 180-byte native
decoder status buffer is below IDF's 256-byte internal-allocation preference;
the old 768-byte JSON output preferred PSRAM. This and temporary typed values can
affect transient internal usage, but one sample cannot assign the entire
difference. After reset, free internal RAM was 82,863 versus 82,907 bytes, with
no observed persistent leak. Global allocator thresholds, queues and stacks
were not changed to trade execution speed for memory.

The complete Wi-Fi server was built separately against baseline/current SDKs
with identical board, private station settings and public asset bytes. Both
device builds passed HTML/resource reads, idempotent JSON commands, invalid-body
rejection, a 1,107-byte header name within the existing request limit, WebSocket
upgrade and ten acknowledged state changes. This tests the actual ESP32 metadata
adapter rather than only its host equivalent.

| Wi-Fi server measurement | Baseline | Updated |
| --- | ---: | ---: |
| Application firmware | 3,437,728 bytes | 3,211,120 bytes |
| External assets | 12,742 bytes | 12,742 bytes |
| Minimum free internal RAM during probe | 42,343 bytes | 42,643 bytes |
| Minimum free main stack | 42,620 bytes | 41,828 bytes |
| Initial WebSocket acknowledgement median, ten commands | 451.79 ms | 450.82 ms |

This saves 226,608 application bytes. Single-connection internal RAM remained
comparable, with 792 more stack bytes used in the updated build. Concurrent
connection memory was not measured. The first five timed HTTP samples showed
JSON status at 299.17 versus 287.63 ms and HTML at 1,648.46 versus 1,615.37 ms.
CSS initially appeared slower (340.06 versus 453.67 ms), but a matched repeated
probe did not reproduce it: nine fresh-connection CSS samples had medians of
428.92 versus 331.89 ms; nine keepalive samples had medians of 340.10 versus
329.56 ms. Baseline CSS samples ranged from 330 to 2,049 ms, with substantial
variation in both builds. These client-observed totals include Wi-Fi, TCP and
host scheduling, and do not establish a broad HTTP latency improvement or its
cause. Native response framing, TCP_NODELAY configuration and SDK flush behavior
were unchanged. No transport changes were made to chase that noisy comparison.

Local evidence is in ignored `out/native-optimization-v7/`: baseline/final numeric
serial logs and measurements, SSR/audio/HTTP logs, Music control records, firmware
manifests and symbol deltas. Music physical-memory probes are in ignored
`out/music-record-v7-{baseline,current}.log`. The fixtures are tracked so the
comparisons can be reproduced.

## Validation

The final `cargo test --workspace` passed 673 tests, with zero failures and
three intentional ignores that require physical OS audio endpoints. Root
TypeScript checking and workspace builds also passed. Native comparisons require
LLVM (`UVM_REQUIRE_LLVM=1`) and cover O0/O2 execution, exact numeric kinds and
rounding, alias mutation, getters, async resumption, exceptions, strict budgets,
bounds, provider cancellation, quotas and SSR snapshot isolation.

The full `npm.cmd test` run executed 928 JavaScript tests with LLVM required:
925 passed, three failed, none were skipped. The failures were C test-harness
integration issues: the two FT6336G variants lacked the new owner-wakeup stub,
and the WebSocket harness extracted mismatched preprocessor text from the native
source. The complete touch harness rerun passed all seven cases, adding checks
that workers wake the owner after publication/failure and ISRs do not invoke it.
The complete WebSocket harness rerun passed all five cases after making function
extraction explicitly bounded and identical for LF/CRLF source. Behavior checks
were retained. All three original failures are covered by these passing reruns;
the full 928-test run was not repeated after the test-only corrections. Focused
metadata tests also passed after normalizing their test-file formatting. See
`out/native-optimization-v7/full-tests.log`, `workspace-final.log` and
`websocket-harness-final.log` for the saved local results.

The Music GTK smoke test passed native slider dragging, GTK signal dispatch and
reset at the compiled 320 by 240 display size. Device checks above used normal
firmware with function profiling disabled. Music was restored paused/ready on
COM46, and the serial port was released. No commits were created.

## Remaining work

True unboxed records and native struct bindings, broader specialized call
boundaries, larger raw numeric loop regions and finer network dependency pruning
remain separate work. The new inbound HTTP metadata path retains bounded parsed
header records instead of compact JSON text: this avoids repeated parsing but can
retain more small C allocations. Measure server connection RAM before claiming a
memory improvement beyond the single-client check above. Physical touch-to-photon
latency and acoustic output quality require separate measurements; serial controls
and decoder counters do not establish either.
