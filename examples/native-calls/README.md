# Native scalar calls

This benchmark compares a directly called `u32` helper with the same arithmetic written in its caller, ordinary `Array<number>.map`, an equivalent indexed number-array loop, and `Array<u32>.map`. All global primitive types work without imports. It needs no display, Wi-Fi, filesystem or explicit threads.

```powershell
node tools/silicts.mjs build examples/native-calls/src/main.ts --target hosyond-esp32s3-2.8cap -o out/native-calls.uvm
node tools/silicts.mjs firmware out/native-calls.uvm -o out/native-calls-device --console usb
npm run upload:binary -- --directory out/native-calls-device --port COM46
```

The first sample is a warm-up; compare subsequent microsecond timings on the same board, build settings, and input. The direct and inline loops execute 200,000 times and produce the same wrapping checksum. Each array case transforms 256 elements twice and includes output allocation; its checksum is 1532. Checksums are printed outside the timed section. A 20ms awaited timer between cases returns control to the firmware host so logs flush and the OS can idle; that delay is outside the timed region.

The LLVM backend can inline the direct helper because its bytecode proves a bounded scalar-only body. Array callbacks can use an exact scalar adapter to avoid allocating a managed callback frame. Ordinary arrays still retain their normal managed representation and semantics; this benchmark does not claim equivalence to a C++ packed-array loop.

The runtime also avoids rescanning every live array element when replacing an already allocated slot with a scalar, and preserves checked owner-local storage bounds across ordinary property-helper calls. Growing arrays, strings, object mutations and other allocating operations keep their quota checks. External completion and thread payloads are always counted freshly. Remaining array timings include managed property dispatch, original instruction checkpoints, indexing and allocation; compare them with the indexed-array case separately from the native scalar loops.

The `.uvm` package remains runnable in the interpreter; simulator timings are not device measurements.

## ESP32-S3 measurements

Measured on the Hosyond ESP32-S3 at 240 MHz, LLVM `-O2`, USB console, without
profiling. Values below are medians of samples 1–3 after sample 0 warms up. Both
builds have scalar call specialization; the comparison isolates the subsequent
managed-array storage/indexing optimizations. All checksums matched.

| Workload | Before (µs) | After (µs) | Speedup |
| --- | ---: | ---: | ---: |
| `Array<number>.map`, 512 total elements | 754,462 | 234,996 | 3.21× |
| Equivalent indexed number-array loop | 710,701 | 167,609 | 4.24× |
| `Array<u32>.map`, 512 total elements | 764,954 | 245,154 | 3.12× |

The final directly called `u32` helper loop took 47,232 µs for 200,000 iterations;
the arithmetic written inline took 33,059 µs. These checks retain instruction
checkpoints and overflow semantics. Ordinary `map` remains about 1.40× the
equivalent managed loop in this workload. Managed indexing and allocation are
still substantial costs; these results do **not** establish C++ performance for
ordinary JavaScript arrays. Packed arrays have a separate storage contract.

Device logs from this validation are in the ignored output files
`out/native-calls-serial.log` and `out/native-calls-final-serial.log`. Re-run the
commands above to measure your board and current compiler.
