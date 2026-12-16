<!-- SilicTS planning document. Project license not selected. -->

# Decisions of the numeric study (D8, stage N1)

Written by the numeric study (2026-12-15). It lists every choice on a point that the
user's guideline (`../native-numeric-types.md`) leaves open, shows how each guideline
section is satisfied, and records what happened to the review findings. The rules themselves are in
`spec.md` ("S" and a section number); the landing order is in `migration.md` ("M").

*(k)* marks a statement about another language or tool made from knowledge and not checked online.
*(est.)* marks an estimate. The sources for the C++ statements are in S, appendix C.

**Questions for the user: none.** [Section 4](#4-what-the-user-may-want-to-know) names three visible
consequences that follow from the guideline.

**2026-12-16 revision.** Strict TypeScript defaults to `f32` at a floating type
boundary. Preserve exact integer constants and context-independent folding until that
boundary. A declared `f64` destination selects double precision for an otherwise untyped
floating operation. A typed `f64` operand selects it for arithmetic. Widening a completed
`f32` result preserves its original rounding. JavaScript retains binary64 semantics.
SDK declarations, native signatures, typed JSON and data formats retain their stated widths.

## 1. Choices

"Lead" marks a working decision of the lead that the study keeps. "Refined" marks one that it changes
in part; the evidence is in S, appendix B.

### 1.1 Types, literals and inference

| Topic | Choice | What C++ does | Reason |
|---|---|---|---|
| Whole literal too large for `int` (lead, refined, B1) | Decimal: first of `i32`, `i64`. Hex, binary, octal: first of `i32`, `u32`, `i64`, `u64`. | The same ([lex.icon], Table 8) | `0xEDB88320` as an `i64` would turn CRC loops into 64-bit code |
| Constant expressions (B2) | Exact, then the literal rule; also for unsigned literals | Signed overflow is undefined; `0xFFFFFFFF + 1` is 0 | `30 * 24 * 3600 * 1000` is right at no run-time cost |
| Fractional constant next to an `f32` (B5) | Takes `f32`, including when the result later widens to `f64` | `0.1` is a `double`; `0.1f` needs the suffix | TypeScript has no suffix. One instruction instead of three library calls |
| Fractional constant next to an integer (B5) | `f32` for all integer widths unless an explicit `f64` context sets the precision | Always `double` | `x - 12.5` stays in the FPU. For conversions that may lose precision, report 98108 for a 64-bit integer or 98123 for a 32-bit integer |
| `on ? 0.12 : 1` with a destination | Each constant arm converts directly to the destination | Common type `double`, then `float` | No second rounding, no false warning, same result as without `?:` |
| Unannotated `let` with a whole start value | First of `i32`, `u32`, `i64`, `u64` that holds all writes **in the same file** | `auto` looks only at the initializer, so `auto x = 0; x = big;` narrows | Guideline 2 asks for assignment analysis. One file decides, so editor and compiler agree |
| `>>>` in such a write | Makes the binding unsigned | There is no `>>>` | `h = (h * 31 + c) >>> 0` keeps JavaScript's value |
| Bit operations on such a binding | It stays at 32 bits; if no 32-bit type fits, 98016 | `auto crc = -1` is `int` and stays 32 bits | Otherwise the common `let crc = -1` CRC-32 becomes an `i64` and gives a wrong checksum without a message |
| Mixed whole and fractional writes (lead, refined, B3) | 98016 only if the start value is whole and a write can have a fraction. `Math.floor(...)` of a float is a whole write. | `auto n = 0; n = 0.5;` stores 0 | Only the remaining cases are ambiguous |
| Floating start value | `f32` by default. Infer `f64` if a typed `f64` reaches the binding, including through other bindings | `auto s = 0.0` is `double` | A filter over `f32` samples stays in hardware |
| Type that differs between 32- and 64-bit pointers | 98016 on every target | `size_t` code changes with the target | A program must not compile for a board and fail for the desktop |
| `reduce(callback, 0)` | Same analysis as the loop `let sum = 0` | `std::accumulate(b, e, 0)` sums in `int` and drops fractions (k) | This is a known C++ trap; here it asks (98016) instead |
| Parameter default `n = 0` | `int`; 98016 if a call in the same file passes a fraction | A default needs a declared type | One message at the cause instead of one at every call |
| Enum members and literal types | Read from source text. Fractional members default to `f32` | Exact integer constants | TypeScript rounds them to binary64 |
| `usize` (S1) | A storage type of its own on every target | `size_t` is an alias of another type | The same reason as above |
| Generic code | Store, pass, return, `===`, text and explicit conversion of a `T`. Arithmetic and ordering are error 98026. | Templates compile the body for each type | Keeps one compiled body. Compiling per type can be added later without changing accepted programs |

### 1.2 Arithmetic and comparison

| Topic | Choice | What C++ does | Reason |
|---|---|---|---|
| Result types | The C++ table, checked with 1,320 `static_assert` per target | [conv.prom], [expr.arith.conv] | Guideline 3 |
| Overflow | Wraps in the result type, never a panic | Signed: undefined. `-fwrapv` wraps, `-ftrapv` and UBSan trap (k), C++26 adds `std::saturating_*` functions (k) | Guideline 6 |
| Signed with unsigned arithmetic of equal width (lead) | The C++ result type; 98105 unless proven non-negative | Unsigned, silent without `-Wsign-conversion` | Guidelines 3 and 4 |
| `&`, `\|`, `^` with mixed signs | `&` never warns. `\|` and `^` warn if the result is wider than the signed operand. | The same values; Clang warns under `-Wsign-conversion`, also for `&` | `&` gives the exact integer result. `u64Flags \|= 1 << 31` sets 33 bits |
| Signed with unsigned comparison (lead) | Compares the mathematical values | `-1 < 1u` is false; C++20 has `std::cmp_less` | Guideline 6 |
| Integer against a fractional constant | Round the literal to the selected width, then compare the integer exactly using a bound computed at compile time | Converts to `double` | All integer bits count, even above 2^24 |
| `Math.pow`, nonconstant `**` and real math on integers | `f32` by default. An explicit `f64` destination can set otherwise undecided precision. Typed floating arguments select their usual common precision | Integer arguments to `std::pow` give `double` (k) | `Math.sqrt(n)` and `Math.pow(n, 2)` default to `f32`. Integer-only arithmetic retains its existing rules |
| `indexOf`, `includes` | Compare the value, do not convert it | `std::find` compares the original value (checked) | `bytes.includes(300)` must not find 44 |
| `Map` and `Set` keys | Convert to the key type, with a warning | A key parameter converts | A key is a stored value |
| Division by zero (lead) | The existing fatal error | Undefined | Guideline 6 |
| `MIN / -1` (lead) | `MIN`, remainder 0 | Undefined | Two's complement |
| Shift count | Low 5 or 6 bits; a constant or proven count needs no mask; 98116 if proven out of range | Undefined outside `0..N-1` | The rule of Java and C#, and of the LX7 shift registers |
| Repeated `case` constant | Warning 98120 | Error (k) | TypeScript accepts it |

### 1.3 Conversions

| Topic | Choice | What C++ does | Reason |
|---|---|---|---|
| Implicit narrowing (lead) | Keeps the low bits, legal everywhere, warns unless proven | The same result; warns only with `-Wconversion`; braces reject it | Guidelines 4 and 6 |
| Implicit float to integer (lead) | Drops the fraction, saturates, NaN gives 0, directly to the destination width | Undefined if the value does not fit ([conv.fpint]) | Guideline 6. The LX7 `trunc.s` saturates by itself; only NaN needs a test |
| Explicit `T(x)` (lead) | Checked, fatal | `static_cast` is never checked | Guideline 5 |
| Named forms (B7) | `T.trunc` (drops a fraction, checked), `T.wrap` (low bits), `T.saturate`, `T.tryFrom`, `T.parse` | `std::in_range`; `std::saturating_cast` in the draft | Guideline 5. "Truncate" means both things in other languages, so both are named |
| Literal that does not fit (lead) | Legal, 98102 states the value. Silent if the bits are exact: `const READY: u32 = 1 << 31`, `~0` | Clang warns by default (k) | Guideline 4 |
| `u8[]` to `i32[]` and similar (lead) | Error 98019 | `vector<uint8_t>` is not `vector<int>` | Storage, not a value |
| Function passed as an argument with other numeric types | An adapter converts. Stored function values and overrides are error 98020. | `std::function` converts; a raw pointer must match | Guideline 3 lists arguments and results. Identity stays stable |
| Lengths and indexes (lead, refined, B6) | Lengths are `int`; an index keeps its type and is compared by value | `size()` is unsigned; `std::ssize` is signed | A `u64` index of 2^32 must not select element 0 |
| Float stores into integer typed arrays | Saturate, with 98106 | Undefined if out of range | One rule for all contexts; `u8.wrap(x)` gives JavaScript's result |
| `f64` representation (lead) | The one that `number` has today | Not applicable | Existing paths keep working |
| Plain JavaScript files in `node_modules` | Keep `number` as `f64` inside the file | Not applicable | Reading them as `int` code would break them silently |
| Integer in `JsonValue` that `f64` cannot hold | Decode error | No standard library | Guideline 6, exact 64-bit integers |

### 1.4 Warnings and their analysis

| Topic | Choice | What C++ does | Reason |
|---|---|---|---|
| Default | Every category is on; a project can set each to `off`, `warn` or `error`; no build fails by default (lead) | `-Wconversion` is not in `-Wall` | Guideline 4 |
| `level += 10`, `byte++` on an 8- or 16-bit variable (B4) | **Warn**, with their own code 98119 | GCC needs `-Warith-conversion`; Clang is silent (measured) | Guidelines 3 and 4 name these conversions. The code of its own allows a project to switch it off. Four places in the examples |
| 32-bit integer to `f32` | **Warn**, with their own code 98123 | Clang warns with `-Wconversion` | It can lose digits above 2^24. Noise is reduced by better facts and SDK types, not by silence |
| Fraction lost by integer division | 98113, but not for `trunc`, nor for `floor` of non-negative operands | clang-tidy `bugprone-integer-division` (k) | `Math.floor(length / 2)` is correct |
| Binary64 work on a chip without hardware for it | 98115 when mixing typed `f32` and `f64` promotes the operation. Keep 98109 for potentially lossy narrowing and 98110 for floating constant overflow or underflow to zero | `-Wdouble-promotion` covers `float` to `double` | An integer plus a fractional constant now defaults to `f32` |
| Clamped float that may be NaN (B8) | Silent if the clamp contains 0, the value NaN becomes | No such analysis | The requirements name clamps as a proof |
| Analysis | Flow-sensitive, per function; intervals, a factor, NaN, integral and single-precision flags | Compilers warn from types and constants | S12 defines it completely, so every tool gives the same list |
| Property facts | Only for data properties; removed by any store to a name on the path, by any code that can run, and by element stores for `length` | No such analysis | Getters, aliases and growing arrays would otherwise hide a lossy conversion |
| Guards on `x + c`, `-x`, `Math.abs(x)` | Refine `x` only if the operation cannot wrap | No such analysis | `x + 1 <= 255` is true for 2147483647 |
| Use in the AOT compiler | Never. It proves everything again from verified IR, with the same rule table. | Not applicable | A wrong fact can hide a message but cannot remove a check |
| Runtime cost | None: warnings never influence code | None | Guideline 4 |

### 1.5 Library and landing

| Topic | Choice | Reason |
|---|---|---|
| `Math` | Keeps the kind: `f32` in, `f32` out. One portable implementation in all executors. | Guidelines 7 and 8 |
| Multiply-add | Never fused, no fast-math | The simulator and the board must print the same digits |
| Clocks | `i64` | `u32` microseconds wrap after 71.6 minutes |
| `charCodeAt`, calendar getters | Fatal where they returned NaN | `u16` and `int` cannot express NaN; `a[i]` already has this rule |
| `Slider`, `Progress` | `int` percentages; `f32` with the declared range 0..100 | An `int` state binds in both directions without a warning |
| `int[]` storage | N1 keeps 8 bytes per element in the dense list; NG7 narrows to 4 | Otherwise lists double in size and slow down at the flip |
| Package | N1 takes UVM39, NG6 UVM40 | N1 merges first; old packages need no support |
| Types for existing code | By purpose, with a written reason for each `f64` and `i64` | Guideline 9. Data flow alone proposes `i64` pixels |
| C++ speed for the loop of guideline 7 | N1 reports; NG5-F, NG7 and step 11c carry the gates | N1 alone cannot reach it. Work that nobody owned now has an owner (M 7.1) |
| Editor plugin | A package found by name, plus a VS Code extension | TypeScript refuses relative plugin paths (tried with `tsserver`) |

## 2. How each guideline section is satisfied

Test files are the ones that `migration.md` creates, unless marked *exists*.

| Guideline | Specification | Tests |
|---|---|---|
| 1. Primitive types | S1; error 98017 | `tests/numeric-types.test.mjs`; a search for `number` at the flip (M step 13) |
| 2. Inference | S2, S3, A.3 | goldens of S3.2; hash programs against Node; a module with two entries (M step 4). *Exists as scratch:* `out/numeric/final/infer-test.mjs` |
| 3. Implicit conversions | S4, S5 | 2,640 C++ checks (M step 1); one fixture for each row of S5.2 (M step 10); cross product (M 5.1) |
| 4. Warnings | S11, S12 | `tests/numeric-warnings.test.mjs`: the four examples literally, cases that must warn and cases that must stay silent (M 5.3); mutation tests (M 5.4). *Exists as scratch:* `out/numeric/final/facts.mjs` |
| 5. Explicit casts | S6 | every input class of the S6 table in interpreter and AOT (M steps 9, 11a) |
| 6. Arithmetic | S7, S8, S9, S5.1 | reference model and C++ program (M step 0); cross product at O0 and O2; trap positions; float-to-integer inputs on the board (M step 15) |
| 7. Performance | S24, S23 | IR checks on typed loops (M step 11a); board gates (M section 7, 7.1 for the guideline's loop) |
| 8. One meaning everywhere | S23, S11.4 | same diagnostics from command line, `checkProject` and plugin, through a real `tsserver` (M step 6); interpreter equals AOT equals reference |
| 9. Migration | M steps 7, 13, 14 | codemod report with reasons; logs of each example before and after; SDK without warnings |
| 10. Priorities | M sections 7, 8, 10 | no suite slower at the flip; size of each list kind; size report |

**What is not reached by N1 alone:** guideline 7's loop at C++ speed (M 7.1). Also, until the flip, VS Code and the
compiler show today's rules.

## 3. Review findings

40 findings: 27 on correctness, 13 on performance. 39 are accepted, one is rejected. Each critical and important finding was
checked again: by a run, by a compiler, or by reading the cited line.

### 3.1 Correctness

| # | Finding | Result | Checked by | Change |
|---:|---|---|---|---|
| 1 | critical: property facts survive aliases, getters, growing arrays | accepted | three programs run today print 300, 300 and a length of 4 | S12.2, S12.3 rules 6, 7 |
| 2 | critical: guards on wrapping expressions | accepted | small-width check: 96,277 failures without the condition, none with it | S12.3 rule 2 |
| 3 | critical: `\| ^ &` with mixed widths | accepted for `\|` and `^`; `&` stays silent | small-width check: `&` always equals the exact integer result | S7.4, 98105, S12.5 |
| 4 | critical: inferred types break CRC-32 and hashes | accepted | evaluator against Node: 21 programs, none wrong with the new rules | S3.2, A.3 |
| 5 | `try`, `catch`, `finally` | accepted | a program shows `finally` running with 300 after the guard returned | S12.3 rule 8 |
| 6 | shift counts beyond the width | accepted | small-width check, counts to 31 | S12.4 |
| 7 | incomplete NaN rules | accepted | all pairs of 15 values for seven operations | S12.4. The cited example stays silent by B8: NaN stores 0, which lies in its clamp 0..255 |
| 8 | silent write-back weakens guideline 4 | accepted: on by default | Clang output; four places in the examples | S11.3, B4. The proposed middle way (`++` silent, `-=` not) was not used, because guideline 3 names `++` |
| 9 | 98016 rejects `w = Math.floor(...)` | accepted | `examples/benchmark/main.ts:370-371`; compiles today | S3.2 |
| 10 | floating bindings undefined in cycles | accepted | goldens with a filter and two accumulators | S3.2, A.3 |
| 11 | `reduce` with a constant | accepted | `sdk/lib/silicts.d.ts:129`; signature resolved with TypeScript | S3.1 rule 9 |
| 12 | field types depend on the whole program | accepted: one file decides | `tsconfig.json` includes all examples in one program | S3.2, S11.4 |
| 13 | the plugin does not load | accepted | real `tsserver`: skipped by path, loaded by name with a probe location | M step 6 |
| 14 | generic code not specified | accepted | both fixtures rejected today, `Box<T>` works | S5.5, 98026 |
| 15 | `includes` converts the value | accepted | `static_assert` with `std::find` | S5.2, S8.2 |
| 16 | `1 << bit` warns in safe code | accepted | small-width check | S12.4 |
| 17 | 98113 on exact idioms | accepted | the cited lines | S10, 98113 |
| 18 | constant arms of `?:` | accepted | `examples/echo-bot/face.ts:199` | S2.5 rule 5 |
| 19 | 98020 rejects `bytes.map(double)` | accepted with a limit | `std::function` accepts it; `examples/native-calls/main.ts:29` | S5.4. Not for nested functions that other code may keep, because removing a listener needs a stable identity |
| 20 | nit: unsigned constants differ from C++ | accepted | `static_assert` | S2.3, B2 |
| 21 | nit: register masks warn | accepted | | S2.4, S12.5 |
| 22 | nit: 98115 hidden by 98109 | accepted | | S11.1 |
| 23 | nit: JSON loses 64-bit integers | accepted: decode error | | S14 |
| 24 | nit: enum members and literal types | accepted | TypeScript API prints 9007199254740992 and 3.5 | S1 item 10 |
| 25 | nit: target-dependent inference | accepted | golden | S3.2 rule 6 |
| 26 | nit: classification table differs | accepted | `classification.md:860-871, 904` | M step 7; `spec.md` decides |
| 27 | nit: repeated `case` as an error | accepted: warning | | S8.2, 98120 |

### 3.2 Performance

| # | Finding | Result | Checked by | Change |
|---:|---|---|---|---|
| 1 | C++ reference too weak, gate not reachable | accepted | GCC 14.2 and Clang output: 3 instructions in a hardware loop | S24.4, M 7.1 |
| 2 | nobody owns blocks for `int` loops | accepted | `ng3.md:831`, `native-gap-analysis.md:1375-1377` | M step 11c |
| 3 | silent binary64 beside a fractional literal | accepted | `x + 14.5`: three library calls against two instructions | S2.5 rule 4 now chooses `f32` by default |
| 4 | 98109 hides 98115 | accepted | | S11.1 |
| 5 | constant arms | accepted | same as correctness 18 | S2.5 rule 5 |
| 6 | slow float-to-integer conversion | accepted | QEMU's test table; Clang output | S5.1, M step 11a |
| 7 | codemod follows data flow, not purpose | accepted | 176 `i64` rows, with `targetX` and `targetY` | M step 7 |
| 8 | 98108 for 32-bit integers is noisy: switch it off | **rejected** | 50 of 146 prototype hits | Guideline 4 wants a warning for a conversion that can lose digits, by default. Adopted instead: a code of its own (98123), SDK types and ranges that remove false positives, facts for closed bindings if needed (M step 5) |
| 9 | list port underestimated; `int[]` may double | accepted | packages: dense list for `number[]`, general array for `i32[]` | M step 11b, a gate of the flip |
| 10 | `emit(op, a = 0, …)` drops fractions | accepted | `sdk/canvas/index.ts:93` | S3.1 rule 6, limited to calls in the same file; M step 13 |
| 11 | "3x faster" has no basis | accepted: report only | status record, gates missed | M 7.1 |
| 12 | nit: shift mask is not free | accepted | Clang output | S7.3, M step 11a |
| 13 | nit: false positives of 98113 and 98107 | accepted | | S10, S12.6, B8 |

## 4. What the user may want to know

These follow from the guideline and need no answer.

1. **`byte++` on a `u8` warns** unless the code proves that it fits. `"write-back": "off"` in `silicts.json` silences the
   category; `byte = u8.wrap(byte + 1)` silences one place.
2. **A hash that starts with -1 and uses `u32` tables asks for an annotation.** `let crc: u32 = 0xFFFFFFFF` is the usual answer.
3. **C++ speed for the loop of guideline 7 comes in steps.** N1 removes the binary64 work; view headers, direct loads, loop
   blocks and an inline checkpoint follow. The last step, hardware loops, depends on tests of an Espressif Clang option that is off by default.

## 5. Not verified

- Nothing was run on a board, and no cargo build was run. Instruction counts are static; cycle figures are estimates.
- The inference rules and the range rules were tested as small models, not in the compiler. Joins, loop thresholds and
  invalidation have no test yet (M 5.4).
- Warning counts come from the performance review's prototype checker, not from the planned one.
- The saturation of `trunc.s` is confirmed by QEMU's tests, not by the Cadence manual or a board.
- Statements marked (k).
