<!-- SilicTS changing-input benchmark references. Project license not selected. -->

# Changing-input controls

[The SilicTS program](../src/vary.ts) and the C and C++ references rotate stack depth, search text, clock budget and iterator length. They run independently of the pinned main, extended and async benchmarks.

For each ESP-IDF comparison use [vary.h](vary.h) with exactly one entry below. The main component needs `esp_timer` and `freertos`. Match the board, 240 MHz clock, cache settings and compiler options across images. Use GCC or Clang with `-O2 -fwrapv -ffp-contract=off` and keep fast math disabled.

| Reference | Entry | Flags |
| --- | --- | --- |
| C with integer data and counters | [vary.c](vary.c) | `-std=c11` |
| C++ with double data and integer counters | [vary.cpp](vary.cpp) | `-std=c++17` |
| C++ with double data and counters | [vary.cpp](vary.cpp) | `-std=c++17 -DVARY_DOUBLE_COUNTERS` |

Each reference runs 27 rounds. Compare every `CHECK` to the same round of SilicTS before using a sample. Keep rounds 2–26 and compare matching rotations separately. `BENCH` gives microseconds per operation including loop overhead. On ESP32-S3, `CYC` gives cycles per operation from CCOUNT and includes one timer call, as [the suite references](suites.md) do. Desktop builds omit that counter and the inter-round delay. Use them to verify results only.

- A stack operation includes the varying calculation and one push/pop pair. A compiler barrier keeps the pushed value in memory. A register barrier keeps the string index opaque. Each case performs 1,024 operations with input preparation outside the timer.
- Clock samples include the terminating deadline check. The checksum reports the budget in microseconds. Preemption can affect this sample.
- Treat map and generator cases as **report only**. Each visits 512 items. C iterates a dense entry array. C++ traverses an unordered map, whose traversal order does not affect the sum. Both references resume an explicit lazy cursor with a compiler barrier to keep the yields observable. These measure lower bounds and do not reproduce JavaScript iterator objects or Map insertion-order guarantees.
