<!-- SilicTS JSON controls. Project license not selected. -->

# JSON comparisons

[The standalone benchmark](../json.ts) and [json.c](json.c) run 27 rounds over the same messages. Use rounds 2 to 26 for medians and verify all eight `CHECK` values per round before comparing `BENCH` microseconds or board `CYC` samples.

Build [json.c](json.c) as a separate ESP-IDF application with `-std=gnu11 -O2`, the generated `sdkconfig` of the speed firmware and `-O2` for the heap component. A desktop C11 build verifies checksums only.

- The C record holds an `int32_t`, a `bool` and a counted string. Encoding allocates one buffer per message and frees the previous one. Decoding allocates the name and checks every byte, but accepts only the declared key order and names without escapes.
- `json-encode-escaped` replaces five characters in every nineteen. C sizes the buffer for the worst case.
- `json-encode-literal` builds the record in the call. C keeps it in registers or on the stack.
- The decode cases have no limit of their own. SilicTS also produces an object with identity, accepts any key order and reports the position of an error.

The goal is 1.5 times these C cycles for each encode case. [The roadmap table](../../../tools/board-kit-roadmap.mjs) only has simulated C cycles so far. The board report lists the ratios and counts none of them as met or missed. Capture this program on the board before turning them into limits.
