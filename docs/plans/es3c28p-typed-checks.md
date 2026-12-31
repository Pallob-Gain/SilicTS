<!-- SilicTS board measurements. Project license not selected. -->

# ES3C28P measurements for UVM38

For UVM40, see the [paired ES3C28P measurements](native-integration-results.md#native-layouts-and-ownership)
and [Music command latency](native-integration-results.md#music-command-latency).
The measurements below use earlier firmware.

Measured on 2026-12-11 on the ESP32-S3 ES3C28P with 8 MiB octal PSRAM, USB console, 240 MHz and application LLVM optimization level 2. All three production benchmark images use [the benchmark example](../../examples/benchmark/src/main.ts). Each cell gives the median of rounds 2 through 26 in microseconds per operation. Round 1 warms the board. The empty loop is raw. The other cases subtract loop cost.

## What changed

1. **Baseline** uses the normal compiler selection (UVM26 for this example), 16 KiB instruction cache and size optimization for the heap and Rust.
2. **Speed** uses the very same package (SHA-256 `89f0e64a66fab58744c453af4ccd3655bd99410bbf237efd1cf64412a4d8c2a3`), 32 KiB instruction cache, ESP-IDF heap at `-O2` and Rust at opt-level 2. This is the earlier f4 configuration.
3. **Typed + speed** keeps those settings and builds with `--package-version 38` (SHA-256 `87b8951d0135c8dfd95a7547e7d3f4346c484f45b55011f3407ef592e3c875fa`). The compiler reuses already contiguous argument registers and omits unreachable implicit returns in functions without handlers. The host verifies the register table. The fixed firmware omits it.

| Operation | Baseline | Speed | Typed + speed | Typed vs speed |
|---|---:|---:|---:|---:|
| empty-loop | 0.651 | 0.650 | 0.638 | -1.8% |
| direct-call | 0.443 | 0.443 | 0.450 | 1.6% |
| closure-call | 138.063 | 61.120 | 59.176 | -3.2% |
| method-call | 570.241 | 123.895 | 110.809 | -10.6% |
| class-field-read | 27.774 | 22.549 | 14.314 | -36.5% |
| class-field-write | 29.638 | 23.468 | 14.689 | -37.4% |
| object-field-read | 27.905 | 22.683 | 14.399 | -36.5% |
| array-index-read | 31.156 | 23.123 | 21.824 | -5.6% |
| array-index-write | 33.958 | 24.688 | 22.890 | -7.3% |
| array-push-pop | 42.755 | 34.386 | 32.251 | -6.2% |
| array-for-of | 18.679 | 13.547 | 13.555 | 0.1% |
| string-equals | 25.214 | 20.582 | 17.158 | -16.6% |
| string-switch-6 | 88.197 | 72.474 | 60.432 | -16.6% |
| string-concat | 60.982 | 49.521 | 41.523 | -16.2% |
| map-get | 40.253 | 31.304 | 20.762 | -33.7% |
| buffer-index-read | 11.905 | 8.946 | 7.517 | -16.0% |
| buffer-readInt16LE | 17.693 | 13.593 | 13.612 | 0.1% |
| class-allocation | 1342.911 | 465.118 | 426.979 | -8.2% |
| json-parse | 198.064 | 97.203 | 86.401 | -11.1% |

No operation exceeded the roadmap's 3% slowdown threshold at equal cache settings. Direct calls rose by 0.007 µs, and two other cases rose by about 0.1%. This measures the SilicTS examples including their remaining managed operations. It does not establish C++ parity or isolate the cost of a single machine load.

A second capture on the final production image also cleared the per-case gate. Class-field reads were 14.315 µs, class allocation 427.518 µs and buffer indexing 7.518 µs over another 25 measured rounds.

The recorded median round durations were 1,791.393, 1,540.044 and 1,601.535 ms respectively. The last was 4.0% longer than speed alone. Each case increases its iteration count until the timed run reaches 50 ms or the count cap. Rounds can run different amounts of work, so use the individual operation times for the performance gate.

## Memory and image size

| Build | App bytes | Static internal RAM / capacity (B) | Boot internal heap (B) | Fixed package image (B) |
|---|---:|---:|---:|---:|
| Baseline | 883,280 | 87,267 / 358,144 | 383,244 | 2,449 |
| Speed | 943,584 | 87,915 / 341,760 | 366,092 | 2,449 |
| Typed + speed | 936,736 | 87,915 / 341,760 | 366,092 | 2,452 |

There are no external assets in the benchmark. Boot heap sums RAM and DRAM regions reported by ESP-IDF, excluding RTC RAM. The speed setting costs 17,152 bytes of that heap and 60,304 bytes of application flash on this workload. The final typed build saves 6,848 application bytes compared with speed alone. Keep automatic profile selection pending the agreed RAM floor and application-specific checks.

## Regression found during measurement

The first UVM38 build separated registers by representation without removing redundant argument copies and unreachable returns. It used 943,824 bytes of application flash. Class-field reads took 24.811 µs and class allocation took 508.479 µs. A reset and another 25 measured rounds gave 23.683 and 508.245 µs. Both runs missed the gate. After the compiler changes the number of static calls to `uvm_aot_move` in the benchmark LLVM fell from 1,213 to 1,061. These counts describe emitted code, not dynamic execution counts. The table above reports the corrected build.

## Board checks

- The normal Widgets build with external assets produced 90 widgets. The test console verified text edits, slider and switch state, tab navigation, rejection of a disabled button and reset.
- UVM38 Display reported 0 → 1 → 0 taps at logical coordinates (70,111) and (240,111). A separate manual run confirmed both buttons and brightness adjustment on the panel.
- UVM38 Smart Hub with external assets produced 284 widgets. The charging page advanced from 62% to 72% over two increments, reported 30 minutes and 3,600 Wh, and retained state on return to the home page.
- The two GUI checks above used the initial UVM38 build before argument-copy elimination. The final host checks compared checked and profiling-mode output again.
- A single UVM38 test image combined the unchanged Buffer and Timers example bodies with the owner-stack probe. The buffer completion marker, three timer ticks, 401,282 µs elapsed, asynchronous cleanup and all seven depth cases were observed. The lowest free main stack was 22,144 bytes, above the 20 KiB target. This is a measured minimum for the probe.
- The Music test used the bundled PCM resource at 12% volume, skipped the drive scan and used public settings with an empty SSID. Playback state went from Ready to Playing at 0:05 and Paused at 0:09. Free internal memory during playback was 96,755 bytes with a recorded minimum of 86,627 bytes. Sound quality, network streaming and post-association headroom remain unverified.
- A local client on the board exercised the Wi-Fi Server example's dashboard routes with the radio off. Both `/api/status` and `/` returned HTTP 200 and the expected body markers. The client stopped reading after finding the markers. This test covers the native HTTP listener, JSON and SSR on the chip. Router association, remote requests and WebSocket traffic need separate tests.

## Checked access and class specialization

Measured on 2026-12-11 with the same board, workload, opt-in UVM38, USB console and speed profile. The reference is the typed production build at `e003d688b`. Each column represents 25 rounds after one warm-up. The second run resets the board without reflashing. Times are µs per operation. Lower is faster.

| Case | Checkpoint | First run | After reset | After reset vs checkpoint |
|---|---:|---:|---:|---:|
| empty-loop | 0.638 | 0.638 | 0.638 | 0.0% |
| direct-call | 0.450 | 0.450 | 0.450 | 0.0% |
| closure-call | 59.176 | 58.654 | 58.942 | -0.4% |
| method-call | 110.809 | 90.861 | 91.442 | -17.5% |
| class-field-read | 14.314 | 14.314 | 14.314 | 0.0% |
| class-field-write | 14.689 | 14.692 | 14.693 | 0.0% |
| object-field-read | 14.399 | 14.419 | 14.419 | +0.1% |
| array-index-read | 21.824 | 5.149 | 5.149 | -76.4% |
| array-index-write | 22.890 | 5.234 | 5.234 | -77.1% |
| array-push-pop | 32.251 | 32.296 | 32.297 | +0.1% |
| array-for-of | 13.555 | 13.584 | 13.584 | +0.2% |
| string-equals | 17.158 | 17.157 | 17.158 | 0.0% |
| string-switch-6 | 60.432 | 60.433 | 60.444 | 0.0% |
| string-concat | 41.523 | 40.858 | 41.481 | -0.1% |
| map-get | 20.762 | 20.747 | 20.765 | 0.0% |
| buffer-index-read | 7.517 | 7.646 | 7.646 | +1.7% |
| buffer-readInt16LE | 13.612 | 13.649 | 13.649 | +0.3% |
| class-allocation | 426.979 | 393.381 | 393.481 | -7.8% |
| json-parse | 86.401 | 86.066 | 86.006 | -0.5% |

Both runs cleared the limit of a 3% increase per operation. Ignore total round time for this comparison because the benchmark varies its iteration count. The binary view read remains the largest slowdown in both runs (+1.7%). This benchmark exercises the paths in its own source. It does not establish the performance of arbitrary classes, a raw C++ load or other applications.

The first intermediate builds missed the limit for methods and class allocation. With guarded arithmetic restored after indexed reads, those cases took 124.687 and 521.835 µs. The compiler now lets eligible methods that never use their receiver share the numeric function optimizer. It also recognizes simple base constructors that copy parameters to every field in declaration order. It defines each field once. Derived constructors, decorators, field initializers and observable intermediate steps keep the original lowering. A receiver expression still executes before a call.

The final image used 930,464 application bytes, down 6,272 bytes from 936,736. Both images had zero external assets, a 2,452-byte fixed descriptor image, 87,915 bytes of static internal RAM and 366,092 bytes of boot heap. The measurements do not cover peak heap, stack or PSRAM consumption. All three flash segments passed upload verification.

### Fatal diagnostics

The [test application](../../tests/fixtures/typed-panic.tsx) ran separately on COM46 in test mode. The firmware, interpreter and both host AOT modes agreed on the message, function and instruction PC for each case. The host resolved each PC through the source map. Application handlers did not intercept a fatal error. Every reset returned to the same startup state.

| Case | Function | PC | TSX line |
|---|---|---:|---:|
| Null and undefined, tested independently | `requireValue` | 2 | 6 |
| Read at length | `read` | 4 | 10 |
| Write beyond length | `write` | 5 | 14 |
| Missing required key | `lookup` | 8 | 18 |
| Length growth | `click_6` | 27 | 51 |

The board also executed successful append, truncation and optional reads. Fixed-length view bounds and wide integer diagnostics have separate host coverage. After rerunning the six cases on the final compiler output, the board was returned to the production benchmark with profiling disabled. A third 25-round run again cleared the 3% limit. Array reads and writes took 5.149 and 5.234 µs, method calls 90.838 µs, class allocation 393.437 µs and buffer indexing 7.646 µs.

## Reproduce

From PowerShell, build the two packages and three separate directories. Verify each with `node tools/verify-firmware.mjs DIRECTORY` before uploading. Follow the [board procedure](roadmap.md#how-to-verify-on-the-board) to capture each run independently.

```powershell
node tools/silicts.mjs build examples/benchmark/main.ts --target ES3C28P -o out/bench.uvm
node tools/silicts.mjs build examples/benchmark/main.ts --target ES3C28P --package-version 38 -o out/bench38.uvm
node tools/silicts.mjs firmware out/bench.uvm --console usb -o out/bench-base
node tools/silicts.mjs firmware out/bench.uvm --console usb --performance-profile speed -o out/bench-speed
node tools/silicts.mjs firmware out/bench38.uvm --console usb --performance-profile speed -o out/bench-typed
```

## Direct methods and loop inlining

The S1b contract build on 2026-12-11 used the same ES3C28P, production speed profile and 240 MHz CPU as the previous class build. The compiler used `--package-version 38` and the new signature format. COM46 reported all three uploaded segments verified. The final package SHA-256 is `6c5500653673fb59cbcd201ee5206bf8e4572031aad3fdb8f56bc2f108a22e03`.

The first build resolved the call through `const target = scaler` to a scalar helper. The method case fell from 90.861 to 0.480 µs, but the standalone case rose from 0.450 to 0.488 µs. Eliminating redundant copies in straight-line functions brought these to 0.472 and 0.480 µs respectively. Neither intermediate build cleared the 3% rule for direct calls. The final build substitutes the single numeric expression at eligible loop sites. Generated LLVM for both benchmark loops contains a multiply without an intervening method lookup or helper call for that multiply. The native checkpoint remains conditional.

Each column reports the median of 25 rounds after one warm-up. Units are µs per iteration after subtracting the loop baseline, except the raw empty loop and total round time in milliseconds.

| Case | Previous | Final | Change in time |
| --- | ---: | ---: | ---: |
| empty-loop | 0.638 | 0.640 | +0.3% |
| direct-call | 0.450 | 0.293 | -34.9% |
| closure-call | 58.654 | 58.632 | 0.0% |
| method-call | 90.861 | 0.304 | -99.7% |
| class-field-read | 14.314 | 14.330 | +0.1% |
| class-field-write | 14.692 | 14.676 | -0.1% |
| object-field-read | 14.419 | 14.408 | -0.1% |
| array-index-read | 5.149 | 5.154 | +0.1% |
| array-index-write | 5.234 | 5.222 | -0.2% |
| array-push-pop | 32.296 | 29.557 | -8.5% |
| array-for-of | 13.584 | 13.585 | 0.0% |
| string-equals | 17.157 | 17.111 | -0.3% |
| string-switch-6 | 60.433 | 60.436 | 0.0% |
| string-concat | 40.858 | 41.671 | +2.0% |
| map-get | 20.747 | 18.042 | -13.0% |
| buffer-index-read | 7.646 | 7.645 | 0.0% |
| buffer-readInt16LE | 13.649 | 13.642 | -0.1% |
| class-allocation | 393.381 | 331.044 | -15.8% |
| json-parse | 86.066 | 86.855 | +0.9% |
| round-ms | 1672.725 | 1561.117 | -6.7% |

Every individual case was within the 3% slowdown limit. String concatenation had the largest increase at 2.0%. Relative timings include instruction placement and cache effects. The approximately 299-fold reduction applies to this exact inlined method expression. The measurement does not establish general C++ parity. Captured calls, mutable methods, field reads and indexed storage still use managed paths.

The application fell from 930,464 to 927,072 bytes (3,392 bytes saved). Both have zero external assets, 87,915 bytes of static internal RAM and the same boot-time internal heap regions. Peak dynamic RAM and stack usage were not measured. The board remains on the final production benchmark with profiling disabled.

## Declared methods and native callback entry checks

On 2026-12-11, the ES3C28P on COM46 ran the production speed profile with a 240 MHz CPU, 32 KiB instruction cache and profiling off. Each column below is the median of rounds 2 through 26. The reference was the preceding direct-method build (`bench-inline`). The final build (`bench-copy`) used UVM38 package SHA-256 `63e11f997a52ef6a65ab934d99107c60fb4e26e36c4b66ae6655f621200246ea`. Firmware verification and the three segment hashes passed.

The first build with fused entry checks reduced the application to 911,744 bytes. It missed the timing limit on class allocation at 347.266 µs, reproduced at 347.283 µs after a reset. The final build saves the argument array and managed invocation at one loop site per eligible class. This costs 384 bytes compared with the intermediate build. The prototype and own data properties remain intact.

Times are µs per operation after subtracting the empty loop. The empty loop itself is raw. The final row is elapsed milliseconds for an adaptive benchmark round whose operation counts can vary.

| Case | Previous | Final | Change in time |
| --- | ---: | ---: | ---: |
| empty-loop | 0.640 | 0.658 | +2.8% |
| direct-call | 0.293 | 0.260 | -11.3% |
| closure-call | 58.632 | 59.119 | +0.8% |
| method-call | 0.304 | 0.261 | -14.1% |
| class-field-read | 14.330 | 14.251 | -0.6% |
| class-field-write | 14.676 | 14.669 | 0.0% |
| object-field-read | 14.408 | 14.339 | -0.5% |
| array-index-read | 5.154 | 5.131 | -0.4% |
| array-index-write | 5.222 | 5.221 | 0.0% |
| array-push-pop | 29.557 | 29.521 | -0.1% |
| array-for-of | 13.585 | 13.536 | -0.4% |
| string-equals | 17.111 | 17.076 | -0.2% |
| string-switch-6 | 60.436 | 60.473 | +0.1% |
| string-concat | 41.671 | 41.615 | -0.1% |
| map-get | 18.042 | 18.012 | -0.2% |
| buffer-index-read | 7.645 | 7.630 | -0.2% |
| buffer-readInt16LE | 13.642 | 13.653 | +0.1% |
| class-allocation | 331.044 | 165.140 | -50.1% |
| json-parse | 86.855 | 86.459 | -0.5% |
| round-ms | 1561.117 | 1551.000 | -0.6% |

The largest slowdown was 2.8% on the empty loop, within the 3% per-case limit. Adding back each round's empty loop before taking the median gives 0.944 → 0.919 µs for the inlined method and 0.933 → 0.918 µs for the direct call. The method case exercises one arithmetic expression. Inheritance, polymorphic calls and `super` were checked for correctness in the interpreter and native host tests. Their timings are separate from this benchmark.

The application changed from 927,072 to 912,128 bytes (14,944 bytes saved). Total flashed payload fell from 952,480 to 937,536 bytes, with zero external assets. Static internal RAM stayed at 87,915 bytes and boot heap regions matched. Peak heap and stack usage were not measured. The intermediate `.uvm` grew from 19,865 to 20,091 bytes. Duplicate `_strict` functions in the fixed LLVM module fell from 22 to 12. Both builds still contain managed calls and checked loads at opaque boundaries.

The board remains on this final headless benchmark. The USB console was released.

## S1c typed native firmware

On December 12, 2026 the ES3C28P on COM46 ran the production benchmark
with USB console, 240 MHz CPU, 32 KiB instruction cache and the speed
profile. Profiling and test mode were off. Both builds used UVM38. The
reference is `bench-copy` above. The final package `bench-final` has SHA-256
`0184cbab5b82dcf93c52be786bc3d972541f55e66484f6eb873cd83fcb5d7759`.
The firmware verifier passed and the three uploaded segments passed hash
verification. The board was left on this production benchmark.

Each row reports the median of rounds 2–26. Times are µs per operation
after empty-loop subtraction, apart from the raw empty loop and the
adaptive round duration in milliseconds. The adaptive run can change the
number of iterations. It is unsuitable for comparing fixed workloads.

| Case | Previous | S1c | Change in time |
| --- | ---: | ---: | ---: |
| empty-loop | 0.658 | 0.665 | 1.06% |
| direct-call | 0.260 | 0.275 | 5.77% |
| closure-call | 59.119 | 57.954 | -1.97% |
| method-call | 0.261 | 0.265 | 1.53% |
| class-field-read | 14.251 | 12.753 | -10.51% |
| class-field-write | 14.669 | 13.621 | -7.14% |
| object-field-read | 14.339 | 12.856 | -10.34% |
| array-index-read | 5.131 | 3.569 | -30.44% |
| array-index-write | 5.221 | 4.252 | -18.56% |
| array-push-pop | 29.521 | 29.004 | -1.75% |
| array-for-of | 13.536 | 13.571 | 0.26% |
| string-equals | 17.076 | 16.086 | -5.80% |
| string-switch-6 | 60.473 | 59.274 | -1.98% |
| string-concat | 41.615 | 40.45 | -2.80% |
| map-get | 18.012 | 17.482 | -2.94% |
| buffer-index-read | 7.63 | 5.002 | -34.44% |
| buffer-readInt16LE | 13.653 | 11.694 | -14.35% |
| class-allocation | 165.14 | 163.245 | -1.15% |
| json-parse | 86.459 | 85.456 | -1.16% |
| round-ms | 1551 | 1571.792 | 1.34% |

Direct calls are the sole exception to the original 3% rule. After
subtraction the difference is 0.015 µs, or 15 ns. Including loop overhead,
the median was 0.918 → 0.940 µs (+2.40%). The preliminary image and its
reset run also measured 0.275 µs after subtraction. The user considers
this difference equivalent for this comparison. Keep both readings
visible and retain the normal rule for future comparisons. The helper
and method in this benchmark both inline. These timings do not predict
the cost of a polymorphic call.

An experimental power-of-two scaling shortcut increased both call cases
to 0.382 µs. It was removed before producing the final image.

| Linked measurement | Previous | S1c |
| --- | ---: | ---: |
| Application bytes | 912,128 | 896,416 |
| Total upload bytes | 937,536 | 921,824 |
| External asset bytes | 0 | 0 |
| Static internal RAM bytes | 87,915 | 87,915 |
| Package bytes | 20,091 | 20,175 |
| Additional strict bodies | 12 | 0 |

A separate speed-profile test image exercised Buffer, Timers and seven
owner-stack cases. It reached the Buffer completion marker, three timer
ticks, and completed direct, closure, table method, class method, getter,
try/finally and map callback recursion. Minimum free main stack was
22,160 bytes (previously 22,144), above the 20 KiB threshold. This is a
high-water reading for that workload. It does not measure overall peak heap.

### Voice Assistant size comparison

Both baseline-profile firmware builds used the same 189,598-byte UVM38
package with the public example configuration, SHA-256
`9e8cb917096d1e689e1d8972a03ba9a9b1c79f4a01484682ddd624b5d4417ccb`.
Both passed verification offline. Neither was run or deployed.

| Measurement | ABI v8 with `--legacy-lowering` | ABI v9 |
| --- | ---: | ---: |
| Application bytes | 2,825,728 | 2,474,944 |
| External asset bytes | 865,852 | 865,852 |
| Total upload bytes | 3,716,988 | 3,366,204 |
| Static internal RAM bytes | 165,379 | 165,379 |
| Additional strict bodies | 56 | 0 |

The application shrank by 350,784 bytes (12.41%). The original estimate
of 0.75–0.90 MB used an older build with 225 dual-compiled functions and
included wrappers, budgeted paths and strict code already eliminated in
earlier stages. The same-package comparison isolates the remaining change.
It gives no information about playback speed or peak memory during a call.

## Typed heap and native loop checkpoint

On 2026-12-12, ES3C28P on COM46 ran the S1c benchmark source from `94451eb2a` under the newer compiler. The reference is `out/home-s1/bench-final` and the comparison is `out/home-s1/bench-s2-cold`. Both use the speed profile, USB, 240 MHz and 32 KiB instruction cache. Three segments verified. Each entry is the median of rounds 2 through 26. The first round warms the caches. All 19 existing cases met the 3% gate at this checkpoint.

| Case | S1c µs | New µs |
|---|---:|---:|
| Empty loop | 0.665 | 0.649 |
| Direct call | 0.275 | 0.054 |
| Closure call | 57.954 | 0.017 |
| Method call | 0.265 | 0.088 |
| Class field read | 12.753 | 0.063 |
| Class field write | 13.621 | 0.062 |
| Object field read | 12.856 | 0.063 |
| Array index read, inclusive | 4.234 | 0.433 |
| Array index write, inclusive | 4.917 | 0.600 |
| Array push/pop | 29.004 | 28.626 |
| Array for-of, inclusive | 14.236 | 0.415 |
| String equality | 16.086 | 2.361 |
| Switch, six strings | 59.274 | 4.091 |
| String concatenation | 40.450 | 2.911 |
| Map lookup | 17.482 | 11.241 |
| Buffer index read, inclusive | 5.667 | 0.550 |
| Buffer readInt16LE | 11.694 | 0.053 |
| Class allocation | 163.245 | 23.379 |
| JSON.parse | 85.456 | 77.201 |

The benchmark normally subtracts the separate empty-loop time. The four inclusive rows restore the corresponding round's loop time **before** taking the median. These loops optimized below the cost of the separate accumulator, so the subtracted values are unsuitable as durations. The inlined arithmetic cases measure the resulting computation. General dynamic method calls can cost more.

| Bytes | S1c | New |
|---|---:|---:|
| Application | 896,416 | 915,344 |
| External assets | 0 | 0 |
| Whole flash payload | 921,824 | 940,752 |
| Static internal RAM | 87,915 | 87,915 |

Initial power-of-two specialization speculatively executed a software floating-point routine. Xtensa disassembly exposed the call. Constraining the cold floating operation to its actual branch reduced the direct case from 0.369 to 0.054 µs.

### Extended measurements and Music

The extended source adds typed JSON, mapped output validation and a clock case. The first run (`bench-s2-extended`) used 911,840 application bytes, 937,248 payload bytes and 87,475 B static RAM. Typed JSON took 72.660 µs for the three-field document, the map took 1.910 µs per element including allocation, and the clock read took 2.787 µs after subtraction. This variant also measured 126.019 µs for dynamic JSON and 29.950 µs for push/pop. Both initially exceeded the previous gate. See the corrected run below. Source and code layout changed between the two runs.

The separate `music-s2` check used the public template, muted bundled PCM, the test profile and no live service. All four segments verified. Console snapshots progressed from Ready to Playing at 0:05 and Paused at 0:09. The image used 2,712,096 B application, 1,810,920 B assets, 4,548,424 B total payload and 166,939 B static RAM. Profile sample 12 reported 96,611 B internal free, 94,208 B largest, 86,627 B minimum free, 7,726,448 B PSRAM free and 35,540 B main task stack margin. The earlier Music fixture had different volume and compilation settings. Its minimum free was also 86,627 B, with 144 B more free at the sample and 528 B more stack margin. No conclusion about audio quality, real touches or live radio follows from this test.

### Extended benchmark after correcting the two regressions

On 2026-12-12 all three segments of `bench-s2-gates` verified on the ES3C28P on COM46. The median of rounds 2–26 met the 3% gate for each of the 19 original cases against S1c. The dynamic JSON and push/pop paths now avoid staging the full argument window. Unused operation groups were omitted. The compiler also changed code placement, so these figures measure the combined result.

| µs per operation | S1c | Extended after fixes |
|---|---:|---:|
| Direct call | 0.275 | 0.055 |
| Method call | 0.265 | 0.055 |
| Class allocation | 163.245 | 24.729 |
| Dynamic JSON parse | 85.456 | 68.759 |
| Array push/pop | 29.004 | 26.811 |
| String switch | 59.274 | 4.075 |
| Array read, including loop | 4.234 | 0.438 |
| Array write, including loop | 4.917 | 0.607 |
| Array for-of, including loop | 14.236 | 0.407 |
| Byte read, including loop | 5.667 | 0.549 |
| Closure call, including loop | 58.619 | 0.653 |

Inclusive figures restore each round's measured loop cost before taking the median. Subtraction can yield negative numbers at this scale. The new three-field typed JSON case measured 71.546 µs with schema validation. The map took 1.828 µs per element including allocation and the clock read took 2.787 µs after loop subtraction.

Application flash was 883,408 B with no external assets, total payload 908,816 B and static RAM 87,475 B. Application flash fell 28,432 B from the first extended run on the same source. Compared with S1c's original source the extended run used 13,008 B less application flash and 440 B less static RAM. This check did not measure peak runtime RAM. Later compiler and storage work requires a separate measurement.

## Final-stage timing and board checks

On 2026-12-12 the ES3C28P on COM46 ran at 240 MHz with the speed profile,
32 KiB instruction cache, USB console and profiling disabled. Each median
uses rounds 2–26. In this table all rows include the loop. The calculation
restores each round's own loop cost before taking the median. This makes
short loops comparable even when the separate empty accumulator costs
more than the specialized loop. The source gained three cases after S1c.
Inlining and motion of loop-invariant work are included.

| µs per iteration, including loop | S1c | Final timing build |
|---|---:|---:|
| Direct call | 0.940 | 0.712 |
| Closure call | 58.619 | 0.653 |
| Method call | 0.930 | 0.712 |
| Class field read | 13.418 | 0.703 |
| Class field write | 14.286 | 0.719 |
| Object field read | 13.521 | 0.703 |
| Number list read | 4.234 | 0.438 |
| Number list write | 4.917 | 0.608 |
| Number list for-of | 14.236 | 0.398 |
| Number list push/pop | 29.669 | 7.378 |
| String equality | 16.751 | 2.964 |
| Six-string switch | 59.939 | 4.740 |
| String concatenation | 41.115 | 3.727 |
| Map lookup | 18.147 | 12.516 |
| Buffer index read | 5.667 | 0.549 |
| Buffer readInt16LE | 12.359 | 0.714 |
| Class allocation | 163.910 | 25.357 |
| Dynamic JSON parse | 86.121 | 69.170 |
| Typed JSON parse | — | 68.966 |
| Clock read | — | 3.187 |

The original 19 cases met the 3% timing gate against S1c. The table above
uses `bench-packed` for the final timing build. `bench-charges`,
`bench-grammar` and `bench-packed` used byte-identical input packages. In `bench-charges`, reusing the
numeric clock slot and computing the incoming byte charge once reduced
the clock case from 3.316 to 2.530 µs after loop subtraction. Push/pop
fell from 8.022 to 6.720 µs.

The `bench-grammar` build includes the unified string-to-number
parser, pressure handling for scalar containers and additional frame
write elimination. All 22 cases were within the 3% limit or faster than
`bench-charges`. After loop subtraction, dynamic JSON moved from 78.113
to 67.896 µs and typed JSON from 67.403 to 68.465 µs. The time to run a
whole round increased from 1,510.761 to 1,605.993 ms. The benchmark
adapts the iteration count to each case, so rounds can do different
amounts of work.

The final `bench-packed` image includes the bounds proof, packed array
windows and collector corrections. It passed artifact verification and the
three flash segments verified on COM46. All 22 cases stayed within the
3% limit or improved compared with `bench-grammar`. The biggest increase
was dynamic JSON at 0.9%. Number-list iteration fell from 0.407 to 0.398 µs
including loop overhead. The median round took 1,605.291 ms. After the
packed-array probe, the benchmark was restored on COM46. A second capture
of 25 measured rounds gave a median of 1,605.217 ms.

Three measurements remain slower than the earlier extended build
`bench-s2-gates`. In the benchmark's reported units these are Map lookup
(11.393 to 11.859 µs), concatenation (2.872 to 3.070 µs) and array map
(1.828 to 1.941 µs per element including allocation). These measurements
on one board do not establish C++ parity for arbitrary applications.

| Build in `out/home-s1` | Application B | External assets B | Total payload B | Static internal RAM B |
|---|---:|---:|---:|---:|
| S1c `bench-final` | 896,416 | 0 | 921,824 | 87,915 |
| `bench-s5` | 887,344 | 0 | 912,752 | 87,475 |
| `bench-window` | 886,256 | 0 | 911,664 | 87,475 |
| `bench-charges` | 892,608 | 0 | 918,016 | 87,475 |
| `bench-grammar` | 893,536 | 0 | 918,944 | 87,475 |
| `bench-packed` | 893,616 | 0 | 919,024 | 87,475 |
| `packed-audit` | 683,872 | 0 | 709,280 | 87,443 |
| `writer-s5` | 668,080 | 0 | 693,488 | 87,443 |
| `widgets-s5` | 1,072,512 | 949,180 | 2,047,100 | 93,975 |
| `music-s4` | 2,703,152 | 1,810,920 | 4,539,480 | 166,895 |

The last pass added 80 application bytes relative to
`bench-grammar`. The image remains 2,800 bytes below S1c and saves 440 bytes of
static RAM. Peak stack, dynamic internal memory and PSRAM usage for this
last build remain unmeasured.

- Reusing contiguous argument ranges reduced package instructions from
  2,003 to 1,974 and fixed IR calls to `uvm_aot_move` from 491 to 462.
  The benchmark still contains 38 call preparations and 28 indirect
  invocations in the IR. These counts describe call sites across the
  image, not the dynamic cost of one iteration. The linked ELF retains
  general runtime entry points.
- The packed-array probe used the ten counted sums in
  [the parity test](../../tests/number-lists-aot.test.mjs). The firmware
  report shows ten direct window acquisitions in the IR and the acquisition
  symbol in the ELF. The main benchmark has no such calls or linked symbol.
  All ten results matched on COM46, including signed and unsigned sums
  beyond the exact integer range of binary64 and the f32 rounding case.
  This probe checked correctness. It did not measure packed-array latency.
- The writer probe used unaligned DataView and Buffer paths. Readback
  produced `words 4660 4660`, `view 52 515 515 18` and `float 1.25 1.25`.
  The Xtensa writer contains byte stores (`s8i`). This image reported
  `omitted-acyclic-v1` and passed firmware verification.
- Widgets returned four 90-widget snapshots. Their widget trees, updates,
  logs, fault state and disabled-control response matched the previous
  test. Input came from the USB protocol. Physical touch accuracy was
  outside this check.
- The muted, offline Music build used a public template. No radio, live
  Wi-Fi, Voice Assistant, Echo Bot or listening test was performed.

## Compiler-driven native paths on December 12, 2026

The ES3C28P ran both [benchmark entries](../../examples/benchmark/README.md)
at 240 MHz with USB, the speed profile, 32 KiB instruction cache and profiling
disabled. Each upload verified three segments. Results are medians of rounds
2–26 in **µs per operation including the loop**. Negative percentages mean
less elapsed time. No live network, GUI or audio work ran on this board.

### Adaptive benchmark

The starting point is the published `bench-packed` run above. Each sample
adds back its own empty-loop cost before aggregation, except for the
already inclusive map transform and the empty loop itself. The new run
is `bench-native5`.

| Case | Previous | Current | Change |
|---|---:|---:|---:|
| `empty-loop` | 0.657 | 0.648 | -1.4% |
| `direct-call` | 0.712 | 0.715 | +0.4% |
| `closure-call` | 0.653 | 0.652 | -0.2% |
| `method-call` | 0.712 | 0.715 | +0.4% |
| `class-field-read` | 0.703 | 0.702 | -0.1% |
| `class-field-write` | 0.719 | 0.718 | -0.1% |
| `object-field-read` | 0.703 | 0.702 | -0.1% |
| `array-index-read` | 0.438 | 0.387 | -11.6% |
| `array-index-write` | 0.608 | 0.607 | -0.2% |
| `array-push-pop` | 7.378 | 7.404 | +0.4% |
| `array-for-of` | 0.398 | 0.390 | -2.0% |
| `string-equals` | 2.964 | 2.980 | +0.5% |
| `string-switch-6` | 4.740 | 4.750 | +0.2% |
| `string-concat` | 3.727 | 3.727 | 0.0% |
| `map-get` | 12.516 | 0.670 | -94.6% |
| `buffer-index-read` | 0.549 | 0.548 | -0.2% |
| `buffer-readInt16LE` | 0.714 | 0.714 | 0.0% |
| `class-allocation` | 25.357 | 0.649 | -97.4% |
| `json-parse` | 69.170 | 44.176 | -36.1% |
| `json-typed` | 68.966 | 42.549 | -38.3% |
| `array-map-inclusive` | 1.941 | 1.906 | -1.8% |
| `clock-read` | 3.187 | 3.192 | +0.2% |

The invariant Map case performs the lookup on first execution and reuses
its value when the compiler proves this safe. The original class case only
needs the most recent fields. Both permit elimination of repeated work.
Use the extended changing-key and retained-object cases below to assess
the cost of actual operations.

Two experiments affected the final design.

- Releasing every dead temporary raised adjusted concatenation time from
  3.070 to 16.536 µs. Releasing allocation owners selectively restored it to
  3.079 µs, or 3.727 µs including the loop in both builds.
- The intermediate `bench-native4` build increased array reads from 0.438
  to 0.458 µs. The Xtensa hot loop had extra spills. Marking cached numeric
  reads as likely and writing the diagnostic PC on the checked edge reduced
  this to 0.387 µs with an identical input package and application size.
  All 22 adaptive cases finished within 3% of the starting result or faster.

### Extended benchmark

These comparisons start with `bench-ext1`, an **intermediate build** after
the first table and cursor changes. The extended entry did not exist at the
published checkpoint. `bench-ext3` contains the subsequent compiler changes.
Its IR has no numeric-list window reads affected by the final adaptive
array tuning. See the [interpretation notes](../../examples/benchmark/README.md#reading-the-results)
for what each timed span includes.

| Case | First extended run | Current | Change |
|---|---:|---:|---:|
| `map-set-8` | 42.250 | 38.625 | -8.6% |
| `set-add-8` | 34.625 | 31.500 | -9.0% |
| `map-get-8` | 10.688 | 8.465 | -20.8% |
| `map-has-8` | 6.933 | 6.437 | -7.2% |
| `set-has-8` | 6.927 | 6.451 | -6.9% |
| `map-for-of-8` | 21.469 | 20.033 | -6.7% |
| `set-for-of-8` | 16.574 | 14.863 | -10.3% |
| `map-keys-next-8` | 102.500 | 25.000 | -75.6% |
| `map-set-64` | 21.969 | 19.344 | -11.9% |
| `set-add-64` | 18.500 | 17.422 | -5.8% |
| `map-get-64` | 10.682 | 8.408 | -21.3% |
| `map-has-64` | 7.070 | 6.521 | -7.8% |
| `set-has-64` | 7.061 | 6.528 | -7.5% |
| `map-for-of-64` | 17.850 | 17.148 | -3.9% |
| `set-for-of-64` | 12.629 | 12.002 | -5.0% |
| `map-keys-next-64` | 65.906 | 12.875 | -80.5% |
| `map-set-256` | 22.516 | 18.852 | -16.3% |
| `set-add-256` | 19.434 | 17.109 | -12.0% |
| `map-get-256` | 11.705 | 8.438 | -27.9% |
| `map-has-256` | 10.001 | 6.462 | -35.4% |
| `set-has-256` | 9.991 | 6.460 | -35.3% |
| `map-for-of-256` | 17.463 | 16.910 | -3.2% |
| `set-for-of-256` | 12.260 | 11.695 | -4.6% |
| `map-keys-next-256` | 61.504 | 11.684 | -81.0% |
| `class-local-read` | 1.027 | 0.988 | -3.8% |
| `class-escaping-store` | 85.152 | 17.664 | -79.3% |
| `json-parse-32B` | 49.438 | 35.031 | -29.1% |
| `json-typed-32B` | 31.828 | 30.719 | -3.5% |
| `json-parse-128B` | 52.906 | 49.047 | -7.3% |
| `json-typed-128B` | 51.031 | 45.813 | -10.2% |
| `json-parse-1024B` | 203.734 | 181.750 | -10.8% |
| `json-typed-1024B` | 227.563 | 177.188 | -22.1% |
| `generator-for-of` | 46.211 | 6.594 | -85.7% |
| `async-for-await` | 821.563 | 626.063 | -23.8% |

The asynchronous iterator still pays for real asynchronous work.
The 1 KiB JSON case grows the string inside the same three-field object.
It does not establish throughput for arbitrary schemas or nested objects.

### Resource comparison

| Build | Application bytes | External asset bytes | Static internal RAM bytes |
|---|---:|---:|---:|
| Adaptive, previous | 893,616 | 0 | 87,475 |
| Adaptive, current | 919,056 | 0 | 87,475 |
| Extended, first | 897,184 | 0 | 87,475 |
| Extended, current | 881,584 | 0 | 87,475 |

The adaptive image grew by 25,440 bytes (2.85%) and the extended image
shrank by 15,600 bytes (1.74%). These are different programs. The linker
figures exclude live heap, PSRAM and stack use. Neither peak RAM nor the
impact on Music, Widgets or Voice Assistant can be inferred from them.

## Native iterators and collections on December 12, 2026

The ES3C28P on COM46 ran the speed profile at 240 MHz with a 32 KiB
instruction cache. Each number is the median of rounds 2 through 26.
Units are microseconds per operation except `round-ms`, which measures the
whole round in milliseconds. The controls are the previous working tree
measurements above on the same hardware, not a C++ baseline.

### Extended results

`bench-ext3` compared with `bench-ranges`. All 34 individual results
stayed within the 3% regression limit or improved. The changing-key tests
exercise actual lookups. The 8-entry set insertion is the only increase.

| Case | Previous | Current | Change |
|---|---:|---:|---:|
| `map-set-8` | 38.625 | 34.375 | -11.0% |
| `set-add-8` | 31.500 | 32.375 | +2.8% |
| `map-get-8` | 8.465 | 7.539 | -10.9% |
| `map-has-8` | 6.437 | 5.402 | -16.1% |
| `set-has-8` | 6.451 | 5.387 | -16.5% |
| `map-for-of-8` | 20.033 | 17.207 | -14.1% |
| `set-for-of-8` | 14.863 | 11.947 | -19.6% |
| `map-keys-next-8` | 25.000 | 19.375 | -22.5% |
| `map-set-64` | 19.344 | 18.422 | -4.8% |
| `set-add-64` | 17.422 | 16.734 | -3.9% |
| `map-get-64` | 8.408 | 7.492 | -10.9% |
| `map-has-64` | 6.521 | 5.438 | -16.6% |
| `set-has-64` | 6.528 | 5.419 | -17.0% |
| `map-for-of-64` | 17.148 | 14.563 | -15.1% |
| `set-for-of-64` | 12.002 | 9.371 | -21.9% |
| `map-keys-next-64` | 12.875 | 9.828 | -23.7% |
| `map-set-256` | 18.852 | 18.051 | -4.2% |
| `set-add-256` | 17.109 | 16.355 | -4.4% |
| `map-get-256` | 8.438 | 7.492 | -11.2% |
| `map-has-256` | 6.462 | 5.386 | -16.7% |
| `set-has-256` | 6.460 | 5.370 | -16.9% |
| `map-for-of-256` | 16.910 | 14.283 | -15.5% |
| `set-for-of-256` | 11.695 | 9.068 | -22.5% |
| `map-keys-next-256` | 11.684 | 9.023 | -22.8% |
| `class-local-read` | 0.988 | 0.559 | -43.4% |
| `class-escaping-store` | 17.664 | 15.063 | -14.7% |
| `json-parse-32B` | 35.031 | 34.938 | -0.3% |
| `json-typed-32B` | 30.719 | 29.938 | -2.5% |
| `json-parse-128B` | 49.047 | 41.391 | -15.6% |
| `json-typed-128B` | 45.813 | 36.344 | -20.7% |
| `json-parse-1024B` | 181.750 | 95.516 | -47.4% |
| `json-typed-1024B` | 177.188 | 88.734 | -49.9% |
| `generator-for-of` | 6.594 | 0.719 | -89.1% |
| `async-for-await` | 626.063 | 86.500 | -86.2% |
| `round-ms` | 225.824 | 185.838 | -17.7% |

The timer for async iteration includes the first suspension, 16 values
and the final completion check. The denominator is 16. These are elapsed
times, including scheduler cooperation. The first intermediate image
reported 72.688 µs per value. The next intermediate image measured
73.188 and 84.563 µs on two runs of the same binary. The final image
measured 86.500 µs. These results establish a substantial improvement
over 626.063 µs. They do not isolate a timing benefit for deferred spills
alone. A competing Promise job still takes precedence.

The first two builds raised the local class loop to 1.047 and 1.043 µs.
Disassembly of the second build showed unchanged instructions in the
timed loop. One growing recurrence had prevented integer narrowing
throughout this function. Widening only the unstable ranges lets LLVM
use an unsigned comparison and native integer additions. The sum shared
with the retained-object test still uses binary64. An 8-entry set took
34.625 µs per insert before the growth change and 34.375 on repeat.
Reserving capacities of 1, 2, 4 and 8 reduced the final median to 32.375.
Small tables may hold up to three extra charged entries while growing
through those sizes. They retry with exact capacity near the quota.

### Adaptive results

`bench-native5` compared with `bench-ranges-main`. The adaptive benchmark
subtracts its empty loop. The table adds the same round's loop back
before taking the median, except for the inclusive transform, empty loop
and whole round. The invariant map read and replaceable class allocation
can be optimized away. Use the changing-key and retained tests above
when estimating work that must execute.

| Case | Previous | Current | Change |
|---|---:|---:|---:|
| `empty-loop` | 0.648 | 0.648 | 0.0% |
| `direct-call` | 0.715 | 0.715 | 0.0% |
| `closure-call` | 0.652 | 0.652 | 0.0% |
| `method-call` | 0.715 | 0.715 | 0.0% |
| `class-field-read` | 0.702 | 0.702 | 0.0% |
| `class-field-write` | 0.718 | 0.718 | 0.0% |
| `object-field-read` | 0.702 | 0.702 | 0.0% |
| `array-index-read` | 0.387 | 0.387 | 0.0% |
| `array-index-write` | 0.607 | 0.607 | 0.0% |
| `array-push-pop` | 7.404 | 7.524 | +1.6% |
| `array-for-of` | 0.390 | 0.390 | 0.0% |
| `string-equals` | 2.980 | 2.972 | -0.3% |
| `string-switch-6` | 4.750 | 4.878 | +2.7% |
| `string-concat` | 3.727 | 3.727 | 0.0% |
| `map-get` | 0.670 | 0.671 | +0.1% |
| `buffer-index-read` | 0.548 | 0.548 | 0.0% |
| `buffer-readInt16LE` | 0.714 | 0.714 | 0.0% |
| `class-allocation` | 0.649 | 0.649 | 0.0% |
| `json-parse` | 44.176 | 44.012 | -0.4% |
| `json-typed` | 42.549 | 42.157 | -0.9% |
| `array-map-inclusive` | 1.906 | 1.891 | -0.8% |
| `clock-read` | 3.192 | 3.192 | 0.0% |
| `round-ms` | 1490.560 | 1481.149 | -0.6% |

### Image and memory costs

| Build | Application bytes | External assets | Static internal RAM |
|---|---:|---:|---:|
| Extended before | 881,584 | 0 | 87,475 |
| Extended after | 871,152 | 0 | 87,475 |
| Adaptive before | 919,056 | 0 | 87,475 |
| Adaptive after | 922,912 | 0 | 87,475 |

The extended application shrank by 10,432 bytes. The adaptive image grew
by 3,856 bytes. These linker totals exclude dynamic heap, stack and PSRAM
peaks. No live service, display or audio performance is inferred from
these two programs.

### Music playback memory

The hardware check used the earlier `music-s2` configuration and the new
`music-ranges` build. Both used the public example settings, disabled the
drive scan, muted the bundled PCM track and selected test mode on USB.
All four flash segments verified. A console capture after reset showed
Ready, Playing at 0:05, then Paused at 0:09. The table compares the same
12-second sample during playback. Higher free space is better.

| Metric, bytes | Previous | Current | Change |
|---|---:|---:|---:|
| Internal free | 96,611 | 102,679 | +6,068 |
| Largest free internal block | 94,208 | 102,400 | +8,192 |
| Minimum free internal memory | 86,627 | 92,727 | +6,100 |
| PSRAM free | 7,726,448 | 7,795,180 | +68,732 |
| Main stack minimum free | 35,540 | 35,684 | +144 |
| Static internal RAM | 166,939 | 166,939 | 0 |
| Application flash | 2,712,096 | 2,773,008 | +60,912 |
| External assets | 1,810,920 | 1,810,920 | 0 |

After pausing, main stack headroom measured 35,636 bytes. Free PSRAM
is a point sample. The internal minimum includes startup. This check
does not measure audible quality, network traffic or physical taps.

The flash increase comprises 46,256 bytes of read-only data and 14,660
bytes of text, rounded at the image boundary. The new linked table for
994 constants alone occupies 23,864 bytes of read-only space. It lets
the application borrow constant metadata from flash. The timing and
memory differences include all intervening compiler and runtime changes.

## Native performance follow-up

The ES3C28P on COM46 ran all six images under the speed profile at
240 MHz with 32 KiB instruction and data caches. These are medians of
25 complete rounds per image, rounds 2 through 26. All six captures
included every case with no reported assertion, panic or watchdog
failure. Use the [benchmark instructions](../../examples/benchmark/README.md)
to reproduce the three workloads. Times include the loop, in microseconds
per operation or per value. `round-ms` is in milliseconds. Negative time
changes mean faster execution. Each row compares SilicTS builds of the
same workload. These measurements do not establish C++ parity.

### Async iteration

The new [async entry](../../examples/benchmark/src/async.ts) separates the
first suspension from warmed throughput. Its earlier image, `async-ready1`,
already included initial private iterator and scheduler changes. Comparing
it with `async-final` isolates later work. The first row times an empty
stream to completion inside a timer callback. The other rows divide by
16 and 512 values respectively and include the closing await.

| Case | Earlier | Current | Time change |
|---|---:|---:|---:|
| `async-first-us` | 227.000 | 116.000 | -48.9% |
| `async-short-us` | 9.500 | 5.750 | -39.5% |
| `async-steady-us` | 3.859 | 2.760 | -28.5% |

A private iterator with an immediately available result can reuse the
current frame when no other job must run first. Timers, pending I/O and
queued Promise reactions still require scheduling. In the extended suite,
the same short stream runs after a long CPU workload. One scheduler yield
can dominate those 16 values. The end-to-end result below includes that
delay. Use the isolated rows above to estimate warmed throughput.

### Extended workload

`bench-ranges` to `bench-final`. The fixed workload took 41.4% less
time per round. The Map cases vary the key. Class construction stores
256 distinct objects in an array and verifies identity and the sum.
JSON input is created before timing. These cases measure repeated parses
of the same valid shape with fresh observable results. Different input
orders, malformed data and retained aliases can take the checked path.

| Case | Earlier | Current | Time change |
|---|---:|---:|---:|
| `map-set-8` | 34.375 | 33.125 | -3.6% |
| `set-add-8` | 32.375 | 23.375 | -27.8% |
| `map-get-8` | 7.539 | 1.693 | -77.5% |
| `map-has-8` | 5.402 | 1.312 | -75.7% |
| `set-has-8` | 5.387 | 1.324 | -75.4% |
| `map-for-of-8` | 17.207 | 6.629 | -61.5% |
| `set-for-of-8` | 11.947 | 6.221 | -47.9% |
| `map-keys-next-8` | 19.375 | 12.125 | -37.4% |
| `map-set-64` | 18.422 | 17.594 | -4.5% |
| `set-add-64` | 16.734 | 15.156 | -9.4% |
| `map-get-64` | 7.492 | 1.232 | -83.6% |
| `map-has-64` | 5.438 | 1.098 | -79.8% |
| `set-has-64` | 5.419 | 1.107 | -79.6% |
| `map-for-of-64` | 14.563 | 3.738 | -74.3% |
| `set-for-of-64` | 9.371 | 3.389 | -63.8% |
| `map-keys-next-64` | 9.828 | 6.094 | -38.0% |
| `map-set-256` | 18.051 | 17.082 | -5.4% |
| `set-add-256` | 16.355 | 14.902 | -8.9% |
| `map-get-256` | 7.492 | 1.188 | -84.1% |
| `map-has-256` | 5.386 | 1.069 | -80.2% |
| `set-has-256` | 5.370 | 1.082 | -79.9% |
| `map-for-of-256` | 14.283 | 3.391 | -76.3% |
| `set-for-of-256` | 9.068 | 3.086 | -66.0% |
| `map-keys-next-256` | 9.023 | 5.363 | -40.6% |
| `class-local-read` | 0.559 | 0.531 | -5.0% |
| `class-escaping-store` | 15.063 | 9.879 | -34.4% |
| `json-parse-32B` | 34.938 | 28.016 | -19.8% |
| `json-typed-32B` | 29.938 | 25.578 | -14.6% |
| `json-parse-128B` | 41.391 | 31.719 | -23.4% |
| `json-typed-128B` | 36.344 | 29.563 | -18.7% |
| `json-parse-1024B` | 95.516 | 51.406 | -46.2% |
| `json-typed-1024B` | 88.734 | 48.766 | -45.0% |
| `generator-for-of` | 0.719 | 0.641 | -10.8% |
| `async-for-await` | 86.500 | 73.750 | -14.7% |
| `round-ms` | 185.838 | 108.939 | -41.4% |

### Adaptive workload

`bench-ranges-main` to `bench-final-main`. Add the empty loop time back
to each adjusted result in its own round before taking the median. The
adaptive suite changes its iteration counts, so total round time can rise
as more operations fit in a batch. Only the last class result is observed
and the Map key stays constant. Use the extended workload to assess actual
retained allocations and varying-key lookups. The switch can reuse its
first dispatch for a stable discriminant. The balanced stack loop can
forward an unobserved value after its first checked iteration.

| Case | Earlier | Current | Time change |
|---|---:|---:|---:|
| `empty-loop` | 0.648 | 0.649 | +0.2% |
| `direct-call` | 0.715 | 0.716 | +0.1% |
| `closure-call` | 0.652 | 0.653 | +0.2% |
| `method-call` | 0.715 | 0.716 | +0.1% |
| `class-field-read` | 0.702 | 0.703 | +0.1% |
| `class-field-write` | 0.718 | 0.719 | +0.1% |
| `object-field-read` | 0.702 | 0.703 | +0.1% |
| `array-index-read` | 0.387 | 0.388 | +0.3% |
| `array-index-write` | 0.607 | 0.608 | +0.2% |
| `array-push-pop` | 7.524 | 1.301 | -82.7% |
| `array-for-of` | 0.390 | 0.392 | +0.5% |
| `string-equals` | 2.972 | 2.241 | -24.6% |
| `string-switch-6` | 4.878 | 0.771 | -84.2% |
| `string-concat` | 3.727 | 2.808 | -24.7% |
| `map-get` | 0.671 | 0.671 | 0.0% |
| `buffer-index-read` | 0.548 | 0.549 | +0.2% |
| `buffer-readInt16LE` | 0.714 | 0.715 | +0.1% |
| `class-allocation` | 0.649 | 0.650 | +0.2% |
| `json-parse` | 44.012 | 23.683 | -46.2% |
| `json-typed` | 42.157 | 23.305 | -44.7% |
| `array-map-inclusive` | 1.891 | 1.895 | +0.2% |
| `clock-read` | 3.192 | 3.128 | -2.0% |
| `round-ms` | 1481.149 | 1495.773 | +1.0% |

### Memory and flash

All six builds reported 87,475 bytes of static internal RAM and zero
external asset bytes. The table gives application bytes before merging
the bootloader and partition table. Linker totals do not measure peak
heap, PSRAM, stack use or audio underruns.

| Workload | Earlier | Current | Change in bytes |
|---|---:|---:|---:|
| Isolated async | 664,112 | 668,064 | +3,952 |
| Extended | 871,152 | 851,488 | −19,664 |
| Adaptive | 922,912 | 898,304 | −24,608 |

The isolated async image grew by 0.6%. The two larger images shrank.
The results cover the benchmark firmware only. The Music, Widgets and
live-service memory and latency figures need separate workload tests.

## Compiler reachability and numeric loops

The next ES3C28P run used the same speed profile, 240 MHz CPU, 32 KiB
instruction cache and USB console. The baseline is the previous section's
current build. These are medians from rounds 2–26, including loop cost.
This comparison covers multiple compiler and link changes together.
These three benchmark images predate the subsequent large escaped-string
optimization measured below.

| Case | Previous µs | New µs |
|---|---:|---:|
| Async first response | 116.000 | 106.000 |
| Async short stream, per value | 5.750 | 5.125 |
| Async steady stream, per value | 2.760 | 2.742 |
| Synchronous generator, per value | 0.641 | 0.328 |
| Local class field read | 0.531 | 0.449 |
| Escaping class store | 9.879 | 9.723 |
| Map lookup, 256 entries | 1.188 | 1.143 |
| Map iteration, 256 entries | 3.391 | 3.180 |
| Set iteration, 256 entries | 3.086 | 2.906 |
| Typed JSON, 1,024 bytes | 48.766 | 48.375 |
| Adaptive class allocation | 0.650 | 0.650 |
| Adaptive method call | 0.716 | 0.716 |
| Adaptive string switch | 0.771 | 0.788 |

The median adaptive round took 1,494.907 ms, down from 1,495.773 ms.
The extended round took 104.993 ms, down from 108.939 ms. After the
CPU-heavy part of that workload, the 16-value async case increased from
73.750 to 83.438 µs per value, then measured 75.125 µs on a second run
of the same firmware. A scheduler yield affects the whole batch. The first
run exceeded the 3% regression threshold. The repeat was within 1.9%.
The separate isolated workload above measures first response and warmed
throughput without that preceding load. Keep tracking the post-load case.

| Application | Previous bytes | New bytes | Saved bytes |
|---|---:|---:|---:|
| Adaptive | 898,304 | 810,432 | 87,872 |
| Extended | 851,488 | 737,920 | 113,568 |
| Isolated async | 668,064 | 594,496 | 73,568 |

Static internal RAM fell from 87,475 to 76,271 bytes for each image.
These applications have no external assets. The figures exclude dynamic
heap, PSRAM and task stacks. See the [linked inheritance checks](../firmware-size-audit.md#checking-reachability-in-the-linked-image)
for the separate controlled class comparisons and the [typed decoder results](changes.md#s2b--reordered-telemetry-and-short-decimals)
for retained records and different input orders.

### Large escaped telemetry in PSRAM

The [memory probe](../../tests/fixtures/typed-json-benchmark/psram/README.md)
checked both ends of each borrowed input on the same ES3C28P. It used the
same 4,247-byte package for both firmware builds. The large request had
18,664 ASCII bytes including a 13,824-byte decoded sample field. Each run
retained and mutated a previous result and checked the exact 64-bit ID.
The table uses the median of three warmed batches, with four parses per
batch. Time and heap were measured in separate loops.

| Input and measure | Original decoder | Direct decode |
|---|---:|---:|
| 131 B, internal DRAM, µs per decode | 94.25 | 90.00 |
| 131 B, additional internal heap (B) | 224 | 224 |
| 18,664 B, PSRAM, µs per decode | 5,351.25 | 2,436.50 |
| 18,664 B, additional internal heap (B) | 34,712 | 14,224 |
| Probe application flash (B) | 791,920 | 792,816 |
| Probe static internal RAM (B) | 88,163 | 88,163 |

The large sample took 54.5% less time and the measured internal heap
increase fell by 20,488 bytes. Flash grew by 896 bytes in this diagnostic
application. The large input was already in PSRAM before the measurement
window. No additional PSRAM allocation was observed during either batch.
Regional heap low-water marks can include other activity and their minima
can occur at different times. The comparison covers the same payload across
builds. Payload size and content differ between the two memory regions.

The [small telemetry fixture](../../tests/fixtures/typed-json-benchmark/README.md)
also ran again with the same 3,738-byte package. Medians of three warmed
batches of 64 decodes each moved from 39.984 to 39.844 µs in schema order,
78.875 to 78.781 µs with reordered fields and 54.109 to 54.109 µs for
escaped text. Treat these differences as timing noise. Flash in this
smaller image grew from 662,928 to 663,872 bytes. Static internal RAM
remained at 76,711 bytes.

## Ownership and specialization

All measurements in this section used an ES3C28P at 240 MHz, the speed
profile, 32 KiB instruction cache and USB console. None of these tests has
external assets. Application sizes below cover the app partition payload.
Static internal RAM is the linker's figure. Only the JSON probe measured
temporary heap use.

### Private iterator state

The [private iterator](../../tests/fixtures/private-iterator-benchmark.ts)
keeps the counters inside its iterator factories. Compile this same file
with the compiler at `2ab92118e` and the updated compiler. Build both
packages against the same updated backend. Check the sums in the
benchmark, then take the median of each case over rounds 2–26.
The large improvement is specific to a previously unspecialized case.

| Case | Earlier compiler | Updated compiler |
|---|---:|---:|
| Empty stream including first await, µs | 1,118 | 103 |
| 16 values, µs per value | 322.125 | 5.063 |
| 512 values, µs per value | 314.227 | 2.750 |
| Package bytes | 4,046 | 2,669 |
| Functions | 9 | 3 |
| Application bytes | 675,280 | 593,440 |
| Static internal RAM bytes | 76,271 | 76,271 |

The three factory and three next functions disappeared. The generated
LLVM still has the await sites. The control with [externally observed counters](../../examples/benchmark/src/async.ts)
compiled to the same package as before and measured 107 versus 106 µs,
5.125 versus 5.125 µs and 2.742 versus 2.742 µs, respectively. Pending
I/O or user-defined iterator cleanup can take additional time.

### Nested and short telemetry

The [expanded probe](../../tests/fixtures/typed-json-benchmark/psram/README.md)
checks a previous live result, optional keys, Unicode contents and length,
an exact unsigned 64-bit ID and the input memory region. These figures
compare the same source across both compiler and runtime revisions. They
use the median of three warmed batches of four parses each. A separate
loop measured the additional internal heap. Both loops exclude logging.

| Source and input region | Earlier µs | Updated µs | Earlier heap B | Updated heap B |
|---|---:|---:|---:|---:|
| Escaped ASCII, 131 B, internal | 96.75 | 75.25 | 232 | 192 |
| Escaped ASCII, 18,664 B, PSRAM | 2,437.00 | 2,432.75 | 14,228 | 14,220 |
| Nested Unicode, 123 B, internal | 178.75 | 165.25 | 384 | 384 |
| Nested Unicode, 18,531 B, PSRAM | 4,304.75 | 3,606.75 | 18,276 | 8,168 |

The large nested case used 10,108 fewer internal heap bytes and 16.2%
less time. No extra PSRAM allocation was observed in the measurement
windows. The input was already live before each window. Static internal
RAM stayed at 88,163 bytes. Application size increased from 804,080 to
805,440 bytes. A reset and repeat measured 3,606.75 µs on the same large
nested input and 165.50 µs on the short one.

The first implementation validated the escape stream twice and took
about 5,197 µs. A later version improved the large case but slowed short
packets. The accepted decoder predicts space, validates escapes when
writing the final value and finishes the hash immediately for short text.
A malformed string falls back at the original cursor for error reporting.

### Reference calls, liveness and stack

The [reference probe](../../tests/fixtures/reference-ownership-benchmark.ts)
runs 1,024 operations per batch and checks both the selected array
contents and the state of a local callback. These are medians of three
captures of rounds 2–12. The control precedes reference tree forwarding
and nested callback specialization. The shared-tail row uses the
[separate join probe](../../tests/fixtures/reference-join-benchmark.ts),
25 warmed batches of 1,024 calls and a control before the shared-tail change.

| Case | Earlier µs/op | Updated µs/op |
|---|---:|---:|
| Two-way selection | 19.531 | 15.987 |
| Four-way selection | 53.315 | 41.017 |
| Block-local counter | 26.521 | 10.780 |
| Shared return path | 48.182 | 38.974 |

The three-case application went from 573,280 to 566,528 bytes. The join
probe grew from 563,680 to 564,848 bytes when it first used reference
forwarding. Removing an unnecessary registration root brought it back
to 564,544 bytes. The ELF no longer contains a text symbol for function 2.
Static internal RAM stayed at 76,271 bytes in both probes.

The [depth probe](../../tests/fixtures/reference-depth.ts) verifies identity
and a write through a selected result at 32 logical frames. The console
reported `Depth result true 1 3 3` and `Depth callback` twice. The callback
remained callable by timer as well as by direct call. In this diagnostic
build the owner had 55,064 bytes free at its low point out of 65,536.
Minimum internal heap free was 254,359 bytes. Free PSRAM in the snapshot
was 8,386,192 bytes. These measurements apply to this test and stack
configuration only.

### Wider local receiver sets

The [family probe](../../tests/fixtures/receiver-families.ts) uses twelve
classes. Four inherit both base members, four override only the method
and four also override the getter. Their distinct field values and two
override boundaries make the program check every case. Build this same
fixture with `5c0cb6630` and the updated compiler. Each round times 64
method and getter pairs on each of twelve receivers and excludes receiver
construction. Discard round 0 and divide the median of rounds 1–13 by 768.

| Result | Earlier | Updated |
|---|---:|---:|
| Method and getter pair, µs | 156.245 | 40.201 |
| Package bytes | 9,909 | 10,088 |
| Application bytes | 599,840 | 600,096 |
| Static internal RAM bytes | 76,271 | 76,271 |

The compiler reduced the twelve choices to three distinct member tables.
The loop has two direct targets for the method and two for the getter.
Each access needs one comparison. An intermediate version split a shared
getter at the midpoint, used a fifth call site and took 10,140 package
bytes. Keeping equal adjacent targets together removed that duplication.
This workload measures polymorphic dispatch and does not represent a
single known class or the cost of allocation.

### Final combined checks

Use the [benchmark entries](../../examples/benchmark/README.md) with
`--console usb --performance-profile speed`. The earlier results are the
previous milestone controls, including a fresh extended control built
from `2ab92118e`. Each case uses its own median of rounds 2–26. Main
reports most operations after subtracting an empty loop. Add back each
round's loop time before taking the median for those cases. Array map
already includes loop time. All extended and async times are inclusive.

| Workload | Earlier | Updated |
|---|---:|---:|
| Main method call, µs | 0.716 | 0.716 |
| Main local class allocation, µs | 0.650 | 0.650 |
| Main typed JSON, µs | 23.305 | 23.196 |
| Main array map, µs per element | 1.930 | 1.984 |
| Main round, ms | 1,494.907 | 1,494.065 |
| Extended Map key next, 8 keys, µs/key | 10.625 | 9.250 |
| Extended Map key next, 64 keys, µs/key | 5.594 | 3.781 |
| Extended Map key next, 256 keys, µs/key | 5.148 | 3.191 |
| Extended Map get, 256 keys, µs | 1.152 | 1.139 |
| Extended local field read, µs | 0.445 | 0.434 |
| Extended escaping store, µs | 9.770 | 9.719 |
| Extended typed JSON, 1,024 B, µs | 48.563 | 48.219 |
| Extended counted generator, µs/value | 0.328 | 0.188 |
| Extended async after CPU work, µs/value | 53.188 | 31.000 |
| Extended round, ms | 105.001 | 104.031 |
| Public async first response, µs | 106 | 97 |
| Public async 16 values, µs/value | 5.125 | 4.563 |
| Public async 512 values, µs/value | 2.742 | 2.725 |
| Private async first response, µs | 1,118 | 99 |
| Private async 16 values, µs/value | 322.125 | 4.750 |
| Private async 512 values, µs/value | 314.227 | 2.703 |

The extended async case immediately follows CPU-heavy work. The old
owner could wait a full RTOS tick for idle service. The range of warmed
measurements went from 39.500–71.750 to 30.500–32.875 µs/value.
The standalone async benchmark already waits between samples, so it
isolates a different cost. The compiler reduced fixed LLVM number writes
in that public entry from 62 to 17 call sites. These counts are static.
The private comparison above includes both the frontend and backend
changes. The earlier private table isolates just the frontend.

| Firmware | Earlier application B | Updated application B | Earlier static RAM B | Updated static RAM B |
|---|---:|---:|---:|---:|
| Main | 810,432 | 812,592 | 76,271 | 76,271 |
| Extended | 739,696 | 739,488 | 76,271 | 76,451 |
| Public async | 594,496 | 592,736 | 76,271 | 76,451 |
| Private async | 675,280 | 592,752 | 76,271 | 76,451 |
| Synchronous pruning control | 549,424 | 549,424 | 76,239 | 76,239 |

No median in the main, extended or standalone async suites exceeded the
3% slowdown threshold against these controls. Array map measured 2.8%
slower. The extra 180 static bytes in the async cases include the dedicated
idle acknowledgement. The synchronous control linked neither that hook
nor its storage. The main image grew by 2,160 bytes. Final main LLVM
matched the measured image after the last scalar and cursor refinements.
These checks do not measure live network, microphone or audio latency.

The board was restored to the Display test with 100% brightness. Console
injection incremented and reset the count and changed brightness to 80%
and back. All four snapshots reported no fault. This checks dispatch
and application logic independently of physical sensor input.

### Native bitwise operations in calls

The [reference probe](../../tests/fixtures/reference-ownership-benchmark.ts)
uses `i & 1` for a captured counter and masks 1, 2 and 4 for two
reference selectors. Both builds use ES3C28P with the speed profile
and USB console. Each entry is a single capture's median of rounds 2–12,
with 1,024 operations per round. The checks were 4,096 and 512 in every
measured round. The comparison uses the saved control before native
bitwise lowering and a new build with that lowering enabled.

| Case | Control µs/op | Native masks µs/op |
|---|---:|---:|
| Two-way selection | 15.987 | 7.957 |
| Four-way selection | 41.017 | 15.104 |
| Local callback counter | 10.780 | 0.142 |

The application shrank from 566,528 to 559,856 bytes. Static internal
RAM stayed at 76,271 bytes. The callback case includes local inlining
and loop optimization. It does not measure the latency of a standalone
AND instruction or of a callback that escapes. The full-width conversion
for general binary64 inputs is tested separately in
[the executor comparisons](../../tests/bitwise-native-aot.test.mjs).

### Class dispatch, optional JSON and shared arguments

The following probes used the ES3C28P speed profile, 32 KiB instruction
cache and USB console. Each result uses one capture per image. Times
include the surrounding loop. Static internal RAM is the linker's
allocation and excludes runtime heap and stack peaks.

| Workload | Control µs/op | Updated µs/op | Application bytes, control → updated | Static internal RAM |
|---|---:|---:|---:|---:|
| Twelve distinct overrides | 75.984 | 24.874 | 592,496 → 593,248 | 76,271 |
| Complete JSON record | 209.938 | 112.563 | 689,040 → 689,040 | 76,711 |
| Four optional keys absent | 225.359 | 153.172 | 689,040 → 689,040 | 76,711 |
| Remaining keys reversed | 227.063 | 196.266 | 689,040 → 689,040 | 76,711 |

The [receiver fixture](../../tests/fixtures/receiver-distinct.ts) runs 64
calls on each of twelve concrete receivers per round. Use the median
of rounds 2–13 divided by 768. Every checksum passed. The control uses
the former eight-table cutoff. The new selector shares the evaluated
argument window across the possible static targets. This removes dynamic
method lookup. Entering a selected body can still require a managed frame.

The [JSON fixture](../../tests/fixtures/typed-json-benchmark/mixed/main.ts)
uses 22 fields, including an exact u64, and checks wire order, missing
keys, value identity and retained results. Both builds used the same
decoder. The control used general field actions and the new compiler
encoded leaf actions with optional bits. Each package was 6,993 bytes.
Use the median of rounds 1–3 divided by 64. The reversed input exercises
lookup and shape creation and remains the slowest case.

The [shared-owner fixture](../../tests/fixtures/reference-shared-benchmark.ts)
measured 17.754 µs/call over rounds 2–12 with 1,024 calls per round.
Each round included one throw. The catch count and owner state matched
in all 13 rounds. This is a standalone measurement without a paired
device control. The application used 585,360 bytes and 76,271 bytes of
static internal RAM.

For the [mixed dependency audit](../../tests/fixtures/firmware-mixed.ts),
build the fixture with target ES3C28P. Set `SILICTS_MIXED_FIRMWARE` to its
firmware directory and run `node --test --test-name-pattern=mixed tests/firmware-pruning.test.mjs`.
The package shrank from 23,366 to 2,435 bytes with pruning. The linked
checks confirmed the two live markers and GPIO selection. The unused
class markers and GUI, networking, audio and filesystem features were absent.

### Native receivers and telemetry

These are successive builds of the three [earlier probes](#class-dispatch-optional-json-and-shared-arguments)
on the same ES3C28P at 240 MHz with the speed profile, 32 KiB instruction
cache and USB console. Each control is the last measured image for that
workload. Each image has one capture. The measurements include loop
overhead. They do not establish parity with C++ or Rust.

| Workload | Control µs/op | Updated µs/op | Application bytes, control → updated | Static internal RAM |
|---|---:|---:|---:|---:|
| Read-only method, twelve alternatives | 24.874 | 0.744 | 593,248 → 575,520 | 76,271 |
| Guard and return a reference | 17.754 | 10.405 | 585,360 → 585,024 | 76,271 |
| Complete 22-field JSON record | 112.563 | 81.547 | 689,040 → 699,216 | 76,711 |
| Four optional keys absent | 153.172 | 76.781 | 689,040 → 699,216 | 76,711 |
| Remaining 18 keys reversed | 196.266 | 76.578 | 689,040 → 699,216 | 76,711 |

- [Receiver selection](../../tests/fixtures/receiver-distinct.ts) uses
  the median of rounds 2–13 divided by 768. Each group selects a receiver
  before timing 64 calls. The overrides differ in data and share the
  arithmetic. The compiler can erase the receiver and the call. All 14
  rounds reached their checksums. Selection time, construction cost and
  cases that must keep the object are outside this result.
- [Reference forwarding](../../tests/fixtures/reference-shared-benchmark.ts)
  uses the median of rounds 2–12 divided by 1,024. Each round caught one
  throw and observed the correct update through both aliases. The guard
  is inlined. Checking the field can still require a managed read.
- [Typed JSON](../../tests/fixtures/typed-json-benchmark/mixed/main.ts)
  uses the median of rounds 1–3 divided by 64 for each layout. Each group
  warms its layout before timing. Decodes produce fresh objects, verify
  keys and preserve the exact u64. A single cached alternate permutation
  helps repeated input order. Cold and continuously changing layouts
  need separate measurements.

A hardware check of compiled field runs and numeric conversions alone
measured 116.297, 94.953 and 95.469 µs respectively. The complete case
regressed. Storing short text in the string handle removed the allocations
for all four short labels in the full input. The final combination above
improved all three cases. The JSON application costs 10,176 additional
flash bytes. None of these probes uses external assets. Static RAM stayed
constant for each pair. The cache needs additional runtime memory per
eligible plan. Peak heap, stack and PSRAM were not measured in this run.

To reproduce, compile each linked fixture with `node tools/silicts.mjs build`
and `--target ES3C28P`. Build firmware with `--console usb --performance-profile speed`.
Check the image with `node tools/verify-firmware.mjs` before flashing. Capture
the completion markers and the per-round totals from the USB console. Keep
the board and build profile unchanged for the control.

## Native record arguments and ownership

These runs used an ES3C28P at 240 MHz with the speed profile and USB
console. The two small probes used 13 rounds of 1,024 iterations per
loop. Discard the first two rounds, take the median of the remaining
11 durations and divide by 1,024. These costs include the loop and the
work in its body. They are not isolated function-call timings.

| Loop, µs per iteration | Earlier control | Specialized |
|---|---:|---:|
| [f32 product](../../tests/fixtures/argument-layouts.ts) | 37.417 | 0.146 |
| f32 weighted product | 47.416 | 0.185 |
| [Shared input and caught retry](../../tests/fixtures/reference-shared-benchmark.ts) | 10.405 | 0.792 |

All 13 product rounds returned 1,047,552 and 1,571,328. Inspecting the
LLVM output showed two and three native float arguments respectively,
with a float result. The specialized application used 536,560 bytes
of flash versus 598,688. The shared input loop caught one throw in
each round. A write through the returned alias changed the original
object to the round index plus two. Application size went from 585,024
to 547,104 bytes. All four builds used 76,271 bytes of static internal
RAM. These are paired measurements at the corresponding implementation
steps. The [wide record fixture](../../tests/fixtures/native-record-owners.ts)
also reported `RECORDS_OK 2 F 10` on the board.

### General control

The [main benchmark](../../examples/benchmark/src/main.ts) reports a median
over 25 rounds after one warm-up. The earlier speed-profile run predates
several compiler changes. Its comparison with this run describes the
whole build, not the isolated effect of argument projection.

| Case | Earlier control | Final |
|---|---:|---:|
| Method call, µs | 0.067 | 0.067 |
| Class field read, µs | 0.054 | 0.054 |
| Class field write, µs | 0.070 | 0.070 |
| Read-only object field, µs | 0.054 | 0.016 |
| String equality, µs | 1.584 | 1.254 |
| String concatenation, µs | 2.163 | 2.101 |
| Constant JSON assignment, µs | 22.993 | 1.335 |
| Typed constant JSON assignment, µs | 22.547 | 0.045 |
| Map lookup, µs | 0.023 | 0.026 |
| Full round, ms | 1,494.065 | 1,391.510 |
| Application flash, bytes | 812,592 | 769,264 |
| Static internal RAM, bytes | 76,271 | 76,271 |

The small per-operation results subtract a loop control. Treat values
near zero as noisy. In particular the Map delta needs a dedicated
varying-key control before drawing conclusions. A first version kept
the read-only holder in a wide allocation and took 2.688 µs for string
concatenation. Folding its immutable fields removed that allocation.
The next build spent about 42 µs repeatedly constructing an identical
literal JSON object. After the ownership proof, the typed case can
reuse the initial object, and the initially null case materializes it
only on first assignment. These numbers do **not** measure parsing
unknown inputs. Use the [telemetry controls](#native-receivers-and-telemetry)
for actual decoding.

### Playback and linking

The same muted, offline [Music setup](#music-playback-memory) produced
Ready, Playing at 0:05 and Paused at 0:09 via console events. At the
12-second sample, minimum free internal memory stayed at 92,727 bytes
and the largest block stayed at 102,400 bytes. Free internal memory was
102,611 bytes (68 fewer), PSRAM free was 7,809,716 bytes (14,536 more)
and minimum free main stack was 35,628 bytes (56 fewer). Static internal
RAM dropped from 166,939 to 165,867 bytes. Application flash dropped
from 2,773,008 to 2,716,272 bytes with 1,810,920 asset bytes unchanged.
This check covered the ownership changes before the final immutable
literal pass. It did not exercise a live service, speaker or touch sensor.

The [mixed SDK firmware](../../tests/fixtures/firmware-mixed.ts) retained
physical GPIO and omitted LVGL, GUI, SPI, I²C and UART drivers in the
link audit. It was built and verified without flashing it. The board
was returned to the saved Display image and a snapshot confirmed zero
taps and 100% brightness.

## Selective JSON on ES3C28P

The [changing telemetry benchmark](../../tests/fixtures/json-projection-benchmark.ts)
uses the same 22 fields, data and clock boundaries for each strategy. Each
row below is the median of five batches after one warm-up. A batch decodes
64 inputs. The sequence number changes between rounds. The full object
escapes through enumeration after timing. The two-field case reads
`seq` and `temperature`. The scalar case reads only `seq`. The last case
must still throw for invalid input. All cases validate the complete wire
format and schema.

| Result retained | Median µs per batch | µs per parse | Less time than full |
| --- | ---: | ---: | ---: |
| All 22 fields | 4,181 | 65.33 | — |
| Two fields | 3,449 | 53.89 | 17.5% |
| One number | 3,053 | 47.70 | 27.0% |
| Validation only | 2,970 | 46.41 | 29.0% |

The first selective implementation took 97.0 µs for two fields and 69.7 µs
for one, against 65.7 µs for full decoding. It used the checked per-field
path. The revised loop checks keys and types in one pass, validates skipped
decimals without binary64 conversion where the range is proven, and
publishes retained flat fields together. The scalar and validation-only
paths allocate no result object. Tests check registry retention separately.

The revised benchmark image used 686,672 bytes of application flash and
76,711 bytes of linker-reported internal RAM with the speed profile, USB
console and 240 MHz CPU. It includes all four paths. These numbers do not
isolate the flash cost of the new decoder. This is a local parsing
measurement, independent of HTTP, Wi-Fi and UI performance. A later
compiler change skips accessor dispatch for the two reads after timing.

## Private factory views during Music playback

The ES3C28P ran the same bundled PCM track, muted, with the public template,
no drive scan and no external service. Both builds used USB test mode,
the speed profile, 240 MHz and the same 1,810,920 asset bytes. The control
used the factory and capture passes from `58979ce08`. The second build
forwarded proven stable view references. The final field-dependency check
produced the same instrumented 178,170-byte package. Both runs reported
Ready, Playing at 0:05, and Paused at 0:09.

For each build, time the existing `await drawSpectrum(visualization.levels)`
in `animate` with `timer.getMicroseconds()` around the call and log the elapsed
value after the second read. Use the same console click on control 16 at 7
and 17 seconds. Exclude the first drawing call from the median and nearest-rank
90th percentile. The interval includes the intentional asynchronous yields.
It measures completion of the application drawing work, including scheduling,
and does not measure physical display refresh or touch latency.

| Measure | Control | Forwarded views |
| --- | ---: | ---: |
| Timed calls after warm-up | 49 | 53 |
| Median drawing time | 42.204 ms | 29.987 ms |
| 90th percentile | 57.833 ms | 41.647 ms |
| Minimum internal heap free | 92,727 B | 92,727 B |
| Minimum main stack free during playback | 35,628 B | 35,628 B |
| Free PSRAM at 12 s | 7,809,756 B | 7,811,936 B |
| Static internal RAM | 165,867 B | 165,867 B |
| Application flash | 2,718,512 B | 2,712,544 B |

The median fell by 28.9% in these two captures. The optimized IR for
`updateSide` has none of the four property-call sites or four cell loads
seen in the control. The array contents stay mutable across yields. The
compiler passes the view owners through regular argument slots. No
pointer into a movable backing survives a yield. The measurements do
not establish audible quality, radio reliability or underrun counts.

## Packed loops with yields outside the timer

Run the [packed benchmark](../../tests/fixtures/packed-callback-benchmark/main.ts)
on ES3C28P with USB console, speed profile and 240 MHz. Each timed interval
covers a call and its checksum addition. A scheduler yield follows the second
timestamp. The benchmark interleaves the four operations, sums 20 intervals
per round and uses the median of rounds 1–5 after discarding round 0. Each
call processes 128 `f32` values. Both mapping operations allocate a fresh
output. All six rounds in both builds reported 635, 635, 20,320 and 20,320.

| Operation | Intermediate batch (µs) | Final batch (µs) | Final time per call (µs) |
| --- | ---: | ---: | ---: |
| Packed map | 36,215 | 3,807 | 190.35 |
| Explicit transform | 31,840 | 4,695 | 234.75 |
| Seeded reduction | 1,356 | 1,366 | 68.30 |
| Explicit sum | 12,126 | 1,612 | 80.60 |

The intermediate build already used native seeded reduction. It missed
the map optimization because register allocation reused the discarded
store slot after the loop. The other two loops still moved the invariant
receiver before constructing each operand window. These are development
controls with identical timer placement, not a comparison with a published
version. The 0.7% difference in reduction time is within measurement noise.
The final IR contains four packed load windows and two direct float stores.
A separate native test checks the exact failing PC when a write goes past
a shorter output.

The application grew from 646,512 to 647,056 bytes (+544 B). Static
internal RAM remained 76,711 bytes. Neither image used external assets.
The run does not measure peak heap. The older yield-inclusive numbers in
the [native library notes](../native-library-milestone.md#packed-callbacks-and-optimized-manual-loops)
use different timing boundaries.

## Ready scalar awaits and conditional callbacks

For the separate async check, append this code to the packed fixture with
`timer` imported from `@silicts/system`. The original run used the earlier
yield-inclusive packed fixture from `16481b883`. Its packed timings are
excluded from the comparison above.

```ts
async function consumeReady() {
	let total = 0;
	for (let i = 0; i < 256; i++) total += await i;
	return total;
}
const values = [-3,0,4,9];
const adjust = (x:number) => x < 3 ? x * 2 : x + 3;
console.log('callback',values.map(adjust).join(','));
for(let run=0;run<6;run++){
	const tick = timer.getMicroseconds();
	const count = await consumeReady();
	console.log('ready-await',run,count,timer.getMicroseconds()-tick);
}
```

The mapped values were `-6,0,7,12` and all six async calls returned 32,640.
The first batch took 6,650 µs. The following five took 1,521, 1,345, 2,728,
1,454 and 1,332 µs. The median was 1,454 µs including the outer async
call and its continuation. This measures immediate scalar results only.
A suspended I/O operation or an async iterator may have different costs.

## Paired native paths on ES3C28P

On 2026-12-13 the [offline timing control](../../tests/fixtures/native-phase-check.ts)
ran on the same physical ES3C28P with the published `51223acf0` compiler
and the corrected local `ff3b462c6` compiler. Both used the USB console,
UVM38, ABI 9, the speed profile, 32 KiB instruction and data caches, and
Rust opt-level 2. The new compiler used the unchanged `a5fd895cd` emitter
and runtime. The fixture reproduced the corrected package byte for byte.

The table reports median elapsed microseconds per **batch**. Each run
discarded rounds 0–3 and used rounds 4–28. The timer surrounds the loops,
including calls and accumulation. Logging and explicit scheduler yields
are outside those intervals. There is no empty-loop subtraction.

| Timed batch | Published (µs) | Corrected (µs) | Time saved |
|---|---:|---:|---:|
| Eight 256-element packed f32 additions into an output view | 32,520 | 2,481 | 92.4% |
| 128 conditional string returns followed by length | 4,810 | 2,394 | 50.2% |
| 128 guarded calls alternating two implementations | 28,661 | 22,269 | 22.3% |
| 32 nested JSON scalar reads with two key orders | 2,445 | 1,807 | 26.1% |
| 128 pairs of scalar awaits including async call and return | 2,500 | 2,278 | 8.9% |

The first run exposed a slower guarded case, 31,460 µs against 28,668 µs.
The compiler treated an unrelated `u32` store as a possible write to
`read`. Both guarded paths still invoked the generic method dispatcher.
The correction retains direct calls for unrelated names while preserving
the numeric and dynamic cases. The table uses a fresh paired run with
that correction. All measured rounds returned 765, 2,464 and 8,128.
No watchdog, panic or console error appeared. Display was restored and
its two buttons and brightness text were confirmed via a console snapshot.

The timing application grew from 769,088 to 774,592 bytes. Both builds
reported 76,891 bytes of static internal RAM and zero external assets.
Peak heap, stack use, UI latency and streaming audio were outside this
control. The guarded case still costs about 174 µs per iteration including
the type test, outer call and accumulation. It does not isolate the direct
method itself or establish parity with C++.

### Repeating the paired timing control

Use the same fixture file in both checkouts. Build the package again
with each compiler before linking and verifying the image.

```powershell
node tools/silicts.mjs build tests/fixtures/native-phase-check.ts --target ES3C28P --package-version 38 -o out/native-phase.uvm
node tools/silicts.mjs firmware out/native-phase.uvm --console usb --performance-profile speed -o out/native-phase-device
node tools/verify-firmware.mjs out/native-phase-device
```

After uploading to the test board, capture the USB serial output at
115200 baud. Each `NATIVE` row gives the round, five batch times in table
order and three check values. Require all 25 measured rows and
`NATIVE done` before computing the medians.

## Class identity and borrowed calls on ES3C28P

On 2026-12-13 the same ES3C28P ran two offline controls with the USB
console, UVM38, AOT ABI 9 and the speed profile. Each table gives the median
elapsed microseconds per batch, including the loop and accumulation.
The timers exclude explicit scheduler yields and logging. No empty-loop
cost was subtracted.

### Selecting an inherited method

[The class control](../../tests/fixtures/native-class-identity.ts) receives
one of three actual classes through a factory. `Direct` inherits
`Reading.read()`, `Calibrated` overrides it and `Derived` inherits the
override. In 30 rounds, each of the four sums had to be 128, 256 or 256
respectively. All matched. Discarding the first three rounds leaves
nine rounds for each class.

| 128 iterations | Direct | Calibrated | Derived | All 27 rounds |
|---|---:|---:|---:|---:|
| Cached ID against the Calibrated subtree | 52 | 55 | 50 | 52 |
| Same object against a mutable constructor | 3,776 | 3,745 | 3,773 | 3,773 |
| Call without a guard | 46 | 46 | 47 | 47 |
| Call with a guard | 50 | 51 | 51 | 51 |

The fixed constructor lets LLVM compare an integer against a class range.
The compiler reads the immutable ID once **before** the timer. In this
control the cached check took about 1/73 of the prototype-walk time.
A first version used comparison helpers and took 502 µs. The two methods
return literals, so their bodies can disappear after target selection.
These figures describe the loops. They do not establish a universal
per-call cost or parity with hand-written C++.

### Combined workload

The [previous control](#paired-native-paths-on-es3c28p) and the current
[fixture](../../tests/fixtures/native-phase-check.ts) use the same inputs,
speed profile and 32 KiB caches. Both use rounds 4–28 after four warm-ups.

| Batch | Previous `ff3b462c6` (µs) | Current (µs) | Time saved |
|---|---:|---:|---:|
| Eight 256-element f32 additions | 2,481 | 2,474 | 0.3% |
| 128 conditional string lengths | 2,394 | 641 | 73.2% |
| 128 calls alternating inherited and overridden targets | 22,269 | 638 | 97.1% |
| 32 nested JSON reads with alternating key orders | 1,807 | 1,483 | 17.9% |
| 128 pairs of ready scalar awaits | 2,278 | 1,731 | 24.0% |

The packed timing difference is within measurement noise. The length
control passes literal strings. The compiler can select between their
UTF-16 lengths using the original flag, which it evaluates once. Before
this specialization, the same source took 1,578 µs using the borrowed
length path. [Separate tests](../../tests/reference-calls.test.mjs)
exercise runtime strings, effects, failure locations and quota limits.

During integration the JSON batch rose to 2,292 µs. Folding the private
scalar decoder into the loop brought it to 1,671 µs. The final linked
image measured 1,483 µs. The final package also keeps the scalar
consumer check and maps the parse to its source line. Layout changed between links, so the difference
between those last two values cannot be attributed to the decoder alone.
The decoder still validates discarded values, including required siblings.
Each round returned 765, 2,464 and 8,128. No panic, watchdog report or
console error appeared. The original Display image was restored and the
console snapshot showed both buttons and the brightness control.

| Build measurement | Previous | Current |
|---|---:|---:|
| Application image (bytes) | 774,592 | 770,736 |
| External assets (bytes) | 0 | 0 |
| Static internal RAM (bytes) | 76,891 | 76,891 |

The separate class control used 613,984 application bytes and 76,711
static internal RAM bytes. Neither fixture measures peak heap, task stack
high-water marks or Music playback. Use the
[paired build commands](#repeating-the-paired-timing-control) for the
combined case. For the class control replace `native-phase-check.ts`
with `native-class-identity.ts` and use a separate output directory.
Each `IDENTITY` line contains the round, four timings in table order,
and the four sums. Require `IDENTITY done` before accepting the run.

### Native accumulators across typed reads

The next build used the same ES3C28P, source file, speed profile, cache
sizes and 25 measured rounds. The compiler now keeps the running total
native through the checked JSON read. It also proves the index restarts
on every outer iteration. All three masks in the timing loops compile to
integer operations. The accumulator uses binary64 throughout because it
can later receive a fractional value.

| Batch | Prior class and reference build (µs) | Native accumulator (µs) |
|---|---:|---:|
| Eight 256-element f32 additions | 2,474 | 2,468 |
| 128 conditional string lengths | 641 | 56 |
| 128 alternating inherited and overridden calls | 638 | 54 |
| 32 nested JSON reads | 1,483 | 1,363 |
| 128 pairs of ready scalar awaits | 1,731 | 1,745 |

These are batch medians. The compiler can fold both constant-return
methods. The measured time includes loop control and addition. It is
not the cost of an arbitrary virtual call. Small movements in the packed
and await controls do not establish a gain or loss. The image grew by
64 bytes to 770,800 bytes. Static internal RAM stayed at 76,891 bytes
and there were no external assets. The verifier checked the image hash
and checksum. Each measured round reported 765, 2,464 and 8,128. The
previous Display image was restored and its console snapshot checked.

### Memory during bundled playback

We repeated the [muted Music control](#private-factory-views-during-music-playback)
with the current compiler. The earlier forwarded-view build serves as a
reference for the same application. This compares two checkpoints and
does not isolate the cost of one compiler change. Both used the public
configuration, bundled PCM, USB profiling, no drive scan and the same
1,810,920 external asset bytes. The compiler reproduced the exact package
after the local receiver changes.

| Measure | Earlier forwarded views | Current |
|---|---:|---:|
| Calls after warm-up | 53 | 52 |
| Median including yields | 29.987 ms | 30.651 ms |
| 90th percentile | 41.647 ms | 41.274 ms |
| Minimum free internal heap | 92,727 B | 92,727 B |
| Minimum free main stack | 35,628 B | 35,628 B |
| Free PSRAM at 12 seconds | 7,811,936 B | 7,812,284 B |
| Static internal RAM | 165,867 B | 165,867 B |
| Application image | 2,712,544 B | 2,718,528 B |

The current median increased 2.2% and the 90th percentile fell 0.9%.
One short capture per image cannot establish a consistent change in
drawing speed. The image grew by 5,984 bytes. Internal heap and main stack
headroom were unchanged. The PSRAM value is a sample, so its minimum
over the run is unknown.

The console showed zero volume before the first click. Playback then
reported the offline source, Playing and Paused. This excludes radio,
microphone and external services. Audio underruns and physical touch
latency were not measured. The uploader verified the restored Display
image and a fresh snapshot showed both buttons and the brightness control.

For a size cross-check we compared the two Music ELFs with
`xtensa-esp-elf-nm -C --defined-only -S`, counting each symbol start once.
Generated `uvm_aot_fn_*` bodies grew by 153 bytes in total. Frame entry,
argument handling, collection and value dispatch also changed between
builds. Absolute symbol sizes can shift when LLVM partitions a function
differently. Their sums exclude gaps and unlabelled bytes. The new Music
IR uses 16 partial loans and five full loans with return-transfer hints
among 652 static `uvm_aot_prepare_call` sites. These are code counts,
not measured execution frequencies.

## Mixed class layouts and factories

A local ES3C28P link check combined the factory, override and alias cases
from [class plans](../../tests/class-native-plans.test.mjs) with the
[borrowed field selectors](../../tests/reference-calls.test.mjs).
A log call precedes the second class family. The compiler can now prove
that every consumer runs after that family's declarations. Both builds
used the speed profile and 32 KiB instruction cache.

| Build | Package bytes | Application bytes | Static internal RAM bytes |
| --- | ---: | ---: | ---: |
| Earlier startup effect kept the second family | 5,866 | 630,416 | 76,239 |
| All callers proven late | 4,115 | 594,960 | 76,239 |

The application shrank by 35,456 bytes in this case. These are compile
and link results. They do not measure execution time or peak RAM.
The generated code for a separate pair of guarded and reassigned scalar
locals contains two native kernels with no calls in either body.

## Local fields, typed JSON and async iteration on ES3C28P

These are offline measurements with the same source on the same board.
The control used the compiler, AOT and ESP runtime from `8aa138940`.
The sequence run used `cc933f6a3`. It emits the same field package as the
timed `bcfb832c7` build. The inherited interface change in `59c7249bb`
produced identical package bytes for both tests. These figures precede
the change that omits unused callback storage.
Both builds targeted ES3C28P at 240 MHz with the speed profile,
32 KiB instruction cache, Rust optimization level 2, USB console,
no profiling and no external assets. Each row gives microseconds per
**batch**. The first three rounds warmed up the board. The medians and
nearest-rank 90th percentiles use the next 20 rounds. Console output and
explicit scheduler yields sit outside the timed intervals.

### Field and call results

[The field fixture](../../tests/fixtures/native-field-updates.ts) exercises a
copy-only subclass, accessors, writes to shared state, a mixed local class,
two different input widths and full validation of a discarded array.
The paired results compare the control with the native loop and temporary
record build. Each round checked all six results including the alternating
field sum, last field value, mixed score, last transformed element and
selected JSON sum.

| Work per batch | Control median | Updated median | Control p90 | Updated p90 |
| --- | ---: | ---: | ---: | ---: |
| 64 subclass selections with a setter, four updates, getter and class test | 84,707 | 598 | 85,054 | 600 |
| 128 updates through an alias with two reads each | 1,553.5 | 342.5 | 1,556 | 350 |
| 32 fresh string and number records passed straight to a consumer | 3,258.5 | 38 | 3,271 | 39 |
| 16 calls adding eight Float32 and Uint16 elements into Float64 | 2,580.5 | 1,074 | 2,585 | 1,078 |
| Eight nested typed JSON reads with 48 unselected array items per message | 4,095 | 633 | 4,263 | 640 |

The first intermediate build took 1,526 / 343 / 2,709 / 1,148 / 3,116 µs
in the same row order. After further layout and JSON projection work the
medians were 1,527 / 334.5 / 3,218.5 / 1,110.5 / 813.5 µs. The mixed case
lost much of its early gain. Eliminating the temporary at the call site
changed that result substantially. The 38 µs result measures an optimized
computation whose instance has no observable identity. It does not measure
the cost of allocating 32 objects which must stay alive. Likewise the
typed decoder still checks discarded values. Its result must be used to
keep the computation observable.

| Field fixture | Package bytes | Application bytes | Static internal RAM bytes |
| --- | ---: | ---: | ---: |
| Control | 9,625 | 800,864 | 76,711 |
| Intermediate | 5,740 | 765,904 | 76,711 |
| Nested projection | 5,518 | 738,752 | 76,711 |
| Bounded direct calls and fresh temporaries | 5,125 | 730,064 | 76,711 |

### Sequence results

[The sequence fixture](../../tests/fixtures/native-sequence-check.ts)
checks the sums 1,024, 256 and 36, and the mapped endpoints 0.5 and
381.5, on every measured run. The async rows include the actual async
iteration and its completion. A rejected promise or a throwing iterator
requires separate ordering checks.

| Work per batch | Control median | Updated median | Control p90 | Updated p90 |
| --- | ---: | ---: | ---: | ---: |
| 64 stepped synchronous values with a mask | 3,844 | 114.5 | 3,847 | 118 |
| 16 stepped values consumed with `for await` | 17,345 | 1,213 | 17,459 | 1,217 |
| Eight yielded promises consumed with `for await` | 12,181.5 | 1,634 | 12,246 | 1,674 |
| One 128-element Float32 map with a second Uint16 input | 6,086 | 734.5 | 6,093 | 738 |

The earlier cursor implementation measured 3,517.5 µs for eight yielded
promises. Direct awaits preserve the value and consumer turns and avoid
creating an intermediate reaction on success. The 16-value range varied
by less than 1% between the two updated builds.

The sequence package changed from 8,819 to 4,957 bytes and the application
from 765,904 to 748,400 bytes. Both builds used 76,891 bytes of static
internal RAM. The updated linked image contained eight reachable AOT bodies.
The firmware verifier checked the application hashes, partition table and
linked symbols before the board run. Display was restored and its controls
were confirmed by console snapshot.

### Repeating the offline measurements

Build each fixture in its own output directory. Replace `native-field-updates`
with `native-sequence-check` throughout for the second application.

```sh
node tools/silicts.mjs build tests/fixtures/native-field-updates.ts --target ES3C28P -o out/native-field-updates.uvm
node tools/silicts.mjs firmware out/native-field-updates.uvm --console usb --performance-profile speed -o out/native-field-updates-device
node tools/verify-firmware.mjs out/native-field-updates-device
```

Use the same source file and the respective compiler and runtime together
for each control. Compare the `FIELDS` or `SEQUENCE` lines for rounds 3
through 22. Confirm the outputs before comparing the durations. These
measurements describe two small applications. Static RAM excludes heap,
stacks and PSRAM. Neither application measures UI latency, live audio,
networking or performance against a C++ implementation.

### Music memory after callback reuse

We repeated the [offline playback check](#memory-during-bundled-playback)
with the field, callback and sparse frame changes. The measured image
used the public configuration, zero volume, bundled PCM, no drive scan
and the same 1,810,920 asset bytes. Console commands started and paused
playback. We discarded the first draw and sampled memory at 5, 12 and
22 seconds. The firmware verifier found 304 reachable and 304 linked
application bodies out of 305 emitted in LLVM.

| Measure | Earlier control | Updated build |
| --- | ---: | ---: |
| Draws after warm-up | 52 | 54 |
| Median including yields | 30.651 ms | 29.961 ms |
| 90th percentile including yields | 41.274 ms | 39.288 ms |
| Minimum free internal heap | 92,727 B | 92,727 B |
| Minimum free main stack | 35,628 B | 35,628 B |
| Free PSRAM at 12 seconds | 7,812,284 B | 7,811,712 B |
| Static internal RAM | 165,867 B | 165,867 B |
| Application image | 2,718,528 B | 2,709,104 B |
| Application plus external assets | 4,529,448 B | 4,520,024 B |

The application saved 9,424 bytes. The 12-second PSRAM sample showed
572 fewer free bytes. This single run cannot establish a sustained
drawing speed change or a PSRAM minimum. It does not measure physical
touch latency, audio quality or radio underruns. We restored Display
and checked both buttons and the brightness control by console snapshot.

## Extended workloads and owner jobs

We ran [extended.ts](../../examples/benchmark/src/extended.ts) offline on the
same ES3C28P using the [extended benchmark commands](../../examples/benchmark/README.md).
Each build used 240 MHz, the speed profile, 32 KiB instruction cache,
Rust optimization level 2 and the USB console. Profiling and test mode
were off. The application needed no external assets. We took the median
of rounds 2 through 26 for each case. The 1.5 second pause is outside the
timers. The operation timings include loop work. The round includes
logging, so its median cannot be reconstructed from the other rows.

| Measure | Control `8aa138940` | Direct writes `9cc75e3a9` | Combined `c7519a27e` |
| --- | ---: | ---: | ---: |
| Round, ms | 105.760 | 100.373 | 100.512 |
| Map set, 256 entries, µs | 17.500 | 11.719 | 11.738 |
| Set add, 256 entries, µs | 14.180 | 8.309 | 8.316 |
| Map set, 8 entries, µs | 32.250 | 26.125 | 26.250 |
| Map keys next, 8 entries, µs | 9.750 | 9.125 | 8.125 |
| Map for-of, 256 entries, µs | 3.021 | 2.959 | 2.922 |
| Map get, 256 entries, µs | 1.057 | 1.076 | 1.084 |
| Map get, 64 entries, µs | 1.096 | 1.117 | 1.123 |
| Class escaping store, µs | 8.488 | 8.375 | 8.414 |
| Class local read, µs | 0.434 | 0.430 | 0.438 |
| Typed JSON, 1,024 B, µs | 50.266 | 46.734 | 46.641 |
| Typed JSON, 128 B, µs | 31.172 | 30.672 | 30.703 |
| Typed JSON, 32 B, µs | 19.156 | 19.094 | 19.016 |
| Generator for-of, µs | 0.266 | 0.211 | 0.211 |
| Custom async iterator, µs | 35.188 | 33.500 | 32.938 |
| Application image, B | 766,256 | 751,904 | 752,240 |
| Static internal RAM, B | 76,451 | 76,451 | 76,451 |

The combined round took 4.96% less time than the control. The largest
slowdown among the 34 operation medians was 2.55% for Map get at 256
entries. The 64-entry lookup was 2.46% slower. The largest slowdown against the immediately
preceding direct-write build was 2.46% in Set iteration at 256 entries.
Both comparisons stayed inside the [3% threshold](roadmap.md#gate-rules). The class store result includes
an escaping allocation. Its small change gives little evidence of a
general allocation speedup. These runs do not establish equivalence
with hand-written C++ or measure peak dynamic RAM.

There were two tradeoffs during development. Sharing constants by itself
left the 8-entry Map insertion about 7% slower. After omitting unused
queues the 8-entry keys iterator took 10.25 µs per step. Direct writes
and bounded growth proofs recovered these cases. The intermediate image
was 748,352 bytes. The combined image spends 3,888 bytes more than that
intermediate build and still saves 14,016 bytes over the control.
The last two columns used identical application package bytes.

### Owner jobs on ES3C28P

The firmware builder selects timer jobs and explicit Promise reactions
separately. Each row ran on the board. The workloads differ, so comparing
the row sizes would conflate the application with the queue settings.

| Timers | Reactions | Check |
| --- | --- | --- |
| Off | Off | A real worker and its owner each decoded the same record and ran a stateful pattern, returning 46 independently. |
| On | Off | The extended benchmark completed all 25 measured rounds on the timer. |
| Off | On | A worker ran alongside four class implementations from three roots. Two selections each returned 1157 with different identities. A byte view and a Map kept their identity through await. Counter callbacks printed 2 and 4. The Promise cleanup ran before result 43. |
| On | On | The receiver switched between a base implementation and an override. The reaction ran before the timer and the owner completed with 20. |

The reactions-only image linked all 16 reachable bodies, including nine
registered entries. Its image occupied 985,680 bytes with 77,179 bytes
of static internal RAM. The timers-only benchmark linked all eight
reachable bodies with seven registered entries. We verified the image
checksums and hashes before upload, then restored Display and confirmed
its buttons and brightness control via the console. The console does
not exercise the physical touch sensor.

### Integrated check after the timing run

We used the same offline ES3C28P with USB test mode for a correctness
check through `24c437080`. We matched the ordered output of the host
interpreter, including the worker and main owner, repeated inherited
updates crossing zero in a u64, different `instanceof` results, saved
Map and byte-view identities, closure cells and Promise cleanup. Named
assignment ran the source, next value, inherited setter and getter in
order. A wide BigInt survived keyed lookup and arithmetic and printed
18,446,744,073,709,551,618. The last line was `final 43`.

All 56 reachable bodies were linked, including 47 registered bodies.
The image hash and checksum passed. The board ran with reactions enabled
and timers disabled. We restored the original Display firmware and
confirmed the button labels and brightness via console snapshot.
This check adds no timing samples to the earlier table.

### Worker stacks and open keys

We extended the integrated check to parse a 96-key `Record<string, number>`,
enumerate it, replace one value and append another. It also tested two
closures with distinct captured numbers, a Promise callback, a shared
method site and `super`. Its first run failed at `Thread.spawn`. ESP-IDF
reported 299,239 bytes free internally, with a largest free block of
126,976 bytes. The planner had requested 127,232 contiguous bytes.

We traced opcode 55 through `Machine::perform`. Its value and JSON paths
return before any application callback. The builder was charging the
672-byte value handler as if it stayed on the stack for all 31 nested
transitions. Charging the temporary chain once reduced the calculated
stack by 23,552 bytes after the margin and alignment. The 32-frame bound,
35,328-byte runtime reserve and 12.5% margin stayed the same. The firmware
still uses internal memory for the task stack.

| Offline ES3C28P check | Planned bytes per worker | Registered / linked bodies | Application bytes | Static internal bytes |
| --- | ---: | ---: | ---: | ---: |
| Extended integrated program | 103,680 | 58 / 70 | 1,135,584 | 77,179 |
| [Thread example](../../examples/thread/src/main.ts) | 90,880 | 49 / 54 | 853,072 | 77,179 |

These are planned allocations and linked sizes. They are not stack
high-water measurements. The first link map contained the record index.
The Thread map did not. Both images used USB test mode, 240 MHz, the
speed profile, the 32 KiB cache and no external assets.

Both images passed on COM46 after the stack correction. The original
program returned `dict 96 p0 p95 4560 99 6`, `captures false 8 9`,
`screen idle tag badge` and `final 43` in the same order as the host.
The Thread example reported 20 produced, sum 210, latest signal 20 and
protected value 20. Its worker-local async operation and the example
both completed. We restored Display, verified its flash hash and checked
the button labels and brightness control over USB.
