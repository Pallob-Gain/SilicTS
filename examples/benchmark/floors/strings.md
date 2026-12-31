<!-- SilicTS NG5 string controls. Project license not selected. -->

# NG5 string comparisons

[The standalone benchmark](../src/strings.ts) runs 27 rounds. Each case measures 768 operations including loop overhead. Use rounds 2–26 for medians and verify all seven `CHECK` values per round before comparing `BENCH` microseconds or board `CYC` samples. `CYC` includes one timer call, as in [the suite references](suites.md).

Build [strings.c](strings.c) or [strings.cpp](strings.cpp) with the shared [strings.inc](strings.inc) as a separate application under the same settings as the [changing-input controls](vary.md). The C++17 double-counter build uses `-DVARY_DOUBLE_COUNTERS`. The C++ library must support floating-point `std::to_chars`. Desktop runs verify checksums only.

- `string-equals-changing` mixes equal text built at runtime, a near miss and an FNV-1a collision (`dsmmekes` and `vamkpxtr` both hash to `0x98d8fb86`). The three named subcases isolate each path. Exclude these duplicates from aggregate comparisons.
- `string-builder` starts at a different length each round and samples one byte before each 64-byte reset. Each round includes 24 resets. Empty compiler barriers preserve the input selection, appends and formatted output in the native controls.
- `label-format-int` covers decimal values modulo 1,000. C uses a hand-written decimal converter and C++ uses `std::to_chars`. Both write to bounded buffers. Checksums combine all lengths and the bytes of the final label.
- `label-format-double` is **report only**. Exactly half the inputs contain a fraction. The C reference uses `snprintf` with one decimal place and drops a trailing `.0` from its length. The other implementations produce the same text through different formatters.
