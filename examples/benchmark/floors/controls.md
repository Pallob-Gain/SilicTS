<!-- SilicTS stand-alone control references. Project license not selected. -->

# References for the JSON, record and memory controls

These C and C++ programs repeat five SilicTS controls. They share [floor.h](floor.h) and the build settings of [the suite references](suites.md), with C11 and C++17.

| SilicTS control | References | Cases |
| --- | --- | --- |
| [json-rows.ts](../src/json-rows.ts) | [json-rows.c](json-rows.c), [json-rows.cpp](json-rows.cpp) | `raw-rotated`, `raw-ordered`, `typed-ordered` |
| [records.ts](../src/records.ts) | [records.c](records.c), [records.cpp](records.cpp) | `record-create-nested`, `record-read-nested`, `interface-dispatch` |
| [typed-memory.ts](../src/typed-memory.ts) | [typed-memory.c](typed-memory.c), [typed-memory.cpp](typed-memory.cpp) | `u8-set-1024`, `u8-copy-loop-1024`, `u8-sum-1024`, `map-int-update`, `set-int-update`, `map-string-update`, `set-string-update` |
| [json-stringify.ts](../src/json-stringify.ts) | [json-stringify.c](json-stringify.c), [json-stringify.cpp](json-stringify.cpp) | `stringify-plain`, `stringify-escaped` |
| [calls.ts](../src/calls.ts) | [calls.cpp](calls.cpp) | 18 forms of calls: module variables, methods, records, classes and callbacks |
| [functions.ts](../src/functions.ts) | [functions.cpp](functions.cpp) | 33 loops over texts, lists, records, class fields and module variables |

Each program runs 27 rounds and prints one `CHECK` per case. The board kit computes the same values in JavaScript and refuses a capture with any other result. Times include the loop. Setup and verification stay outside. The `u8-*` cases report one pass over 1,024 bytes.

## Differences

- **Safety.** The references have no automatic bounds checks, quotas or cancellation checkpoints.
- **Ordinary code.** `functions.cpp` uses standard containers and passes them by reference. No function is inlined into its caller. `at()` checks the index in `char-index` and `list-index`. ESP-IDF builds without exceptions, so `try-catch` has only the condition there. Barriers keep loops that GCC would replace with a formula, and calls whose result it would use again: `ring-mean`, `sine` and `floor-abs` do their work in every pass.
- **Names in records.** C counts the owners of each name, like SilicTS. C++ copies the name into the record. The names fit its inline storage, so the copy allocates nothing.
- **Nested records.** Both allocate the record and its position separately. Replacing a ring entry frees the old pair inside the timer.
- **Dispatch.** C stores a function pointer in each shape. C++ uses virtual methods, which load a table first. Neither compiler can see the receivers.
- **Copy loop.** A barrier keeps one byte per iteration in `u8-copy-loop-1024`. GCC would otherwise replace the loop with `memcpy`, and the row would repeat `u8-set-1024`.
- **Maps and sets.** C hashes a string key once and keeps the result. `std::string` keys are hashed on every lookup and copied into the table. Both tables start empty and grow inside the timer.
- **JSON input.** The reader is [json.inc](json.inc), with the limits listed in [suites.md](suites.md).
- **JSON output.** The writer knows the three fields of a row. It measures the text first and allocates it once. It writes the escapes of `JSON.stringify` for ASCII text and copies other bytes unchanged. The rows contain only ASCII.

The SDK has no heap reading. `records.ts` therefore cannot report the bytes that a retained object uses.
