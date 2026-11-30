# Native scalar calls

This benchmark compares a directly called `u32` helper with the same arithmetic written in its caller, ordinary `Array<number>.map`, an equivalent indexed number-array loop, and `Array<u32>.map`. All global primitive types work without imports. It needs no display, Wi-Fi, filesystem or explicit threads.

```powershell
node tools/silicts.mjs build examples/native-calls/main.ts --target hosyond-esp32s3-2.8cap -o out/native-calls.uvm
node tools/silicts.mjs firmware out/native-calls.uvm -o out/native-calls-device --console usb
npm run upload:binary -- --directory out/native-calls-device --port COM46
```

The first sample is a warm-up; compare subsequent microsecond timings on the same board, build settings, and input. The direct and inline loops execute 200,000 times and produce the same wrapping checksum. Each array case transforms 256 elements twice and includes output allocation; its checksum is 1532. Checksums are printed outside the timed section. A 20ms awaited timer between cases returns control to the firmware host so logs flush and the OS can idle; that delay is outside the timed region.

The LLVM backend can inline the direct helper because its bytecode proves a bounded scalar-only body. Array callbacks can use an exact scalar adapter to avoid allocating a managed callback frame. Ordinary arrays still retain their normal managed representation and semantics; this benchmark does not claim equivalence to a C++ packed-array loop.

The `.uvm` package remains runnable in the interpreter; simulator timings are not device measurements.
