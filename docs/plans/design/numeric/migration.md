<!-- SilicTS planning document. Project license not selected. -->

# N1 migration plan: machine numeric types instead of `number`

Written by the numeric study (2026-12-15) for decision D8. The rules are in
`spec.md`; section numbers with "S" refer to it. Nothing here is implemented. *(est.)* marks
an estimate. File and line references are to the tree of 2026-12-15. Revised on 2026-12-15 after
a correctness review and a performance review; the choices are listed in `decisions.md`.

## Contents

1. [Summary](#1-summary)
2. [How the steps stay mergeable](#2-how-the-steps-stay-mergeable)
3. [Steps in landing order](#3-steps-in-landing-order)
4. [File ownership, and what can start now](#4-file-ownership-and-what-can-start-now)
5. [Test plan](#5-test-plan)
6. [Node as a reference](#6-node-as-a-reference)
7. [Board gates](#7-board-gates)
8. [RAM and flash](#8-ram-and-flash)
9. [Effort and schedule](#9-effort-and-schedule)
10. [Risks](#10-risks)
11. [Text changes for AGENTS.md](#11-text-changes-for-agentsmd)
12. [Decisions and measurements still due](#12-decisions-and-measurements-still-due)

## 1. Summary

- N1 has 17 steps. Steps 0 to 7 (**N1a**, the front end) touch no file that wave 1 or wave 2
  edits. They can start now in their own worktree.
- Steps 8 to 16 (**N1b**: package format, interpreter, AOT, SDK, sources, docs) start from the
  wave-2 integration commit and finish before NG6 and NG7 coding starts.
- One commit, the **flip** (step 13), changes the meaning of existing source. Everything before
  it is additive or produces byte-identical packages.
- The cheapest safety gate was already tried in the toolchain study: if `f64` has the
  representation that `number` has today, renaming `number` to `f64` gives byte-identical
  packages. Step 2 uses this.
- The largest performance risk is not arithmetic. Today's fast paths (number lists, integer
  loops, list cursors, scalar kernels) recognize the binary64 `Number` representation. After
  the flip an `int` is a native kind, so those paths miss unless step 11b ports them
  ([risk R1](#10-risks)).
- N1 alone does not bring the loop of guideline 7 to C++ speed. [Section 7.1](#71-the-loop-of-guideline-7)
  names every piece of work that does, with its owner and its gate.

## 2. How the steps stay mergeable

1. **Internal switch.** `compileFileArtifact` and `checkProject` get an internal option
   `numerics: 'machine'` and an internal `sdkDirectory`. Tests use them. The command line does
   not offer them, and step 13 removes them. AGENTS.md forbids an opt-out from source typing;
   this is a development switch with a removal step, and the flip commit must fail a test if
   the option still exists.
2. **Generated SDK copy.** Until the flip, the new checker runs against `out/n1/sdk`, which the
   codemod (step 7) generates from the tracked SDK and the classification of 1,505 places in
   `out/numeric/sdk/classification.md`. The tracked SDK does not change before the flip.
3. **Two branches.** `n1-frontend` starts from `dev` now. `n1-machine` starts from the wave-2
   integration commit and merges `n1-frontend` first.
4. **Each step** merges only with its own tests green, one independent review, and an entry in
   `docs/plans/changes.md`. An AOT-heavy suite runs alone, with `UVM_REQUIRE_LLVM=1` (gate
   rule 6 in `docs/plans/native-gap-analysis.md`).

## 3. Steps in landing order

| # | Step | Phase | Depends on | Gate in one line |
|---:|---|---|---|---|
| 0 | Reference kit | N1a | none | the three references agree on all conversions |
| 1 | Rules module | N1a | 0 | 2,640 C++ type checks and the conversion vectors pass |
| 2 | One representation helper | N1a | none | all packages byte-identical |
| 3 | Declarations | N1a | none | both checkers accept the tracked sources |
| 4 | Checker and inference | N1a | 1, 2, 3 | golden types and errors |
| 5 | Range analysis and warnings | N1a | 4 | golden warnings, mutation tests |
| 6 | VS Code plugin | N1a | 5 | same diagnostics as the command line |
| 7 | Codemod, dry run | N1a | 4, 5 | reviewed report for SDK, examples, tests |
| 8 | Package format and verifier (UVM39) | N1b | wave 2 | verifier and compiler agree; forged packages rejected |
| 9 | Interpreter and runtime | N1b | 8 | interpreter equals the reference |
| 10 | Lowering | N1b | 4, 8, 9 | generated programs equal the C++ reference |
| 11a | AOT: operations and range proofs | N1b | 10 | AOT equals interpreter; no generic numeric helper in typed loops |
| 11b | AOT and runtime: fast paths and dense lists for native kinds | N1b | 8, 9, 11a | no benchmark suite slower than before the flip; `int[]` at most 8 bytes per element |
| 11c | AOT: loop blocks, inline checkpoint, hardware loops | N1b, may land after 13 | 11a, NG3.10B | one inline test per block; no call in an inner loop |
| 12 | Node oracle | N1b | 10 | the 34 files that use Node as reference still compare |
| 13 | Flip: SDK, examples, tests | N1b | 5, 7, 11a, 11b, 12 | no `number` left; focused suites green |
| 14 | Documentation and AGENTS.md | N1b | 13 | in the same merge as 13 |
| 15 | Board session | N1b | 13 | [section 7](#7-board-gates) |
| 16 | Removal of dead paths | N1b | 15 | size report; no regression |

### Step 0. Reference kit

*Files (new):* `tests/reference/numeric-model.mjs`, `tests/reference/numeric-cases.mjs`,
`tests/reference/numeric-cxx.mjs`, `tests/fixtures/numeric-ranges.json`.

- `numeric-model.mjs` computes every operation of S4 to S10 with `BigInt` for integers and exact
  rationals for conversions. It must not import compiler code, so that it is an independent
  second implementation.
- `numeric-cxx.mjs` generates a C++ program for the same cases and compiles it with the pinned
  Clang and `-O0 -fwrapv -ffp-contract=off`. It uses plain C++ operators where SilicTS follows
  C++, and small helpers where it does not: exact comparison, saturating float-to-int, masked
  shifts, zero-divisor status.
- The test compares model and C++. It needs no SilicTS code, so it can land first.

### Step 1. Rules module

*Files (new):* `compiler/numeric-rules.mjs`, `tests/numeric-rules.test.mjs`.

Types, literal defaults, constant arithmetic, usual conversions, common type, conversion results
and the range transfer table (S2, S4, S5.1, S12.4), as pure functions without TypeScript nodes.
The `static_assert` generator in `out/numeric/spec/conv/usual.mjs` moves into the test, and so do the
exhaustive small-width checks of `out/numeric/final/facts.mjs` (shifts with counts beyond the width, guards,
mixed-sign bit operations, ring rule, NaN rules). Each rule also runs once without its condition; the test
must then fail.

### Step 2. One representation helper

*Files:* `compiler/{index,library,generators,local-arrows,number-map,typed-heap,typeflow,json-schema,primitives}.mjs`.

23 places test for the `number` keyword or `TypeFlags.Number`, and 31 lines test `NumberLike`.
They move to one helper, `numericRepresentation(type)`, which returns today's answers. `f64`
becomes an alias of the Number representation here.

*Gate:* every example and test fixture compiles to a byte-identical package before and after, and
a copy of the fixtures with `number` renamed to `f64` gives the same bytes. `compiler/iterators.mjs`
has three such places but belongs to NG4.6; it follows in step 8.

### Step 3. Declarations

*Files:* `sdk/primitives.d.ts`; `tests/sound-lib.test.mjs`.

- One `unique symbol` per kind instead of the shared property, so that TypeScript's messages name
  the right kind (the toolchain study's `decl2` probe).
- `int` and `uint`; the function-and-namespace form of each conversion (`u8.wrap`, `u8.MAX`, …),
  marked as not implemented in the checker until step 9.
- At the flip the kinds must convert freely for `tsc`, so plain `tsc` then accepts `u8[]` as `i32[]`
  (`out/numeric/toolchain/decl/use-open2.ts`). From then on the checker and the plugin are the only guard, and a
  test feeds every container of S5.4 to both.
- `number` stays valid.

### Step 4. Checker and inference

*Files:* `compiler/sound.mjs`, `compiler/sound-types.mjs`, `compiler/numeric-inference.mjs`
(rewritten), `compiler/static-values.mjs`, `tests/numeric-types.test.mjs` (new).

Under the switch: one kind per expression (S2 to S5), errors 98016 to 98026, container and function
identity with adapters (S5.4), generic bodies (S5.5), the JavaScript dialect (S19). `tsc` computes `number` for
arithmetic, so the checker's own types are the authority, and lowering will read the kind from the checker, not
from `tsc`. Enum members and literal types are read from source text (S1 item 10).

*Gate:* golden files with the type of every expression for a fixture per S chapter; the tables of S3.2
and S4.2 as tests; and the programs of `out/numeric/final/infer-test.mjs`: CRC-32 with the start values -1, `~0` and
`0xFFFFFFFF`, CRC-16, FNV-1a, the 31-hash, djb2, Adler-32, xorshift, a Murmur step, an IIR filter, two accumulators that
depend on each other, and `reduce` with `0` and `0.0`. Each must give the value that Node prints, or 98016. One module is
compiled from two entries and must get the same types.

### Step 5. Range analysis and warnings

*Files:* `compiler/numeric-facts.mjs` (new), `compiler/numeric-warnings.mjs` (new),
`compiler/source-check.mjs`, `tools/typecheck.mjs`, the `warnings` array in `compiler/index.mjs`,
`tests/numeric-warnings.test.mjs`, `tests/numeric-facts.test.mjs` (new).

The analysis of S12, the catalogue of S11.2, the configuration of S11.4, the table of SDK ranges (S12.1). The
command-line options
`--warning` and `--warnings-as-errors` need `tools/silicts.mjs`, which NG1 edits; they land with
step 13, and the configuration file works before that.

*Gate:* warning goldens; mutation tests ([5.4](#54-mutation-tests)); the analysis adds less than 10% to the
compile time of Smart Hub and Music (est. target).

*Measure:* the number of warnings per category for the migrated examples. A prototype counted 146 in 109 files (6,575
lines), 50 of them for integers converted to `f32`. Guideline 4 wants warnings by default, so a noisy category is not
switched off. It is made smarter, in this order:

1. Facts that the SDK can state: widget events and checked `0..100` destinations, display sizes, touch coordinates.
2. Types that fit the use: `Slider` takes and emits `int` percentages, `Progress.value` is an `f32` with a declared range, so
   an `int` state binds without a warning.
3. If 98123 (32-bit integer to `f32`) still dominates: facts for *closed* bindings. A private field or an unexported module
   variable whose writes in the file are all constants or values with a declared range gets the hull of them, in one pass
   without a fixpoint.

A project can switch each category off in `silicts.json`.

### Step 6. VS Code plugin

*Files (new):* `tools/typescript-plugin/` (a package with the name `@silicts/typescript-plugin`),
`tools/vscode-extension/`. *Changed:* `package.json` and its lock file, `tsconfig.json`.

A TypeScript language-service plugin. It adds SilicTS errors and warnings to the editor's list and
rewrites hovers, inlay hints and completions so that they show machine types. It reads `silicts.json`
for target, categories and entries, and checks each open file in its entry graphs (S11.4). Command-line `tsc` does not
load such plugins, so `tools/typecheck.mjs` stays the acceptance check.

**How it is found.** TypeScript refuses a relative plugin path: "only package name is allowed plugin name"
(`node_modules/typescript/lib/typescript.js:193121`). A package name is searched next to the TypeScript that the server
runs, not next to `tsconfig.json`. Both were tried with the repository's `tsserver`
(`out/numeric/final/plugin/probe.mjs`): the relative path is skipped, the name in another `node_modules` is not found, and
with a probe location the plugin loads and its warning arrives with category `warning`. Therefore:

1. in this repository, a `file:` dependency puts the package next to `typescript`, and `tsconfig.json` names it. VS Code must
   use the workspace version of TypeScript (a checked-in setting offers it);
2. for other projects, a small VS Code extension contributes the plugin through `typescriptServerPlugins`, which passes the
   probe location and also works with VS Code's own TypeScript (k).

*Gate:* for each fixture the plugin and `checkProject` return the same codes, positions and texts, for one entry and for two
entries with different targets. An automated test starts `tsserver`, opens a file with `u8[]` assigned to `i32[]`, and fails if
the error does not arrive, so a plugin that silently does not load is noticed. One manual check in VS Code.

### Step 7. Codemod, dry run

*Files (new):* `tools/numeric-codemod.mjs`, `tests/numeric-codemod.test.mjs`; output only under `out/n1/`.

1. SDK: apply `out/numeric/sdk/classification.md`, after its rows that differ from the specification are corrected. `spec.md`
   decides: `getTimezoneOffset` is `int`, `Math.floor/ceil/round/trunc` of an integer returns the integer, `Math.sign` of an
   integer is `int`. A test compares the generated declarations with the tables of S10, S15, S16 and S17.
2. Applications and tests: 1,027 places in 31 examples, 439 in 25 test fixtures, 2,217 in 1,746 programs embedded in tests.
   The tables of the apps study (`out/numeric/apps/*.tsv`) say where values **come from**, not what they are **for**, and must not be
   applied as they are. They propose `i64` for 176 places, among them the pixel coordinates `targetX` and `targetY` of
   `examples/echo-bot/face.ts`, because a clock value seeds the random numbers; and `f64` for values that a quotient reaches.
   A **purpose pass** comes first:

   | Purpose | Type |
   |---|---|
   | counts, indexes, pixel positions, percentages, milliseconds | `int` |
   | canvas coordinates, levels, gains, angles, animation progress | `f32` |
   | clocks in microseconds, file offsets and sizes, deadlines | `i64` |
   | pins, channels, protocol fields | the width of the hardware or the protocol |
   | dates that can be invalid, text conversions, statistics that need it | `f64` |

   The report must give a written reason for every `f64` and every `i64`. The pass starts with the SDK and the examples; the test
   programs follow with the reviewed rules.
3. Rewrite only where the behaviour is proven the same, or where the report explains the change. The study found 120
   divisions, of which 42 change results, 184 places without a range proof and 49 that need a person. An example:
   `const time = index / sampleRate` (`examples/echo-bot/echo.ts:253`) would become 0.
4. Emit a report: file, line, old text, new text, reason, "needs review".

*Gate:* the codemod run twice gives no second change; the migrated copies compile without errors under the switch; every
"needs review" line has a recorded decision.

### Step 8. Package format and verifier

*Files:* `compiler/opcodes.mjs`, `compiler/types.mjs`, `compiler/registers.mjs`, `compiler/iterators.mjs`,
`runtime/src/lib.rs`, `runtime/src/typed/verify.rs`, `runtime/src/typed/verify_tests.rs`, `docs/spec/package-v39.md` (new).

UVM39, next magic letter, numeric version 39:

| Change | Detail |
|---|---|
| New `PRIMITIVE` operations (16 and up) | `wrap`, `trunc` (checked), `saturate`, `fits` (for `tryFrom`), `abs`, `min`, `max`, and comparison `eq`, `lt`, `le` between different kinds |
| Result rules | comparisons and `fits` give `BOOL`; the others the destination kind |
| Typed results | lengths, `size`, `indexOf`, calendar fields: `I32`; clocks: `I64`; `charCodeAt`: `U16`; typed-array and `DataView` loads: the element kind, which the instruction names |
| Kind 10 (`f64`) | only a storage element kind. A conversion to `f64` gives Number. Representation 15 is rejected in register tables |
| Generic `ADD` to `MOD`, `LT`, `LE`, `NEG` | rejected with a native operand |
| Shift | the count may have another integer kind |

`>>>` needs no operation: `wrap` to the unsigned kind, then `shr`. The compiler applies the usual conversions and
emits explicit `convert` or `wrap` instructions, so the verifier needs no conversion table, only "same kind".
A load that names an element kind must be checked by the runtime against the receiver's real kind, because source types
are not proof. The generic `EQ` stays legal on dynamic registers, for generic code (S5.5). `indexOf`, `lastIndexOf` and
`includes` take a value of any numeric kind (S8.2).

NG6 also plans a UVM39. Since N1 merges first and old packages need no support, N1 takes 39 and NG6's record section becomes
UVM40.

*Gate:* `tests/typed-registers.test.mjs`, `tests/typed-results.test.mjs`, verifier unit tests with a forged package per new rule.

### Step 9. Interpreter and runtime

*Files:* `runtime/src/primitives.rs`, `execution.rs`, `buffers.rs`, `values.rs`, `date.rs`, `lib.rs`, `collections.rs`, `frozen.rs`,
`threading.rs`, `native.rs`, `native_async.rs`, `widgets.rs`, `typed/decode.rs`; `runtime/src/numeric_math.rs` (new).

1. The operations of step 8, as one generic function per operation, shared with AOT slow paths.
2. Repairs of results that are wrong today, also independent of D8:
   - `i64`/`u64` and decimal text to `f32` round twice. `f32(u64('9223372586610589697'))` gives 2^63; correct is 2^63 + 2^40.
   - Float text uses Rust's layout (`1e21`, `1e-7`); S13 uses ECMAScript's.
   - `sin`, `cos`, `tan`, `log`, `exp`, `pow` come from the host library (`values.rs:2943-2963`). One portable implementation
     replaces them. Candidate: the Rust `libm` crate, with its `f32` variants. Its size and speed on the board must be
     measured before it is chosen.
3. Map and Set need no change for mixed kinds, because S8.3 gives one kind per container. Their hash must use the same bits for
   equal values. `indexOf`, `lastIndexOf` and `includes` test once whether the value fits the element kind, then compare in it.
4. Stores: `PackedArray` unchecked; float stores saturate; a JavaScript-dialect store operation keeps today's conversion.

*Gate:* interpreter output equals the reference kit for the full cross product ([5.1](#51-cross-product)); Rust unit tests per input
class of S6.

### Step 10. Lowering

*Files:* `compiler/primitives.mjs`, `index.mjs`, `library.mjs`, `records.mjs`, `json-schema.mjs`, `generators.mjs`, `async.mjs`,
`enums.mjs`, `buffers.mjs`, `builtins.mjs`.

- Read every kind from the checker. Emit a conversion at each value position of S5.2, once, after evaluation.
- Fold constants with the rules module.
- Keep the calling convention simple: the caller converts arguments, so a parameter register has a proven kind.
- Narrow without extra work: for `+ - * & | ^ <<` whose result is narrowed, compute in 32 bits and emit one `wrap`.
- Constants take their type from S2.5: the checker's decision (operand, destination or default) is emitted, so that
  `f32` destinations produce no binary64 operation.
- Emit the adapters of S5.4, one per function and target signature. Where the callee is known, call the function directly.

*Gate:* generated programs, interpreter against reference; one fixture per row of S5.2; source maps and fatal positions
unchanged for explicit conversions.

### Step 11. AOT

*Files:* `aot/src/primitive.rs`, `integer.rs`, `scalar.rs`, `scalar/{conversion,bitwise,scaling,flow,cursor}.rs`, `values.rs`, `lib.rs`,
`intloop.rs`, `loopemit.rs`; `runtime/src/aot.rs`; for 11b also `runtime/src/typed/list.rs`, `runtime/src/collections.rs`,
`compiler/collections.mjs`, `compiler/library.mjs`; `docs/spec/aot-abi-v11.md` (new) if an entry changes its signature.

#### 11a. Operations and range proofs

1. Native code for the operations of step 8, with the fast forms of S5.1 and S8.1: `bltz` and `bltu` for a mixed comparison,
   `min`/`max`/`abs` instructions, an integer bound for a comparison with a floating constant.
2. **Float to integer.** Emit `llvm.xtensa.xt.trunc.s` (`floor.s` or `ceil.s` when `Math.floor` or `Math.ceil` feeds the conversion) with a NaN
   test unless NaN is excluded, and `min`/`max` for narrower kinds. For `u32`, add a sign test to `utrunc.s`. Never emit plain `fptosi`. If the
   board disagrees with QEMU's table (step 15), use `llvm.fptosi.sat`.
3. **Shifts.** No mask for a count that is proven in range; `llvm.fshr(0, a, n)` for `>>>`; otherwise the mask costs two instructions.
4. **Range proofs on native kinds.** Today `integer.rs:48-53` and the NG1 planner read only Number constants and generic
   operations. Port the interval rules to `PRIMITIVE`, test them with `tests/fixtures/numeric-ranges.json`, and add the relation
   `i < length`.
5. Single rounding from 64-bit integers to `f32` (`scalar/conversion.rs:45-56`). The direct library call (`__floatundisf`) is also cheaper.
6. `llvm.arithmetic.fence` on every `f32` add and subtract operand that comes from a multiplication (from NG3.1), checked by a search for
   `madd.s` and `msub.s` in the firmware.

*Gate:* interpreter and AOT (O0 and O2) equal for the cross product; IR checks on typed loops: no `fadd double`, no
`uvm_aot_unbox`, no `uvm_aot_primitive_scalar`; the same `metrics.instructions`.

#### 11b. Fast paths and dense lists for native kinds

1. **Port the Number fast paths** to `int` and the other kinds: list and Map cursors (`runtime/src/collections.rs:540`), scalar and property
   kernels, pure call groups, state bindings, default-parameter guards, and the closed-collection tests that compare
   `type.flags` with `TypeFlags.Number` (`compiler/collections.mjs:139, 159`). The list comes from a search for Number guards, and each item gets a
   test that fails if a typed loop calls a generic helper.
2. **Dense lists belong to N1.** Today `const a: number[] = []` uses the dense list with 8 bytes per element, and `const a: i32[] = []` uses the general
   array with 16-byte values and a call window for `push` (seen in the packages of `out/numeric/critic-performance/li` and `ln`). Without this
   item every `int[]` would double in size and slow down at the flip. N1 stores `int[]`, `f32[]` and the narrower kinds in the dense list with at
   most today's 8 bytes per element; 64-bit kinds too, with their exact bits. NG7 then narrows the elements to their own width.

*Gate, required for the flip:* the size of each list kind; no benchmark suite slower; the same IR checks on `push`, index reads, `for...of`
and `map`.

#### 11c. Loop blocks, inline checkpoint, hardware loops

Nobody owned this before. NG3.10B splits only the counted loops that NG1 copies, and NG1 copies only loops with binary64 work, so a loop that is
already on `int` gets no block.

1. Split counted loops over native integer kinds into blocks (as NG3.10B does), also with the bound `i < x.length` when the body cannot change
   the length of `x`. Reuse the trip-count proof of `intloop.rs`; step 16 must not remove it first.
2. Test the stop flags inline. On fixed firmware a checkpoint only stores the position and reads flags
   (`runtime/src/execution.rs:200-236`). One word that cancellation, watchdog expiry and worker failure set is read by generated code; the runtime is called only
   if it is not zero, and then reports exactly as today. The places of the checks do not change.
3. Evaluate `-mllvm -disable-xtensa-hwloops=false` for the application object. Espressif Clang leaves it off, for a reason that is not known. Test nested
   loops, calls and exceptions in the body, interrupts, and task switches on both cores before it is used. If it fails, the gate of 7.1 stays at the value without it.

*Gate:* the inner block of `num-buffer-sum` has no call; cancellation and watchdog tests (latency as before); the gates of 7.1.

### Step 12. Node oracle

See [section 6](#6-node-as-a-reference). It lands before the flip, so that the flip can use it.

### Step 13. Flip: SDK, examples and tests

One merge with separate commits for review:

1. `sdk/**`: the generated SDK becomes the tracked SDK, with the manual repairs of the SDK study: `i64` for chunk and content lengths in
   `sdk/http/client-core.ts` (:152-160, :196-205); integer rounding `(a + b - 1) / b` instead of `Math.ceil(a / b)` (TCP, TLS, HTTP, WebSocket);
   `i64` in `sdk/sntp/index.ts`; `sdk/hardware/peripherals/rmt.ts:8`. Also the eight coordinate parameters of the private canvas method
   `emit(op, a = 0, b = 0, …)` (`sdk/canvas/index.ts:93`): they need `: f32`, otherwise every fractional coordinate is cut (98016 reports it,
   S3.1 rule 6). `Slider` becomes `int`, `Progress.value` `f32` with the range 0..100.
2. `sdk/*/bindings.mjs`, `platforms/esp32s3` C interfaces whose result kinds change (audio counters, clocks, timer ids).
3. `examples/**`, including `examples/benchmark` after wave 2 released it. Configuration files with secrets are not opened; only the public templates change.
4. `tests/**`: 1,746 embedded programs; the rejection tests that now expect a warning instead of an error; the expected values that change by design
   (`u8(1) << u8(8)` 1 to 256, `~u8(0)` 255 to -1 in `tests/primitive-fixtures.mjs:19`).
5. `tools/silicts.mjs`: warning options and per-category totals.
6. The switch is removed, and `number` becomes error 98017.

*Gate:* no `number` in TypeScript sources; the focused suites of every changed area; each example runs headless before and after with the same log, or the
difference is in the codemod report; SDK without warnings.

### Step 14. Documentation

`docs/numeric-types.md` is replaced by `spec.md`. Also: `docs/sound-types.md:57-91`, `docs/feature-status.md:62-63,68`,
`docs/language-compatibility-guide.md:51`, `docs/libraries-guide.md:36`, `docs/collections-guide.md:45,173`, `docs/object-layout-guide.md:21,90,261`,
`docs/native-performance.md:15,23,29`, `docs/native-libraries-guide.md:43`, `docs/bigint-guide.md:13,18`, `docs/loose-equality.md:40`,
`docs/native-async-guide.md:147`, `docs/aot-guide.md:89`, `docs/buffer-guide.md:68`, `docs/packed-memory-guide.md`, README code samples, and
`AGENTS.md` ([section 11](#11-text-changes-for-agentsmd)). A test compiles every code block of `docs/numeric-types.md` that is marked `ts`.

### Step 15. Board session

[Section 7](#7-board-gates). It can share the wave-3 session, but N1 gets its own image pair, so that NG6 and NG7 regressions are not attributed to it.
It includes the float-to-integer inputs NaN, both infinities, 2^31, -2^31 - 256, 2^32, -1.5 and -0.5 for `i32`, `u32` and `u8`, also through
`Math.floor` and `Math.ceil`, against the reference model.

### Step 16. Removal of dead paths

After the board result: the AOT machinery that guesses whether a Number is an integer. It is needed only for `f64` code and JavaScript libraries after the
flip. The NG1 planner (`aot/src/intloop.rs`, 6,418 lines on its branch) proves integer loops over Number and keeps a second floating version of each
loop. For `int` loops one version suffices, which is also guideline 7's "duplicate integer and floating-point loop implementations". Remove or shrink
only what no measured JavaScript-library case uses, and only after 11c has taken over the trip-count proof.

## 4. File ownership, and what can start now

**Can start now, in a worktree from `dev`.** The wave-2 brief names none of these files as owned (checked by a search of `out/wave2/brief.md` section 6, and of the
NG1 branch's changed files):

| Step | Files |
|---|---|
| 0, 1 | new files only |
| 2 | `compiler/{index,library,generators,local-arrows,number-map,typed-heap,typeflow,json-schema,primitives}.mjs` |
| 3 | `sdk/primitives.d.ts` |
| 4, 5 | `compiler/{sound,sound-types,numeric-inference,static-values,source-check}.mjs`, `tools/typecheck.mjs`, new files |
| 6, 7 | new files; one entry each in `tsconfig.json` and `package.json` |

`compiler/index.mjs` is free in the map but central. Step 2 should merge early and stay small.

**Must wait for wave 2.**

| Files | Owner until then |
|---|---|
| `compiler/types.mjs`, `runtime/src/typed/verify.rs`, `verify_tests.rs` | ng1f F1, F3a |
| `compiler/registers.mjs`, `compiler/polls.mjs` | ng1f |
| `compiler/iterators.mjs`; `compiler/control-flow.mjs` | NG4.6; NG5-E |
| `aot/src/**`, `runtime/src/aot.rs`, `execution.rs` | NG3, NG5, ng1f |
| `runtime/src/{lib,text,frozen,primitives,threading}.rs`, `runtime/src/async_*.rs` | NG5, NG4 |
| `platforms/esp32s3/**` | NG3, NG4 |
| `examples/benchmark/**`, `tests/register-allocation.test.mjs`, `tests/quota-parity.test.mjs` | B0, NG2; shared |
| `tools/{silicts,aot,firmware,firmware-features,verify-firmware,typed-fuzz}.mjs` | tooling, NG1 to NG5 |
| `AGENTS.md`, `docs/spec/*`, `docs/numeric-types.md` | integration owner |

**In wave 3**, N1 owns the files of steps 8 to 13 until it merges. NG6 and NG7 can write designs and new fixtures, but no code in those files.
NG5-F (view headers), which the wave-2 brief moves to the start of wave 3, changes `runtime/src/buffers.rs` and the AOT. It follows step 11a, so that its
header loads return native kinds from the start. NG7 keeps its contents, with two changes: dense lists start from N1's (11b), and direct
typed-array loads are named as an item, because the gate of guideline 7 depends on them.

**Conflicts to plan for.** ng1f F1 gives lengths and similar results the representation Number; step 8 changes them to `I32`, and its tests change with it. NG3.4a's `i64` clock entry
is what S15 needs. NG5 gives all native kinds one tag plus a kind byte; the toolchain study recommends one tag per kind (tags 6 to 15), which makes a kind test one compare. It is
cheapest to decide that **before** NG5-C freezes the layouts.

## 5. Test plan

### 5.1 Cross product

Generated by `tests/reference/numeric-cases.mjs`; compared between reference model, C++ reference, interpreter, AOT at O0 and AOT at O2.

- **Kinds:** the 10 kinds in both operand positions, plus `usize` and `isize` for both target widths.
- **Operations:** `+ - * / %`, `& | ^`, `<< >> >>>`, six comparisons, unary `- ~`, `++ --`, every compound assignment, `Math.abs/min/max/sign/floor/ceil/round/trunc/sqrt`, implicit conversion, `T`,
  `T.wrap`, `T.trunc`, `T.saturate`, `T.tryFrom`, formatting and parsing.
- **Edge values.** Integers: `MIN`, `MIN+1`, -1, 0, 1, 2, the neighbours of every smaller kind's ends, `MAX-1`, `MAX`, and for 64 bits `2^53 ± 1`. Floats: NaN, infinities, `±0`, `±0.5`, `±1.5`, `2^24 ± 1`, the neighbours of
  every integer kind's ends, `2^53`, the smallest subnormal and normal, the largest value, and values halfway between two `f32`.
- **Two forms of each case:** inputs from a `PackedArray`, so that nothing can be folded, and literals, so that folding must give the same bits.
- **Size (est.):** 100 kind pairs x 17 binary operations x about 150 value pairs is about 255,000 results, plus about 30,000 for conversions and unary operations. Results are written as bits; each group
  compares a checksum first and prints differing lines only on failure. NaN results compare equal.
- **Traps:** zero divisors and failing explicit conversions are run one by one, with the expected source position.

A smaller fixed subset (about 200 cases) runs in the focused suite. The full product runs for steps 9 to 11 and at the flip.

### 5.2 Generated programs

`tools/typed-fuzz.mjs` (after NG1 releases it) generates programs with mixed kinds, inference, loops, calls, closures, fields and containers. Each program runs in the interpreter, in AOT, and in the reference model. Every seed that fails
becomes a fixture.

### 5.3 Warning goldens

One fixture per code with: a case that warns, the same case made safe by each suppression rule, and the same case silenced by each explicit form. The file records code, position and full text. The
plugin test uses the same files. Also: the four examples of guideline 4 and the examples of S12.6, literally.

Cases that must stay **silent**: `mask |= 1 << bit` in a loop to 8; `Math.floor(chunk.length / 2)`; `Math.trunc(a / b)`; a clamp that contains 0; `const READY: u32 = 1 << 31`; `flags & ~0x0F` with a `u64`;
`moveTo(x - 12.5, y)` with an `int` `x`; `blink ? 0.12 : 1` into an `f32`; an `int` state in `Slider` and `Progress`.
Cases that must **warn**: `level -= 10` and `byte++` on a `u8`; `flags64 |= 1 << 31`; `const m: u64 = ~b`; `Math.floor(rate * 0.42)` (98115); a clamp to 10..20 of a float.

### 5.4 Mutation tests

They check that suppression and check removal depend on a real proof.

1. For each safe fixture, change one part: a bound by one (`<= 255` to `<= 256`), `&&` to `||`, `>=` to `>`, remove a guard, add a write between guard and use, add a call or `await` for a property, capture the variable in a closure, change a kind.
   The warning must appear, and in AOT the check must return.
   Required mutations, each of which the first draft of the rules missed: replace the middle object of a path (`p.inner = other`); make the interface member a getter; grow the
   list with `list[list.length] = v`; `x + 1 <= 255` and `Math.abs(x) <= 100` for an `int`; `return`, `throw` and `break` inside a `try` with a use in `finally`; a shift count beyond the width; an iterator step or
   an implicit `toString` between guard and use. The fixtures are in `out/numeric/critic-correctness/` and `out/numeric/final/probe/`.
2. For each transfer rule, a small-width exhaustive test: all intervals of 6-bit values. The rules of S12.4 and S12.5 already passed 114 million such checks (`out/numeric/final/facts.mjs`) after 32 million in the
   first draft (`out/numeric/spec/check.mjs`). Not covered yet: joins, loops with thresholds, invalidation. A random-program test compares the facts at each point with the values of a run.
3. Replace one rule in the table by an unsound one (for example `a + b` without the overflow test). At least one test must fail for every rule.

### 5.5 Other checks

- **Guideline 8:** for each fixture: command line, plugin and `checkProject` give the same list.
- **JavaScript dialect:** the library tests, unchanged expected values.
- **Determinism:** text output of 100,000 random `f32` and `f64` values equals Node's for `f64` and the model for `f32`; `Math` functions have equal bits on Windows, Linux and the board.
- **Compile-time cost:** the time for each example before and after.

## 6. Node as a reference

34 of the 250 test files use Node as the reference for expected output (apps study). After the flip the same TypeScript no longer means the same in Node.

**Tier A, erase and guard.** For tests that are not about numbers (iterators, classes, generators, async order). The compiler emits a kind map (`--emit-kind-map`, test-only). A helper, `tests/numeric-oracle.mjs`, removes the types and
wraps the operations whose result could differ: integer `/`, results outside the safe range, and conversions. In the first mode it stops with "this case depends on machine arithmetic"; the author then moves the case to tier B or makes the expected value literal.
About 250 lines (est.).

**Tier B, kind emulation.** The model of step 0 evaluates every operation in its kind, for fuzzing and for tests about numbers. About 400 lines (est.).

Do not use the compiler's rules module inside either tier. The kind map is the only shared input, and the goldens of step 4 check that map.

## 7. Board gates

ES3C28P on COM46, under the gate rules of `docs/plans/native-gap-analysis.md` section 5.1: control is the wave-2 candidate; 27 rounds, medians of rounds 2 to 26; ratios to C, C++ with `int` and C++ with `double` in separate columns.
The main reference for N1 is **optimized C++ with the same types** (`-O2 -fwrapv -ffp-contract=off`, the same fixed widths), built with GCC 14.2, which ESP-IDF uses, and with Espressif Clang with and without
hardware loops. The **fastest** of them counts.

New cases in `examples/benchmark`, each with a C++ port and a variant with changing inputs:

| Case | Measures | Gate against C++ with the same types |
|---|---|---|
| `num-u32-lcg` | `x = x * 1664525 + 1013904223` in `u32` | at most 1.2x |
| `num-i32-mix` | add, subtract, shift, xor in `int` | at most 1.2x |
| `num-i32-div` | division by a changing divisor, with zero test | at most 1.3x |
| `num-i64-delta` | clock differences in `i64` | at most 1.3x |
| `num-f32-axpy` | `y = a * x + y` in `f32` | at most 1.2x |
| `num-f32-const` | `x * 0.1 + 0.5` with `f32` `x` | at most 1.2x |
| `num-cmp-mixed` | `i32 < u32`, unproven | at most 1.5x of the exact C++ form (`std::cmp_less`) |
| `num-narrow-u8` | `u8` state with wrap | at most 1.2x |
| `num-cast-proven` / `num-cast-checked` | `u8(x)` with and without a proof | equal to no cast / report |
| `num-f32-to-int` | implicit conversion, unproven | at most 1.2x of `trunc.s` with a NaN test |
| `num-f32-coord` | `x - 12.5` with an `int` `x` into an `f32` | at most 1.2x; no binary64 call |
| `num-buffer-sum` | guideline 7, `Uint8Array` of 1,024 bytes into `u32` | [7.1](#71-the-loop-of-guideline-7) |

The factors 1.2 and 1.3 are proposals (est.): they leave room for one checkpoint per 256 charged instructions. A missed gate is reported with its cause.

### 7.1 The loop of guideline 7

The gates after N1 are estimates from instruction counts and the NG3 cost model; the measurements of step 15 replace them.

| After | Removed | Gate for `num-buffer-sum` |
|---|---|---|
| N1 (11a, 11b) | 4 of 7 calls per byte: two soft-float calls, unboxing, conversion | **report only**, and not slower than the control |
| NG5-F and NG7's direct loads | the calls for length and element | first hard gate: at least 5x faster than the control (est.) |
| 11c, blocks | the checkpoint per iteration | 4x of the best C++ (est.), because one checkpoint call per 19 to 25 bytes remains |
| 11c, inline checkpoint | that call | 1.2x of C++ built with the same Clang; 2.5x of the best C++ (est.): 5 instructions and a taken branch against a 3-instruction hardware loop |
| 11c, hardware loops | counter and branch | 1.2x of the best C++ (est.) |

N1 has no speed-up gate, because the remaining element helper may dominate: the status record gives 1,400 to 1,980 cycles per element for
`uvm_aot_buffer_get_scalar` in other cases and says that it was not profiled (`docs/plans/status/left-behind-2026-12-14.md`, gates missed). The N1 board
session profiles this helper. If hardware loops are not usable, the gate stays at the value without them, and the report says why guideline 7 is not fully reached.

**Also required:** no benchmark suite worse overall, and no frequent operation worse (array reads and writes, `for...of`, push and pop, field access, calls, state updates). Display, Widgets, timers, Smart Hub, muted Music and offline Wi-Fi Server behave as before.
Voice Assistant and Echo Bot are never run on a board. Extra correctness checks on the board: subnormal `f32` results, no fused multiply-add, `Math` results with the same bits as the simulator, a wrap past 2^31 microseconds in `i64`.

## 8. RAM and flash

All values are estimates until step 15 measures them.

| Item | Effect |
|---|---|
| Registers and dynamic values | none: `Value` is 16 bytes for Number and for native kinds (`runtime/src/primitives.rs:19`) |
| Native frames and spills | smaller: an `int` is 4 bytes instead of 8, one CPU register instead of two |
| `int[]` | the dense list of 11b keeps today's 8 bytes per element of `number[]`. Without 11b it would be 16 bytes plus the general array header. NG7 stores 4 bytes |
| Ordinary objects | none in N1; NG6 stores 4 bytes instead of 16 |
| `f32[]`, `f32` fields | same |
| Closures and async frames | none in N1 |
| Application code | smaller: each double operation is a call with two-register operands; each `int` operation is one instruction. Adapters add one small function per function and signature that is passed with other numeric types |
| Duplicate integer and floating loops | smaller after step 16 |
| Soft-double library | about 3 KB in libgcc (add, multiply, divide, compare and conversions, measured from `libgcc.a`). It stays linked while runtime code uses `f64`, so no saving is promised |
| Portable math functions | larger: about 5 to 20 KB if an application uses them; unused functions are not linked |
| New runtime operations | about 1 to 3 KB, only where typed code cannot compile them natively |
| Package | about the same; integer constants get a kind |

Priority stays speed, then RAM, then flash. A flash increase needs a measured speed gain or a correctness reason; the portable math functions have the second.

## 9. Effort and schedule

In the unit of `docs/plans/native-gap-analysis.md` (weeks of work), from the toolchain and apps studies, plus the range analysis, which they did not include. All (est.).

| Steps | Work | Weeks |
|---|---|---:|
| 0, 1 | reference kit, rules module | 1 |
| 2, 3 | helper, declarations | 1 |
| 4 | checker, inference, folding, adapters | 2.5 |
| 5 | range analysis, warnings, configuration, SDK ranges | 2 to 2.5 |
| 6 | plugin, package, extension, server test | 1.5 |
| 7 | purpose pass, codemod and review of its report | 2.5 to 3 |
| 8, 9 | format, verifier, interpreter, text, math | 2 |
| 10 | lowering | 2.5 |
| 11a | AOT operations and range proofs | 1.5 to 2 |
| 11b | fast paths and dense lists | 2 to 2.5 |
| 11c | loop blocks, inline checkpoint, hardware loops | 1 to 1.5 |
| 12 | Node oracle | 0.5 |
| 13 | flip: SDK, examples, tests | 1.5 to 2 |
| 14, 15, 16 | documentation, board session, removal | 1.5 |
| | **Total** | **23 to 26** |

The first draft said 17.5 to 19. The difference is work that it missed: the fast paths and lists (11b), loop blocks (11c), the purpose pass, and the packaging of the plugin.

In parallel: steps 0 to 7 (10.5 to 11.5 weeks of work) can run beside wave 2 in three lanes: checker (1, 4, 5); helper, declarations and plugin (2, 3, 6); reference kit and codemod (0, 7). N1b then has the critical path 8, 9, 10, 11a, 11b, 13 with 9.5 to 11
weeks of work, of which the interpreter and the AOT lanes overlap after step 8. 11b can be split by path, and 11c does not block the flip.

If the schedule must shrink, defer in this order: step 16, the portable math functions (keep the known last-digit difference), 98112 and 98122, hover rewriting in the plugin, hardware loops in 11c. Do not defer steps 0, 11a.4 and 11b.

## 10. Risks

| # | Risk | Likelihood, effect | Countermeasure |
|---|---|---|---|
| R1 | Number-only fast paths miss for `int`, so arrays and loops get slower after the flip | high, high | step 11b with one IR test per path; benchmark suites before and after the flip on the host; the flip does not merge with a slower suite or a larger `int[]` |
| R2 | Silent change of a result in SDK or examples (integer division, 32-bit overflow) | high, high | 98111 to 98114 as errors during the migration; codemod report; log comparison; the 42 divisions listed by the apps study |
| R3 | An unsound range rule hides a warning or removes a check | medium, high | the analysis never feeds code generation; small-width exhaustive tests; mutation tests |
| R4 | Too many warnings, and users ignore them | medium, medium | measure in step 5; better facts and SDK types before anything else; each category can be switched off by a project |
| R5 | Checker and `tsc` disagree: `tsc` sees `number` | medium, medium | own types are the authority; goldens for hovers; a `tsc` update needs the plugin tests |
| R6 | Wave 2 moves files under N1b | certain, medium | N1b starts from the integration commit; N1a has no shared files |
| R7 | NG5 freezes a value layout with one tag for all native kinds | medium, medium | decide one tag per kind before NG5-C ([section 12](#12-decisions-and-measurements-still-due)) |
| R8 | The JavaScript dialect and TypeScript meet in one call graph | medium, medium | conversions only at calls; library tests; no shared inference across dialects |
| R9 | Portable math functions are slower than newlib's | medium, low | measure `sinf` and `sin` on the board first; `f32` variants |
| R10 | Compile time grows | low, low | budget per function (4,096 blocks), measured in step 5 |
| R11 | A missed `madd.s` gives other digits on the board | low, medium | firmware check in `verify-firmware`, a fused-result test on the board |
| R12 | The flip is large and blocks others | medium, medium | one prepared merge on a quiet day; generated parts are reproducible from the codemod |
| R13 | The plugin silently does not load, and the editor then accepts `u8[]` as `i32[]` | medium, high | the server test of step 6; a status item of the extension that shows the plugin version; the command line and the build always check |
| R14 | Types are assigned by data flow instead of purpose, so drawing code runs in software `f64` | medium, high | purpose pass with written reasons (step 7); 98115 as an error during the migration; a search for `__adddf3` and `__muldf3` callers in the firmware of each example |
| R15 | Hardware loops fail in some context | unknown, high | off until the tests of 11c pass; the gates do not depend on them until then |

## 11. Text changes for AGENTS.md

By paragraph. The integration owner applies them with step 13.

| Place | Change |
|---|---|
| UVM24 paragraph (line 39) | Replace by: "Global native numeric types follow [numeric types](docs/numeric-types.md). TypeScript sources have no `number`. Conversions follow C++ with defined results: integers wrap, floats saturate, comparisons are exact. Implicit conversions never fail and may warn; explicit `T(x)` is checked. The compiler applies the usual conversions and emits them explicitly; typed IR operations have operands of one kind. `f64` uses the Number representation. Plain JavaScript files keep binary64 semantics. Preserve exact kind and bits through registers, containers, closures, async and thread transfers." |
| S1a paragraph (line 9) | Replace "Native numeric kinds remain distinct from number" by "Numeric containers and function types must match exactly; numeric values convert". Add: "Warnings 98101 to 98123 are on by default, never fail a build by default and never influence generated code. Do not switch a category off to reduce noise; improve the facts." |
| UVM25 paragraph (line 41) | Replace "checked stores" by "modular integer stores and saturating float stores". |
| S1c and "CURRENT_PACKAGE_VERSION" paragraphs | UVM38 becomes UVM39; ABI v9/v10 becomes the ABI that step 11 publishes. |
| AOT paragraph (line 37) | The rules on Number requirements apply to `f64` values and JavaScript files. Add: "Range facts for check removal come only from verified IR. `compiler/numeric-facts.mjs` only suppresses warnings. Keep both in step with `tests/fixtures/numeric-ranges.json`." |
| Canvas and Chart rows (line 25) | "eight numbers" becomes "eight `f32` values". |
| Slider and Progress rules | Slider: "finite 0..100 number" becomes "`int` in 0..100". Progress: "finite `f32` in 0..100". |
| S1a strict source policy (line 99) | Add `number` to the types that application and SDK code cannot use. |
| New | "Update `compiler/numeric-rules.mjs`, `runtime/src/primitives.rs`, `aot/src/primitive.rs` and `tests/reference/numeric-model.mjs` together. The reference model must not import compiler code." |

## 12. Decisions and measurements still due

No question for the user is open. The questions of the first draft are answered as follows; the reasons are in `decisions.md`.

| # | Question | Answer | Who, when |
|---|---|---|---|
| O1 | Must arithmetic that is written back to the same `u8` (`level += 10`) warn by default? | **Yes** (98119), by guidelines 3 and 4. A project can switch the category off. | decided |
| O2 | One value tag per native kind in NG5's layout? | Yes. A kind test is then one compare. | lead, before NG5-C merges |
| O3 | N1 takes UVM39, and NG6 takes UVM40? | Yes, because N1 merges first. `docs/plans/NEXT.md:257` and `native-gap-analysis.md:1100-1116` name UVM39 for NG6 and must change. | lead, before step 8 |
| O4 | Default of the warnings for integers converted to `f32` | On, as 98108 for 64-bit and 98123 for 32-bit sources. Noise is reduced by better facts and SDK types. | decided; counted in step 5 |
| O5 | Default of 98113 for text and JSX (`${raw / 16}`) | On, because a TypeScript reader expects the fraction. | decided |
| O6 | Which portable math library | The Rust `libm` crate, if the board measurement is acceptable; otherwise newlib's sources compiled into every executor. The rule "same bits everywhere" does not change. | step 9, by measurement |
| O7 | `charCodeAt` and calendar getters are fatal where they returned NaN | Yes. It is the rule that `a[i]` has already; `text.at(i)` returns `undefined` outside, and `date.getTime()` tests a date. | decided |
| O8 | Hardware loops in application code | Only after the tests of 11c. | step 11c, by measurement |
