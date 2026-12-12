# ES3C28P typed JSON memory probe

Run from the repository root with the ESP32-S3 toolchain installed. The fixture creates its own project, library registry and lock file under the ignored `out/typed-json-psram` directory. Run the firmware command from that project so the builder finds the probe.

```powershell
node tests/fixtures/typed-json-benchmark/psram/prepare.mjs
Push-Location out/typed-json-psram
try {
    node ../../tools/silicts.mjs firmware telemetry.uvm -o ../typed-json-psram-device --console usb --performance-profile speed
} finally { Pop-Location }
node tools/verify-firmware.mjs out/typed-json-psram-device
```

After flashing, capture the USB console from reset through `JSON_REGION_DONE`. Expect four rounds numbered 0–3. Treat round 0 as warmup. Each round checks a 131-byte input in internal DRAM (region 1) and an 18,664-byte input in PSRAM (region 2). Both use the same telemetry schema. Escaped slashes keep the larger sample within the decoded text quota. A retained result must keep its own modified sequence number and sample string across subsequent parses.

- `JSON_REGION` reports the time in microseconds for four typed parses. Divide by four for the mean. The raw ABI probe checks both ends of the borrowed input string outside the timed loop. A generated C-string adapter would measure a copy.
- `JSON_HEAP` covers a separate batch of four parses. It reports each heap's drop in free bytes from baseline to its local low watermark, including probe overhead and any concurrent activity. ESP-IDF aggregates regional minima that may occur at different times, so treat the figures as conservative estimates. Inputs and retained records are already live at baseline.

Each round also emits `JSON_NESTED_REGION` and `JSON_NESTED_HEAP` for a
123-byte DRAM input and an 18,531-byte PSRAM input. The same timing and
heap rules apply. This nested envelope includes a present optional locale
and a missing optional note. The larger payload repeats the JSON escapes
for `東京🚀` 768 times. The sample field expands to 7,680 UTF-8 bytes
and 3,072 UTF-16 units. The check verifies both text contents and JS
length, the exact 64-bit ID and an independently mutated nested record.
Rebuild the package with `prepare.mjs` to measure compiler changes.
Reuse the same package for decoder-only comparisons.

Compare each payload with itself across builds. The two sizes involve different amounts of decoding work, so their timing difference alone cannot establish the cost of PSRAM.
