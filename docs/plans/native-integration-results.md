<!-- SilicTS planning document. Project license not selected. -->

# Native integration on the ES3C28P

## What the comparison proves

We ran the same three benchmark suites on a 240 MHz ES3C28P. A is the pinned
integer-loop control `1dec344fc`. B is `2e8166089` on `dev_pending` with
the standard ESP-IDF allocator and D7 disabled in normal builds. The comparison
covers the cumulative changes since A. It cannot isolate the contribution of
these eight integration commits relative to `43b9ef9c2`.

The comparison did **not** qualify the candidate for release. Main and
extended operations took less time overall. Async took 1.17% longer,
and only 4 of the 38 timing requirements passed. Both control checks
passed. All 32 captures completed and the final snapshot confirmed
Display at 100% brightness. There was no hardware touch test in this run.

| Suite | Operation time ratio | Control round (ms) | Candidate round (ms) | Matched timing targets |
| --- | ---: | ---: | ---: | ---: |
| main | 0.37044 | 1830.061 | 1782.207 | 4 / 9 |
| extended | 0.51909 | 96.895 | 79.034 | 0 / 23 |
| async | 1.01168 | n/a | n/a | 0 / 6 |

The operation time ratio is the geometric mean of the candidate/control
ratios of inclusive medians. A ratio below 1 means less time. The whole-round
column measures elapsed time in the harness, so a speedup on a short
operation does not imply the same improvement in elapsed time. The async
suite has no whole-round output. We used both A and B twice in A–B–B–A
order and measured rounds 2 through 26. The historical drift ratio was
1.000014 and the control repeat ratio was 1.000318.

The steady-state regression flag was eight-entry Set insertion, which
rose from 16.3125 to 19.625 µs. The first measured round also flagged
eight-entry Map insertion, Set insertion and Map keys, the extended
async iterator, and first and short awaits. These inputs need separate
setup, allocation and scheduler measurements.

## What changed after the first run

At `98b0f63b4` the ratios were 0.37044 for main, 0.51699 for extended and
1.01882 for async. First projection of an eight-key Map iterator took
9.75 µs against 7.25 µs. These samples prompted a revision to first-slot
initialization, list loop bounds, scalar await admission and long-string
hashing. The revision also removed the fixed board-policy reader, corrected
machine Math writes and added a zero-defined LLVM `ctlz` path.

In B, the eight-entry Map iterator fell to 7.625 µs. It is still slower
than A. Sustained await fell from 2.213 to 2.157 µs against A, but
the first and short streams both regressed. In the separate varying
async control, all 13,286 repeated ready cases still used the general
path. The handoff selection phase accounted for 3.73% of active handoff
cycles. The separate placement trial returned an IRAM/flash time ratio
of 0.8346. Its result is specific to this image and does not establish
application memory reserves. Flash placement stays the default.

## How much native work remains

The reference data comes from [the published comparison](native-gap-analysis.md#22-silicts-against-c-and-c-per-case-measured).
These are historical rounded figures. We did not rerun the original
`4908aadab`, C or C++ images. Where C optimized an operation away, the
denominator remains the published C timing, including the empty-loop
floor. The three additional buffer cases have no matching reference.

| Suite | Matched | B/4908aadab | B/C | B/C++ int | B/C++ double |
|---|---:|---:|---:|---:|---:|
| main | 22/22 | 0.141x | 2.496x | 0.133x | 0.091x |
| extended | 34/34 | 0.473x | 8.290x | 0.853x | 0.707x |
| async | 3/3 | 0.911x | 34.077x | 1.225x | 1.195x |
| all | 59/59 | 0.311x | 5.693x | 0.434x | 0.338x |

Using the [static workload weights](native-gap-analysis.md#31-projected-outcome-under-real-application-weighting-est),
the estimate is 3.738× C against a target of 2.5×. The unweighted
result is 5.693× C against a target of 3×. Of the 59 cases with a C
reference, 21 were within twice its time. We took the geometric mean
within each group and then weighted the group means. The weights below
are estimates of workload mix. They are independent of measured wall time.

| Group | Cases | Weight | B / C |
|---|---:|---:|---:|
| Numeric loops, arrays, buffers and clock | 9 | 22% | 4.444 |
| Direct, closure and method calls | 3 | 12% | 0.913 |
| Records and objects | 6 | 22% | 1.171 |
| Strings | 3 | 16% | 5.015 |
| Async and generators | 5 | 18% | 26.675 |
| JSON | 8 | 7% | 1.841 |
| Map and Set | 25 | 3% | 12.124 |

Sixteen matched cases exceeded the historical C++ timings for both counter
types. They include array mapping, table setup and traversal, escaping
class stores, the extended async iterator and the first async entry.
Their ratios appear below. The average does not establish parity in
each operation. The two small Map-key cases include observable iterators.

## Timing targets

A repeated operation can be a requirement of multiple stages. The table
counts each requirement once per stage. Throughput alone cannot establish
memory safety, elimination of a runtime dependency or application parity.

| Stage | Met | Missed targets in cycles per operation (measured / limit) |
| --- | ---: | ---: |
| NG3 | 2 / 4 | map-for-of-256 (110.2 / 25), generator-for-of (30 / 16) |
| NG4 | 0 / 4 | async-for-await (7845.1 / 500), async-first-us (21240 / 1900), async-short-us (1125.1 / 210), async-steady-us (517.7 / 130) |
| NG5 | 1 / 2 | string-concat (382.3 / 120) |
| NG6 | 0 / 2 | class-local-read (22.6 / 10), class-escaping-store (1008.2 / 150) |
| NG7 | 1 / 15 | array-index-read (23.3 / 9), array-index-write (18.5 / 8.4), array-for-of (34.8 / 12), array-map-inclusive (298.1 / 94), map-set-8 (6750 / 1620), set-add-8 (4710 / 1340), map-set-256 (1762.1 / 450), set-add-256 (930 / 350), map-get-256 (86.9 / 50.25), map-has-256 (59.4 / 40.75), set-has-256 (59.2 / 43.25), map-for-of-256 (110.2 / 25), set-for-of-256 (73.7 / 15), map-keys-next-256 (432.7 / 100) |
| NG8 | 0 / 5 | generator-for-of (30 / 16), async-for-await (7845.1 / 500), async-first-us (21240 / 1900), async-short-us (1125.1 / 210), async-steady-us (517.7 / 130) |
| NG9 | 0 / 5 | json-parse-32B (4719.4 / 2800), json-typed-32B (3924.4 / 1300), json-typed-128B (6508.1 / 2800), json-parse-1024B (11028.8 / 8000), json-typed-1024B (10140 / 7500) |
| NG10 | 0 / 1 | class-escaping-store (1008.2 / 150) |

## RAM and flash

The workload numbers are bytes. They describe the captured sample windows.
The PSRAM values are sampled minima and could miss shorter peaks. The stack
column is free stack space. A smaller free amount means less reserve.

| Workload | Samples A / B | Min free internal A / B | Min free stack A / B | Min sampled free PSRAM A / B | Final free internal A / B |
| --- | ---: | ---: | ---: | ---: | ---: |
| timers | 15 / 15 | 285607 / 286163 | 54832 / 52936 | 8386192 / 8386192 | 286307 / 286947 |
| widgets | 40 / 40 | 81283 / 108187 | 54160 / 53528 | 8089740 / 8089740 | 98907 / 109423 |
| smart-hub | 40 / 40 | 48871 / 48871 | 51920 / 51480 | 7815240 / 7859612 | 64747 / 64747 |

The A and B columns below include the application binary and any external
assets. Both builds use the same asset sizes. Static internal RAM excludes
stacks and dynamically allocated memory.

| Workload | A bytes | B bytes | Asset bytes each | A static RAM | B static RAM |
|---|---:|---:|---:|---:|---:|
| Main | 707632 | 733888 | 0 | 76271 | 76271 |
| Extended | 665328 | 699664 | 0 | 76451 | 76451 |
| Async | 495600 | 513232 | 0 | 76451 | 76451 |
| Widgets | 1906876 | 1935660 | 949180 | 92547 | 92667 |
| Smart Hub | 2216276 | 2282228 | 1274644 | 92467 | 92587 |
| Timers | 533872 | 572304 | 0 | 76539 | 76627 |

Relative to the provisional candidate `98b0f63b4`, final application
images are 7,888 bytes smaller for Main, 7,200 for Extended and 7,232 for
Async. All six application images are still larger than A.

## What the linker retained

All six candidate builds kept the cycle collector. Counts below come from
`application.helpers.json`. Each count is a static location. It does not
indicate how often the operation runs. Unresolved transfers are separate
from calls that the analyzer could classify.

| Suite | IR sites | Classified linked sites | Transfers without a resolved target | Generated bytes | Helper bytes | Direct runtime bytes |
|---|---:|---:|---:|---:|---:|---:|
| Main | 1515 | 601 | 1002 | 51540 | 38014 | 220750 |
| Extended | 554 | 271 | 336 | 26074 | 35137 | 225940 |
| Async | 156 | 84 | 90 | 5607 | 17576 | 111058 |

The broader comparison below uses the same `xtensa-esp-elf-nm -C -S
--defined-only` procedure on both sides. Count the union of addresses of
text and weak definitions containing `uvm_runtime` or named with a native
helper prefix. Exclude generated AOT functions, scalar adapters and kernels.
This includes symbols with a nested runtime name that the direct runtime
column above excludes. Neither measure attributes anonymous or inlined code
to a Rust crate.

| Suite | Runtime and helper bytes A | Runtime and helper bytes B | Change |
|---|---:|---:|---:|
| Main | 264466 | 282662 | +18196 |
| Extended | 258645 | 288508 | +29863 |
| Async | 145738 | 143799 | −1939 |

The extended image missed the estimated 100 KB reduction. Release,
movement and invocation paths remain visible in the linked program.
Static counts cannot establish the 2% reference-count profile target.

## Host verification

One integrated `npm.cmd test` started from `8321db0ae`. Source corrections
were in progress during the long Node phase. Type checking passed and
workspace Rust tests reported 1,511 passed with four ignored. The Node
phase reported 2,492 passed, 21 failed and one skipped out of 2,514.
With the candidate frozen and a separate Cargo target directory, all 21
failed cases passed together in one serial replay. The skipped state and
click test also passed with `SILICTS_MACHINE_RUNTIME` pointing at the
release host executable. A fresh full run on the final revision has not
been performed.

- Two Math cases exposed incorrect slot representation. One example was
  `Math.clz32(9)` yielding 52 in place of 28. The corrected assignment
  preserves the verifier's declared representation even with aliased slots.
- Fifteen iterator cases used malformed absolute Cargo paths. The launchers
  now resolve those paths. Cursor and signature assertions now verify what
  survives scalar replacement and still check observable effects.
- A debug buffered reset exceeded its startup timeout. The normal FIFO test
  has a longer startup allowance. Urgent cancellation deadlines are unchanged.
- The PackedArray case failed to link two hardware symbols. Both exist in
  the runtime archive and the failure did not recur. Concurrent replacement
  of a build artifact is possible. Its cause is unconfirmed.

The ownership verifier, shadow counts and ASan checked five reads
across eleven starts per executable. The device probe on this revision
had three checksums per round. It did not require a grouped read after
scalar setup. Since the performance checks failed, the kit declined to
issue the promotion receipt. D7 remains disabled. The subsequent
verification change requires the grouped read on both sides, invalidates
the previous probe and adds separate ASan tests for dense page aliases.

## Evidence and remaining work

- **NG6 and NG10** still need broader mixed-layout and escaping-owner
  specialization, per-type cycle filtering in mixed programs and measured
  release cost. The host proof is package-wide. Real mutable roots,
  prototype backreferences and self-capturing callback cells retain tracing.
- **NG7** still needs lower table setup cost, reference and mixed list
  coverage, and wider cursor specialization with mutation and closure effects.
- **NG8 and NG4** still have managed suspended frames, task and reaction
  queues, and materialized promises outside the verified immediate cases.
  The varying producer can suspend and the extended caller has live roots.
- **NG5 and NG9** still have bounded scalar projection and serialization
  coverage, managed open shapes and allocations for non-inline strings.
  General decoding is required whenever the proof does not cover the input.
- **NG3 and NG10** still need removal or justification of classified
  helper calls, additional immutable startup tables and broader host trap
  mapping. Do not retire proof code without parity.
- The timed examples were Timers, Widgets and Smart Hub. The kit allows
  only those workload paths. Muted offline Music, offline Wi-Fi Server,
  independent changing-input C/C++ ports, reference-count shares and
  a same-day original baseline remain open. No network, microphone or
  credential-dependent workload ran in this hardware session.

The [change log](changes.md#integration-on-dev_pending) describes each
implementation. The [roadmap](roadmap.md#integration-order-on-dev_pending)
keeps the remaining work. Reproduce the results from the corresponding
checkout and original local evidence. The two sessions used different
sealed images and must stay separate.

| Revision | Configuration | Local session |
|---|---|---|
| `98b0f63b4` | `out/n1/wave41-98b0f63b4.json` | `out/waves/native-integration-41/compare` |
| `2e8166089` | `out/n1/wave41.json` | `out/waves/native-integration-42/final` |

## Inclusive per-operation medians

| Case | Control (µs) | Candidate (µs) | Cycles | B / C | B / C++ int | B / C++ double |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| empty-loop | 0.074 | 0.044 | 10.56 | 0.806 | 0.119 | 0.071 |
| direct-call | 0.071 | 0.049 | 11.76 | 0.972 | 0.079 | 0.056 |
| closure-call | 0.079 | 0.044 | 10.56 | 0.806 | 0.119 | 0.072 |
| method-call | 0.071 | 0.049 | 11.76 | 0.972 | 0.079 | 0.056 |
| class-field-read | 0.672 | 0.044 | 10.56 | 0.873 | 0.178 | 0.071 |
| class-field-write | 0.27 | 0.071 | 17.04 | 1.408 | 0.187 | 0.116 |
| object-field-read | 0.065 | 0.036 | 8.64 | 0.714 | 0.148 | 0.058 |
| array-index-read | 0.31 | 0.097 | 23.28 | 7.76 | 0.402 | 0.154 |
| array-index-write | 0.114 | 0.077 | 18.48 | 8.8 | 0.2 | 0.119 |
| array-push-pop | 1.111 | 0.125 | 30 | 1.657 | 0.283 | 0.181 |
| array-for-of | 0.398 | 0.145 | 34.8 | 11.6 | 0.601 | 0.587 |
| string-equals | 1.308 | 0.164 | 39.36 | 2.175 | 0.252 | 0.186 |
| string-switch-6 | 0.125 | 0.192 | 46.08 | 1.836 | 0.16 | 0.137 |
| string-concat | 2.155 | 1.593 | 382.32 | 31.597 | 0.796 | 0.708 |
| map-get | 0.642 | 0.049 | 11.76 | 0.73 | 0.053 | 0.038 |
| buffer-index-read | 0.222 | 0.102 | 24.48 | 8.16 | 0.269 | 0.135 |
| buffer-readInt16LE | 0.094 | 0.114 | 27.36 | 1.812 | 0.201 | 0.12 |
| class-allocation | 0.076 | 0.042 | 10.08 | 0.833 | 0.006 | 0.006 |
| json-parse | 1.001 | 0.811 | 194.64 | 14.858 | 0.012 | 0.012 |
| json-typed | 0.083 | 0.058 | 13.92 | 1.063 | 0.001 | 0.001 |
| array-map-inclusive | 1.779 | 1.242 | 298.08 | 31.711 | 1.675 | 1.675 |
| clock-read | 2.34 | 1.216 | 291.84 | 1.364 | 0.856 | 0.726 |
| byte-scan | 5.8215 | 3.599 | 863.76 | n/a | n/a | n/a |
| stepped-int16-sum | 8.1975 | 0.14 | 33.6 | n/a | n/a | n/a |
| pcm-level | 716.3625 | 125.17 | 30040.8 | n/a | n/a | n/a |
| map-set-8 | 26.3125 | 28.125 | 6750 | 16.708 | 4.678 | 3.82 |
| set-add-8 | 16.3125 | 19.625 | 4710 | 17.575 | 3.119 | 2.775 |
| map-get-8 | 1.369 | 0.71 | 170.4 | 8.272 | 0.55 | 0.417 |
| map-has-8 | 1.107 | 0.392 | 94.08 | 5.6 | 0.319 | 0.244 |
| set-has-8 | 1.125 | 0.39 | 93.6 | 5.349 | 0.348 | 0.25 |
| map-for-of-8 | 5.075 | 2.661 | 638.64 | 85.152 | 5.553 | 5.069 |
| set-for-of-8 | 4.6525 | 2.441 | 585.84 | 142.888 | 10.136 | 8.31 |
| map-keys-next-8 | 7.25 | 7.625 | 1830 | 142.969 | 28.416 | 11.509 |
| map-set-64 | 11.883 | 9.3205 | 2236.92 | 8.285 | 1.374 | 1.322 |
| set-add-64 | 7.8285 | 5.5705 | 1336.92 | 6.586 | 0.829 | 0.776 |
| map-get-64 | 1.07 | 0.4 | 96 | 4.776 | 0.332 | 0.255 |
| map-has-64 | 0.9725 | 0.2645 | 63.48 | 3.734 | 0.231 | 0.178 |
| set-has-64 | 0.9955 | 0.262 | 62.88 | 3.493 | 0.253 | 0.181 |
| map-for-of-64 | 2.993 | 0.665 | 159.6 | 25.742 | 1.341 | 1.33 |
| set-for-of-64 | 2.617 | 0.514 | 123.36 | 39.794 | 2.123 | 2.032 |
| map-keys-next-64 | 3.117 | 2.367 | 568.08 | 46.949 | 8.932 | 3.642 |
| map-set-256 | 11.572 | 7.342 | 1762.08 | 11.826 | 1.21 | 1.171 |
| set-add-256 | 8.066 | 3.875 | 930 | 8.017 | 0.657 | 0.615 |
| map-get-256 | 1.035 | 0.362 | 86.88 | 4.322 | 0.248 | 0.201 |
| map-has-256 | 0.959 | 0.2475 | 59.4 | 3.644 | 0.172 | 0.139 |
| set-has-256 | 0.979 | 0.2465 | 59.16 | 3.42 | 0.183 | 0.141 |
| map-for-of-256 | 2.741 | 0.459 | 110.16 | 18.059 | 0.918 | 0.918 |
| set-for-of-256 | 2.405 | 0.307 | 73.68 | 24.56 | 1.268 | 1.236 |
| map-keys-next-256 | 2.699 | 1.803 | 432.72 | 36.06 | 6.847 | 2.774 |
| class-local-read | 0.105 | 0.094 | 22.56 | 2.82 | 0.117 | 0.136 |
| class-escaping-store | 8.033 | 4.201 | 1008.24 | 1.249 | 1.071 | 1.004 |
| json-parse-32B | 21.6875 | 19.664 | 4719.36 | 1.686 | 0.309 | 0.309 |
| json-typed-32B | 18.461 | 16.3515 | 3924.36 | 1.52 | 0.254 | 0.254 |
| json-parse-128B | 32.9375 | 30.1405 | 7233.72 | 1.909 | 0.42 | 0.42 |
| json-typed-128B | 30.242 | 27.117 | 6508.08 | 1.94 | 0.338 | 0.338 |
| json-parse-1024B | 49.797 | 45.9535 | 11028.84 | 0.869 | 0.285 | 0.285 |
| json-typed-1024B | 46.211 | 42.25 | 10140 | 1.013 | 0.237 | 0.237 |
| generator-for-of | 0.188 | 0.125 | 30 | 3.75 | 0.318 | 0.201 |
| async-for-await | 31.5315 | 32.688 | 7845.12 | 91.011 | 3.752 | 3.734 |
| async-first-us | 88 | 88.5 | 21240 | 307.826 | 11.346 | 11.191 |
| async-short-us | 4.438 | 4.688 | 1125.12 | 16.166 | 0.561 | 0.545 |
| async-steady-us | 2.213 | 2.157 | 517.68 | 7.952 | 0.289 | 0.28 |
