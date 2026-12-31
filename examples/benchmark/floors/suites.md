<!-- SilicTS pinned-suite references. Project license not selected. -->

# References for the pinned suites

These ports print the case names of [main.ts](../src/main.ts), [extended.ts](../src/extended.ts) and [async.ts](../src/async.ts), so one capture of each fills a reference column of the board report. The three SilicTS sources are unchanged.

| Suite | C11 | C++, `int` numbers | C++, `double` numbers |
| --- | --- | --- | --- |
| main | [main.c](main.c) | [main.cpp](main.cpp), C++17 | adds `-DVARY_DOUBLE_COUNTERS` |
| extended | [extended.c](extended.c) | [extended.cpp](extended.cpp), C++20 | adds `-DVARY_DOUBLE_COUNTERS` |
| async, **report only** | [async.c](async.c) | [async.cpp](async.cpp), C++20 | adds `-DVARY_DOUBLE_COUNTERS` |

Build with `-O2 -fwrapv -ffp-contract=off`. Do not use fast math. On ESP-IDF select the GNU dialects of these standards, because its headers use the `asm` keyword. [floor.h](floor.h) holds the clock, barriers and output. The integer builds use the widths of the source. The `double` build holds counters, sums, elements, keys and fields in binary64. Bytes, 16-bit samples and the microsecond clock keep their types.

A run prints `REFERENCE suite variant` once, then 27 rounds of `BENCH` (microseconds) and, on the board, `CYC` (CCOUNT cycles) per operation, each ended by `ROUNDEND`. The SilicTS suites print no check values, so the ports verify every result themselves and abort on a difference. Rounds 2–26 are used. Desktop runs prove the results only.

SilicTS prints microseconds only, and the report multiplies them by 240. The time between two of its clock calls contains one clock read. `CYC` therefore starts after the first timer call of a port and ends after the second, so it contains one timer call too. Each side pays for its own clock. A SilicTS read of about 280 cycles adds 2 cycles per value to `generator-for-of` and 35 per operation to `map-set-8`, `set-add-8` and `map-keys-next-8`. SilicTS times also carry the 1 µs step of its clock, which is up to 30 cycles per operation in those three rows.

## Board images

Build in PowerShell. The tool never opens a serial port.

```powershell
node tools/reference-firmware.mjs build
node tools/reference-firmware.mjs verify out/reference/main-c --like out/main-device
```

`build` without names makes the nine images above in `out/reference`, with their flags and SHA-256 values in `manifest.json`. Names such as `main-cpp-int` or `records-c` select single images. `--like` names a finished headless speed image and requires every ESP-IDF option to have the same value. The images use its clock, caches, flash, PSRAM, main task stack and USB console.

In a board session, list the suites or controls under `references` in the board kit configuration. The kit builds the images, captures them beside the SilicTS runs and fills the reference columns. For captures taken by hand, name each file after its image, such as `main-c.log`, and pass the folder:

```powershell
node tools/board-kit.mjs analyze --config CONFIG.json --session SESSION --references out/reference-captures
```

A capture replaces the whole reference column of `floors` in the configuration, so a column never mixes this session with older values. The report names the columns that still hold configured values.

For separate captures the report says that they come from outside the session. A different result, case list or round count refuses the capture. So does a missing or repeated `REFERENCE` line, because the variants of a control print the same results.

## What stays in the loop

Each loop has the operation count of the source. An empty compiler barrier keeps the sum alive, so GCC folds no loop that SilicTS runs. GCC does not form a zero-overhead loop around such a barrier, which can cost C one or two cycles per iteration. Loops over 256 elements use one barrier per pass instead, except `array-index-write`.

The plain rows do what the compiled SilicTS loops do. This was read from the disassembled SilicTS images of commit `2b8ab33db`. SilicTS reads and compares the string, stores the field and reads both bytes of `buffer-readInt16LE` on every iteration, and so do the ports. It moves the work of these nine cases out of the loop, and so do the ports:

| Suite | Cases |
| --- | --- |
| main | `class-field-read`, `object-field-read`, `string-concat`, `map-get`, `class-allocation`, `json-parse`, `json-typed` |
| extended | `class-local-read`, `generator-for-of` |

Their `+forced` rows repeat the operation every time. They have no SilicTS counterpart and enter no ratio. The `main` ones are measured over `empty-loop+forced`.

- `object-field-read`, `class-local-read` and `generator-for-of` keep only the counter. Their sums come from a formula, so the result check of a plain row proves nothing about its loop. `generator-for-of` takes one turn for four values on both sides.
- GCC counts the two `extended` loops with integers even in the `double` build, because their length is constant.
- `json-parse` in SilicTS still asks on every iteration whether the text was parsed, with two runtime calls. The port has no such test.

All other cases do every operation on both sides.

A later compiler can change this. Disassemble the SilicTS images again at each commit that you measure. The source map lists the function of each `uvm_aot_fn_N`, and the timed loop follows the first call of `uvm_aot_clock_i64`:

```powershell
xtensa-esp32s3-elf-objdump -d --no-show-raw-insn out/extended-device/firmware.elf
```

The report prints the SilicTS cycles of the nine cases beside the forced rows. It withdraws the ratio of a `main` case that costs more than half of its forced row above the empty loop, and then the forced row is the one to compare with. That check cannot see a single load, and `extended` has no empty loop to check against. Each suite also has a second mean without its hoisted cases, because their loops are nearly empty on both sides.

## Differences from SilicTS

- **Safety.** The ports have no cancellation checkpoints, quotas, reference counts or automatic bounds checks.
- **Strings.** C strings carry their length and a cached hash. `std::string` stores up to 15 bytes inline and hashes a Map key on every lookup.
- **Map and Set.** C uses an open-addressed index over dense entries. C++ uses `std::unordered_map` over a vector. Both start empty and grow inside the timer. Neither supports deletion, and iteration ignores changes made during a walk.
- **Records.** `class-escaping-store` allocates with `malloc` or `std::unique_ptr`. SilicTS also counts references to the shared object that each slot held before.
- **JSON.** [json.inc](json.inc) reads one flat object of at most eight strings, 32-bit integers, booleans or nulls, and aborts on anything else. It accepts members in any order, repeated keys, whitespace and short escapes, but no `\u`. The previous result is freed inside the timer.
- **Generator.** SilicTS inlines this generator and adds nothing at run time. The plain row is an empty loop. In the forced row C steps a cursor in memory and C++ resumes a coroutine for each value.
- **Async.** C resumes a state machine and C++ a coroutine, each from a job queue and one turn per item. There are no Promise objects, owner wakes or timers between rounds. `async-first-us` in particular measures only the first turn, while SilicTS includes its owner loop. `async-for-await` of `extended` uses the same ports. These four rows are lower bounds. They cannot support a limit, and the report leaves them out of every mean.
