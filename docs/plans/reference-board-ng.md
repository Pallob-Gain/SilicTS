<!-- SilicTS performance notes. Project license not selected. -->

# ESP32-S3 reference board measurements, 2026-12-21 UTC

The control was a source snapshot of `01d24f299` plus the local audio
and buffer work that was already present. The comparison changes
retained records, JSON construction and generated key checks, ordered
collections, private await handling and integer buffer writes. Each comparison used an
identical application package on both sides. All builds used
`uvm-esp32s3-reference`, 240 MHz, native USB on COM8 and test mode.
The board had no screen or audio hardware. These measurements are
separate from the [ES3C28P results](native-integration-results.md).

## Method

Build [extended](../../examples/benchmark/src/extended.ts), [main](../../examples/benchmark/src/main.ts),
[async](../../examples/benchmark/src/async.ts) and [changing JSON](../../examples/benchmark/src/json-rows.ts)
as separate images. For example, from the repository root run

```sh
node tools/silicts.mjs build examples/benchmark/extended.ts --target uvm-esp32s3-reference -o out/extended.uvm
node tools/silicts.mjs firmware out/extended.uvm -o out/extended-device --console usb --performance-profile speed --test-mode
node tools/verify-firmware.mjs out/extended-device
```

Omit `--performance-profile speed` for the default build. Match profiles
when comparing times. Verify target, package hash and application
checksum before each upload. The captures and temporary build trees
are local in `out/ng87`. The [board analysis](../../tools/board-kit-analysis.mjs)
checks the serial data, uses rounds 2–26 and restores the per-round
empty-loop cost in main. Times are microseconds per operation.
A/B denotes one control and one changed image. A/B/B/A uses the mean
of each side's two medians. Only the latter can establish repeated
regressions. Neither is an ownership approval. Only complete captures count.
The changing JSON A/B uses the last complete control run.

## Retained objects

A separate instrumented control used cycle-counter stamps around
eight-record stores. Across two samples of 256 successful groups,
admission averaged about 401 cycles per group, reservation 1,565,
and publication 1,139. The interval before the next attempt averaged
333 cycles when under 12,000 cycles. That interval includes the field
stores and loop control. It does not isolate initialization. Per-slot
drop bookkeeping averaged 62 cycles excluding the subsequent Rust
reference drops. The timing comparisons below omit these stamps.

The first full run can start from eight aliases of one object. It
checks the entire destination before publication, replaces scalar bodies
directly and preserves all reference counts. A partial page stays live
until its references are released. Default builds now select this path
only when the compiler emits a grouped store. They can switch between
completed class layouts. Only the speed profile caches released scalar blocks.
Both profiles keep the standard ESP-IDF allocator.

An intermediate default image measured 44.859 µs on 32-byte typed
rows, up from 34.953 µs. A second trial enabled the speed profile's
single JSON spare on default builds with generated rows. That trial
improved some larger inputs but took 4.064 instead of 2.910 µs for
eight-key Map iteration and 4.115 instead of 2.998 µs for Set iteration.
It was discarded. No new spare storage was enabled on default builds.
The final short-string scanner fills the six-byte inline field, counts
UTF-16 units and hashes each byte in one pass. It leaves the original
position unchanged on any miss, including escapes and size limits.
The generated decoder also calls the general parser out of line when
validation cannot finish on the ordered path. It restarts from byte
zero and retains the full error and quota checks.

## Results

| Build and operation | Before | After |
| --- | ---: | ---: |
| Default retained store | 9.926 | 2.363 |
| Default local read | 0.098 | 0.098 |
| Default 32-byte raw JSON | 66.375 | 47.367 |
| Default 32-byte typed JSON | 35.008 | 35.391 |
| Default 128-byte raw JSON | 68.532 | 69.876 |
| Default 128-byte typed JSON | 70.172 | 77.446 |
| Default 1 KiB raw JSON | 82.258 | 83.125 |
| Default 1 KiB typed JSON | 82.641 | 90.047 |
| Default 64-key public Map cursor | 1.156 | 1.172 |
| Default nested async iteration | 34.313 | 35.282 |
| Speed retained store | 2.266 | 1.982 |
| Speed local read | 0.090 | 0.090 |
| Speed eight-key Map insertion | 18.875 | 18.563 |
| Speed 64-key public Map cursor | 0.836 | 0.891 |
| Speed 64-key Set insertion | 1.305 | 1.414 |
| Speed 32-byte typed JSON | 14.766 | 14.641 |
| Speed 128-byte typed JSON | 26.305 | 26.297 |
| Speed 1 KiB typed JSON | 39.031 | 39.524 |
| Speed 1 KiB raw JSON | 40.797 | 41.602 |
| Speed nested async iteration | 28.782 | 29.657 |
| Speed PCM level | 59.093 | 47.276 |
| Speed byte scan | 3.563 | 3.352 |
| Speed first await | 70.5 | 70.5 |
| Speed short awaits | 5.313 | 5.188 |
| Speed steady awaits | 1.647 | 1.646 |

The speed extended A/B/B/A geometric mean ratio was 0.9871.
The median round went from 61.400 to 60.063 ms. There were no
repeated steady flags. First-use raw 1 KiB parsing raised a flag.
The dedicated speed async A/B/B/A ratio was 0.9918. Its first
round raised a flag for first await. This comparison measured
the async changes before the JSON and Set revisions. The nested
iterator case in extended still took longer.

The default extended A/B/B/A ratio was 0.9595. The median round
went from 109.927 to 105.748 ms. Typed 128-byte and 1 KiB parsing
were repeatedly slower by 10.4% and 9.0%. First-use warnings also
covered eight- and 64-key Set inserts and both forms of 128-byte and
1 KiB JSON. These default timings need review. The roadmap treats the 16 KiB
cache as report-only and uses the speed profile for acceptance.
That comparison ended with the default control.

Speed main measured 0.9865 by geometric mean, with the median round
moving from 1,860.828 to 1,840.391 ms. The first candidate took 67.255 µs
for the PCM calculation. Its loop still converted matching 16-bit values
through floating point. Preserving integer bits brought it down to
47.276 µs. The matching-width path keeps view bounds and byte order.
An integer offset can skip float conversion when it is nonnegative and
representable. The main A/B includes this last change. The speed extended
and changing JSON comparisons preceded it. All speed results predate
the final inline-string and decoder changes. PCM here measures arithmetic
and memory access only. It cannot establish speaker continuity.

The changing JSON benchmark prebuilds different sensor readings. Alternating
key order went from 67.406 to 49.969 µs, fixed key order from 42.344 to
39.406 µs and typed ordered rows from 39.219 to 38.906 µs in one speed
A/B. The first two measure raw parsing. Neither includes building the
input strings. The rotating case repeatedly misses the last shape, but
the two shapes can still be interned. It does not measure a brand-new
schema on every call.

A rejected trial compared complete field prefixes. It introduced three
out-of-line comparisons for the short typed row. Its 32-byte speed
median went from 14.758 to 15.766 µs. The retained implementation
uses the existing ordered reader and supplies literal bytes only for
successor keys of at most four bytes. The first key is checked before
reservation. Longer keys, spaces and mismatches retain general handling.

| Build | Before (bytes) | After (bytes) | Static internal RAM on both sides (bytes) |
| --- | ---: | ---: | ---: |
| Default extended | 716,640 | 719,600 | 75,979 |
| Speed extended | 775,264 | 776,848 | 76,627 |
| Speed main | 786,640 | 786,368 | 76,447 |
| Speed async | 573,968 | 574,368 | 76,627 |
| Speed changing JSON | 666,912 | 669,968 | 76,447 |

Size is the verified application plus external assets (zero in these
images). The RAM column uses linker regions. Peak heap use, stack
high-water marks and live PSRAM were not measured. Pages can retain
unused space when only some identities survive. Existing page slack,
quota and pressure checks still apply.

## Limits and follow-up

Keep D7 disabled. There is no new lifetime-elision proof or combined
board receipt. The retained-store and local-read absolute targets of
150 and 10 cycles are still open. Separate allocator latency from
initialization before attempting larger runs. Check high-pressure
allocation, public iterator progression and suspended jobs under real
workloads. Repeat the integrated comparison and audio, display and
cancellation checks on the ES3C28P before claiming a release result.


## Follow-up measurements after reviewing coverage

See the [measurement review](ng-measurement-review.md) for the
historical ES3C28P claims. The results here are COM8 development
comparisons. They do not establish the release verdict. Each pair
used the same application package. The captures from the headless
session were reused for the starting control. The extended and
dedicated async runs then repeated the candidate and finished with
the control. A complete comparison has 25 timed rounds per capture
after warmup. Each entry below is time in µs. Lower is better.

| Extended, repeated control and candidate | Default control | Default candidate | Speed control | Speed candidate |
| --- | ---: | ---: | ---: | ---: |
| Typed JSON 32 B | 34.946 | 47.367 | 14.758 | 14.352 |
| Typed JSON 128 B | 69.790 | 50.001 | 26.219 | 15.508 |
| Typed JSON 1 KiB | 81.446 | 59.258 | 39.110 | 25.821 |
| Map iteration, 64 keys | 0.775 | 0.887 | 0.643 | 0.647 |
| Set insertion, 8 keys | 17.563 | 17.438 | 9.313 | 10.000 |
| Nested async iteration | 34.344 | 36.188 | 28.688 | 29.626 |

Extended geometric means were 0.9415 default and 0.9209 speed.
Removing the single largest improvement gives 0.9816 and 0.9334.
Excluding Map and Set altogether gives 0.7801 and 0.8053.
Default repeated slowdowns include 32-byte typed JSON (+35.5%)
and 8/64-key Map iteration. Speed flagged eight-key Set insertion
(+7.4%). Default first-use flags covered Map insertion at 8,
Map iteration at 8 and 64, Set insertion at 64 and typed 32-byte
JSON. Speed had no first-use flags on extended. The default and
speed candidate images used 720,592 and 778,480 bytes, up 3,952 and
3,216. Static RAM matched at 75,979 and 76,627 respectively.

The decoder can hold one immutable, plain 64–1,024 byte string
for the current execution turn. Reuse checks the actual bytes,
both quotes and the current limit. Each result still pays its
logical storage charge. A hit can keep one extra allocation alive
until the end of the turn. It cannot accelerate every changing field.

| Speed, single comparison | Control | Candidate |
| --- | ---: | ---: |
| Changing rows, raw alternating key order | 67.406 | 50.188 |
| Changing rows, raw fixed key order | 42.344 | 40.375 |
| Changing rows, typed fixed key order | 39.219 | 39.969 |
| Byte scan per byte | 3.563 | 0.380 |
| Stepped Int16 per sample | 0.191 | 0.191 |
| PCM per call | 59.093 | 47.276 |

The changing typed row rose 1.9% in this comparison. The larger
repeated-string gain cannot be projected onto new payloads.
Main's geometric mean was 0.9043. The adaptive round took 1,860.828
to 1,870.383 ms with a variable operation count. Byte scan still
took about 21 times the historical 0.018 µs estimate. Its first
actual read pins the checked view. Subsequent loads retain the
unsigned bounds check, and the exit clears the pin before the next
pass. The compiler now also rejects any observable result after
the short-circuit join. The two additional guards were verified on
the host after the main timing run.

The dedicated speed async ratio was 1.0173. First, short and steady
medians were 70.5 to 70.5, 5.282 to 5.501 and 1.647 to 1.665 µs.
The first round of the first-await case raised a flag. The first
capture ended partway through an extra line in round 29. Analysis
used complete lines through round 28 and the same rounds 2–26 as
all other captures. No timed sample was reconstructed.

Main, changing JSON and async used 786,736, 671,072 and 574,432 bytes
(+96, +4,160 and +464). Static RAM was unchanged. No external assets
were used. No stack, peak dynamic RAM, PSRAM or live audio claim is
made. Raw captures are local under `out/ng87` in `control`, `speed`,
`hint`, `hintfast` and `v2fast`. The split decoder trial below is
separate from these measurements.

## Final extended comparison on COM8

The retained reader separates the long-string scanner from the
inline path. It shares a single call site for checked body reuse.
For both profiles the run order was control, candidate, candidate,
control. The starting controls are the final controls of the preceding
comparison. See [all measured cases and capture order](ng-com8-cases.md).
Local candidates are the two most recent extended captures in
`out/ng87/split` and both captures in `out/ng87/splitfast`.

| Measurement | Default | Speed |
| --- | ---: | ---: |
| Overall ratio, 34 operations | 0.8994 | 0.9206 |
| Without largest individual gain | 0.9362 | 0.9323 |
| Without all Map and Set operations | 0.7061 | 0.7965 |
| Full round, ms | 109.643 → 99.554 | 61.357 → 58.270 |
| 32 B typed, µs | 34.774 → 43.805 | 14.750 → 14.344 |
| 128 B typed, µs | 69.758 → 45.797 | 26.149 → 15.867 |
| 1 KiB typed, µs | 81.688 → 55.531 | 38.477 → 26.211 |
| 1 KiB raw, µs | 82.594 → 57.954 | 40.821 → 29.750 |
| 64-key public Map cursor, µs | 1.156 → 1.196 | 0.844 → 0.891 |
| Nested async iteration, µs | 34.407 → 35.313 | 28.750 → 29.782 |
| Image including assets, bytes | 716,640 → 720,480 | 775,264 → 778,448 |
| Static internal RAM, unchanged bytes | 75,979 | 76,627 |

**Remaining slowdowns.** Default 32-byte typed parsing repeated at
+26.0%. The public Map cursor at 64 keys also showed separation below
the default absolute threshold. Speed had no steady flags. First-use
warnings on speed covered the eight-key public cursor and async
iteration. Default first-use warnings covered eight-key Map insertion,
Set insertion, Map iteration, the public cursor and 32-byte typed JSON.

Of the five NG9 targets, speed now meets the two 1 KiB targets on
the repeated input. Default meets none. Further work should isolate
small-row allocation and code placement using varied schemas. The
changing-payload comparison above preceded this split. No ES3C28P
release verdict follows from these runs. The final image on COM8 is
the default headless extended control.
