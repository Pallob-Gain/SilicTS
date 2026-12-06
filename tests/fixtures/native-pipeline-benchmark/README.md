# Native field and packed-loop benchmark

Each of four rounds measures 1,024 iterations of record field updates,
`PackedArray<u32>` arithmetic and `PackedArray<f32>` arithmetic. Discard the
first warm-up round and compare the median of the remaining three.

All rounds must print checksums `7185 140857856 3935.9644`. The floating checksum
uses f32 rounding after each operation. Timings include array initialization and
the same scheduling pause every 128 iterations, but exclude console output.
Keep the board, 240 MHz clock, LLVM optimization and logging settings identical.
This measures complete application work, not isolated CPU instructions or C++
equivalence.

```powershell
node tools/silicts.mjs build tests/fixtures/native-pipeline-benchmark/main.ts --target ES3C28P -o out/pipeline.uvm
node tools/silicts.mjs firmware out/pipeline.uvm --console usb -o out/pipeline-device
node tools/upload-firmware.mjs --directory out/pipeline-device --port COM46
```

Open the USB serial console at 115200 baud and send `reset` to repeat. A firmware
build does not flash the board. For backend-only comparisons, rebuild the same
`.uvm` with each backend and confirm its checksum remains identical.
