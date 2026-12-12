# Typed JSON telemetry benchmark

Each batch parses the same eight-field sensor reading 64 times. The ordered
and reordered inputs have the same byte length. The escaped input uses JSON
escapes in the zone value and decodes to the same text. All inputs are ASCII,
so the printed length is also the input size in bytes.

```powershell
node tools/silicts.mjs build tests/fixtures/typed-json-benchmark/main.ts --target ES3C28P -o out/typed-json.uvm
node tools/silicts.mjs firmware out/typed-json.uvm --console usb --performance-profile speed -o out/typed-json-device
```

On the same device and build settings, discard round 0. Take the median of
rounds 1–3 for each scenario and divide the batch time in microseconds by
64 for the mean cost per decode in that batch. Check for twelve
`JSON_BENCH` lines followed by `JSON_BENCH_DONE`.

The timed loop includes result replacement and loop control. Input setup,
warm-up, validation, logging and scheduler yields stay outside it. A previous
result stays live, and a changed sequence number checks that its storage
remains independent. The test also verifies the exact 64-bit device ID.
This measures in-memory decoding and makes no assumption about PSRAM placement.

To check actual placement and additional heap use for larger inputs, run the
[ES3C28P memory probe](psram/README.md). Its native bindings are isolated
in a separate test project.
