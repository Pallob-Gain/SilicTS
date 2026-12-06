# Offline decoder metadata benchmark

`main.ts` repeats each 16-frame synthetic fixture 16 times, feeding a single live decoder while paired `info()` requests are pending. MP3 and AAC together represent roughly 12 seconds of decoded audio. This uses bundled resources, no network and no GUI. Volume is 5%. The files are exact copies of the simulator decoder test tones, not music recordings; see `platforms/desktop-rust/tests/fixtures/audio/README.md`.

```sh
node tools/silicts.mjs build tests/fixtures/audio-metadata-benchmark/main.ts --target ES3C28P --public-dir tests/fixtures/audio-metadata-benchmark/public -o out/audio-metadata-benchmark/app.uvm
```

Compile this identical source and identical resources separately with the baseline and candidate SDKs. Metadata imports intentionally differ (baseline JSON v1, candidate typed v2). Compare `pair-total-us / (requests / 2)`, `pair-max-us`, total wall time, final decoded/played frames, errors and underruns before comparing firmware/asset bytes. Status timing includes native queue/wakeup delay and managed continuation work; it is not an isolated decoder CPU measurement. Initial/final counters are logged and monotonicity is checked for every pair. Host silent-model conformance verifies ownership/counter ordering but does not decode or establish MCU performance. Device measurements must report real frames and codec success separately.

A focused host construction check also compares legacy JSON formatting plus scoped parsing with typed record construction on the same 320-object retained heap. In one optimized host run, 2,000 statuses took 65.6082 ms through JSON and 33.0124 ms through the typed path (about 1.99x); all resulting fields were equal. Reproduce with `UVM_METADATA_ITERATIONS=2000 cargo test -p uvm-runtime --release --lib typed_decoder_status_matches_json_values_and_benchmarks_construction -- --nocapture` (set the environment variable using the local shell syntax). This isolates host status construction; it does not measure MCU queue latency, audio throughput or acoustic playback.
