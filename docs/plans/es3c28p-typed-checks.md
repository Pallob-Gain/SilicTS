<!-- SilicTS board measurements. Project license not selected. -->

# ES3C28P measurements for the first UVM38 changes

Measured on 2026-12-11 on the ESP32-S3 ES3C28P with 8 MiB octal PSRAM, USB console, 240 MHz and application LLVM optimization level 2. All three production benchmark images use [the benchmark example](../../examples/benchmark/main.ts). Each cell gives the median of rounds 2 through 26 in microseconds per operation. Round 1 warms the board. The empty loop is raw. The other cases subtract loop cost.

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

## Reproduce

From PowerShell, build the two packages and three separate directories. Verify each with `node tools/verify-firmware.mjs DIRECTORY` before uploading. Follow the [board procedure](roadmap.md#how-to-verify-on-the-board) to capture each run independently.

```powershell
node tools/silicts.mjs build examples/benchmark/main.ts --target ES3C28P -o out/bench.uvm
node tools/silicts.mjs build examples/benchmark/main.ts --target ES3C28P --package-version 38 -o out/bench38.uvm
node tools/silicts.mjs firmware out/bench.uvm --console usb -o out/bench-base
node tools/silicts.mjs firmware out/bench.uvm --console usb --performance-profile speed -o out/bench-speed
node tools/silicts.mjs firmware out/bench38.uvm --console usb --performance-profile speed -o out/bench-typed
```
