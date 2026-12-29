<!-- SilicTS work that can move from the device to the compiler. Project license not selected. -->

# Work that the compiler can take from the device

On 2026-12-29 the user decided that a slower compiler is acceptable whenever the device
has less to do. Four readers then searched the version with the fast calls, and a fifth
one tried to refute each proposal in the code and by compiling small programs. This is
what remains, ordered by gain for ordinary programs against effort and risk.

A *general* read, write or call goes through a runtime helper. On the board, a class step
with eight field accesses took 7,093 cycles in the general form and 604 with direct
fields. So one general access costs at most about 800 cycles.

| # | Work | Why the device does it today | Where | Effort |
| --- | --- | --- | --- | --- |
| 1 | Enum members, typed module constants and `static readonly` literals become constants | Only `const enum` folds, and a constant with a written type is a captured variable behind the first statement | `compiler/enums.mjs`, `module-literals.mjs`, `numeric-constants.mjs` | small |
| 2 | Done: object patterns and optional chains read direct fields | `for (const { q, r } of list)` and `a.next?.v` use general reads although the record has direct fields | `bindPattern` in `library.mjs`, `patternMember`, `chainRead` and `checkField` in `typed-heap.mjs` | small |
| 3 | Constructor plans accept ordinary values | One enum member, `i32 \| null`, default parameter, text join, arrow function or seeded Map takes the direct fields from the whole class | `compiler/class-layouts.mjs` | small to medium |
| 4 | `if (node)` as an inline test. Done: no check for a `!` that cannot fail | `VALUE.TRUTHY` calls the runtime, and `list[i]!` on numbers loses the window of the loop | `aot/src/scalar/strings.rs`, `checkPresent` in `compiler/index.mjs` | small |
| 5 | `JSON.stringify` and `Object.keys` keep the direct fields | One log line with `JSON.stringify(row)` makes every access to these records general | `compiler/container-flow.mjs` | small |
| 6 | Measure only changed labels and skip an unchanged layout | One changed node measures every label and lays out the whole screen in `f64` | `platforms/lvgl/src/lib.rs` | small to medium |
| 7 | Direct fields for records in a Map, Set, dictionary or tuple | `Map<i32, P>` with record literals is general, the same with a class is direct | `compiler/container-flow.mjs`, `collections.mjs` | medium |
| 8 | One read of an element in `list[i].x + list[i].y`, later windows for lists of records | Each element of a list of records is a runtime call: 392 cycles against 39 for bytes | `compiler/held-loads.mjs`, `aot/src/seq/shared.rs` | small, then large |
| 9 | One layout for literals that differ in null, key order or missing keys | `{ last: null }` beside `{ last: 5 }` makes even other fields general | `compiler/typed-heap.mjs` | small to medium |
| 10 | Constant byte arrays, lists and Maps from one table | 1,024 constant bytes need 3,114 instructions at startup and 38 KB of package | `compiler/buffers.mjs`, `collections.mjs` | small |
| 11 | No copies of typed arrays in the loops of a function with 256 registers | Two shared slots cost two runtime calls for each step | `compiler/registers.mjs`, `aot/src/seq/shared.rs` | medium |
| 12 | Static fields as module variables, and literals with methods as direct records | `static total`, a singleton and `{ n: 1, step() { … } }` use general reads | `compiler/classes.mjs`, `typed-heap.mjs` | medium |
| 13 | One read of the prototype for each class instead of one for each `new` | A getter or an `export` is enough to keep the read in the loop | `prototypeOf` in `compiler/classes.mjs` | small |
| 14 | Records with a closed set of text keys: `counts[mode]` | The computed key also makes `counts.run` general elsewhere | `compiler/container-flow.mjs`, `string_switch.rs` | medium |
| 15 | Fewer steps for templates and `console.log` | Each piece of a text is one join, and a log line ends with an empty one | `compiler/string-joins.mjs` | small, then medium |
| 16 | No resolver for an unused name in `new Promise`, later a sleep as one timer | `sleep(100)` makes four objects | `runtime/src/async_execution.rs` | small, then medium |
| 17 | Draw embedded images from flash | The renderer copies each visible image into RAM. Measure first, because flash is slower than PSRAM | `platforms/lvgl/src/lib.rs` | small |
| 18 | Range facts for divisors and in long functions | The solver gives up above 131,072 states to save compile time | `aot/src/integer/native/machine.rs` | medium |
| 19 | `filter(...).length` as a counter, `split` with a limit | A list exists only to read its length | `compiler/array-callbacks.mjs` | small |
| 20 | Glyph metrics of the used font sizes from the build | The board parses the outlines at the first display | font tools, renderer | medium |
| 21 | No new object for `/x/.test(s)` in a loop | Each evaluation creates a `RegExp`, and each search four vectors | `compiler/regexp.mjs`, `runtime/src/regexp.rs` | small |
| 22 | Run pure module initialization in the builder | A CRC or sine table is computed at every start | after item 10 | medium |
| 23 | More rounds of the type proof | Four rounds are part of the package contract | `types.mjs`, `verify.rs` | small, with a format change |

[NEXT.md](../NEXT.md) lists two related points: constructors with further statements,
and fields of the type `T` of a generic class. They belong to item 3.

Each item needs programs that compare the result with Node and with the native code, a
test that names the removed operation, and a count that proves the gain. A proof must
follow the values and never trust an annotation alone.
