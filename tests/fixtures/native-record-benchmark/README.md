# Native record benchmark

This measures 2,000 iterations of scalar field access/mutation and 400 four-field
record constructions on each of three rounds. Checksums must be `14000` and
`82600`; the final field values must be `14000 501 true`.

Both phases yield every 128 iterations. The field timer includes one console log.
Use the same board, toolchain, optimization level, console and source when
comparing results. These are complete execution timings, not isolated load/store
instruction timings or comparisons against a C++ struct.

```powershell
node tools/silicts.mjs build tests/fixtures/native-record-benchmark/main.ts --target ES3C28P -o out/record-probe.uvm
node tools/silicts.mjs firmware out/record-probe.uvm -o out/record-device --console usb
node tools/upload-firmware.mjs --directory out/record-device --port COM46
```

Open the serial console at 115200 baud and send `reset` to repeat. The build itself
does not upload. See the [recorded before/after measurements](../../../docs/object-layout-guide.md#esp32-s3-measurement-2026-12-05)
and [object-layout limits](../../../docs/object-layout-guide.md#compact-records).
Earlier arithmetic comparisons are in [native performance](../../../docs/native-performance.md).
