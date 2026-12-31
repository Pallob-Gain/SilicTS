<!-- SilicTS planning document. Project license not selected. -->

# Native integration on the ES3C28P

## Private insertions and JSON fields

### Session 78

On 2026-12-21 UTC the ES3C28P on COM46 ran 17 verified images from
`db25b0eb6` (control) and `5ce9266bd` (candidate) at 240 MHz. Each
production comparison ran control, candidate, candidate, control.
Medians use rounds 2–26. Both drift checks passed. The board restored
Display. The combined performance check failed. The isolated ownership
program produced all four expected results, but the failed comparison
prevented a production receipt. Reference counting stays on.

| Suite | Candidate / control geometric mean | Round time in ms | Application bytes |
| --- | ---: | ---: | ---: |
| Main | 0.99972 | 1,808.18 → 1,924.72 | 735,936 → 737,056 |
| Extended | 0.94218 | 62.97 → 61.01 | 725,248 → 730,304 |
| Async | 1.02300 | Unreported | 528,096 → 532,576 |

Main uses adaptive iteration counts, so the 6.4% increase in round time
includes changes in the amount of work. The inclusive Array.map case
took 1.262 → 1.342 µs and PCM level took 61.825 → 57.7385 µs. The other
main medians held. This suite includes three integer loops outside the
historical comparison.

Across the [59 shared cases](native-gap-analysis.md#22-silicts-against-c-and-c-per-case-measured)
the candidate took 0.9684 times the control and 0.2256 times the
historical SilicTS baseline by geometric mean. Against historical
optimized C it took 4.1289 times as long. Against C++ with integer
and double counters it took 0.3146 and 0.2449 times as long, respectively.
It was slower in 48, 13 and 12 cases respectively. The main JSON
benchmarks use hoisted constants. Use the extended cases for parse costs.

**Six of 17 selected limits passed.** All four NG3 and two fixed-string
limits passed. Class reads and retained stores took 19.68 and 533.4 cycles
against limits of 10 and 150. All five JSON and four async limits missed.
The 256-key Map and Set improvements were 53.4% and 63.2%. The report
flagged eight-key Map insertion and both 32-byte JSON cases. First-use
flags also included the 64-key cursor, the longer JSON inputs, nested
iteration and the first timer wait. The short stream slowed from
4.7815 to 5.1565 µs per item.

The linked audit counted 562 → 562 guarded or managed sites in main,
268 → 271 in extended and 93 → 93 in async. These are static locations,
not execution counts. The linked files still contain unresolved transfers.
The host report in `f6bffeb6c` attributes the private run to NG7.
The original session files predate that correction.

### Workload checks

Timers, Widgets and Smart Hub each produced 16 memory samples per image.
Widgets visited tabs 1, 2 and 0. Smart Hub visited pages 1, 0, 2 and 0.
Internal, sampled PSRAM and main stack minima matched across each pair.
The benchmark images above and all three workloads had unchanged static
internal RAM and unchanged asset sizes.

| Workload | Minimum free internal, PSRAM and stack in bytes | Application bytes | External assets |
| --- | --- | ---: | ---: |
| Timers | 286,119 / 8,386,192 / 50,040 | 598,848 → 601,728 | 0 |
| Widgets | 80,515 / 8,089,740 / 49,688 | 1,006,448 → 1,001,136 | 949,180 |
| Smart Hub | 48,871 / 7,840,252 / 49,688 | 1,020,400 → 1,022,800 | 1,274,644 |

### Historical application comparisons

The two offline fixtures compare `4908aadab` with `5ce9266bd`. They
measure the cumulative change across multiple commits.

- Music completed seven commands and drained the muted WAV on both
  builds. Median application time fell from 59.294 to 44.159 ms.
  The peer callback took 42.993 → 43.126 ms. The first application
  took 119.818 → 114.485 ms. A separate run recorded minimum free
  internal RAM of 48,359 bytes on both, sampled free PSRAM of
  7,952,192 → 7,962,228 bytes and minimum free stack of 35,480 →
  33,920 bytes. Application size grew 1,698,912 → 1,781,648 bytes.
  Assets stayed at 1,810,920 bytes. This does not measure physical
  touch latency, streaming, audible gaps or underruns.
- The offline dashboard produced 12 matching checksums per image in
  both orders. After two warmups, median render time rose from
  83.0475 to 84.5495 ms and from 83.001 to 84.551 ms, about 1.8%
  slower. Application size fell 798,448 → 704,768 bytes. Including
  assets, size fell 823,856 → 730,176 bytes. Static internal RAM
  stayed at 76,891 bytes. Network transport was outside this check.

Local captures are under `out/waves/ng10-paired-78/verify`,
`out/ng10-music78` and `out/ng10-ssr78`.

### Focused recheck in session 79

The ES3C28P comparison used the same control revision and `c6e9928c7`
for extended and async only. The revised compiler skips bulk insertion
below 32 rows, the short JSON path avoids borrowing the previous row and
the ESP-IDF code places the extra predecessor test after the ordinary
await path. Disassembly confirms that the ordinary path passes its mode
check without fetching the paired mode constants. The three changes ran
together. The timing changes cannot be attributed to one edit alone.

| Case | Control µs | Candidate µs |
| --- | ---: | ---: |
| Map insertion, 8 / 64 / 256 keys | 18 / 3.141 / 1.6465 | 17.6875 / 2.6015 / 0.752 |
| Set insertion, 8 / 64 / 256 keys | 8.8125 / 2.047 / 1.508 | 7.875 / 1.3985 / 0.563 |
| Public Map cursor, 8 / 64 / 256 keys | 6.5 / 0.8205 / 0.277 | 6.75 / 0.969 / 0.316 |
| 32-byte JSON, raw / typed | 17.0395 / 14.633 | 17.133 / 14.7035 |
| 128-byte JSON, raw / typed | 28.094 / 25.7895 | 28.742 / 26.297 |
| 1,024-byte JSON, raw / typed | 41.758 / 39.125 | 42.8985 / 39.4535 |
| Timer, short, sustained and nested waits | 70 / 4.7815 / 1.590 / 26.2815 | 68 / 4.813 / 1.618 / 26.625 |

The extended ratio was 0.91895 and the round took 62.899 → 59.503 ms.
Async was nearly even at 0.99835. Each image used 76,451 static internal
bytes and zero external assets. Application bytes in extended rose from
725,248 to 730,704 and in async from 528,096 to 532,576. Both drift checks
passed. The remaining steady flag was the 64-key public cursor. First-use
flags included the small and medium cursors, the first timer await and
all JSON cases except 32-byte raw input. Two of the 13 absolute limits
passed. Display was restored. Captures are under `out/waves/ng7-paired-79/verify`.

### Focused recheck in session 80

With the same control and `843506126`, extended time per operation
was 0.92707 times the control by geometric mean. The round took
62.991 → 60.142 ms. Map insertion at 64 and 256 keys improved 20.1%
and 55.0%. Set insertion improved 21.4% and 61.1%. The eight-key Map
difference was +0.0625 µs. Lookup improved at all three sizes.

The 64-key cursor took 0.813 → 0.891 µs per key. The linked first
window avoids the generic drop but all three cursors still cost more.
The two steady flags were raw and typed 1 KiB JSON at 42.094 → 43.109
and 39.133 → 39.805 µs. First-use flags covered all JSON tests except
32-byte raw input. Two of ten limits passed. Application bytes rose
from 725,248 to 730,816. Static internal RAM stayed at 76,451 bytes
with no external assets. Drift checks passed and Display was restored.
Captures are under `out/waves/ng7-paired-80/verify`.

### Focused recheck in session 81

The extended test deliberately keeps the last parsed result. However,
the compiled loop can release the old row as soon as the loop condition
succeeds. In session 80 the generated `parseDevice` releases slot 21
at PC 42 before raw parsing at 43, and slot 97 at 147 before typed
parsing at 149. A previous mutable row cannot be assumed live. Keeping
its contents for the next request would change ownership and memory
behavior. Session 81 keeps the releases and reduces the number of
operations per four-byte scan for all inputs.

Disassembling the linked `json_text::plain_run` on Xtensa shows eight
fewer instructions in the 16-byte ASCII loop. The full routine shrank
from 454 to 424 bytes. The extended application used 730,768 bytes,
48 fewer than session 80 and 5,520 more than the original control.
Both images used 76,451 bytes of static internal RAM and no assets.

The session compared `db25b0eb6` and `5d2f11549` at 240 MHz in the
same order as session 78. Both drift checks passed. Time per operation
fell 7.0% by geometric mean, with a candidate/control ratio of 0.930065.
The round took 62.990 → 59.415 ms. No steady medians raised a regression
flag. First use still flagged typed 32-byte and raw 128-byte JSON.
A flag-free median can still be slower, as for eight-key Map insertion.

| Case | Control µs | Candidate µs |
| --- | ---: | ---: |
| Raw JSON, 32 / 128 / 1,024 bytes | 17.039 / 28.1715 / 42.180 | 17.0935 / 28.500 / 40.5625 |
| Typed JSON, 32 / 128 / 1,024 bytes | 14.656 / 26.000 / 39.0545 | 14.719 / 26.047 / 38.844 |
| Map insertion, 8 / 64 / 256 keys | 18 / 3.133 / 1.6465 | 18.3125 / 2.633 / 0.797 |
| Set insertion, 8 / 64 / 256 keys | 8.8125 / 2.039 / 1.504 | 8 / 1.5625 / 0.631 |
| Map lookup, 8 / 64 / 256 keys | 0.374 / 0.356 / 0.354 | 0.357 / 0.344 / 0.338 |
| Public Map cursor, 8 / 64 / 256 keys | 6.5 / 0.8205 / 0.277 | 6.25 / 0.891 / 0.289 |

The performance check failed. Map for-of and generator for-of passed,
but class reads, retained stores, five JSON limits and nested async
iteration still missed. Display was restored. The last measurements
cover extended only. Combining them with older main or async results
would not establish acceptance for a single binary revision.
Captures are under `out/waves/ng9-paired-81/verify`.

<details>
<summary>Cycles and historical reference ratios for each shared case</summary>

All cycle columns use inclusive medians. The final three columns divide
session 78 candidate cycles by each historical reference separately.
A dash means the focused session did not include that case.
Each session has its own matching control.

| Suite and case | 78 control | 78 candidate | 79 control | 79 candidate | 80 control | 80 candidate | 81 control | 81 candidate | C | C++ int | C++ double |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `main:empty-loop` | 10.56 | 10.56 | — | — | — | — | — | — | 0.806 | 0.119 | 0.071 |
| `main:direct-call` | 11.76 | 11.76 | — | — | — | — | — | — | 0.972 | 0.079 | 0.056 |
| `main:closure-call` | 10.56 | 10.56 | — | — | — | — | — | — | 0.806 | 0.119 | 0.072 |
| `main:method-call` | 11.76 | 11.76 | — | — | — | — | — | — | 0.972 | 0.079 | 0.056 |
| `main:class-field-read` | 10.56 | 10.56 | — | — | — | — | — | — | 0.873 | 0.178 | 0.071 |
| `main:class-field-write` | 17.04 | 17.04 | — | — | — | — | — | — | 1.408 | 0.187 | 0.116 |
| `main:object-field-read` | 8.64 | 8.64 | — | — | — | — | — | — | 0.714 | 0.148 | 0.058 |
| `main:array-index-read` | 23.28 | 23.28 | — | — | — | — | — | — | 7.760 | 0.402 | 0.154 |
| `main:array-index-write` | 18.48 | 18.48 | — | — | — | — | — | — | 8.800 | 0.200 | 0.119 |
| `main:array-push-pop` | 29.76 | 29.76 | — | — | — | — | — | — | 1.644 | 0.281 | 0.179 |
| `main:array-for-of` | 34.80 | 34.80 | — | — | — | — | — | — | 11.600 | 0.601 | 0.587 |
| `main:string-equals` | 39.36 | 39.36 | — | — | — | — | — | — | 2.175 | 0.252 | 0.186 |
| `main:string-switch-6` | 46.08 | 46.08 | — | — | — | — | — | — | 1.836 | 0.160 | 0.137 |
| `main:string-concat` | 22.32 | 22.32 | — | — | — | — | — | — | 1.845 | 0.046 | 0.041 |
| `main:map-get` | 11.76 | 11.76 | — | — | — | — | — | — | 0.730 | 0.053 | 0.038 |
| `main:buffer-index-read` | 24.48 | 24.48 | — | — | — | — | — | — | 8.160 | 0.269 | 0.135 |
| `main:buffer-readInt16LE` | 27.36 | 27.36 | — | — | — | — | — | — | 1.812 | 0.201 | 0.120 |
| `main:class-allocation` | 9.60 | 9.60 | — | — | — | — | — | — | 0.793 | 0.006 | 0.006 |
| `main:json-parse` | 192.96 | 192.96 | — | — | — | — | — | — | 14.730 | 0.012 | 0.012 |
| `main:json-typed` | 13.92 | 13.92 | — | — | — | — | — | — | 1.063 | 0.001 | 0.001 |
| `main:array-map-inclusive` | 302.88 | 322.08 | — | — | — | — | — | — | 34.264 | 1.809 | 1.809 |
| `main:clock-read` | 288.96 | 288.96 | — | — | — | — | — | — | 1.350 | 0.847 | 0.719 |
| `extended:map-set-256` | 395.16 | 184.32 | 395.16 | 180.48 | 396.00 | 178.08 | 395.16 | 191.28 | 1.237 | 0.127 | 0.122 |
| `extended:map-set-64` | 751.92 | 660.00 | 753.84 | 624.36 | 755.64 | 603.84 | 751.92 | 631.92 | 2.444 | 0.405 | 0.390 |
| `extended:map-set-8` | 4320.00 | 5040.00 | 4320.00 | 4245.00 | 4335.00 | 4350.00 | 4320.00 | 4395.00 | 12.475 | 3.493 | 2.852 |
| `extended:set-add-256` | 360.48 | 132.72 | 361.92 | 135.12 | 361.92 | 140.64 | 360.96 | 151.44 | 1.144 | 0.094 | 0.088 |
| `extended:set-add-64` | 491.28 | 337.44 | 491.28 | 335.64 | 491.28 | 386.28 | 489.36 | 375.00 | 1.662 | 0.209 | 0.196 |
| `extended:set-add-8` | 2100.00 | 2160.00 | 2115.00 | 1890.00 | 2115.00 | 1980.00 | 2115.00 | 1920.00 | 8.060 | 1.430 | 1.273 |
| `extended:map-get-256` | 84.24 | 84.24 | 85.08 | 79.44 | 84.84 | 79.20 | 84.96 | 81.12 | 4.191 | 0.241 | 0.195 |
| `extended:map-get-64` | 85.80 | 81.12 | 85.68 | 80.16 | 85.68 | 80.64 | 85.44 | 82.56 | 4.036 | 0.281 | 0.215 |
| `extended:map-get-8` | 88.56 | 84.24 | 88.56 | 81.12 | 89.04 | 82.32 | 89.76 | 85.68 | 4.089 | 0.272 | 0.206 |
| `extended:map-has-256` | 46.68 | 49.20 | 46.68 | 48.72 | 46.80 | 48.60 | 46.32 | 49.08 | 3.018 | 0.143 | 0.115 |
| `extended:map-has-64` | 46.92 | 50.04 | 47.28 | 49.32 | 47.04 | 48.24 | 46.92 | 49.08 | 2.944 | 0.182 | 0.140 |
| `extended:map-has-8` | 49.56 | 50.52 | 49.92 | 50.76 | 50.04 | 49.80 | 49.80 | 48.60 | 3.007 | 0.171 | 0.131 |
| `extended:set-has-256` | 50.40 | 53.04 | 50.52 | 48.00 | 50.28 | 48.36 | 50.40 | 49.56 | 3.066 | 0.164 | 0.127 |
| `extended:set-has-64` | 50.28 | 53.16 | 50.40 | 47.28 | 50.40 | 47.64 | 50.16 | 50.04 | 2.953 | 0.213 | 0.153 |
| `extended:set-has-8` | 53.40 | 55.68 | 53.64 | 49.92 | 53.28 | 50.64 | 53.40 | 51.12 | 3.182 | 0.207 | 0.149 |
| `extended:map-for-of-256` | 113.76 | 113.52 | 113.76 | 107.52 | 114.00 | 108.48 | 114.00 | 106.32 | 18.610 | 0.946 | 0.946 |
| `extended:map-for-of-64` | 162.00 | 159.36 | 162.24 | 152.64 | 162.24 | 156.00 | 162.00 | 154.56 | 25.703 | 1.339 | 1.328 |
| `extended:map-for-of-8` | 613.56 | 615.24 | 617.16 | 608.52 | 619.44 | 611.76 | 618.96 | 613.68 | 82.032 | 5.350 | 4.883 |
| `extended:set-for-of-256` | 86.88 | 68.64 | 87.12 | 69.60 | 87.36 | 72.72 | 86.88 | 68.40 | 22.880 | 1.181 | 1.152 |
| `extended:set-for-of-64` | 131.52 | 115.68 | 130.80 | 113.76 | 130.80 | 117.84 | 131.28 | 113.76 | 37.316 | 1.991 | 1.906 |
| `extended:set-for-of-8` | 571.68 | 555.96 | 572.88 | 547.92 | 571.68 | 550.32 | 572.88 | 549.60 | 135.600 | 9.619 | 7.886 |
| `extended:map-keys-next-256` | 66.48 | 66.00 | 66.48 | 75.84 | 66.48 | 71.28 | 66.48 | 69.36 | 5.500 | 1.044 | 0.423 |
| `extended:map-keys-next-64` | 195.12 | 200.64 | 196.92 | 232.56 | 195.12 | 213.84 | 196.92 | 213.84 | 16.582 | 3.155 | 1.286 |
| `extended:map-keys-next-8` | 1575.00 | 1410.00 | 1560.00 | 1620.00 | 1560.00 | 1650.00 | 1560.00 | 1500.00 | 110.156 | 21.894 | 8.868 |
| `extended:class-local-read` | 18.72 | 19.68 | 18.72 | 17.76 | 18.72 | 17.76 | 18.72 | 19.68 | 2.460 | 0.102 | 0.119 |
| `extended:class-escaping-store` | 535.20 | 533.40 | 535.68 | 539.04 | 535.32 | 530.16 | 536.16 | 536.16 | 0.661 | 0.567 | 0.531 |
| `extended:json-parse-32B` | 4087.44 | 4263.84 | 4089.48 | 4111.92 | 4089.36 | 4128.72 | 4089.36 | 4102.44 | 1.523 | 0.279 | 0.279 |
| `extended:json-typed-32B` | 3521.28 | 3641.28 | 3511.92 | 3528.84 | 3519.36 | 3526.92 | 3517.44 | 3532.56 | 1.411 | 0.235 | 0.235 |
| `extended:json-parse-128B` | 6813.72 | 6879.48 | 6742.56 | 6898.08 | 6823.20 | 7031.28 | 6761.16 | 6840.00 | 1.816 | 0.400 | 0.400 |
| `extended:json-typed-128B` | 6226.92 | 6391.92 | 6189.48 | 6311.28 | 6213.72 | 6316.92 | 6240.00 | 6251.28 | 1.906 | 0.332 | 0.332 |
| `extended:json-parse-1024B` | 9939.36 | 10179.48 | 10021.92 | 10295.64 | 10102.56 | 10346.16 | 10123.20 | 9735.00 | 0.802 | 0.263 | 0.263 |
| `extended:json-typed-1024B` | 9436.92 | 9620.64 | 9390.00 | 9468.84 | 9391.92 | 9553.20 | 9373.08 | 9322.56 | 0.961 | 0.225 | 0.225 |
| `extended:generator-for-of` | 18.72 | 22.56 | 17.76 | 18.72 | 17.76 | 20.64 | 18.72 | 22.56 | 2.820 | 0.239 | 0.151 |
| `extended:async-for-await` | 6292.56 | 6240.12 | 6307.56 | 6390.00 | 6300.00 | 6397.56 | 6300.00 | 6367.56 | 72.391 | 2.984 | 2.970 |
| `async:async-first-us` | 16800.00 | 16440.00 | 16800.00 | 16320.00 | — | — | — | — | 238.261 | 8.782 | 8.662 |
| `async:async-short-us` | 1147.56 | 1237.56 | 1147.56 | 1155.12 | — | — | — | — | 17.781 | 0.617 | 0.600 |
| `async:async-steady-us` | 381.36 | 386.88 | 381.60 | 388.32 | — | — | — | — | 5.943 | 0.216 | 0.209 |

</details>

## First and short awaits

Both sessions used the ES3C28P on COM46 at 240 MHz, with production
firmware in control, candidate, candidate, control order. The paired
medians use rounds 2–26. Each session built its own control from
`d752a108a`. The control LLVM and fixed images matched across sessions.

### What took time

In `ng8-paired-76b`, `1829d6689` reduced nested iteration from 27.844
to 25.719 µs per item. It also slowed the second empty iterator from
13 to 35 µs. The first and second sites have different release rules.
The second still went through extra continuation code and a timestamp
setter. The next revision addressed both. The first trial failed the
combined comparison.

The following observations come from **separate profiling images of
the first trial**. They describe the instrumented operations and
cannot be subtracted from the release timings.

- In the timer benchmark, 24 later first-ready admissions averaged
  22,981 cycles. None called the platform checkpoint. There were
  13,488 fast repeats and 240 general repeats, with no ready peer
  blocking admission. An empty iterator includes setup, its terminal
  wait and timer reads.
- In the nested benchmark the first child really suspends. Across 25
  later samples, declining the probe took 4,669 cycles, scalar writeback
  1,215, parking the child 33,959 and parking its parent 8,389.
  The platform checkpoint took 14,801 cycles, restoration 13,236 and
  child entry 11,464. Of 416 repeats, 410 took the fast path.
- The independent native request took 2,621 µs at the median. It
  includes the worker round trip. It does not measure a ready await.

### Revised production comparison

`ng8-paired-77` compared `d752a108a` with `a48c6ccea`. Historical and
repeat calibration ratios were 0.99878 and 1.00499. Both calibration
and verification restored Display. The revised build shares one
checkpoint, includes the case with no owners to release, and can save
a single verified scalar before a required MOVE. It also includes the
field-cache safety corrections. Regenerating all eight trial programs
from session 76b with those safety corrections alone yielded identical
LLVM, ABI headers, fixed images and loop reports. Registrations matched
after normalizing only the output folder.

| Suite | Candidate / control geometric mean | App image, control → candidate (B) |
| --- | ---: | ---: |
| Async | 0.97140 | 527600 → 528096 |
| Async controls | 0.99665 | 556720 → 557408 |
| Async calls | 1.01253 | 522944 → 523488 |
| Extended | 1.04637 | 724928 → 725248 |

Lower is faster. All four pairs used 76,451 bytes of static internal
RAM and zero external asset bytes. These are linker measurements.
The production runs did not measure peak heap or stack usage.

| Operation | Control (µs) | Revised (µs) |
| --- | ---: | ---: |
| First terminal await of each timer round | 73 | 70 |
| Short stream per item | 4.938 | 4.750 |
| Sustained stream per item | 1.600 | 1.590 |
| Nested async iteration per item | 27.844 | 25.6565 |
| First empty iterator in controls | 78 | 72 |
| Second empty iterator in controls | 13 | 14 |
| Alternating waits | 4.721 | 4.9305 |
| Changing producer | 1.778 | 1.777 |
| Timer handoff including a 1 ms wait | 1881.7815 | 1783.3755 |
| Bare await | 1.1172 | 1.1797 |
| Ready call | 0.8398 | 0.8398 |
| 64-key Map insertion | 3.109 | 3.258 |
| 8-key Set insertion | 7.875 | 9.375 |

**The combined gate failed.** The four primary await medians improved
but missed the NG8 limits. The measured cycles were 16,800, 1,140,
381.6 and 6,157.56 against 1,900, 210, 130 and 500. Generator iteration
took 24.48 cycles against 16. The first timer wait at cold startup
alone went from 502 to 493 µs. First use regressed for the short stream,
both control empty iterators and the 8- and 64-key Map and Set insertions.
The 64-key Map insertion was the steady regression flag. The extended
round went from 61.2705 to 62.9245 ms.

The collection function has identical generated LLVM. In both linked
images its 2,904 instruction mnemonics match in sequence. Its address
moved from `0x4206dc04` to `0x4206dd78`. The async calls test also has
unchanged generated functions and matching instruction sequences for the
main test, await, checkpoint and clock. This does not isolate flash
placement, cache misses or time in callees. Compare matched placements
and measure table operations separately before assigning a cause.

## Adjacent records and checked PCM reads

Session `ng10-paired-75` compared `35726d7b6` with `a85450795` on the
ES3C28P at 240 MHz on COM46. All 17 images used the standard ESP-IDF
heap. The kit ran each suite in control, candidate, candidate, control
order. The paired medians use rounds 2 through 26. Calibration ratios
were 1.00000 and 0.99987. Both sessions confirmed Display restoration.

| Suite | Candidate / control geometric mean | Control round (ms) | Candidate round (ms) | Limits met |
| --- | ---: | ---: | ---: | ---: |
| Main | 0.9725 | 1816.528 | 1809.414 | 4/4 |
| Extended | 0.9905 | 61.460 | 60.646 | 2/10 |
| Async | 1.0102 | — | — | 0/3 |

Lower is faster. Main adapts work per round. The extended JSON inputs
vary. The main and extended suites improved overall. The async suite
slowed by 1.02%. **The combined performance check failed.**

| Operation | Control (µs) | Candidate (µs) | Time change |
| --- | ---: | ---: | ---: |
| PCM level | 122.501 | 61.825 | −49.5% |
| Local class read | 0.074 | 0.082 | +10.8% |
| Retained class store | 3.598 | 2.250 | −37.5% |
| Map keys next, 8 keys | 6.000 | 6.625 | +10.4% |
| Map keys next, 64 keys | 0.8205 | 0.961 | +17.1% |
| Map keys next, 256 keys | 0.277 | 0.311 | +12.3% |
| Raw JSON, 32 B | 17.1485 | 17.1955 | +0.3% |
| Typed JSON, 32 B | 15.359 | 14.789 | −3.7% |
| Raw JSON, 128 B | 28.6485 | 28.1795 | −1.6% |
| Typed JSON, 128 B | 26.672 | 26.047 | −2.3% |
| Raw JSON, 1024 B | 42.0235 | 41.953 | −0.2% |
| Typed JSON, 1024 B | 39.6015 | 39.250 | −0.9% |
| Async iteration | 26.938 | 26.7815 | −0.6% |
| First timer await | 69 | 73 | +5.8% |
| Short waits | 4.750 | 4.938 | +4.0% |
| Steady waits | 1.709 | 1.602 | −6.3% |

The first timer await is the first wait of *each* measured round.
Round 1 alone took 494 → 501.5 µs. The kit flagged first use of the
8- and 64-key cursors and the first and short waits. The steady flag
was the 8-key cursor. Its p10–p90 moved from 5.875–6.250 to
6.500–7.563 µs. The emitted iterator function is identical. The
linked iterator, cursor window, clock and checkpoint retain their
opcode sequences at different addresses. The measurement does not
isolate code placement, cache effects or calls beyond those functions.
The async application functions also match. The linked await helper
went from 124 instructions to 109. Static counts do not predict how
often each path runs.

| Image | Application change (B) | External asset change (B) | Minimum free internal RAM, control → candidate (B) |
| --- | ---: | ---: | ---: |
| Main | −208 | 0 | — |
| Extended | +592 | 0 | — |
| Async | +544 | 0 | — |
| Timers | −320 | 0 | 286119 → 286119 |
| Widgets | −4000 | 0 | 80531 → 80515 |
| Smart Hub | −64 | 0 | 48871 → 48871 |

Minimum free stack increased by 48 B for each profiled workload.
Sampled PSRAM minima were unchanged except for Smart Hub (+40 B).
The 27-round isolated ownership probe completed. All four standalone
controls are present. The host shadow counts, verifier checks and
AddressSanitizer passed. The kit requires the entire performance report
to pass before it issues approval. Production D7 remains off.

## Record construction and numeric joins

The ES3C28P on COM46 ran `1daefe992` and `4e56e0f5f` at 240 MHz with
the standard IDF heap. Session `ng10-paired-74` used 17 pinned firmware
images. The [analyzer](../../tools/board-kit-analysis.mjs) averages the
medians of rounds 2 through 26 from each pair of runs in control,
candidate, candidate, control order. Calibration ratios were 1.00025
against the earlier control and 0.99975 on repeat. Both sessions
confirmed Display after restoration.

| Suite | Candidate / control geometric mean | Control round (ms) | Candidate round (ms) | Limits met |
| --- | ---: | ---: | ---: | ---: |
| Main | 0.9992 | 1819.704 | 1816.525 | 4/4 |
| Extended | 0.9536 | 63.255 | 60.804 | 2/10 |
| Async | 0.9962 | — | — | 0/3 |

Lower is faster. Main adapts the work per round. Use the varying
extended inputs for JSON. Main can fold the constant input.

| Operation | Control (µs) | Candidate (µs) | Time change |
| --- | ---: | ---: | ---: |
| Local class read | 0.086 | 0.074 | −14.0% |
| Retained class store | 4.123 | 3.594 | −12.8% |
| Set insertion, 8 keys | 10.1875 | 10.875 | +6.7% |
| Set insertion, 64 keys | 2.867 | 2.336 | −18.5% |
| Set insertion, 256 keys | 1.557 | 1.563 | +0.4% |
| Raw JSON, 32 B | 19.430 | 17.172 | −11.6% |
| Typed JSON, 32 B | 16.336 | 15.500 | −5.1% |
| Raw JSON, 128 B | 30.1485 | 28.6015 | −5.1% |
| Typed JSON, 128 B | 27.047 | 26.750 | −1.1% |
| Raw JSON, 1024 B | 43.6095 | 42.336 | −2.9% |
| Typed JSON, 1024 B | 40.6015 | 39.617 | −2.4% |
| PCM level | 119.973 | 122.501 | +2.1% |

The 64-key Set improvement exceeds the regression in the previous
session. The extended candidate emits one direct emplacement site with
its original fallback. The class operations still took 17.76 and 862.56
cycles against goals of 10 and 150. All five JSON goals and the four
async goals also missed.

The only flagged steady regression was PCM level. Its central 80% moved
from 119.962–119.986 to 122.488–122.512 µs. After removing debug IDs,
the generated LLVM for `pcmLevel` and `level` was identical. Both linked
functions moved by 0x500 bytes and retained their opcode sequences.
This does not establish a cause. First-use flags were 8-key Map writes,
8-key Set insertion and 1024 B raw JSON. The three flags are independent
of the steady timings.

All four standalone controls passed their checksums. The changing
string builder took 11.917 µs per step. Integer and double formatting
took 4.087 and 8.156 µs. These controls lack a paired baseline.
Fixed string equality and concatenation passed at 39.36 and 22.32 cycles.

| Image | Application change (B) | External asset change (B) | Minimum free internal RAM (B), both runs |
| --- | ---: | ---: | ---: |
| Main | +1440 | 0 | — |
| Extended | +2144 | 0 | — |
| Async | +208 | 0 | — |
| Timers | −1280 | 0 | 286119 |
| Widgets | +192 | 0 | 80531 |
| Smart Hub | +912 | 0 | 48871 |

The three profiled workloads also retained identical minimum free stack,
sampled PSRAM minima and final free internal RAM.

**D7 stays off in production.** The host verifier rejected the malformed
unary operands. The independent observer, reference-count comparison
and instrumented Rust and LLVM reads passed for five loans over eleven
starts per executable. The isolated device probe passed all 27 rounds.
The full performance gate failed and issued no approval. The paired
applications use ordinary owning references.

## Native layouts and ownership

The ES3C28P ran `382d6dae8` and `4b4d9490b` on COM46 with the same
240 MHz speed profile and standard ESP-IDF heap. The matched session
`ng10-paired-70` used 27 rounds per run, with medians over rounds
2 through 26. The [analyzer](../../tools/board-kit-analysis.mjs) averages
each pair of run medians in control, candidate, candidate, control order.
The historical and repeated calibration ratios were
1.0000 and 0.9999. Display was restored after the measurements.
After all compiler changes through `04c2d003d`, all 11 kit
packages, muted Music and the offline dashboard rebuilt to identical
UVM40 bytes. The stricter host verifier in `466197c48` also rechecked
both Widgets and Smart Hub successfully. The measurements refer
to the original linked images.

**Production ownership elision remains off.** The isolated D7 program
passed the lifetime checks, reference-count comparison and instrumented
Rust and LLVM reads for five loans over 11 starts per executable.
The device returned the expected control checksums for mixed, repeated,
conditional and grouped reads. The integrated analyzer rejected
performance and issued no approval. It would be incorrect to attribute
the entire suite change to D7. Only the isolated probe enabled it.

### Matched firmware

Lower ratios mean less time. Each case counts equally within its suite.
The round time reflects the actual mix of iterations in the program.
The async suite has no round timer.

| Suite | Candidate / previous | Previous round (ms) | Candidate round (ms) | Absolute cycle targets met |
| --- | ---: | ---: | ---: | ---: |
| Main | 0.9935 | 1,825.64 | 1,819.69 | 4/4 |
| Extended | 1.0175 | 74.53 | 63.26 | 2/10 |
| Async | 0.9906 | — | — | 0/3 |

Six of the 17 limits passed. String concatenation improved from 26.16
to 22.32 cycles. Local class reads stayed at 20.64 cycles. An escaping
store improved from 992.88 to 988.56 cycles. The extended round was
shorter, but its average across cases regressed. In particular,
`set-add-64` increased from 2.641 to 2.852 µs per operation.
Across the four runs, the per-run medians for this case were 2.641,
2.844, 2.859 and 2.641 µs. The difference is about 51 cycles per insert.
Its two central ranges (p10 to p90) were 2.508–2.774 and 2.805–2.969 µs.
The [timed loop](../../examples/benchmark/src/extended.ts#L29) includes table
growth and initial index construction. Both images call the same
`uvm_aot_set_add_i32` helper. Its 301 instructions and the instruction
sequences in `extend_charge` and `collect_cycles_when_due` matched after
accounting for relocated addresses and symbols. The caller used different
registers and stack offsets. The measurements do not separate code
placement from allocator state or identify a cause. The figures below
include the first round separately.

The four changing-input controls completed. Equality with varying
operands took 6.574 µs, a builder step took 11.802 µs and formatting
a changing integer took 4.193 µs. Dispatch took 39.599 µs with
conditions and 31.850 µs with a switch. Constant JSON text in the main
suite can be hoisted. Use the extended suite for actual decode costs.

### Music command latency

Muted offline playback used the same assets and seven console clicks
on each revision. The timer started after changing the play flag,
immediately before notifying the playback loop. The two endpoints were
the loop observing the new state and a queued Promise callback starting.
The median is the fourth elapsed time after sorting the seven values
for each endpoint independently.

| Endpoint | Original `4908aadab` | Candidate | Warm play range | Warm pause range |
| --- | ---: | ---: | ---: | ---: |
| Playback observes the command | 58.340 ms | 44.571 ms | 32.048–32.613 ms | 44.571–108.473 ms |
| Queued callback starts | 42.982 ms | 45.173 ms | 45.173–45.774 ms | 34.527–40.329 ms |

The warm ranges are for the candidate. The cold click took 118.719 ms
to reach playback and 358.479 ms to start the callback. A pause waits
for the next playback check, so it can arrive after the queued callback.
These figures exclude touch sensing and do not measure time to audible
output. Both runs drained. No independent underrun counter was recorded.

A separate diagnostic build timed each part of the owner loop. On the
six warm clicks the handler took 2.27–2.41 ms, binding updates about
0.3 ms, UI refresh 7.6–11.2 ms and preparing and submitting the
frame 20.6–25.1 ms. The first queue poll came 31.6–38.1 ms after
the click. On pause the first reaction started 0.24–0.25 ms after
that poll. On play the woken playback work ran first and added about
12–13 ms. The first cold frame alone took 108 ms.

To isolate the effect of scheduling, a second pair of instrumented
builds repeated the same seven commands. The only change between them
was the location of the test console command block in the
[owner loop](../../platforms/esp32s3/src/lib.rs). The poll timer starts at
click entry. The two command timers start just before the wake signal.

| Instrumented median | Console after poll | Console before poll |
| --- | ---: | ---: |
| Click to first queue check | 35.622 ms | 10.426 ms |
| Command to playback observation | 48.950 ms | 10.636 ms |
| Command to queued callback start | 43.140 ms | 21.699 ms |

The queue delay includes the time spent finishing synchronous UI work.
The queued callback records the clock as its first operation. It runs
after the wake notification, so previously scheduled playback work can
run first. With the earlier injection, the first reaction on warm pauses
started 0.26–0.27 ms after the check. The playback loop still took
41.55–46.17 ms to see a pause at a chunk boundary. Four plays and three
pauses make a combined median particularly sensitive to the faster play
path. The first cold callback still took 247.546 ms.

Physical touch events already enter before the queue check. Normal
firmware does not read console commands. These isolated tests changed
neither the shipping scheduler nor the Music example. Do not use these
medians to infer the physical latency of a press. Display was restored
and verified after the last run.

### Offline dashboard, memory and flash

The dashboard rendered all 12 changing requests correctly on each
revision. After two warmups, the median of ten renders moved from
85.545 ms to 85.122 ms against `382d6dae8`. Against `4908aadab`,
the candidate was about 2.5% slower in both run orders (83.021 to
85.080 ms and 82.999 to 85.110 ms). This measurement excludes Wi-Fi,
HTTP, logging and checksum calculation.

All values below are bytes. Flash includes external assets. Free
internal RAM is the minimum observed during the separate memory run.
Music uses `4908aadab` as its comparison, the others use `382d6dae8`.

| Image | Flash before | Flash after | Static internal RAM before → after | Minimum free internal RAM before → after |
| --- | ---: | ---: | ---: | ---: |
| Main | 739,424 | 734,704 | 76,271 → 76,271 | — |
| Extended | 717,984 | 722,192 | 76,451 → 76,451 | — |
| Async | 525,264 | 526,848 | 76,451 → 76,451 | — |
| Timers | 597,952 | 600,272 | 76,627 → 76,627 | 286,091 → 286,119 |
| Widgets | 1,949,532 | 1,951,580 | 92,667 → 92,667 | 79,451 → 80,531 |
| Smart Hub | 2,296,132 | 2,298,260 | 92,587 → 92,587 | 48,871 → 48,871 |
| Music | 3,509,832 | 3,586,792 | 94,447 → 94,551 | 48,359 → 48,359 |
| Offline dashboard | 707,264 | 709,680 | 76,891 → 76,891 | — |

Music includes 1,810,920 bytes of assets in each image. Minimum free
stack decreased from 35,448 to 33,904 bytes and minimum sampled free
PSRAM rose from 7,952,220 to 7,962,040 bytes. Neither the timed nor
the memory runs required live network credentials or a microphone.

### Linked code and cycle evidence

The main, extended and async images still retain cycle handling.
In the main package the prototype can retain its constructor. A key
loaded via a dynamic array also enters the map. In both other packages
a startup closure captures the cell that is then assigned the same
closure for rescheduling. Even where tables are proven leaves, dropping
all cell tracking would lose that cycle. Retention alone does not
demonstrate a leak.

| Image | Rust runtime bytes | Helper bytes | Linked sites needing analysis | Unresolved transfers |
| --- | ---: | ---: | ---: | ---: |
| Main | 228,046 → 227,234 | 36,029 → 37,098 | 604 → 560 | 999 → 864 |
| Extended | 243,003 → 244,667 | 33,284 → 33,406 | 271 → 273 | 332 → 315 |
| Async | 122,912 → 123,891 | 16,253 → 16,391 | 88 → 88 | 68 → 68 |

These are linker audit categories. They do not count executions or
prove that the remaining sites can all be removed. No per-site
reference-count CPU share or workload-weighted C ratio was measured.

### Comparison with reference implementations

All 59 comparisons use inclusive cycles. We recaptured the original
SilicTS firmware on the board. The C and C++ references are the
[published cycle measurements](native-gap-analysis.md#22-silicts-against-c-and-c-per-case-measured).
The suites below exclude aggregate round timers. A ratio above one means
the candidate took longer. The 59-case result is an unweighted
geometric mean. Twelve cases remained slower than C++ with double counters.

| Suite | Cases | vs original SilicTS | vs C | vs C++ int | vs C++ double |
| --- | ---: | ---: | ---: | ---: | ---: |
| Main | 22 | 0.1235 | 2.1936 | 0.1165 | 0.0798 |
| Extended | 34 | 0.3357 | 5.8770 | 0.6045 | 0.5010 |
| Async | 3 | 0.7784 | 29.3336 | 1.0543 | 1.0288 |
| All | 59 | 0.2413 | 4.4164 | 0.3365 | 0.2620 |

<details>
<summary>Round one, sustained cycles and ratios for each measured case</summary>

The first pair is round one in µs on the previous and current revisions. Cycles are inclusive medians. The limits here are those evaluated by the integrated analyzer. A dash means the kit supplied no limit for that case.

| Suite and case | First µs before → after | Cycles before → after | Limit | vs C | vs C++ int | vs C++ double |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `main:empty-loop` | 0.044 → 0.044 | 10.56 → 10.56 | — | 0.806 | 0.119 | 0.071 |
| `main:direct-call` | 0.049 → 0.049 | 11.76 → 11.76 | — | 0.972 | 0.079 | 0.056 |
| `main:closure-call` | 0.044 → 0.044 | 10.56 → 10.56 | — | 0.806 | 0.119 | 0.072 |
| `main:method-call` | 0.049 → 0.049 | 11.76 → 11.76 | — | 0.972 | 0.079 | 0.056 |
| `main:class-field-read` | 0.044 → 0.044 | 10.56 → 10.56 | — | 0.873 | 0.178 | 0.071 |
| `main:class-field-write` | 0.071 → 0.071 | 17.04 → 17.04 | — | 1.408 | 0.187 | 0.116 |
| `main:object-field-read` | 0.036 → 0.036 | 8.64 → 8.64 | — | 0.714 | 0.148 | 0.058 |
| `main:array-index-read` | 0.097 → 0.097 | 23.28 → 23.28 | — | 7.760 | 0.402 | 0.154 |
| `main:array-index-write` | 0.077 → 0.077 | 18.48 → 18.48 | — | 8.800 | 0.200 | 0.119 |
| `main:array-push-pop` | 0.124 → 0.124 | 29.76 → 29.76 | 60 | 1.644 | 0.281 | 0.179 |
| `main:array-for-of` | 0.145 → 0.145 | 34.80 → 34.80 | — | 11.600 | 0.601 | 0.587 |
| `main:string-equals` | 0.164 → 0.164 | 39.36 → 39.36 | 40 | 2.175 | 0.252 | 0.186 |
| `main:string-switch-6` | 0.192 → 0.192 | 46.08 → 46.08 | — | 1.836 | 0.160 | 0.137 |
| `main:string-concat` | 0.109 → 0.093 | 26.16 → 22.32 | 120 | 1.845 | 0.046 | 0.041 |
| `main:map-get` | 0.049 → 0.049 | 11.76 → 11.76 | — | 0.730 | 0.053 | 0.038 |
| `main:buffer-index-read` | 0.102 → 0.102 | 24.48 → 24.48 | — | 8.160 | 0.269 | 0.135 |
| `main:buffer-readInt16LE` | 0.114 → 0.114 | 27.36 → 27.36 | — | 1.812 | 0.201 | 0.120 |
| `main:class-allocation` | 0.042 → 0.042 | 10.08 → 10.08 | — | 0.833 | 0.006 | 0.006 |
| `main:json-parse` | 0.812 → 0.804 | 194.64 → 192.96 | — | 14.730 | 0.012 | 0.012 |
| `main:json-typed` | 0.058 → 0.058 | 13.92 → 13.92 | — | 1.063 | 0.001 | 0.001 |
| `main:array-map-inclusive` | 1.268 → 1.258 | 304.32 → 306.48 | — | 32.604 | 1.722 | 1.722 |
| `main:clock-read` | 1.204 → 1.204 | 288.96 → 288.96 | 330 | 1.350 | 0.847 | 0.719 |
| `extended:map-set-256` | 1.676 → 1.682 | 404.64 → 404.16 | — | 2.712 | 0.278 | 0.269 |
| `extended:map-set-64` | 3.235 → 3.242 | 783.84 → 798.84 | — | 2.959 | 0.491 | 0.472 |
| `extended:map-set-8` | 16.875 → 17.125 | 4230.00 → 4455.00 | — | 11.027 | 3.087 | 2.521 |
| `extended:set-add-256` | 1.533 → 1.613 | 362.88 → 373.20 | — | 3.217 | 0.264 | 0.247 |
| `extended:set-add-64` | 2.641 → 2.750 | 633.84 → 684.36 | — | 3.371 | 0.425 | 0.397 |
| `extended:set-add-8` | 9.750 → 11.125 | 2340.00 → 2430.00 | — | 9.067 | 1.609 | 1.432 |
| `extended:map-get-256` | 0.333 → 0.341 | 80.88 → 83.28 | — | 4.143 | 0.238 | 0.192 |
| `extended:map-get-64` | 0.333 → 0.350 | 79.20 → 84.24 | — | 4.191 | 0.291 | 0.223 |
| `extended:map-get-8` | 0.355 → 0.378 | 85.20 → 87.36 | — | 4.241 | 0.282 | 0.214 |
| `extended:map-has-256` | 0.217 → 0.204 | 51.72 → 47.52 | — | 2.915 | 0.138 | 0.111 |
| `extended:map-has-64` | 0.212 → 0.202 | 50.76 → 48.24 | — | 2.838 | 0.175 | 0.135 |
| `extended:map-has-8` | 0.218 → 0.211 | 52.32 → 50.16 | — | 2.986 | 0.170 | 0.130 |
| `extended:set-has-256` | 0.205 → 0.210 | 49.92 → 50.04 | — | 2.892 | 0.154 | 0.119 |
| `extended:set-has-64` | 0.205 → 0.214 | 49.32 → 50.52 | — | 2.807 | 0.203 | 0.146 |
| `extended:set-has-8` | 0.212 → 0.224 | 51.84 → 52.20 | — | 2.983 | 0.194 | 0.140 |
| `extended:map-for-of-256` | 0.450 → 0.470 | 108.48 → 113.28 | 530 | 18.570 | 0.944 | 0.944 |
| `extended:map-for-of-64` | 0.645 → 0.662 | 153.84 → 159.60 | — | 25.742 | 1.341 | 1.330 |
| `extended:map-for-of-8` | 2.536 → 2.573 | 604.56 → 615.00 | — | 82.000 | 5.348 | 4.881 |
| `extended:set-for-of-256` | 0.310 → 0.362 | 76.32 → 87.36 | — | 29.120 | 1.504 | 1.466 |
| `extended:set-for-of-64` | 0.579 → 0.630 | 122.88 → 133.92 | — | 43.200 | 2.305 | 2.206 |
| `extended:set-for-of-8` | 2.379 → 2.410 | 566.28 → 577.92 | — | 140.956 | 9.999 | 8.197 |
| `extended:map-keys-next-256` | 0.285 → 0.287 | 66.48 → 68.40 | — | 5.700 | 1.082 | 0.438 |
| `extended:map-keys-next-64` | 0.836 → 0.930 | 196.92 → 206.16 | — | 17.038 | 3.242 | 1.322 |
| `extended:map-keys-next-8` | 6.062 → 6.625 | 1455.00 → 1545.00 | — | 120.703 | 23.991 | 9.717 |
| `extended:class-local-read` | 0.088 → 0.086 | 20.64 → 20.64 | 10 | 2.580 | 0.107 | 0.124 |
| `extended:class-escaping-store` | 4.321 → 4.277 | 992.88 → 988.56 | 150 | 1.225 | 1.051 | 0.985 |
| `extended:json-parse-32B` | 25.398 → 25.328 | 4666.80 → 4665.00 | 2800 | 1.667 | 0.305 | 0.305 |
| `extended:json-typed-32B` | 16.383 → 16.328 | 3896.16 → 3915.12 | 1300 | 1.517 | 0.253 | 0.253 |
| `extended:json-parse-128B` | 29.953 → 29.625 | 7181.28 → 7151.16 | — | 1.887 | 0.415 | 0.416 |
| `extended:json-typed-128B` | 26.680 → 26.945 | 6534.36 → 6543.84 | 2800 | 1.951 | 0.339 | 0.339 |
| `extended:json-parse-1024B` | 45.312 → 43.906 | 10477.56 → 10464.36 | 8000 | 0.825 | 0.270 | 0.270 |
| `extended:json-typed-1024B` | 41.680 → 42.961 | 9791.28 → 9714.36 | 7500 | 0.971 | 0.227 | 0.227 |
| `extended:generator-for-of` | 0.098 → 0.082 | 21.60 → 20.64 | 36 | 2.580 | 0.219 | 0.139 |
| `extended:async-for-await` | 777.750 → 777.312 | 6487.56 → 6435.00 | 2000 | 74.652 | 3.077 | 3.063 |
| `async:async-first-us` | 497.000 → 496.500 | 17280.00 → 17280.00 | 5000 | 250.435 | 9.231 | 9.104 |
| `async:async-short-us` | 8.469 → 8.438 | 1140.00 → 1110.12 | 500 | 15.950 | 0.554 | 0.538 |
| `async:async-steady-us` | 1.462 → 1.446 | 412.08 → 411.36 | 300 | 6.319 | 0.229 | 0.222 |

</details>

## NG8 and NG4 combined implementation

The ES3C28P on COM46 ran at 240 MHz with the standard IDF heap,
code in flash and the original RTOS settings. The three candidates
were `f2a4f60ee` (session 66), `8e28d194c` (67) and `eb3539efd`
(68). All used the same `60e95db7b` control binaries. Each follow-up
verified the preceding extended control digest and repeated calibration. Medians include the full
timed operation over rounds 2–26 in control, candidate, candidate,
control order. The two controls and two candidates each contribute one
pair of medians. Diagnostic images use profiling and never contribute
to a speed ratio. The original limits remain visible for comparison.

### First pass and placement decision

In session 66 the alternating ready sites fell from 21.1365 to 4.6395
µs. The first await in later timer rounds fell from 90 to 74 µs. The steady case
rose from 1.698 to 1.813 µs, the bare await from 1.2070 to 1.3281 µs
and the nested iterator from 28.344 to 31.2815 µs. The geometric
mean ratios were 0.9891 extended, 1.0374 async, 0.7420 controls and
1.0409 calls. The timing analysis correctly failed.

All 25 profiled private parks in function 5 at PC 55 borrowed a suffix
of a 389-slot arena. Seven of 47 slots were occupied. The packed representation
retained 168 bytes of payload, but the later child-park
mean was 38,009 cycles and restoration averaged 20,226. These are
instrumented phase counts. They overlap and cannot be added to the
unprofiled times. The follow-up keeps an exact transferable frame for
a verified wide child with a mandatory first suspension. It also
decodes a pair only after the ordinary repeat probe declines. The
linked single-site await routine shrank from 144 to 124 static Xtensa
instructions. The control had 119.

The first session completed 32,074 batches of 16,384 ready steps and a
timer over 601.017 seconds after resetting a suspended stream. Display
restoration passed. The offline native completion probe took 3,721 µs
on first use and a median of 2,636 µs thereafter. This includes the
native worker round trip. It is a separate diagnostic from the
unmeasured placeholder in the old controls suite.

### Retained revision and timing limits

Keep `8e28d194c` on `dev_pending`. The hardware and correctness checks
ran successfully. The original timing analysis returned failure for
all three candidates. The project accepts a useful implementation
with timing misses at this milestone. Keep the original numeric targets
and record both wins and costs. None of the five NG8 or four NG4
limits passed in session 67.

| Case, inclusive µs | Control | Session 67 | Cycles | NG4 limit | NG8 limit |
|---|---:|---:|---:|---:|---:|
| First timer await, rounds 2–26 | 90 | 74 | 17,760 | 5,000 | 1,900 |
| Short 16-item stream, per item | 3.563 | 4.625 | 1,110 | 500 | 210 |
| Steady 512-item stream, per item | 1.697 | 1.718 | 412 | 300 | 130 |
| Nested stream, per item | 28.375 | 27.0005 | 6,480 | 2,000 | 500 |
| Generator, per item | 0.086 | 0.090 | 21.6 | — | 16 |
| Second warm empty iteration | 12.5 | 16 | 3,840 | — | — |
| Alternating ready sites | 21.212 | 5.137 | 1,233 | — | — |
| Varying stream | 1.796 | 1.842 | 442 | — | — |
| Direct call | 0.1113 | 0.1172 | 28 | — | — |
| Bare await | 1.2090 | 1.1973 | 287 | — | — |
| Ready helper | 0.9063 | 0.9102 | 218 | — | — |

The ready helper took 7.77 times the direct call time. It still pays
for an observable continuation. The short stream cost 17 µs more for
all 16 items. The warm empty iteration triggered a regression flag.
The 74 µs figure excludes round 1. In that first round the same timer
case rose from 488.5 to 501.5 µs. Other first-round flags covered
the control suite's first await, varying stream and timer handoff,
plus the 32-byte JSON parse. A single cold round does not establish
a distribution. The fresh calibration repeat ratio was 1.00166.

| Candidate/control geometric mean | Extended | Async | Changing controls | Calls |
|---|---:|---:|---:|---:|
| 67, retained | 0.97275 | 1.02615 | 0.77833 | 1.01512 |
| 68, isolated trial | 1.00852 | 0.97967 | 0.77682 | 1.02124 |
| 67 change in app plus asset bytes | +3,664 | +3,616 | +1,808 | +3,696 |

Session 68 outlined the pair check and shared the quota checks.
The four trial binaries saved 80–144 bytes over 67. The first timer
await reached 65 µs and nested iteration reached 26.719 µs. The short
stream remained at 4.625 µs and the warm second iteration reached 18.5
µs against its 13 µs control. The 32-byte typed JSON control rose by
0.14 µs. Keep this trial out of the branch. The two trial Rust runs
passed 226 and 229 focused cases. The trial repeated timing alone.
All three sessions confirmed Display restoration.

### Measured placement and scheduler checks

In session 67 the same function and PC used a separate frame in all
25 samples. The dense frame retained 752 bytes but needed no sparse
restore. Average instrumented restore fell from 20,226 to 13,281 cycles
and parent park from 13,247 to 8,615. The separate frame avoids
retaining an oversized caller arena beyond the job. The unprofiled nested iteration time moved from
28.375 to 27.0005 µs per item. The profiled extended image had 262,927
bytes minimum free internal memory and 48,160 bytes minimum free main
stack. Its offline worker counterpart took 3,761 µs for the first
interface query and a median 2,643 µs (p10–p90 2,631–2,656).

The reset interrupted the suspended stream. Its replacement ran 34,183
batches of 16,384 ready awaits plus a timer over 601.010 seconds without
a watchdog fault. The kit confirmed Display restoration.

| Workload | Minimum internal free B | Minimum stack free B | Sampled minimum PSRAM free B | App plus assets change B |
|---|---:|---:|---:|---:|
| Smart Hub | 48,871 → 48,871 | 50,456 → 49,640 | 7,836,876 → 7,836,876 | +2,688 |
| Timers | 286,091 → 286,091 | 51,176 → 49,992 | 8,386,192 → 8,386,192 | +7,904 |
| Widgets | 79,451 → 79,451 | 50,824 → 49,640 | 8,089,740 → 8,089,740 | −1,216 |

In addition to the unchanged examples above, isolated diagnostic builds
replaced only the tab/page handlers with async callbacks. Each handler
enqueued a Promise peer, awaited a ready value, waited for a 1 ms timer
and selected the page. The board emitted input → peer → ready → selected
for Widgets 1, 2, 0 and Smart Hub 1, 0, 2, 0. These were injected console
events. They exercise the native UI bindings and callback path without
measuring physical touch latency.

### Correctness checks

- The combined implementation passed 109 tests over 18 focused suites,
  including Node ordering, LLVM, interpreter, native completion and reset.
  After the placement change 48 AOT checks, 228 default runtime checks
  and 231 profiling/threading runtime checks passed. The feature runs
  overlap.
- The placement rerun passed all 20 focused checks. A separate fixed
  and budgeted execution test compared two blocked observers and a
  competing ready peer with Node. Eighteen stack planning checks and
  two focused firmware section-reader checks passed. Keep the full
  workspace suites for the final integration stage.
- Reproduce the host checks with `tests/ng8-ready.test.mjs`,
  `tests/ng8-iterators.test.mjs`, `tests/async-ready-order.test.mjs`,
  `tests/typed-await-registers.test.mjs` and their focused companions.
  Device configs and raw traces are local under `out/board-kit` and
  `out/waves/ng8-combined-{66,67,68}/verify`. No firmware, credentials
  or board identifiers are checked in.

### Offline Music on ES3C28P

The diagnostic used identical source files adapted from Music in two
isolated build directories. Both builds opened the ES8311 at volume
zero, kept the Canvas, spectrum and UI, and streamed the one bundled
WAV through the resource API. Neither image linked filesystem or
network support. The desktop fixture exercise used the earlier two
revisions. The on-device comparison used the original control and the
final placement revision.

At the button callback, timestamp a click and queue a resolved
Promise reaction. Log the interval to that reaction and separately to
the point at which the playback loop observes the request. Send seven
console clicks on the play control three seconds apart. Let playback
reach drain after the last resume. Both images produced all seven pairs
of markers, three pauses and a drain, without logged errors. These
times exclude physical touch acquisition. Each sample includes whatever
rendering, PCM work and logging the owner did before the marker.

| Interval in ms, seven observations | Control | Candidate |
|---|---:|---:|
| Median callback to peer | 43.192 | 43.316 |
| First callback to peer | 355.489 | 358.428 |
| Median callback to playback loop | 42.929 | 51.671 |
| First callback to playback loop | 114.727 | 118.723 |

These timings use the reverse-order run without periodic serial reports.
In the initial control-first run, three-second profile reports competed
with the clicks. The median time to playback rose to 151.149 and 151.923
ms respectively. Neither run establishes an improvement in responsiveness.
The profiled internal low water mark was 48,359 bytes on both images and
the main stack minimum went from 34,224 to 33,904 free bytes. Application
plus assets grew by 3,552 bytes. The driver exposes no PCM DMA underrun
counter. Successful drain does not measure underruns. Do not infer
audible continuity from a muted track or the compressed decoder counter.

## NG8 ready calls on ES3C28P

Session 64 measured `a159edd9a` and `aef51aaa1` on COM46 at
240 MHz. The candidate includes small pure helper inlining and scalar
await type propagation together. The [call probe](../../examples/benchmark/src/async-calls.ts)
carries the same changing integer through 256 dependent steps and checks
all four results. Timing starts after entering the owner turn. These are
inclusive times for the whole step, including its arithmetic. They
exclude the initial suspension and device I/O.

| Step | Control µs | Candidate µs | Candidate cycles |
|---|---:|---:|---:|
| Inline expression | 0.1270 | 0.1328 | 31.875 |
| Direct helper | 0.0859 | 0.1094 | 26.25 |
| Await scalar expression | 14.3008 | 1.2070 | 289.69 |
| Await ready helper | 17.4746 | 0.9023 | 216.56 |

The ready helper was 19.37 times faster than before. It still took
8.25 times as long as the direct helper in the same image. Both middle
captures reported 0.90234375 µs for the ready helper. The direct helper
itself rose 0.0234 µs, below the 0.1 µs absolute threshold. The generated
Xtensa IR for the two timed awaits uses a native scalar continuation
(mode 5) and contains the ordinary spill path on a scheduling decline.
The ready helper has no remaining async child call at that site. Each
await still observes scheduling, ownership and checkpoint rules.

### Comparison limits

Session 63 used the short call probe alone. Both reference attempts
failed the 0.5% repeatability check. A one-microsecond difference over
all 256 inline steps moved the median from 33 to 32 µs. Neither attempt
measured a candidate. Session 64 used the existing extended suite for
calibration, with the short probe as a separate comparison. All
tolerances stayed unchanged. Both suites ran control, candidate,
candidate, control, using rounds 2 through 26. The fresh extended
reference repeat ratio was 0.998508. The run's control to reference
and control repeat ratios were 0.999161 and 1.000852.

**The call comparison passed. Overall analysis failed.** The call
geometric mean ratio was 0.27600. Extended was 1.00502 despite its
round time falling from 75.1405 to 74.9185 ms. The nested iterator
rose from 27.6875 to 27.938 µs per item (6,705 cycles against 500).
The generator rose from 0.086 to 0.090 µs (21.6 cycles against 16).
The 1 KiB typed JSON median rose from 40.828 to 42.883 µs with
overlapping ranges. Keep this under observation alongside first-use
flags for small Set insertion, small Map cursor creation and 128-byte
raw JSON. This run did not remeasure first, short or sustained streams.

The call image went from 518,944 to 516,944 application bytes.
Extended went from 714,304 to 714,320. There are no RAM or stack
results from this probe. Both sessions restored Display. Keep
`out/waves/ng8-calls-64/verify` and `out/board-kit/ng64-pass1.json`
locally for the raw evidence.

## NG8 continuation timing on ES3C28P

Session 62 compared `2250fc012` with the NG4 control `1809c5cac` on
COM46 at 240 MHz. The later emitter fix in `68de0580f` reproduced the
candidate IR during host verification. It had no additional eligible
calls in these images. The numbers below describe the originally
flashed images. The later scalar helper probe is a separate experiment.

| Operation | Control µs | Candidate µs | Cycles | Limit |
|---|---:|---:|---:|---:|
| First ready await | 83.5 | 87 | 20,880 | 1,900 |
| Short stream, per item | 3.344 | 3.594 | 862.56 | 210 |
| Sustained stream, per item | 1.767 | 1.715 | 411.6 | 130 |
| Nested stream, per item | 25.9065 | 27.6565 | 6,637.56 | 500 |
| Generator, per item | 0.141 | 0.086 | 20.64 | 16 |
| Warm empty stream | 15 | 15 | 3,600 | — |
| Alternating sites | 26.786 | 24.409 | 5,858.16 | — |
| Varying producer | 39.877 | 1.799 | 431.76 | — |
| Timer handoff including requested delay | 1,777.8125 | 1,874.969 | 449,992.56 | — |

The four captures per suite used control, candidate, candidate, control
order and rounds 2 through 26. Candidate/control geometric means were
0.98168 for extended, 1.02815 for async and 0.53447 for async-controls.
**All five cycle limits remain open.** The analysis rejected this run.
The extended round rose from 73.3845 to 75.0655 ms. Raw JSON parsing
at 32 bytes rose from 19.2815 to 19.508 µs. The timer handoff also
triggered a regression flag. Keep the varying producer result separate
from the cost of starting or resuming an ordinary operation.

### Platform and continuation costs

Separate profiling images sampled 25 first awaits in the timer callback
at function 1 PC 27. None entered the platform wait. The 24 later
samples averaged 29,932 cycles inside the instrumented ready operation.
The due check itself still runs. The cost of instrumented code cannot
be compared directly with the production medians.

For the nested stream at function 5 PC 59 the 25 later samples gave
these averages. The platform observation covers a separate time interval
from restoring the selected task. Avoid summing these into a production
latency estimate.

| Measured phase | Mean cycles |
|---|---:|
| Initial decline | 4,250 |
| Scalar writeback | 1,204 |
| Park child | 37,387 |
| Park parent | 10,077 |
| Platform checkpoint | 13,507 |
| Restore child | 13,593 |
| Enter child | 10,134 |

The largest measured interval was child parking. Investigate scheduler
registration and frame storage before changing the platform. Real
suspension must still give the caller and earlier jobs their turns.

### Resources and capture integrity

| Image | Application bytes, control → candidate | Minimum internal bytes free | Minimum main stack bytes free |
|---|---:|---:|---:|
| Extended | 707,824 → 714,304 | — | — |
| Async | 514,512 → 521,648 | — | — |
| Async controls | 600,864 → 554,096 | — | — |
| Smart Hub | 1,011,808 → 1,018,800 | 48,871 → 48,871 | 51,480 → 50,648 |
| Timers | 574,416 → 590,048 | 286,163 → 286,091 | 52,872 → 51,176 |

Smart Hub page changes and Timers ran successfully. Sampled free
PSRAM minima were unchanged. The run did not measure touch latency.
The historical local capture was unavailable. The first new reference
attempt could not restore Display because the pinned worktree lacked
its release emitter. After building the matching verifier, the fresh
reference in `ng8-continuations-62/baseline2` passed and restored Display.
The independent `verify` run measured 0.999845 against that same-day
reference and 0.999122 for the control repeat. Display restoration was
verified again. This does not establish cross-day stability.

## NG8 private handoffs on ES3C28P

Session 60 compared `653a570a4` with `1809c5cac` on COM46 at 240 MHz.
The four uploads per suite ran in control, candidate, candidate,
control order. The table shows median microseconds over rounds 2 to
26, followed by the candidate's equivalent cycles. Lower is faster.

| Case | Control | Candidate | Cycles | NG8 limit |
|---|---:|---:|---:|---:|
| First await of the empty iterator | 83.5 | 81 | 19,440 | 1,900 |
| Short stream, 16 values | 3.313 | 3.625 | 870 | 210 |
| Sustained stream, 512 values | 1.768 | 1.6455 | 394.92 | 130 |
| Nested for-await, 16 values | 26 | 28.0625 | 6,735 | 500 |
| Generator for-of | 0.141 | 0.117 | 28.08 | 16 |
| Second empty iterator in one invocation | 14.5 | 10.5 | 2,520 | diagnostic |
| Alternating ready sites | 27.0355 | 24.0455 | 5,770.92 | diagnostic |
| Varying producer | 39.881 | 1.829 | 438.96 | diagnostic |
| Timer handoff | 1,776.188 | 1,863.9065 | 447,337.56 | diagnostic |

The extended, async and async-controls candidate/control geometric
means were 0.9866, 0.9959 and 0.5004. All five cycle targets remain
open. Short and nested streams slowed down. The measured increases for
the timer handoff, parsing 32 bytes of JSON and typed parsing of 1024
bytes were 87.7185, 0.25 and 0.4765 microseconds. The first empty
iterator in the startup round rose from 456.5 to 482 microseconds.
Avoid generalizing the 21.8x gain on the varying producer to other
iterators or to applications waiting on real I/O.

### Where the work remains

In the linked extended image, the compiler inlined the private producer.
The steady loop adds and compares integers, with one await per step and
one final completion. The first await of the child starts without a
scheduler turn. A decline spills four scalar slots. The caller must
park and allow previously registered work to run. The first resume
restores five native inputs. The measured interval includes this
handoff and any owner deadline reached during the preceding work.
Timing ends before the child returns its final result to the caller.
The interval for 16 values was 449 microseconds. That total cannot
be attributed to the scheduler, storage, or cache behavior alone.

Session 58 (`7a8348a8e`) measured 29.4065 microseconds per nested item
against 26.0315. Session 59 (`92c57bcea`) tried a separate transfer for
already owned frames. Nested latency reached 31.344 against 25.969,
and the fallback stack grew. Session 60 removed that duplicate path,
kept the wider frame coverage and bypassed the general merge only for
one eligible job with its parent parked. The two possible queue orders
are checked against the ordinary selection oracle.

### Evidence and limitations

In session 60, the extended application grew from 707,824 to 712,672
bytes and async from 514,512 to 520,144. The varying-input control
image fell from 600,864 to 552,496. The linked await payload helper
used 272 bytes of stack in extended and 304 in async, down 80 bytes
in each. The owner poll frame remained 960 bytes. Each helper size
describes a single frame. Worker planning now charges the largest
live await helper chain once.

Session 58 also ran Timers and Smart Hub page changes. Minimum free
internal bytes were 286,163 to 286,091 and 48,871 to 48,871.
Minimum free main stack went from 52,872 to 52,824 and 51,288 to
51,432 respectively. Sampled PSRAM minima were unchanged. These
workloads preceded the final queue change. No touch latency was measured.

Session 60's initial control repeat exceeded 0.5%. A second attempt
failed the historical check. The configuration had used the previous
candidate capture. Both attempts stopped before candidate timing.
The accepted session used the verified previous control at index zero.
Its historical and repeat ratios were 1.000369 and 1.000371.
Rechecking sessions 58 and 59 against the correct historical controls
gave 0.999589 and 1.000161. No thresholds changed. The accepted
session is `native-integration-60/control-pair`. Display restoration was
verified after each accepted run.

### What the counters show

Session 61 used the same execution sources with the diagnostic
tooling in `a75f2d422`. The uninstrumented nested measurement
repeated at 28.0315 versus 25.938 microseconds. Separate diagnostic
images ran on COM46 and the kit verified Display restoration. The
counts below come from those instrumented runs.

| Observation | Extended | Async |
|---|---:|---:|
| Fast repeats | 410 | 13,488 |
| General repeats | 6 | 240 |
| Between-job checks, count | 84 | 370 |
| Between-job checks, total cycles | 425,333 | 94,170 |
| Queue picks, count | 104 | 105 |
| Queue picks, total cycles | 149,748 | 140,084 |
| Collection checks on admitted general continuations, total cycles | 46,665 | 309,500 |

In extended, 26 rounds each deliver 16 values and require 17 waits.
The first wait starts outside the owner's turn in each child.
Of the remaining 416 waits, 98.6% used the fast path. The first
attempt can decline and reenter with spilled inputs. Counting both
attempts as separate logical waits would overstate the number of jobs.

The extended profile spent about 5,064 cycles per between-job check
compared with 255 for async. Those checks can include an overdue
platform checkpoint. They span the whole profile, including work
outside the measured loop. Queue selection alone cannot account
for the gap. Do not add the counters to derive production latency.
Handoff-active includes useful code and logging. The existing counters
do not isolate the first spill, frame restoration or cache misses.

## NG8 on ES3C28P

At 240 MHz, compare each candidate with its own build of the NG4
control `1809c5cac`. Session 56 used `4751bea54`. Session 57 used
`ed5873ac3` with the shorter storage scan and checked scalar result.
Each session used control, candidate, candidate, control order on COM46.
These are median microseconds per operation over rounds 2 to 26.
The first row measures the first await of an empty iterator inside a
timer callback on each round. The first round is reported separately.

| Case | 56 control | 56 candidate | 57 control | 57 candidate | 57 cycles | NG8 limit |
|---|---:|---:|---:|---:|---:|---:|
| First await in timer callback | 83.5 | 84.5 | 83 | 85.5 | 20,520 | 1,900 |
| Short stream, 16 items | 3.344 | 3.563 | 3.344 | 3.438 | 825.12 | 210 |
| Sustained stream, 512 items | 1.766 | 1.758 | 1.767 | 1.768 | 424.32 | 130 |
| Extended for-await | 25.969 | 26.469 | 25.9065 | 26.7505 | 6,420.12 | 500 |
| Generator for-of | 0.141 | 0.141 | 0.141 | 0.125 | 30 | 16 |
| Alternating ready sites | 27.125 | 24.3335 | 26.9105 | 23.9695 | 5,752.68 | diagnostic |
| Varying producer | 39.875 | 1.869 | 39.883 | 1.840 | 441.60 | diagnostic |
| Timer handoff | 1,776.438 | 1,750.5005 | 1,774.844 | 1,780.844 | 427,402.56 | diagnostic |

The varying producer checks a changing sum over 512 items. Its first
step waits on a real timer every fourth round. Session 56 cut median
time per step by 95.3%. The 90th percentile fell from 44.2235 to
7.4325 µs. This gain applies to the private conditional producer.
It does not predict timer latency or the cost of an arbitrary await.

### Interpretation

Session 56 missed all five cycle targets. Its geometric mean ratios
(candidate over control, lower is faster) were 0.5149 for async
controls, 1.0239 for async and 1.0108 for extended. The short stream
rose 0.219 µs per item. Parsing 32 bytes of JSON rose from 19.25 to
19.6405 µs. The executable sections of the application object matched
byte for byte for async (7,052 bytes) and extended (29,058 bytes).
The linked runtime and addresses changed. This rules out a change in
the compiled loop body before linking, but does not identify the cause.

Session 57 also missed all five targets. The shorter scan reduced
the short-stream excess from 0.219 to 0.094 µs, inside the 0.1 µs
absolute tolerance. The generated discard checks scan at most 2 of
90 slots at both timer callback sites and 1 slot in the extended
iterator when a storage rescan is necessary. The varying producer
was 21.7 times faster than its paired control. Alternating ready
sites took 10.9% less time. The controls ratio was 0.5175.

The async ratio was 1.0195 and the extended ratio was 1.0034. These
miss the suite improvement rule. The first timer await took 2.5 µs
longer and extended for-await took 0.844 µs more per item. Set insertion
at 64 entries rose from 2.7815 to 3.047 µs and parsing 32 bytes of
JSON rose from 19.289 to 19.6015 µs. The report also flags first-use
costs for Map and Set operations, typed JSON and timer handoff. Do not
attribute any of these changes to the scan alone. Cold code placement
and the other implementation changes are part of the same comparison.

### Verification and resource use

Session 56 also ran Timers and Smart Hub on both builds. Smart Hub
used scripted page changes. The memory figures below are in bytes.
Physical touch latency remains unmeasured. Neither
suite measures a native asynchronous peripheral.

| Workload | Minimum free internal RAM, control to candidate | Minimum sampled free PSRAM, both | Minimum free stack, both |
|---|---:|---:|---:|
| Timers | 286,163 to 286,091 | 8,386,192 | 52,872 |
| Smart Hub | 48,871 to 48,871 | 7,836,876 | 51,480 |

| Application image | 56 control | 56 candidate | 57 control | 57 candidate | External assets |
|---|---:|---:|---:|---:|---:|
| Async | 514,512 | 516,208 | 514,512 | 516,208 | 0 |
| Extended | 707,824 | 709,168 | 707,824 | 709,168 | 0 |
| Async controls | 600,864 | 548,816 | 600,864 | 548,800 | 0 |
| Timers | 574,416 | 576,096 | - | - | 0 |
| Smart Hub | 1,011,808 | 1,008,256 | - | - | 1,274,644 |

Both sessions restored Display and verified the live snapshot.
Local plans are in `out/n1/ng56.json` and `out/n1/ng57.json`.
The board kit stores evidence in each
`out/waves/native-integration-<session>/verify/report.md`.
Keep raw captures and device identity files local.

## NG4 on ES3C28P

The two 240 MHz sessions on COM46 used `2ebfe51c9` as the NG3 control.
Session 54 tested `35ae713b5`. Session 55 tested `1809c5cac` after
moving payload handling out of the first discarded await's stack frame.
Each session used control, candidate, candidate, control order. Times
are medians over rounds 2–26, in µs per operation. Each session used
its own paired control. First-round startup is separate.

| Case | 54 control | 54 candidate | 55 control | 55 candidate | 55 cycles | NG4 limit |
|---|---:|---:|---:|---:|---:|---:|
| First await in a timer callback | 81.5 | 86.5 | 81 | 82 | 19,680 | 5,000 |
| Short stream | 4.5315 | 3.5315 | 4.563 | 3.375 | 810 | 500 |
| Sustained stream | 2.079 | 1.776 | 2.082 | 1.780 | 427.2 | 300 |
| Extended for-await | 27.188 | 25.938 | 27.188 | 25.844 | 6,202.56 | 2,000 |
| Alternating ready sites | 27.768 | 26.4645 | 27.714 | 26.964 | 6,471.36 | no more than 2% slower |
| Varying producer | 39.259 | 39.613 | 39.262 | 39.880 | 9,571.2 | diagnostic |

**Both analyses returned 1. All four original cycle limits remain
open.** Session 55 cut short-stream time by 26.0% and sustained time by
14.5%. The first timer await rose 1 µs. Cold startup rose from 446 to
458 µs. Alternating awaits improved by 2.7%. The async suite's
geometric mean ratio was 0.8618 and the varying control suite's was
0.9977. The latter also flagged cold starts for first await, varying
steps and handoff. Native peripheral round-trip time remains unmeasured
because these images use no asynchronous peripheral.

### Scheduler decisions

- Keep separate admission for discarded results. The linked
  `uvm_aot_await` entry went from 80 to 48 bytes of stack. In session 55
  `await_general` went from 384 to 80 bytes. The payload path still
  needs a separate 384-byte frame in addition to the dispatcher. These
  entry sizes describe individual stack frames. Peak use depends on
  the call chain.
  The benchmark callback previously restored 12 slots.
  It now selects 5, 6 or 2 depending on the resume position. Its frame went from 272 to 192 bytes.
- Retain normal waiter selection. In session 54 the isolated probe
  spent 388,545 of 12,311,106 active handoff cycles on selection
  (3.16%, below the 10% threshold). The varying producer still had
  13,286 general repeats. Its release phase used 28,859,217 cycles
  across 14,170 samples. Prioritize the guarded producer, capture
  access and dead-slot cleanup when working on NG8. Preserve rejection,
  iterator close, and the turn between a producer and its consumer.
- Keep production code in flash. The session 54 placement trial used
  688 bytes of IRAM out of the 4 KiB cap. Flash to IRAM times were
  81 to 75 µs for first await, 3.438 to 2.188 for short and 1.752 to
  1.748 for sustained. First and sustained missed the required 10% and
  3% gains. There is no production placement approval.
- Session 55's extended round fell from 73.6175 to 73.1775 ms but
  its geometric mean ratio was 1.0284. Retain the insertion regressions
  for investigation. Set add at 8 entries rose from 9.25 to 11.125 µs.
  At 64 entries Map set rose from 3.242 to 3.508 µs and Set add from
  2.547 to 2.844 µs. The first round also flagged Map set and Map key
  iteration at 8 entries. Session 54 already flagged Set add at 8.
  The session 55 collection function's LLVM text matched exactly.
  The Xtensa instruction sequences in that function and both insertion
  helpers matched after normalizing addresses and literal loads. The
  helper addresses shifted by 516 bytes. This does not establish why
  the timings changed.

### Verification and resource use

Both sessions reset a suspended timer generation, verified the state
transition from 1 to 0 and reached state 2 without a watchdog trigger.
The replacement callbacks completed 3,141 batches in 601.161 seconds
and 3,079 in 601.112 seconds. Each batch checked 16,384 ready awaits
and suspended on a timer. The kit restored Display and checked a live
snapshot after each session.

Session 54 matched the profiled instruction counts for main (102,878),
extended (250,115 and 369) and async (27 and 10,239). Timers reported
401,372 and 401,361 µs with three ticks and cleanup. Both builds
visited Widgets tabs 1, 2 and 0 and Smart Hub pages 1, 0, 2 and 0.
The controls sent console input and verified state snapshots. They
do not measure physical touch latency.

| Session 54 workload | Minimum internal free, both | Minimum sampled PSRAM free, both | Minimum free main stack, control to candidate |
|---|---:|---:|---:|
| Timers | 286,163 | 8,386,192 | 52,872 to 52,872 |
| Widgets | 79,451 | 8,089,740 | 53,528 to 53,720 |
| Smart Hub | 48,871 | 7,836,876 | 51,288 to 51,480 |

All sizes are bytes. Session 55 compared the three timing suites
and reran the reset and watchdog check. Application measurements,
placement, profiles and on-board instruction counts apply to session
54 only. The board kit excludes audio workloads. Music still needs
a separate muted offline latency and underrun comparison.

| Image | NG3 application | Session 54 application | Session 55 application | External assets |
|---|---:|---:|---:|---:|
| Async | 514,256 | 514,272 | 514,512 | 0 |
| Extended | 707,360 | 707,600 | 707,840 | 0 |
| Async controls | 600,336 | 600,496 | 600,864 | 0 |
| Timers | 574,272 | 574,128 | — | 0 |
| Widgets | 990,368 | 986,688 | — | 949,180 |
| Smart Hub | 1,007,808 | 1,007,808 | — | 1,274,644 |

Local evidence lives under `out/waves/native-integration-54/verify`
and `out/waves/native-integration-55/verify`. Keep USB identifiers,
raw captures and the configs `out/n1/ng54.json` and `out/n1/ng55.json`
private. Both used the original NG4 gates in
[the template](../../tools/board-kit.example.json), extended first
with the historical session 53 candidate, then async and async-controls.
The latter uses rounds 2–26 and ends at `BENCH 27 async-native-rt-us`.
Use new freeze and session names for repeat measurements.

## NG3 on ES3C28P

Session 53 on 2026-12-18 compared `2ebfe51c9` against the NG1 control
`1dec344fc` at 240 MHz on COM46. This comparison includes all work since
NG1. It cannot isolate the gain from the last NG3 patch. The board ran
the paired images in ABBA order. Medians use rounds 2–26. The historical
and repeat control ratios were 1.000088 and 1.000226.

**All six original NG3 limits passed. The integrated report passed
four of six.** The integrated kit uses the tighter Map and generator
iteration limits. Keep those limits and the first-use flags open.
The analyzer returned 1. This session gives no device approval for D7.

| Operation | NG1 µs/op | Candidate µs/op | Cycles/op | Original NG3 limit | Integrated limit in session 53 |
|---|---:|---:|---:|---:|---:|
| Array push/pop | 1.111 | 0.124 | 29.76 | 60 | 60 |
| Clock read | 2.340 | 1.204 | 288.96 | 330 | 330 |
| String equality | 1.308 | 0.164 | 39.36 | 90 | 90 |
| Map iteration, 256 entries | 2.743 | 0.465 | 111.60 | 530 | 25 |
| Generator iteration | 0.188 | 0.109 | 26.16 | 36 | 16 |
| Sustained ready await | 2.213 | 2.091 | 501.84 | 590 | 590 |

The [original limits](native-gap-analysis.md#5-the-final-plan)
cover six cases. Earlier integrated summaries counted four and omitted
string equality and sustained await from the NG3 row. The equivalent
result on those four is 2/4. Later stages also have separate limits,
including 130 cycles for sustained await in NG4.

Candidate/control geometric means were 0.3324 for main, 0.3630 for
extended and 0.9802 for async. No steady-state cases were flagged.
First-round async startup rose from 415 to 452 µs and short awaits
from 7.938 to 10.188 µs. Subsequent medians were 87.5 → 86 µs and
4.438 → 4.500 µs. Preserve these first-round measurements when
checking the NG4/NG8 scheduler.

### Changing inputs

All 27 rounds of [vary.ts](../../examples/benchmark/src/vary.ts) passed
their checksums. The standalone measurements include the loop and
have no corresponding NG1 control. They miss the first three
[wave 2 changing-input targets](design/wave2-plan.md#gates-inclusive-cycles-unless-stated).
Keep them separate from the paired medians.

| Case | µs/op | Cycles/op | Wave 2 limit |
|---|---:|---:|---:|
| Varying depth and calculated push value | 8.763 | 2103.12 | 70 |
| Constructed strings and changing match | 7.294 | 1750.56 | 120 |
| Clock deadline | 4.512 | 1082.88 | 360 |
| Map iteration | 0.662 | 158.88 | Report only |
| Generator iteration | 0.084 | 20.16 | Report only |

The candidate IR and linked code explain why the paired loops
cannot predict the changing cases.

- In `stackTest` the receiver is staged before computing the input.
  Reading the captured `round` and evaluating XOR at PCs 42–43 keeps
  the push at PC 44 outside the proven pair. Function 2 in the linked
  varying image has six unconditional calls per trip at
  `0x420507ae–0x42050861`. Costs stayed near 8.76 µs at all four
  depths. Extending forwarding requires a checked scalar producer,
  stable receiver and root proofs. Merely accepting a new instruction
  pattern would read an uninitialized native slot.
- In `stringTest` the equality check already uses `uvm_str_eq`.
  Repeated cell reads, index conversion and the checked list read
  precede it. Prove the cell stays unchanged and preserve invalidation
  on writes and reentry before reusing the scalar.
- In `clockTest` the clock and difference are native i64. The
  dynamic deadline comparison still flushes and calls
  `uvm_aot_primitive_scalar` at PC 11. A future specialization needs
  the exact argument width with a checked fallback.

### Correctness and resource use

- The three bounded one-round fixtures produced identical instruction
  totals per command across the interpreter, fixed host AOT and
  profiled test firmware. Main gave 102,878.
  Extended gave 250,115 and 369. Async gave 27 and 10,239.
  Timing images omit these control commands.
- All 256 dual-core trials passed. Each placement (internal and
  PSRAM) ran 16 trials per mode with and without PSRAM traffic.
  Cancellation or expiry alone took at most 12 µs to observe. Races
  retained both flags. When both were visible to the owner,
  expiry took priority. Including timer trials
  the maxima were 43 µs internal and 44 µs in PSRAM. These are observed
  latencies for the application control word. The instruction bound
  comes from the checkpoint analysis. No hardware watchdog reset was
  required. Fatal worker failure interrupted the owner loop.
- In the previous linked extended image the private cursor wrote
  the PC at `0x4206ef47` on every row. In the candidate the cached
  loop in `uvm_aot_fn_7` at `0x4206f386–0x4206f3a0` has no store.
  The acquisition and exhaustion path retains the write at
  `0x4206f3a9`. The countdown still charges 14 per row and publishes
  PC 23 at the checkpoint.
- Both profiled Widgets images showed Analytics, Shop and Profile
  after injected input. The minimum free internal memory rose from
  57,743 to 79,451 B. Minimum spare main stack fell from 54,160 to
  53,672 B. Minimum sampled free PSRAM stayed at 8,089,740 B. These
  snapshots do not measure physical touch latency.

| Image | NG1 firmware B | Candidate firmware B | Assets B on each side | Total increase B |
|---|---:|---:|---:|---:|
| Main | 707632 | 732304 | 0 | 24672 |
| Extended | 665328 | 707360 | 0 | 42032 |
| Async | 495600 | 514256 | 0 | 18656 |
| Profiled Widgets | 957696 | 986688 | 949180 | 28992 |

Only the sealed `confirm` session contributes to these results. It
contains 15 images and 23 captures. The runner restored Display and
verified its snapshot. Keep the local configuration and captures
together. To replay the analysis without flashing, run
`node tools/board-kit.mjs analyze --config out/n1/ng53.json --session confirm`.
The report is in `out/waves/native-integration-53/confirm/report.md`.
The incomplete `verify` and `verified` attempts are excluded.

## Extended on 47e3f8a1d

Session 52 compared `47e3f8a1d` with `1dec344fc` on the ES3C28P at
240 MHz. Replaying the paired captures from
`out/waves/native-integration-52/verify` with `out/n1/ng52.json`
confirmed commit and image pins, configuration, hashes, ordering,
timing results and Display restoration. Historical and repeat control
ratios were 1.001763 and 0.999014. Each passed with a flag for
`json-parse-1024B`. No first-use or steady candidate flags against
the control. The extended round took 73.994 ms versus 96.8655 ms.
The case geometric mean ratio was 0.379186. The previous candidate
took 73.534 ms in a separate session. No overall speedup relative to
that candidate is established.

| Operation | Session 51 µs | Session 52 µs | Paired control µs | Cycles | NG7 limit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Map set, 8 | 19.625 | 18.25 | 26.375 | 4380 | 1620 |
| Set add, 8 | 10.25 | 9.625 | 16.1875 | 2310 | 1340 |
| Map set, 256 | 1.736 | 1.6915 | 11.57 | 405.96 | 450 |
| Set add, 256 | 1.535 | 1.551 | 8.066 | 372.24 | 350 |
| Map get, 256 | 0.377 | 0.366 | 1.037 | 87.84 | 50.25 |
| Map has, 256 | 0.2215 | 0.219 | 0.959 | 52.56 | 40.75 |
| Set has, 256 | 0.2255 | 0.2305 | 0.979 | 55.32 | 43.25 |
| Map for-of, 256 | 0.474 | 0.473 | 2.741 | 113.52 | 25 |
| Set for-of, 256 | 0.366 | 0.342 | 2.408 | 82.08 | 15 |
| Map keys next, 256 | 0.309 | 0.305 | 2.703 | 73.2 | 100 |

Analysis exited 1. Two of 23 extended requirements passed. Adding the
array push/pop result from session 50 gives three of 15 NG7 targets
across pins. Main, async, changing-input controls, peak RAM and stack
were outside session 52. The eight-key Set interval was 9.125–10.375 µs
(p10–p90), still above session 50. Keep this regression open.

The linked Map loop at 0x4206ef56 decrements the live count in a
register. Growth still uses a single 126-byte `extend_charge` function.
The generated dense word lookup checks stride 16 once at PC 124.
Membership at PCs 192 and 259 writes native booleans directly.
Extended firmware shrank 544 bytes from session 51 to 706,224.
Display remained 1,667,856 bytes. Both had zero external asset bytes.

## Extended on b8a857b7b

Session 51 used `out/n1/ng51.json` on the ES3C28P at 240 MHz. Replaying
`out/waves/native-integration-51/verify` verified pins, capture hashes,
paired binary identities, order, comparison and Display restoration.
Historical drift was 1.000819 (one JSON parse flag) and repeat drift
was 0.998349. Both passed. There were no candidate first-use or
steady-state flags against the paired `1dec344fc` control. The extended
round took 73.534 ms against 96.883 ms. The geometric mean ratio was
0.378949. The analysis returned 1 because only two of its 23 limits
passed, Map insertion and Map keys next at 256. This run did not
measure the main suite, async suite, peak RAM or stack.

| Extended operation | Session 50 µs | Session 51 µs | Paired control µs | Cycles | NG7 limit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Map set, 8 | 19.0625 | 19.625 | 26.0625 | 4710 | 1620 |
| Set add, 8 | 8 | 10.25 | 16.0625 | 2460 | 1340 |
| Map set, 256 | 1.926 | 1.736 | 11.594 | 416.64 | 450 |
| Set add, 256 | 1.6505 | 1.535 | 8.088 | 368.4 | 350 |
| Map get, 256 | 0.375 | 0.377 | 1.035 | 90.48 | 50.25 |
| Map has, 256 | 0.2185 | 0.2215 | 0.959 | 53.16 | 40.75 |
| Set has, 256 | 0.2275 | 0.2255 | 0.979 | 54.12 | 43.25 |
| Map for-of, 256 | 0.487 | 0.474 | 2.738 | 113.76 | 25 |
| Set for-of, 256 | 0.393 | 0.366 | 2.406 | 87.84 | 15 |
| Map keys next, 256 | 0.307 | 0.309 | 2.703 | 74.16 | 100 |

Session 50 is a separate run. The eight-key Set slowdown warrants
investigation even with a faster overall suite. Its p10–p90 interval
moved from 7.5625–8.625 to 10.0625–11.6875 µs. The fixed IR at PC 42
uses the equal-owner flag for Map. Set at PC 79 must assign the
previously different result owner on entry. The ELF no longer contains
`Table::insert_reserved_i32` as a separate function. The capacity charge
remains shared. Extended firmware grew 192 bytes to 706,768. Display
stayed at 1,667,856. Both had zero external asset bytes.

## Main and extended on a9ce86673

Session `out/waves/native-integration-50/verify` used `out/n1/ng50.json`
on the ES3C28P at 240 MHz. The firmware pin `a9ce86673` includes the
shared result-slot proof from `2816925ec` and first-row specialization
from `2d9427e19`. The generated IR now guards both receiver moves
at PCs 34 and 39 and executes the real insertion at 42. The same-session
control is `1dec344fc`. Replaying the captures checked commit pins,
configuration and capture hashes, binary identities, A–B–B–A order,
both ratios and the Display restore. Historical and repeat control
ratios passed at 0.999995 and 1.000413 with no flags.

| Suite | Control ms/round | Candidate ms/round | Geometric mean of case ratios |
| --- | ---: | ---: | ---: |
| Main | 1830.0645 | 1820.8185 | 0.332348 |
| Extended | 96.786 | 74.027 | 0.383616 |

No candidate case was flagged on first use or steady timing against
its own control. Six of 32 stage requirements passed across both
suites. Analysis exited 1 because the absolute cycle limits remain
unmet. Counts include separate stage requirements for the same case.
The standalone async suite and application RAM samples were outside
this run. Main and Display stayed at 733,008 and 1,667,856 bytes compared
with sessions 46 and 49 respectively. Extended grew by 960 bytes from
session 49 to 706,576. All three had zero external asset bytes.

### NG7 cycle targets on a9ce86673

Times are inclusive medians in microseconds per operation. The previous
column shows a separate candidate from main session 46 or extended
session 49. Use the paired control for acceptance. This comparison
measures both post-49 changes together.

| Case | Control | Previous | Candidate | Cycles | Target | Met |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Array index read | 0.310 | 0.097 | 0.097 | 23.28 | 9 | No |
| Array index write | 0.114 | 0.077 | 0.077 | 18.48 | 8.4 | No |
| Array push/pop | 1.111 | 0.125 | 0.124 | 29.76 | 36 | Yes |
| Array for-of | 0.398 | 0.145 | 0.145 | 34.80 | 12 | No |
| Array map inclusive | 1.779 | 1.367 | 1.322 | 317.28 | 94 | No |
| Map set, 8 | 26.0625 | 21.75 | 19.0625 | 4575 | 1620 | No |
| Set add, 8 | 16.125 | 10.875 | 8 | 1920 | 1340 | No |
| Map set, 256 | 11.568 | 4.311 | 1.926 | 462.24 | 450 | No |
| Set add, 256 | 8.068 | 1.6895 | 1.6505 | 396.12 | 350 | No |
| Map get, 256 | 1.033 | 0.383 | 0.375 | 90 | 50.25 | No |
| Map has, 256 | 0.9595 | 0.232 | 0.2185 | 52.44 | 40.75 | No |
| Set has, 256 | 0.979 | 0.2395 | 0.2275 | 54.6 | 43.25 | No |
| Map for-of, 256 | 2.74 | 0.459 | 0.487 | 116.88 | 25 | No |
| Set for-of, 256 | 2.404 | 0.324 | 0.393 | 94.32 | 15 | No |
| Map keys next, 256 | 2.705 | 0.299 | 0.307 | 73.68 | 100 | Yes |

For eight keys, Map get fell from 0.406 to 0.393 µs since session 49.
Map keys next rose from 6.125 to 6.3125 µs (paired control 7.25).
Recheck the small cursor cost and 256-entry for-of cases on the next
changing-input run. Peak RAM, stack use and comparisons with changing
C/C++ inputs still need separate measurements.

## Reserved integer rows on 1e3625297

The ES3C28P at 240 MHz ran only the extended suite on COM46. The
control was `1dec344fc`. Session `out/waves/native-integration-49/verify`
used `out/n1/ng49.json` and the same 23 timing requirements as session
48. A read-only replay verified the configuration hash, pins, binary
identities, capture hashes, A–B–B–A order, suite ratio and Display
restore. Historical and repeat drift ratios passed at 1.000347 and
1.000172. Both controls flagged the 1024-byte general JSON parse.

| Median µs per operation | Control this session | Prior candidate (48) | Candidate (49) |
| --- | ---: | ---: | ---: |
| Map set, 8 | 26.1875 | 23.500 | 21.750 |
| Set add, 8 | 16.125 | 11.375 | 10.875 |
| Map get, 8 | 1.370 | 0.739 | 0.406 |
| Map has, 8 | 1.107 | 0.376 | 0.2425 |
| Set has, 8 | 1.1255 | 0.3665 | 0.2465 |
| Map set, 256 | 11.570 | 5.141 | 4.311 |
| Set add, 256 | 8.068 | 2.510 | 1.6895 |
| Map get, 256 | 1.036 | 0.374 | 0.383 |
| Map has, 256 | 0.959 | 0.2235 | 0.232 |
| Set has, 256 | 0.979 | 0.227 | 0.2395 |
| Map for-of, 256 | 2.741 | 0.463 | 0.459 |
| Set for-of, 256 | 2.405 | 0.328 | 0.324 |
| Map keys next, 256 | 2.699 | 0.297 | 0.299 |

Compare the candidate with the same-session control for acceptance.
Session 48 is a separate run for context. The 256-key lookup cases rose
by 0.0085–0.0125 µs relative to that earlier candidate. The suite ratio
against control was 0.404622, with no candidate flags on first use or
steady runs. Round times were 96.8565 ms for control and 74.2925 ms
for the candidate (76.106 ms in session 48).

Only the 256-key projection met its absolute target, at 71.76 cycles
against 100. Analysis exited 1 for the remaining 22 gates. The extended
firmware was 705,616 bytes (+1,552), with zero external assets. This
run did not sample peak RAM, run main or measure the later receiver
alias change. The original generated IR resets the three lookup windows
at outer exits 142, 209 and 276, but retained copies at 34 and 39.

## First cursor projection on 3ad9b0f91

The ES3C28P ran the extended suite at 240 MHz on COM46. Session
`out/waves/native-integration-48/verify` compared `3ad9b0f91` against
`1dec344fc` in A–B–B–A order. Before sealing, `out/n1/ng48.json`
selected only extended and all 23 existing extended gates. Limits
were unchanged. Both control drift checks passed (0.999533 and
1.000285), with a 1024-byte JSON parse flag in both control checks.
Display was restored and verified. The configuration, commit pins,
binary identities and capture hashes matched during a second analysis.

| Keys | Control (µs/key) | Candidate (µs/key) | Candidate p10–p90 | Cycles/key |
| ---: | ---: | ---: | ---: | ---: |
| 8 | 7.250 | 6.125 | 6.000–6.250 | 1470 |
| 64 | 3.109 | 0.844 | 0.813–0.906 | 202.56 |
| 256 | 2.703 | 0.297 | 0.293–0.318 | 71.28 |

The eight-key regression cleared. First use also improved from 7.50
to 5.75 µs/key. The extended suite had no candidate regression flags
on first use or in rounds 2–26. Its geometric mean ratio was 0.431817
and its round time went from 96.9215 to 76.106 ms. These are comparisons
against the control. Session 47 used a different candidate and recorded
75.314 ms for its round.

**One of 23 absolute timing goals passed.** The 256-key case beat
the 100-cycle limit. Analysis returned status 1 for the remaining
22 requirements. Small Map insertion still used 5640 cycles against
1620, and async iteration used 6652.56 against 500. The full breakdown
is in the session's `report.md`. No main, standalone async or RAM
measurements were repeated. The extended firmware grew 400 bytes from
session 47 to 704,064 bytes. Display remained 1,667,856 bytes. Neither
image required external assets.

## Focused follow-up on 3ecdda04d

Session `out/waves/native-integration-47/verify` compared `3ecdda04d`
with `1dec344fc` on the ES3C28P at 240 MHz. Both drift checks passed
(historical 1.000652 and repeat 0.999861). The historical comparison
flagged 1024-byte JSON parsing. The kit restored and verified Display.

The session ran extended and async only. Its configuration retained
the main suite's gates, so combined analysis stopped at the missing
`main:array-push-pop`. There is **no combined verdict**. For each
recorded suite, the separate read-only analysis verified the original
configuration hash, restore capture, ABBA order, commits, binary and
capture hashes. It used `parseCapture` and `compareSuite` with the
original configuration. The table uses medians from rounds 2–26.

| Operation | Control (µs) | Candidate (µs) |
| --- | ---: | ---: |
| Keys, 8 (per key) | 7.250 | 8.250 |
| Keys, 64 | 3.117 | 1.203 |
| Keys, 256 | 2.703 | 0.395 |
| Escaping class store | 8.045 | 4.127 |
| Async iteration | 31.469 | 26.938 |
| First await | 88 | 78.5 |
| Short await | 4.438 | 4.375 |
| Sustained await | 2.213 | 2.120 |

Extended had a geometric mean ratio of 0.449215 and a round time
of 96.818 → 75.314 ms. The 256-key case met its 100-cycle target
at 94.8 cycles. The other 22 goals remain open. Eight keys still
regressed. Async had a ratio of 0.944447 with no steady regression,
but missed all six absolute goals. First-use flags remain for eight
keys, async iteration, first await and short await. Compared with
session 46 the extended image shrank 80 bytes, async grew 192 bytes
and Display grew 224 bytes. All three used zero external asset bytes.

## Public cursors and nested awaits on 225600929

The ES3C28P ran at 240 MHz with the standard ESP-IDF heap, await code
in flash and production receiver borrowing disabled. The board kit
verified all seven images and compared the control `1dec344fc` (A)
and `225600929` (B) in A–B–B–A order. The historical and repeat
control ratios were 1.000009 and 0.999998. The kit restored Display
and confirmed its controls in the console snapshot. No physical taps
were measured. Preserve `out/n1/ng46.json` and the sealed session
`out/waves/native-integration-46/verify` together.

**5 of 38 timing requirements passed.** Lower ratios mean less time
per operation. The board report uses inclusive medians from rounds 2
through 26. Whole rounds include setup and other work.

| Suite | Geometric mean B/A | Control round (ms) | Candidate round (ms) | Met |
| --- | ---: | ---: | ---: | ---: |
| main | 0.33334 | 1830.045 | 1803.108 | 5 / 9 |
| extended | 0.45931 | 96.748 | 75.817 | 0 / 23 |
| async | 1.01219 | n/a | n/a | 0 / 6 |

The previous candidate ran in a separate session. Its column helps
locate changes but cannot isolate the effect of a single commit.

| Operation | Previous d6622d318 (µs) | Control (µs) | Candidate (µs) |
| --- | ---: | ---: | ---: |
| string-concat | 1.593 | 2.155 | 0.109 |
| map-set-8 | 23.625 | 26.3125 | 23.75 |
| set-add-8 | 14.625 | 16.0625 | 13.0625 |
| map-keys-next-8 | 8 | 7.3125 | 10.0625 |
| map-keys-next-64 | 2.4455 | 3.117 | 1.328 |
| map-set-256 | 5.201 | 11.57 | 5.141 |
| set-add-256 | 2.699 | 8.0665 | 2.551 |
| map-for-of-256 | 0.488 | 2.741 | 0.462 |
| set-for-of-256 | 0.356 | 2.406 | 0.338 |
| map-keys-next-256 | 1.863 | 2.701 | 0.428 |
| class-local-read | 0.082 | 0.105 | 0.086 |
| class-escaping-store | 4.18 | 8.035 | 4.152 |
| json-parse-1024B | 43.3985 | 48.8515 | 44.25 |
| json-typed-1024B | 40.719 | 46.1955 | 40.5545 |
| generator-for-of | 0.117 | 0.188 | 0.125 |
| async-for-await | 32.969 | 31.469 | 29.2505 |
| async-first-us | 86.5 | 88 | 85 |
| async-short-us | 4.5 | 4.438 | 4.969 |
| async-steady-us | 2.163 | 2.213 | 2.122 |

The string join met its timing target at 26.2 cycles per operation.
The longer public cursor loops improved. Opening the window for eight
keys cost more than it saved. The report flagged `map-keys-next-8` for
a steady regression. Short async also rose by 0.531 µs per item, enough
to put the async suite 1.22% above control despite faster first and
sustained timings. Analysis exited with status 1.

First-use flags were map-keys-next-8 (7.4375 to 10 µs),
async-first-us (415 to 435 µs),
async-short-us (7.938 to 10.219 µs).
Keep these separate from the repeated results.

### Linked size and coverage on 225600929

Relative to `d6622d318` the application images changed by +16 bytes
for main, −1,536 for extended, +528 for async and +32 for Display.
None carried external assets. In the extended build Rust runtime code
shrank by 2,787 bytes, helper code grew by 1,132 bytes and generated
code grew by 103 bytes. The host checks included 14 tests of
compiled cursors, reductions, suspended
continuations and invariant string joins, including a retained alias
after an empty suffix. The earlier unfinished build numbered 45 was
never uploaded. This comparison did not rerun application RAM sampling,
the ownership trial, IRAM placement or the full workspace tests.

### Outstanding cycle targets on 225600929

| Stage | Met | Remaining cases in cycles per operation (measured / limit) |
| --- | ---: | --- |
| NG3 | 2 / 4 | map-for-of-256 (110.9 / 25), generator-for-of (30 / 16) |
| NG4 | 0 / 4 | async-for-await (7020.1 / 500), async-first-us (20400 / 1900), async-short-us (1192.6 / 210), async-steady-us (509.3 / 130) |
| NG5 | 2 / 2 | All passed |
| NG6 | 0 / 2 | class-local-read (20.6 / 10), class-escaping-store (996.5 / 150) |
| NG7 | 1 / 15 | array-index-read (23.3 / 9), array-index-write (18.5 / 8.4), array-for-of (34.8 / 12), array-map-inclusive (328.1 / 94), map-set-8 (5700 / 1620), set-add-8 (3135 / 1340), map-set-256 (1233.8 / 450), set-add-256 (612.2 / 350), map-get-256 (90 / 50.25), map-has-256 (55.1 / 40.75), set-has-256 (56.6 / 43.25), map-for-of-256 (110.9 / 25), set-for-of-256 (81.1 / 15), map-keys-next-256 (102.7 / 100) |
| NG8 | 0 / 5 | generator-for-of (30 / 16), async-for-await (7020.1 / 500), async-first-us (20400 / 1900), async-short-us (1192.6 / 210), async-steady-us (509.3 / 130) |
| NG9 | 0 / 5 | json-parse-32B (4653.7 / 2800), json-typed-32B (3903.8 / 1300), json-typed-128B (6502.6 / 2800), json-parse-1024B (10620 / 8000), json-typed-1024B (9733.1 / 7500) |
| NG10 | 0 / 1 | class-escaping-store (996.5 / 150) |

## Table and continuation measurements on d6622d318

The ES3C28P ran the control `1dec344fc` and the local `dev_pending`
candidate `d6622d318` at 240 MHz. The eight-entry Set regression cleared.
Map and Set insertion and large JSON inputs took less time than in the
preceding candidate. **Four of 38 stage requirements passed.** Keep
receiver borrowing disabled in production and await code in flash.

The board kit verified seven images, ran each pair in A–B–B–A order,
and confirmed Display at 100% brightness after it finished. The historical
and repeat control ratios were 1.000325 and 0.999682. The sealed session
is `out/waves/native-integration-44/verify` with configuration
`out/n1/ng44.json`. Preserve both locally. The analysis command returned
status 1 for unmet targets. No thresholds changed.

| Suite | Geometric mean B/A | Control round (ms) | Candidate round (ms) | Met |
| --- | ---: | ---: | ---: | ---: |
| main | 0.36996 | 1830.048 | 1781.408 | 4 / 9 |
| extended | 0.49694 | 96.928 | 76.843 | 0 / 23 |
| async | 0.99131 | n/a | n/a | 0 / 6 |

The operation ratios use inclusive medians for rounds 2 through 26.
Whole-round measurements include overhead. Async reports individual
durations only. The prior candidate ran in a separate session, so the
differences between candidates do not establish causation.

| Operation | Prior 99e3ece48 (µs) | Control (µs) | Candidate (µs) |
| --- | ---: | ---: | ---: |
| set-add-8 | 19.375 | 15.9375 | 14.625 |
| map-set-8 | 24.75 | 25.875 | 23.625 |
| set-add-64 | 5.2185 | 7.789 | 4.25 |
| map-set-64 | 9.039 | 11.867 | 6.992 |
| set-add-256 | 3.789 | 8.07 | 2.699 |
| map-set-256 | 7.377 | 11.572 | 5.201 |
| map-keys-next-8 | 7.625 | 7.375 | 8 |
| map-keys-next-256 | 1.779 | 2.697 | 1.863 |
| map-for-of-256 | 0.455 | 2.739 | 0.488 |
| class-local-read | 0.086 | 0.105 | 0.082 |
| class-escaping-store | 4.162 | 8.035 | 4.18 |
| json-parse-1024B | 45.8515 | 49.797 | 43.3985 |
| json-typed-1024B | 42.43 | 46.1955 | 40.719 |
| generator-for-of | 0.109 | 0.188 | 0.117 |
| async-for-await | 33.0625 | 31.2815 | 32.969 |
| async-first-us | 84 | 88 | 86.5 |
| async-short-us | 4.6565 | 4.438 | 4.5 |
| async-steady-us | 2.166 | 2.213 | 2.163 |

No steady-state case crossed the regression threshold. First-use flags
were Map keys at eight entries (7.5 to 8.125 µs), first await (417.5 to
437.5 µs) and short await (7.938 to 10.188 µs). The extended iterator
remained slower than its control. The measured interval in
`examples/benchmark/extended.ts` includes initial suspension of a nested
async function. In the emitted LLVM the loop uses the discard-ready
path at PC 59, with four spills on decline. The new packed release windows
at other sites do not remove initial handoff cost. Measure that handoff
separately from repeated turns before changing scheduler admission.

### Candidate size and test coverage

Relative to `99e3ece48`, application binaries changed by −1,552 bytes
for main, +3,808 for extended, +240 for async and +112 for Display.
All four used zero external asset bytes. The extended ELF uses
`map_set_i32` and `set_add_i32` for the timed loops. Lower helper
totals alone did not imply a smaller linked binary. This focused session
did not repeat application RAM sampling, D7 device parity, the IRAM
trial or the full workspace suites.

Host checks passed for 171 runtime tests, 21 AOT tests and 221 Node
tests including the added live Map cursor case. The isolated ownership
audit covered five loans, shadow counts, packed-page alias release and
AddressSanitizer across generated LLVM and Rust. It did not enable D7.
The earlier shared-build timeout and two call-shape assertions were
resolved with an isolated build and fixtures distinguishing boxed
arguments from scalar expressions.

Against the 59 [historical cases](native-gap-analysis.md#22-silicts-against-c-and-c-per-case-measured)
the unweighted time ratios were 5.548× C, 0.423× integer-counter C++
and 0.329× double-counter C++. The weighted estimate is about 3.70× C.
The references were not rebuilt for this run.

### Unmet targets on d6622d318

| Stage | Met | Remaining cases in cycles per operation (measured / limit) |
| --- | ---: | --- |
| NG3 | 2 / 4 | map-for-of-256 (117.1 / 25), generator-for-of (28.1 / 16) |
| NG4 | 0 / 4 | async-for-await (7912.6 / 500), async-first-us (20760 / 1900), async-short-us (1080 / 210), async-steady-us (519.1 / 130) |
| NG5 | 1 / 2 | string-concat (382.3 / 120) |
| NG6 | 0 / 2 | class-local-read (19.7 / 10), class-escaping-store (1003.2 / 150) |
| NG7 | 1 / 15 | array-index-read (23.3 / 9), array-index-write (18.5 / 8.4), array-for-of (34.8 / 12), array-map-inclusive (312.2 / 94), map-set-8 (5670 / 1620), set-add-8 (3510 / 1340), map-set-256 (1248.2 / 450), set-add-256 (647.8 / 350), map-get-256 (94.6 / 50.25), map-has-256 (57 / 40.75), set-has-256 (57.7 / 43.25), map-for-of-256 (117.1 / 25), set-for-of-256 (85.4 / 15), map-keys-next-256 (447.1 / 100) |
| NG8 | 0 / 5 | generator-for-of (28.1 / 16), async-for-await (7912.6 / 500), async-first-us (20760 / 1900), async-short-us (1080 / 210), async-steady-us (519.1 / 130) |
| NG9 | 0 / 5 | json-parse-32B (4657.4 / 2800), json-typed-32B (3898.1 / 1300), json-typed-128B (6547.6 / 2800), json-parse-1024B (10415.6 / 8000), json-typed-1024B (9772.6 / 7500) |
| NG10 | 0 / 1 | class-escaping-store (1003.2 / 150) |

## Follow-up measurement on 99e3ece48

The 240 MHz ES3C28P ran control `1dec344fc` (A) and candidate
`99e3ece48` (B) in A–B–B–A order. All three suites took less time per
operation on average. The async improvement was under 1%. Only **four
of 38 stage timing requirements passed**. The same operation can appear
in multiple stages. Eight-entry Set insertion regressed by 20.2%.
The performance check failed and receiver borrowing remains disabled
in production. We kept the standard ESP-IDF heap and await code in flash.

The first column of numbers is the geometric mean of ratios of inclusive
operation medians from rounds 2 through 26. Whole rounds took 2.65% less
time in main and 18.6% less in extended. Async has no round timer.
See the [per-operation results](#latest-inclusive-per-operation-medians-on-99e3ece48)
and the [remaining implementation work](#evidence-and-remaining-work).

| Suite | Operation time ratio | Control round (ms) | Candidate round (ms) | Matched timing targets |
| --- | ---: | ---: | ---: | ---: |
| main | 0.36971 | 1830.051 | 1781.631 | 4 / 9 |
| extended | 0.51647 | 96.891 | 78.875 | 0 / 23 |
| async | 0.99151 | n/a | n/a | 0 / 6 |

We used a fresh build of the same control, identical thresholds and a new
set of 22 verified images. The two control checks measured ratios of
1.000001 and 1.000232. The new configuration is `out/n1/ng43.json` and the
session is `out/waves/native-integration-43/verify`. Earlier measurements
below still refer to their original paired sessions. Comparing the two
candidate columns alone cannot isolate the effect of any single change.

### Effect of the corrections

| Operation | Earlier B (µs) | Latest A (µs) | Latest B (µs) |
|---|---:|---:|---:|
| map-set-8 | 28.125 | 26.25 | 24.75 |
| set-add-8 | 19.625 | 16.125 | 19.375 |
| set-add-64 | 5.5705 | 7.8125 | 5.2185 |
| set-add-256 | 3.875 | 8.072 | 3.789 |
| map-keys-next-8 | 7.625 | 7.25 | 7.625 |
| class-escaping-store | 4.201 | 8.035 | 4.162 |
| json-parse-1024B | 45.9535 | 49.336 | 45.8515 |
| json-typed-1024B | 42.25 | 46.1955 | 42.43 |
| async-for-await | 32.688 | 31.4065 | 33.0625 |
| async-first-us | 88.5 | 88.5 | 84 |
| async-short-us | 4.688 | 4.438 | 4.6565 |
| async-steady-us | 2.157 | 2.213 | 2.166 |

The earlier B here is `2e8166089`. Subsequent changes projected immediate
class reads while preserving constructor effects, built compact numeric
rows directly and removed a closure for private async calls with proven
uses. They also corrected storage accounting after promise rejection.

Eight-entry Set insertion was the only steady regression flagged. The
first measured round also flagged first and short awaits. Separate small
table setup and allocation costs from insertion before changing growth.
The larger Set cases improved. The measurements do not isolate the cause
of the remaining small-table regression.

In the varying async control all 13,286 repeated ready operations still
used the general path. This producer may suspend. Measuring the selection
step alone accounts for 3.13% of active handoff cycles. Target storage
and release costs without skipping visible scheduler turns. The separate
IRAM/flash ratio was 0.8368. Keep flash as the default until the application
memory reserves and timing requirements are verified.

### Historical reference ratios

| Suite | Matched | B/4908aadab | B/C | B/C++ int | B/C++ double |
|---|---:|---:|---:|---:|---:|
| main | 22/22 | 0.141x | 2.500x | 0.133x | 0.091x |
| extended | 34/34 | 0.470x | 8.247x | 0.848x | 0.703x |
| async | 3/3 | 0.895x | 33.460x | 1.203x | 1.173x |
| all | 59/59 | 0.310x | 5.674x | 0.432x | 0.337x |

The [published reference times](native-gap-analysis.md#22-silicts-against-c-and-c-per-case-measured)
are rounded historical values. We did not rerun those binaries.
Three newer buffer operations have no historical match. Applying the
[workload weights](native-gap-analysis.md#31-projected-outcome-under-real-application-weighting-est)
yields 3.704× C against the 2.5× goal. The unweighted ratio of 5.674×
also exceeds its 3× goal. Of the 59 matched cases, 21 took at most twice
the C time. Sixteen took longer than the integer-counter C++ version and
15 took longer than the double-counter version.

### Remaining timing targets

| Stage | Met | Missed targets in cycles per operation (measured / limit) |
| --- | ---: | ---: |
| NG3 | 2 / 4 | map-for-of-256 (109.2 / 25), generator-for-of (26.2 / 16) |
| NG4 | 0 / 4 | async-for-await (7935 / 500), async-first-us (20160 / 1900), async-short-us (1117.6 / 210), async-steady-us (519.8 / 130) |
| NG5 | 1 / 2 | string-concat (382.3 / 120) |
| NG6 | 0 / 2 | class-local-read (20.6 / 10), class-escaping-store (998.9 / 150) |
| NG7 | 1 / 15 | array-index-read (23.3 / 9), array-index-write (18.5 / 8.4), array-for-of (34.8 / 12), array-map-inclusive (307.9 / 94), map-set-8 (5940 / 1620), set-add-8 (4650 / 1340), map-set-256 (1770.5 / 450), set-add-256 (909.4 / 350), map-get-256 (90.5 / 50.25), map-has-256 (58.9 / 40.75), set-has-256 (60 / 43.25), map-for-of-256 (109.2 / 25), set-for-of-256 (85.6 / 15), map-keys-next-256 (427 / 100) |
| NG8 | 0 / 5 | generator-for-of (26.2 / 16), async-for-await (7935 / 500), async-first-us (20160 / 1900), async-short-us (1117.6 / 210), async-steady-us (519.8 / 130) |
| NG9 | 0 / 5 | json-parse-32B (4691.3 / 2800), json-typed-32B (3958.1 / 1300), json-typed-128B (6545.6 / 2800), json-parse-1024B (11004.4 / 8000), json-typed-1024B (10183.2 / 7500) |
| NG10 | 0 / 1 | class-escaping-store (998.9 / 150) |

### Follow-up resource use

All amounts are bytes. PSRAM minima describe only the captured samples.

| Workload | Samples A / B | Min free internal A / B | Min free stack A / B | Min sampled free PSRAM A / B | Final free internal A / B |
| --- | ---: | ---: | ---: | ---: | ---: |
| timers | 15 / 15 | 285607 / 286163 | 54832 / 52888 | 8386192 / 8386192 | 286307 / 286947 |
| widgets | 40 / 40 | 81283 / 108187 | 54160 / 53720 | 8089740 / 8089740 | 98907 / 109423 |
| smart-hub | 40 / 40 | 48871 / 48871 | 51920 / 51480 | 7815240 / 7859612 | 64747 / 64747 |

Compared with the preceding candidate the main, extended, async and
timers application binaries grew by 656, 1,808, 112 and 112 bytes.
Widgets and Smart Hub remained the same size. Assets and static internal
RAM stayed unchanged between the two candidates. Against control A the main,
extended and async binaries grew by 26,912, 36,144 and 17,744 bytes.
Minimum free internal RAM for Widgets increased by 26,904 bytes. The
corresponding Smart Hub value was unchanged.
All six builds still retained the cycle collector.

| Suite | IR sites | Linked sites | Unresolved transfers | Generated bytes | Helper bytes | Direct runtime bytes | Broader runtime and helper union |
|---|---:|---:|---:|---:|---:|---:|---:|
| Main | 1515 | 601 | 1002 | 51540 | 38337 | 221055 | 283290 |
| Extended | 553 | 267 | 339 | 26065 | 36710 | 226211 | 290352 |
| Async | 156 | 84 | 90 | 5607 | 17568 | 111185 | 143918 |

### Verification after the fixes

- Scalar replacement and initialization order passed 12 typed boundary
  tests and four additional targeted checks.
- The runtime passed 87 focused collection, lifetime, async and heap
  cases with profiling and scalar reuse enabled. The 32 async iterator
  tests passed, including the direct-call fixture checked against Node,
  the interpreter, fixed native code and budgeted LLVM.
- Seven focused tests covered ownership evidence and promotion refusal.
  The ASan harness passed the separate eleven scalar heap cases and
  the instrumented five-read loan audit with eleven starts per executable.
  The trial emitter selected two distinct reads following scalar setup
  from the same receiver. All four device checksums passed for 27 rounds,
  including the new grouped case. The hardware tool withheld promotion
  because the timing checks failed. No D7 receipt was issued.
- All 22 images passed verification. We collected all 32 captures and
  restored Display on COM46. Its console snapshot showed 100% brightness.
  We did not test physical touch in this session.
- There was one full integration run for this work. Follow-up changes
  used the focused tests above and a new hardware session.

## Earlier comparison on 2e8166089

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
Their ratios appear in the [earlier table](#earlier-inclusive-per-operation-medians-on-2e8166089). The average does not establish parity in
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
checkout and original local evidence. The three sessions used different
sealed images and must stay separate.

| Revision | Configuration | Local session |
|---|---|---|
| `98b0f63b4` | `out/n1/wave41-98b0f63b4.json` | `out/waves/native-integration-41/compare` |
| `2e8166089` | `out/n1/wave41.json` | `out/waves/native-integration-42/final` |
| `99e3ece48` | `out/n1/ng43.json` | `out/waves/native-integration-43/verify` |

## Latest inclusive per-operation medians on 99e3ece48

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
| string-switch-6 | 0.1255 | 0.192 | 46.08 | 1.836 | 0.16 | 0.137 |
| string-concat | 2.155 | 1.593 | 382.32 | 31.597 | 0.796 | 0.708 |
| map-get | 0.642 | 0.049 | 11.76 | 0.73 | 0.053 | 0.038 |
| buffer-index-read | 0.222 | 0.102 | 24.48 | 8.16 | 0.269 | 0.135 |
| buffer-readInt16LE | 0.094 | 0.114 | 27.36 | 1.812 | 0.201 | 0.12 |
| class-allocation | 0.076 | 0.042 | 10.08 | 0.833 | 0.006 | 0.006 |
| json-parse | 1.001 | 0.812 | 194.88 | 14.876 | 0.012 | 0.012 |
| json-typed | 0.083 | 0.058 | 13.92 | 1.063 | 0.001 | 0.001 |
| array-map-inclusive | 1.781 | 1.283 | 307.92 | 32.757 | 1.73 | 1.73 |
| clock-read | 2.34 | 1.216 | 291.84 | 1.364 | 0.856 | 0.726 |
| byte-scan | 5.8215 | 3.597 | 863.28 | n/a | n/a | n/a |
| stepped-int16-sum | 8.1975 | 0.14 | 33.6 | n/a | n/a | n/a |
| pcm-level | 716.3125 | 115.852 | 27804.48 | n/a | n/a | n/a |
| map-set-8 | 26.25 | 24.75 | 5940 | 14.703 | 4.116 | 3.362 |
| set-add-8 | 16.125 | 19.375 | 4650 | 17.351 | 3.079 | 2.74 |
| map-get-8 | 1.37 | 0.7315 | 175.56 | 8.522 | 0.566 | 0.429 |
| map-has-8 | 1.1075 | 0.389 | 93.36 | 5.557 | 0.316 | 0.242 |
| set-has-8 | 1.1255 | 0.385 | 92.4 | 5.28 | 0.343 | 0.247 |
| map-for-of-8 | 5.078 | 2.659 | 638.16 | 85.088 | 5.549 | 5.065 |
| set-for-of-8 | 4.661 | 2.523 | 605.52 | 147.688 | 10.476 | 8.589 |
| map-keys-next-8 | 7.25 | 7.625 | 1830 | 142.969 | 28.416 | 11.509 |
| map-set-64 | 11.875 | 9.039 | 2169.36 | 8.035 | 1.333 | 1.282 |
| set-add-64 | 7.8125 | 5.2185 | 1252.44 | 6.17 | 0.777 | 0.727 |
| map-get-64 | 1.067 | 0.415 | 99.6 | 4.955 | 0.345 | 0.264 |
| map-has-64 | 0.973 | 0.259 | 62.16 | 3.656 | 0.226 | 0.174 |
| set-has-64 | 0.9955 | 0.2625 | 63 | 3.5 | 0.253 | 0.182 |
| map-for-of-64 | 2.996 | 0.662 | 158.88 | 25.626 | 1.335 | 1.324 |
| set-for-of-64 | 2.616 | 0.5635 | 135.24 | 43.626 | 2.328 | 2.228 |
| map-keys-next-64 | 3.1405 | 2.313 | 555.12 | 45.878 | 8.728 | 3.558 |
| map-set-256 | 11.572 | 7.377 | 1770.48 | 11.882 | 1.216 | 1.176 |
| set-add-256 | 8.072 | 3.789 | 909.36 | 7.839 | 0.642 | 0.602 |
| map-get-256 | 1.036 | 0.377 | 90.48 | 4.501 | 0.259 | 0.209 |
| map-has-256 | 0.9595 | 0.2455 | 58.92 | 3.615 | 0.171 | 0.138 |
| set-has-256 | 0.979 | 0.25 | 60 | 3.468 | 0.185 | 0.143 |
| map-for-of-256 | 2.742 | 0.455 | 109.2 | 17.902 | 0.91 | 0.91 |
| set-for-of-256 | 2.407 | 0.3565 | 85.56 | 28.52 | 1.473 | 1.436 |
| map-keys-next-256 | 2.699 | 1.779 | 426.96 | 35.58 | 6.756 | 2.737 |
| class-local-read | 0.105 | 0.086 | 20.64 | 2.58 | 0.107 | 0.124 |
| class-escaping-store | 8.035 | 4.162 | 998.88 | 1.238 | 1.062 | 0.995 |
| json-parse-32B | 21.6955 | 19.547 | 4691.28 | 1.676 | 0.307 | 0.307 |
| json-typed-32B | 18.453 | 16.492 | 3958.08 | 1.534 | 0.256 | 0.256 |
| json-parse-128B | 33.336 | 29.961 | 7190.64 | 1.898 | 0.418 | 0.418 |
| json-typed-128B | 30.25 | 27.2735 | 6545.64 | 1.952 | 0.34 | 0.34 |
| json-parse-1024B | 49.336 | 45.8515 | 11004.36 | 0.867 | 0.284 | 0.284 |
| json-typed-1024B | 46.1955 | 42.43 | 10183.2 | 1.018 | 0.238 | 0.238 |
| generator-for-of | 0.188 | 0.109 | 26.16 | 3.27 | 0.277 | 0.176 |
| async-for-await | 31.4065 | 33.0625 | 7935 | 92.053 | 3.795 | 3.777 |
| async-first-us | 88.5 | 84 | 20160 | 292.174 | 10.769 | 10.622 |
| async-short-us | 4.438 | 4.6565 | 1117.56 | 16.057 | 0.557 | 0.542 |
| async-steady-us | 2.213 | 2.166 | 519.84 | 7.985 | 0.29 | 0.281 |

## Earlier inclusive per-operation medians on 2e8166089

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
