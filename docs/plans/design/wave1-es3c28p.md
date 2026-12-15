<!-- SilicTS board measurements. Project license not selected. -->

# Wave 1 on ES3C28P, 2026-12-15

Both comparisons used the same board on COM46 at 240 MHz, USB console, speed profile, 32 KiB instruction cache and Rust opt-level 2. Each pair uses a single verified application package. The builder and `verify-firmware` checked every image. The paired benchmarks use production firmware. The interactive checks use separate test-mode builds.

Each row reports microseconds per operation with the relevant change off / on. A smaller time is better. Round 1 is separate from the medians of rounds 2 through 26. Each capture includes 27 complete rounds. The async benchmark may log additional rounds during serial capture. Round 1 includes adaptive batches in the main suite, so it measures first-round behavior, not the first invocation of each helper. The empty-stream await is timed separately. We restore the measured same-round empty loop on cases that subtracted it and keep the inclusive and changing-input cases as reported.

The last three columns compare the enabled build to three independent native baselines in the [native gap analysis](../native-gap-analysis.md). Ratios above 1 mean slower than that baseline. The original 59 cases use the recorded ES3C28P cycles. The three added input-dependent workloads use the saved COM8 reference-board timings from the NG1 runs, so those three ratios are cross-board estimates. The C baselines for class and object field reads, local class reads and the Int16 buffer read are the forced-operation variants. Main-suite JSON compares to a C empty-loop lower bound for a constant payload. Use the extended cases to compare parsing real payloads.

Main-suite batches double the operation count until a timing target or cap. A faster loop can cross another doubling threshold and take longer per round while doing more work. The per-operation medians are the performance measure. For async, the firmware reports no whole-round time. We show the median sum of timed work (one empty stream, 16 short and 512 steady iterations) separately from wall time.

## NG1 alone

The accepted comparison isolates `--integer-loops on` against `off` on the pre-allocator branch (`dbb31ef65` plus the boxed-fill cost rule). There are 18 guarded copies in main, one static replacement in extended and no version in async. Re-emission matched the saved IR and loop reports for the eleven unchanged images. We rebuilt the affected extended candidate and verified all twelve images.

| Suite | Geometric mean on / off | Round ms off / on | Application bytes off / on |
|---|---:|---:|---:|
| Main | 0.3903 | 1627.965 / 1830.064 | 695,424 / 707,632 |
| Extended | 0.9581 | 96.760 / 96.932 | 665,440 / 665,328 |
| Async | 1.0038 | 1.2942 / 1.2941 timed work | 495,600 / 495,600 |

Across all 62 cases the geometric means against C, C++ with integer counters and C++ with double counters are 12.68x, 1.05x and 0.76x. The paired builds are still far apart for individual workloads.

- The original guarded fills increased `map-set-8` from 26.375 to 29.000 µs and `map-keys-next-8` from 7.625 to 8.375 µs. A simple dynamic fill now keeps one body when the extra copy would still convert numbers for a single Map/Set insertion. Both copies had called the same managed insertion path. Two guarded copies and 32 duplicated instructions disappeared, saving 496 application bytes. The collection function then matched the control byte for byte in the ELF. The candidate-first and control-first repeats measured extended ratios of 0.9606 and 0.9581. Eight-entry Map insertions fell to 26.000 µs in both orders. At 64 entries the difference stayed under 0.1 µs and at 256 it stayed under 0.02 µs. The tables use control-first medians.
- **Remaining JSON cost.** Raw 1024-byte parsing took 48.813 → 49.781 µs candidate-first and 48.844 → 49.781 µs control-first. It is the only sustained `CHECK` on the revised pair. None of the parse loops was versioned. The 6,689-byte `parseDevice` function in `application.o` was identical. All eight linked functions with JSON and parse in their symbol names had identical instruction bytes. The preceding `points` function shrank from 2,629 to 2,511 bytes, moving `parseDevice` from `0x420644b8` to `0x42064440`. This is consistent with a change in instruction-cache placement. There is no cache-miss counter measurement proving the cause. The measured saving on the changed local point loop was about 76 µs per 256 iterations, greater than the roughly 60 µs loss on the 64 raw parses. Keep this regression visible through NG9. The first round and typed 1024-byte case are separate below.
- The async pair had identical executable sections, including the address and instruction stream of the await path. The 87 → 88 µs median empty await was within the spread. The first empty await took 415 → 420 µs once. Short and steady await medians matched. No frequent operation failed both the absolute and spread checks. First-round shifts above 0.1 µs on eight-key iteration, raw 32-byte JSON and typed 128-byte JSON did not persist.
- Closure calls met the 26-cycle target on this board. Class field read / write, byte indexing, Map lookup and local class reads still miss the [NG1 cycle goals](../native-gap-analysis.md#ng1-measured-results-com8-2026-12-14). Carry the costs of representation, position stores and checkpoints into NG3 and N1. The byte scan, stepped Int16 sum and PCM workloads are still about 323x, 121x and 36x the C references. Keep the wave 3 gates.

### Interactive checks

Serial test inputs on the board drove the real UI handlers. Decoded snapshots checked state and page changes. The checks did not measure finger-to-pixel latency or audible quality.

| Image | Minimum free internal bytes off / on | Action confirmed on both builds |
|---|---:|---|
| Widgets | 71,767 / 71,767 | Profile → Analytics → Shop → Profile → Analytics → Profile, updating and retaining the sample data |
| Smart Hub | 64,747 / 64,747 | Open and return from Charging, Home, Meter and Climate, with page and heading checks |
| Music | 108,103 / 108,103 | Offline bundled track at volume zero. Playback advanced at 5, 12 and 22 seconds, then paused |

The board was restored to its original flash and verified after each session.

### Main

| Case | Round 1 off / on (µs) | Median off / on (µs) | On (cycles) | / C | / C++ int | / C++ double |
|---|---:|---:|---:|---:|---:|---:|
| empty-loop | 0.618 / 0.074 | 0.618 / 0.074 | 17.8 | 1.36x | 0.20x | 0.12x |
| direct-call | 0.682 / 0.071 | 0.682 / 0.071 | 17.0 | 1.41x | 0.11x | 0.08x |
| closure-call | 0.622 / 0.079 | 0.622 / 0.079 | 19.0 | 1.45x | 0.21x | 0.13x |
| method-call | 0.681 / 0.071 | 0.681 / 0.071 | 17.0 | 1.41x | 0.11x | 0.08x |
| class-field-read | 0.672 / 0.672 | 0.672 / 0.672 | 161.3 | 13.33x | 2.72x | 1.08x |
| class-field-write | 0.682 / 0.270 | 0.682 / 0.270 | 64.8 | 5.36x | 0.71x | 0.44x |
| object-field-read | 0.634 / 0.065 | 0.634 / 0.065 | 15.6 | 1.29x | 0.27x | 0.10x |
| array-index-read | 0.310 / 0.310 | 0.310 / 0.310 | 74.4 | 24.80x | 1.28x | 0.49x |
| array-index-write | 0.529 / 0.114 | 0.529 / 0.114 | 27.4 | 13.03x | 0.30x | 0.18x |
| array-push-pop | 1.111 / 1.111 | 1.111 / 1.111 | 266.6 | 14.73x | 2.52x | 1.61x |
| array-for-of | 0.398 / 0.398 | 0.398 / 0.398 | 95.5 | 31.84x | 1.65x | 1.61x |
| string-equals | 1.846 / 1.308 | 1.846 / 1.308 | 313.9 | 17.34x | 2.01x | 1.48x |
| string-switch-6 | 0.705 / 0.126 | 0.705 / 0.125 | 30.0 | 1.20x | 0.10x | 0.09x |
| string-concat | 2.714 / 2.155 | 2.714 / 2.155 | 517.2 | 42.74x | 1.08x | 0.96x |
| map-get | 0.643 / 0.642 | 0.642 / 0.642 | 154.1 | 9.57x | 0.70x | 0.50x |
| buffer-index-read | 0.531 / 0.222 | 0.531 / 0.222 | 53.3 | 17.76x | 0.58x | 0.29x |
| buffer-readInt16LE | 0.673 / 0.094 | 0.673 / 0.094 | 22.6 | 1.49x | 0.17x | 0.10x |
| class-allocation | 0.613 / 0.076 | 0.613 / 0.076 | 18.2 | 1.51x | 0.01x | 0.01x |
| json-parse | 1.535 / 1.001 | 1.534 / 1.001 | 240.2 | 18.34x | 0.02x | 0.02x |
| json-typed | 0.661 / 0.083 | 0.661 / 0.083 | 19.9 | 1.52x | 0.0012x | 0.0012x |
| array-map-inclusive | 1.875 / 1.918 | 1.813 / 1.781 | 427.4 | 45.47x | 2.40x | 2.40x |
| clock-read | 2.897 / 2.339 | 2.897 / 2.340 | 561.6 | 2.62x | 1.65x | 1.40x |
| byte-scan | 6.097 / 5.821 | 6.086 / 5.821 | 1,397.0 | 323.39x | 264.59x | 13.35x |
| stepped-int16-sum | 8.611 / 8.198 | 8.612 / 8.197 | 1,967.3 | 120.54x | 18.89x | 5.64x |
| pcm-level | 723.688 / 716.013 | 723.913 / 716.275 | 171,906.0 | 36.18x | 27.15x | 10.86x |

### Extended

| Case | Round 1 off / on (µs) | Median off / on (µs) | On (cycles) | / C | / C++ int | / C++ double |
|---|---:|---:|---:|---:|---:|---:|
| map-set-8 | 26.000 / 26.000 | 26.250 / 26.000 | 6,240.0 | 15.45x | 4.32x | 3.53x |
| set-add-8 | 16.250 / 16.125 | 16.125 / 16.000 | 3,840.0 | 14.33x | 2.54x | 2.26x |
| map-get-8 | 1.369 / 1.367 | 1.371 / 1.371 | 329.0 | 15.97x | 1.06x | 0.80x |
| map-has-8 | 1.105 / 1.106 | 1.105 / 1.107 | 265.7 | 15.81x | 0.90x | 0.69x |
| set-has-8 | 1.125 / 1.130 | 1.128 / 1.124 | 269.8 | 15.41x | 1.00x | 0.72x |
| map-for-of-8 | 5.166 / 5.166 | 5.102 / 5.027 | 1,206.5 | 160.86x | 10.49x | 9.58x |
| set-for-of-8 | 4.703 / 4.717 | 4.662 / 4.629 | 1,111.0 | 270.97x | 19.22x | 15.76x |
| map-keys-next-8 | 7.250 / 7.500 | 7.500 / 7.250 | 1,740.0 | 135.94x | 27.02x | 10.94x |
| map-set-64 | 11.719 / 11.703 | 11.813 / 11.906 | 2,857.4 | 10.58x | 1.76x | 1.69x |
| set-add-64 | 7.828 / 7.906 | 7.766 / 7.750 | 1,860.0 | 9.16x | 1.15x | 1.08x |
| map-get-64 | 1.072 / 1.070 | 1.066 / 1.063 | 255.1 | 12.69x | 0.88x | 0.68x |
| map-has-64 | 0.971 / 0.972 | 0.971 / 0.973 | 233.5 | 13.74x | 0.85x | 0.65x |
| set-has-64 | 0.997 / 1.009 | 0.996 / 0.996 | 239.0 | 13.28x | 0.96x | 0.69x |
| map-for-of-64 | 2.996 / 2.986 | 2.990 / 2.988 | 717.1 | 115.66x | 6.03x | 5.98x |
| set-for-of-64 | 2.676 / 2.707 | 2.625 / 2.613 | 627.1 | 202.30x | 10.79x | 10.33x |
| map-keys-next-64 | 3.125 / 3.141 | 3.125 / 3.109 | 746.2 | 61.67x | 11.73x | 4.78x |
| map-set-256 | 11.605 / 11.598 | 11.566 / 11.566 | 2,775.8 | 18.63x | 1.91x | 1.84x |
| set-add-256 | 8.141 / 8.129 | 8.059 / 8.059 | 1,934.2 | 16.67x | 1.37x | 1.28x |
| map-get-256 | 1.029 / 1.047 | 1.033 / 1.037 | 248.9 | 12.38x | 0.71x | 0.57x |
| map-has-256 | 0.960 / 0.969 | 0.958 / 0.958 | 229.9 | 14.11x | 0.67x | 0.54x |
| set-has-256 | 0.979 / 0.980 | 0.980 / 0.979 | 235.0 | 13.58x | 0.73x | 0.56x |
| map-for-of-256 | 2.742 / 2.734 | 2.742 / 2.742 | 658.1 | 107.88x | 5.48x | 5.48x |
| set-for-of-256 | 2.424 / 2.410 | 2.402 / 2.406 | 577.4 | 192.48x | 9.94x | 9.69x |
| map-keys-next-256 | 2.703 / 2.688 | 2.676 / 2.703 | 648.7 | 54.06x | 10.26x | 4.16x |
| class-local-read | 0.395 / 0.102 | 0.402 / 0.105 | 25.2 | 3.15x | 0.13x | 0.15x |
| class-escaping-store | 8.223 / 8.203 | 8.047 / 8.031 | 1,927.4 | 2.39x | 2.05x | 1.92x |
| json-parse-32B | 27.188 / 27.453 | 21.703 / 21.703 | 5,208.7 | 1.86x | 0.34x | 0.34x |
| json-typed-32B | 18.625 / 18.594 | 18.375 / 18.422 | 4,421.3 | 1.71x | 0.29x | 0.29x |
| json-parse-128B | 32.516 / 32.547 | 33.344 / 33.406 | 8,017.4 | 2.12x | 0.47x | 0.47x |
| json-typed-128B | 30.156 / 30.531 | 30.328 / 30.078 | 7,218.7 | 2.15x | 0.37x | 0.37x |
| json-parse-1024B | 49.672 / 49.000 | 48.844 / 49.781 | 11,947.4 | 0.94x | 0.31x | 0.31x |
| json-typed-1024B | 46.109 / 46.188 | 46.188 / 46.188 | 11,085.1 | 1.11x | 0.26x | 0.26x |
| generator-for-of | 0.219 / 0.313 | 0.195 / 0.188 | 45.1 | 5.64x | 0.48x | 0.30x |
| async-for-await | 791.625 / 763.250 | 31.875 / 31.125 | 7,470.0 | 86.66x | 3.57x | 3.56x |

### Async

| Case | Round 1 off / on (µs) | Median off / on (µs) | On (cycles) | / C | / C++ int | / C++ double |
|---|---:|---:|---:|---:|---:|---:|
| async-first-us | 415.000 / 420.000 | 87.000 / 88.000 | 21,120.0 | 306.09x | 11.28x | 11.13x |
| async-short-us | 7.938 / 7.938 | 4.438 / 4.438 | 1,065.1 | 15.30x | 0.53x | 0.52x |
| async-steady-us | 2.174 / 2.174 | 2.213 / 2.213 | 531.1 | 8.16x | 0.30x | 0.29x |

## Combined NG1 and NG2

**Hold NG2** at `53b1a9aa7` on `wave1-integration`. These images compare both switches on against `--integer-loops off --allocator control`. The isolated NG2 rows use that same control and keep integer loops off. The repeated extended pair is used below. The hold also applies to the integration-only changes for allocator verification and startup disassembly.

| Suite | Combined / control | Round ms off / on | NG2 alone / control | Application bytes off / on |
|---|---:|---:|---:|---:|
| Main | 0.3917 | 1637.261 / 1840.985 | 1.0002 | 695,536 / 721,104 |
| Extended | 0.9388 | 97.433 / 97.123 | 0.9889 | 665,328 / 678,704 |
| Async | 0.9942 | 1.2970 / 1.2982 timed work | — | 495,600 / 507,376 |

For the combined 62 cases the geometric means against C, C++ with integer counters and C++ with double counters are 12.65x, 1.05x and 0.76x. The suite improvement hides regressions. Isolating the allocator still shows slower small collections, iterating eight keys, inclusive array mapping and typed 1024-byte JSON. The combined typed 128-byte result adds 0.422 µs. The first round also shows a 1.531 µs increase for untyped 1024-byte JSON despite the sustained improvement. The 2 µs difference on the first empty await is a single sample. None of these results justifies releasing the combined image.

| NG2 alone | Off µs | On µs | On cycles | NG2 target cycles |
|---|---:|---:|---:|---:|
| map-set-256 | 11.738 | 9.344 | 2,243 | 2,160 |
| set-add-256 | 8.250 | 6.934 | 1,664 | 1,440 |
| map-set-8 | 26.750 | 30.500 | 7,320 | 6,000 |
| set-add-8 | 17.500 | 22.250 | 5,340 | No regression |
| class-escaping-store | 8.109 | 8.020 | 1,925 | 1,850 |
| json-parse-128B | 33.563 | 32.188 | 7,725 | 7,300 |
| json-parse-1024B | 49.953 | 48.609 | 11,666 | 11,000 |

- Profiling `map-set-256` separately at 997 µs intervals over 1,280,000 operations gave 3,979 / 13,933 allocator samples in the control (28.56%) and 780 / 10,281 with NG2 (7.59%). The limit was 12%. These profiles measure allocator share, independently of suite throughput.
- The ordinary, network and threading policies finished their allocator checks with zero placement errors and successful budget checks. Cross-core release finished 24 rounds with zero failures.
- All three churn runs finished eight cycles with checksum 350357495. The largest internal block stayed 63,488 bytes. Final internal free fell from 247,239 to 235,359 bytes, failing the fragmentation gate. The recorded minimum fell from 98,443 to 79,071 bytes. Median Map, JSON and object phases went from 27.401 / 6.852 / 9.917 seconds to 30.371 / 7.043 / 10.719 seconds. Recheck steady allocation and reclaim costs before another submission.
- With a 2 MiB PSRAM limit the same churn finished with 235,295 bytes free internally. Both intentional exhaustion images reported Map/Set entry allocation failure at startup PC 44. The last logged entry count rose from 12,288 to 24,576. These counts are progress markers, not exact failure sizes.
- Internal minimum at boot went from 100,731 to 91,207 bytes for Widgets and stayed 64,747 bytes for Smart Hub. Both fit the 16 KiB allowance. The held build did not proceed to interactive acceptance.
- The 70-minute soak had no reported faults. All 150 comparable cycle checksums matched 16 cycles apart (166 completed). Across 71 samples the largest internal and PSRAM blocks stayed at 63,488 and 8,257,536 bytes. Mean internal free by quarter after the startup sample was 214,375 / 218,954 / 213,175 / 220,024 bytes. The internal low-water mark reached 71,295 bytes. The only console errors in the session were the two planned exhaustion tests.

**For the next NG2 attempt**, profile the first eight inserts separately. A fresh table pays for both the initial one-entry slab and a resize to a 320-byte block. Look for duplicate dense-key and capacity checks. Keep exact fallback, quotas, the single-entry case, retry and cross-core ownership intact. Measure retained bytes after churn and the cost of release under pressure. These are hypotheses to check on the new control. Rerun all affected board gates before merging.

### Main

| Case | Round 1 off / on (µs) | Median off / on (µs) | On (cycles) | / C | / C++ int | / C++ double |
|---|---:|---:|---:|---:|---:|---:|
| empty-loop | 0.618 / 0.074 | 0.618 / 0.074 | 17.8 | 1.36x | 0.20x | 0.12x |
| direct-call | 0.682 / 0.071 | 0.682 / 0.071 | 17.0 | 1.41x | 0.11x | 0.08x |
| closure-call | 0.622 / 0.079 | 0.622 / 0.079 | 19.0 | 1.45x | 0.21x | 0.13x |
| method-call | 0.681 / 0.071 | 0.681 / 0.071 | 17.0 | 1.41x | 0.11x | 0.08x |
| class-field-read | 0.672 / 0.672 | 0.672 / 0.672 | 161.3 | 13.33x | 2.72x | 1.08x |
| class-field-write | 0.682 / 0.270 | 0.682 / 0.270 | 64.8 | 5.36x | 0.71x | 0.44x |
| object-field-read | 0.634 / 0.065 | 0.634 / 0.065 | 15.6 | 1.29x | 0.27x | 0.10x |
| array-index-read | 0.310 / 0.310 | 0.310 / 0.310 | 74.4 | 24.80x | 1.28x | 0.49x |
| array-index-write | 0.528 / 0.114 | 0.529 / 0.114 | 27.4 | 13.03x | 0.30x | 0.18x |
| array-push-pop | 1.111 / 1.111 | 1.111 / 1.111 | 266.6 | 14.73x | 2.52x | 1.61x |
| array-for-of | 0.398 / 0.398 | 0.398 / 0.398 | 95.5 | 31.84x | 1.65x | 1.61x |
| string-equals | 1.846 / 1.308 | 1.846 / 1.308 | 313.9 | 17.34x | 2.01x | 1.48x |
| string-switch-6 | 0.705 / 0.126 | 0.705 / 0.126 | 30.2 | 1.20x | 0.11x | 0.09x |
| string-concat | 2.714 / 2.156 | 2.714 / 2.155 | 517.2 | 42.74x | 1.08x | 0.96x |
| map-get | 0.643 / 0.642 | 0.643 / 0.642 | 154.1 | 9.57x | 0.70x | 0.50x |
| buffer-index-read | 0.531 / 0.222 | 0.531 / 0.222 | 53.3 | 17.76x | 0.58x | 0.29x |
| buffer-readInt16LE | 0.674 / 0.094 | 0.674 / 0.094 | 22.6 | 1.49x | 0.17x | 0.10x |
| class-allocation | 0.613 / 0.076 | 0.613 / 0.076 | 18.2 | 1.51x | 0.01x | 0.01x |
| json-parse | 1.535 / 1.002 | 1.534 / 1.002 | 240.5 | 18.36x | 0.02x | 0.02x |
| json-typed | 0.661 / 0.083 | 0.661 / 0.083 | 19.9 | 1.52x | 0.0012x | 0.0012x |
| array-map-inclusive | 1.914 / 1.938 | 1.762 / 1.891 | 453.8 | 48.28x | 2.55x | 2.55x |
| clock-read | 2.898 / 2.340 | 2.897 / 2.340 | 561.6 | 2.62x | 1.65x | 1.40x |
| byte-scan | 6.060 / 5.821 | 6.062 / 5.821 | 1,397.0 | 323.39x | 264.59x | 13.35x |
| stepped-int16-sum | 8.610 / 8.198 | 8.611 / 8.198 | 1,967.5 | 120.56x | 18.89x | 5.64x |
| pcm-level | 707.667 / 689.594 | 704.813 / 689.781 | 165,547.4 | 34.84x | 26.14x | 10.46x |

### Extended

| Case | Round 1 off / on (µs) | Median off / on (µs) | On (cycles) | / C | / C++ int | / C++ double |
|---|---:|---:|---:|---:|---:|---:|
| map-set-8 | 26.250 / 34.375 | 26.750 / 31.875 | 7,650.0 | 18.94x | 5.30x | 4.33x |
| set-add-8 | 17.625 / 23.125 | 17.500 / 21.500 | 5,160.0 | 19.25x | 3.42x | 3.04x |
| map-get-8 | 1.369 / 1.359 | 1.379 / 1.357 | 325.7 | 15.81x | 1.05x | 0.80x |
| map-has-8 | 1.110 / 1.112 | 1.114 / 1.111 | 266.6 | 15.87x | 0.90x | 0.69x |
| set-has-8 | 1.137 / 1.109 | 1.132 / 1.108 | 265.9 | 15.20x | 0.99x | 0.71x |
| map-for-of-8 | 5.070 / 4.475 | 5.084 / 4.346 | 1,043.0 | 139.07x | 9.07x | 8.28x |
| set-for-of-8 | 4.648 / 4.111 | 4.701 / 4.070 | 976.8 | 238.24x | 16.90x | 13.86x |
| map-keys-next-8 | 7.750 / 8.250 | 7.250 / 8.500 | 2,040.0 | 159.38x | 31.68x | 12.83x |
| map-set-64 | 12.188 / 11.328 | 12.094 / 11.953 | 2,868.7 | 10.62x | 1.76x | 1.70x |
| set-add-64 | 8.188 / 7.844 | 8.063 / 7.422 | 1,781.3 | 8.77x | 1.11x | 1.03x |
| map-get-64 | 1.074 / 1.055 | 1.080 / 1.064 | 255.4 | 12.70x | 0.88x | 0.68x |
| map-has-64 | 0.978 / 0.981 | 0.974 / 0.977 | 234.5 | 13.79x | 0.85x | 0.66x |
| set-has-64 | 0.998 / 0.980 | 1.000 / 0.978 | 234.7 | 13.04x | 0.94x | 0.68x |
| map-for-of-64 | 3.008 / 2.900 | 2.998 / 2.891 | 693.8 | 111.91x | 5.83x | 5.78x |
| set-for-of-64 | 2.709 / 2.707 | 2.609 / 2.625 | 630.0 | 203.23x | 10.84x | 10.38x |
| map-keys-next-64 | 3.250 / 3.156 | 3.125 / 3.172 | 761.3 | 62.92x | 11.97x | 4.88x |
| map-set-256 | 11.758 / 8.586 | 11.738 / 9.273 | 2,225.5 | 14.94x | 1.53x | 1.48x |
| set-add-256 | 8.266 / 5.078 | 8.250 / 6.652 | 1,596.5 | 13.76x | 1.13x | 1.06x |
| map-get-256 | 1.041 / 1.029 | 1.045 / 1.023 | 245.5 | 12.21x | 0.70x | 0.57x |
| map-has-256 | 0.961 / 0.958 | 0.959 / 0.959 | 230.2 | 14.12x | 0.67x | 0.54x |
| set-has-256 | 0.983 / 0.964 | 0.984 / 0.965 | 231.6 | 13.39x | 0.71x | 0.55x |
| map-for-of-256 | 2.760 / 2.713 | 2.762 / 2.705 | 649.2 | 106.43x | 5.41x | 5.41x |
| set-for-of-256 | 2.420 / 2.490 | 2.412 / 2.475 | 594.0 | 198.00x | 10.22x | 9.97x |
| map-keys-next-256 | 2.715 / 2.688 | 2.711 / 2.688 | 645.1 | 53.76x | 10.21x | 4.14x |
| class-local-read | 0.383 / 0.098 | 0.387 / 0.098 | 23.5 | 2.94x | 0.12x | 0.14x |
| class-escaping-store | 8.266 / 8.227 | 8.109 / 8.027 | 1,926.5 | 2.39x | 2.05x | 1.92x |
| json-parse-32B | 27.594 / 27.641 | 21.813 / 21.828 | 5,238.7 | 1.87x | 0.34x | 0.34x |
| json-typed-32B | 18.703 / 18.875 | 18.500 / 18.797 | 4,511.3 | 1.75x | 0.29x | 0.29x |
| json-parse-128B | 33.672 / 33.266 | 33.563 / 33.250 | 7,980.0 | 2.11x | 0.46x | 0.46x |
| json-typed-128B | 30.547 / 30.797 | 30.281 / 30.703 | 7,368.7 | 2.20x | 0.38x | 0.38x |
| json-parse-1024B | 49.953 / 51.484 | 49.953 / 48.797 | 11,711.3 | 0.92x | 0.30x | 0.30x |
| json-typed-1024B | 46.234 / 48.641 | 46.266 / 48.813 | 11,715.1 | 1.17x | 0.27x | 0.27x |
| generator-for-of | 0.219 / 0.164 | 0.227 / 0.156 | 37.4 | 4.68x | 0.40x | 0.25x |
| async-for-await | 801.125 / 802.000 | 33.063 / 33.125 | 7,950.0 | 92.23x | 3.80x | 3.78x |

### Async

| Case | Round 1 off / on (µs) | Median off / on (µs) | On (cycles) | / C | / C++ int | / C++ double |
|---|---:|---:|---:|---:|---:|---:|
| async-first-us | 424.000 / 426.000 | 96.000 / 89.000 | 21,360.0 | 309.57x | 11.41x | 11.25x |
| async-short-us | 7.500 / 7.688 | 4.313 / 4.563 | 1,095.1 | 15.73x | 0.55x | 0.53x |
| async-steady-us | 2.168 / 2.172 | 2.213 / 2.217 | 532.1 | 8.17x | 0.30x | 0.29x |
