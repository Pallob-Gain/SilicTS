<!-- SilicTS N1 explicit-width controls. Project license not selected. -->

# Numeric controls for N1

[The standalone SilicTS entry](../src/numeric.ts) and [its C++20 reference](numeric.cpp) measure the same inputs at the same widths. They leave the adaptive, extended and async speed packages unchanged.

Build the SilicTS package separately from the repository root.

```sh
node tools/silicts.mjs build examples/benchmark/src/numeric.ts --target ES3C28P -o out/numeric.uvm
node tools/silicts.mjs firmware out/numeric.uvm -o out/numeric-device --console usb --performance-profile speed
node tools/verify-firmware.mjs out/numeric-device
```

For the board reference, use `numeric.cpp` as the sole entry in a separate ESP-IDF application. The main component needs `esp_timer` and `freertos`. Compile as C++20 with `-O2 -fwrapv -ffp-contract=off`, using the same board, clock and memory configuration. Keep fast math disabled. The [N1 comparison](../../../docs/plans/design/numeric/migration.md#7-board-gates) uses the fastest matching result from GCC 14.2 and Espressif Clang with and without hardware loops. Record each configuration separately.

A host build of the C++ source uses a desktop clock and skips the delay. Use it to check results. The focused test runs the first UVM38 round on the built debug simulator and checks all 26 results against the C++ values.

```sh
clang++ -std=c++20 -O2 -fwrapv -ffp-contract=off examples/benchmark/floors/numeric.cpp -o out/numeric-ref
node --test tests/numeric-benchmark.test.mjs
```

## Interpreting the output

- Each of 27 rounds runs the 13 cases once with seed 37, then again with a changing seed under the `-vary` suffix. Keep rounds 2 through 26 for medians. Match every `CHECK <round> <case> <value>` between builds before using timings. Discard runs with missing rounds or errors.
- `BENCH <round> <case> <value>` reports microseconds per iteration including loop overhead. Each interval includes one call and result conversion. Arithmetic loops run 4,096 iterations. The byte sum reports per byte over a single 1,024-byte array. Filling the array and printing the checksums occur outside timing.
- `num-i64-delta` uses deterministic microsecond timestamps above 2^53 to exercise low bits. Timer latency is a separate measurement. `num-i32-div` skips zero divisors. `num-cmp-mixed` uses an explicit sign check before converting to unsigned, equivalent to C++20 `std::cmp_less`.
- `num-cast-proven` masks its input to eight bits. `num-cast-checked` relies on the seed range at the call site. Both must produce the same result. The names describe available evidence. Confirm actual check elimination in generated code.
- UVM38 rejects fractional inputs to explicit integer conversions. `num-f32-to-int-exact` uses finite integral floats for the current control. The planned `num-f32-to-int` gate for implicit conversion with fractional inputs remains pending. Likewise, mixed arithmetic and coordinate conversion use explicit conversions until the new numeric rules ship.
