<!-- SilicTS planning document. Project license not selected. -->

# NG2 decision on 2026-12-15

**Use the target platform's default heap.** On ESP32 use ESP-IDF's system
heap. On desktop keep the system allocator. This replaces the custom allocator
part of D2. The accepted NG1 code on local `dev` already uses the standard
Rust allocation path on ESP-IDF. Keep Rust's alignment guarantees and the
existing internal RAM, DMA and PSRAM placement policies. Do not introduce a
SilicTS global allocator, size-class pool, slab reservation, allocation
failure hook or allocator-selection flag. The 16 KiB pool allowance and
planned inline pool allocation are retired. This decision concerns heap
allocation. Reusing existing application buffers and avoiding an allocation
through compile-time analysis remain valid optimizations.

Use `dev` as the base for N1 and NG3 to NG5. Do not merge `ng2-allocator`
or `wave1-integration`. Their pool-specific tests and hardening are retained
as history only. The [wave 2 order](numeric/waves.md#83-merge-order-for-wave-2)
still requires the other base checks. T1 and the dependent link cache remain
deferred.

## What the board showed

The four-mode comparison was already in progress when the decision changed.
The test source is archived at `29e8632d6` on local `wave1-integration`.
All four AOT images used the same package, the ES3C28P speed profile, USB
and test mode. Each passed verification and completed 27 rounds without a
reported fault. The original flash on COM46 was restored and verified.
The earlier runner rejected test mode before upload. Its production check
was kept separate from the isolated test harness, which required the exact
mode, package hash and allocator settings before backing up the board.

Each cell reports a median in microseconds per operation over rounds 2
through 26 unless noted. Growth means reserving extra storage for Map and
Set entries. The ratio is the geometric mean of 34 candidate/control case
ratios excluding round time. Lower is faster.

| Case | System | Pool | System + growth | Pool + growth |
|---|---:|---:|---:|---:|
| map-set-8 | 28.125 | 37.250 | 23.875 | 26.375 |
| set-add-8 | 20.375 | 24.500 | 17.375 | 19.375 |
| map-set-64 | 12.000 | 14.859 | 10.000 | 10.672 |
| set-add-64 | 8.219 | 9.859 | 6.250 | 7.094 |
| map-set-256 | 11.680 | 10.957 | 8.152 | 8.215 |
| set-add-256 | 8.242 | 6.945 | 4.762 | 5.234 |
| map-keys-next-8 | 8.250 | 8.250 | 8.500 | 9.250 |
| class-escaping-store | 8.164 | 8.074 | 8.188 | 8.129 |
| json-parse-128B | 33.766 | 33.359 | 33.672 | 32.172 |
| json-parse-1024B | 51.625 | 51.578 | 51.531 | 51.125 |
| Extended ratio | 1.0000 | 1.0074 | 0.9438 | 0.9587 |
| Round time (ms) | 96.900 | 98.430 | 94.910 | 97.745 |
| Application binary (bytes) | 703,472 | 718,592 | 706,368 | 720,672 |

The system heap with growth had the lowest geometric mean and round time.
The pool helped a few individual cases. This single-order experiment
isolates the two choices within one test build. It does not establish
production performance, peak RAM, or a release gain over unmodified NG1.

## Independent Map and Set work

Schedule this check in wave 6 after NG10 implementation, immediately before
the single combined test run. Keep the normal NG7 correctness checks for
typed collections in wave 4. The growth experiment is independent.

Start from the system-heap code on `dev`. Port only the collection changes
that measure well, with no dependency on the experimental allocator crate.
Keep the original storage charges and insertion semantics. Use a bounded
growth step (double up to 32 KiB, then 1.5x), check headroom including
temporary old and new buffers and retry the original reservation and exact
minimum on failure. No speculative resize may make a previously affordable
write fail. Verify failure positions, quotas, order and iterator behavior.

Compare the release candidate to unmodified NG1 in both orders. Also use
a matched control from the final tree with only the growth change omitted.
This pair isolates growth from later compiler and collection changes.
Use identical workloads and settings within each pair. Keep the control
for the combined tests if the candidate misses its acceptance criteria. Check small
and large inserts, iteration, class allocation, JSON and application timing
as well as peak internal RAM, PSRAM placement, 2 MiB limits, fragmentation
and long-running stability. Do not apply results from the archived pool
runs to a new image.

## Result of the final comparison (2026-12-23)

Accepted. Two sessions on the ES3C28P compared the final tree with a control
that omits only the growth change, in both orders. The extended suite takes
0.894 of the time, text tables of 1,024 and 4,096 keys 0.14 and 0.04. Peak
internal RAM is lower or within 1 KB. Large tables hold up to 18% more PSRAM.
See [the measurements](../changes.md#map-and-set-growth-on-its-own-2026-12-23).
