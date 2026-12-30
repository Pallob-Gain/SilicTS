<!-- SilicTS planning document. Project license not selected. -->

# Native-performance checkpoint

## Working agreement

Continue through the final roadmap stage and its verification unless the user asks to pause or a genuine blocker requires their input. Progress reports, passing checkpoints and local commits are intermediate steps. Keep updates brief and reserve the full `npm test` and `cargo test --workspace` runs for the final stage (NG10), as the user ordered. That departs from the AGENTS.md sentence requiring both for changes crossing the compiler/runtime boundary; NG1's AGENTS.md update amends it ([principles](roadmap.md#principles-for-the-ng-stages)). Prefer compile-time proofs and prioritize MCU performance, then RAM, then flash.

Since 2026-12-14 the remaining work follows stages NG1 to NG10 of the [native-gap analysis](native-gap-analysis.md#5-the-final-plan), adopted in the [roadmap](roadmap.md#execution-order-from-2026-12-14-ng1-to-ng10) together with the external review of the same day. The roadmap's [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) shows which stage carries each open S2a to S5 item. Judge every stage by the [gate rules](roadmap.md#gate-rules): the overall improvement of each suite decides, small absolute changes within noise are acceptable, and no significant regression in a frequently executed operation may hide behind a suite-wide gain.

## Start here on codex_dev

The local branch starts at `dev_claude` commit `663eaafea`. The four topic branches
are integrated. Read [the integration results](changes.md#integration-on-codex_dev)
and [the remaining checks](handover.md#integration-checks) before continuing.
The user requested a normal push of `codex_dev` after each verified milestone.
Leave `dev_claude` unchanged. Under the current timing rule, the outstanding
case among the 60 stage targets is NG7 `main:array-map-inclusive`. The
[paired board test](changes.md#numeric-map-construction-and-firmware-reporting-on-codex_dev)
reduced the time from 1.098 to 0.582 µs per element. Keep the case open.
The user has deferred further array benchmarks. Do not repeat previously
accepted optimizations. The [async guide](../async-guide.md) records the
new build-time estimates, reservation failure behavior and remaining bounds.
The [native library guide](../native-libraries-guide.md#synchronous-callbacks)
covers direct borrowed ABI2 callbacks. Keep the mixed-library exclusion
test when changing the generator. Retained, interrupt-driven and asynchronous
native callbacks are outside this interface.

For [driver selection](changes.md#driver-and-operation-selection-on-codex_dev)
keep library declarations separate from application requirements. Verify
what is linked, including LVGL class data. Rebuild ES8311 packages from source
because the driver's fingerprint changed. The [firmware feature guide](../firmware-features.md)
records shared code and conservative fallbacks.

## Previous milestone on dev_claude

**New here? Read [handover.md](handover.md) first.** It lists what is open and how to finish it.

`dev_claude` continues from `a4177d444`, the last commit on `dev_pending`. On
2026-12-28 the user approved a push of `dev_claude` after each finished and tested
milestone, never forced. Every other branch still needs a yes. The branch completes the
remaining NG and N1 work.
[changes.md](changes.md#completion-of-the-ng-stages-on-dev_claude-from-2026-12-22-utc)
records what landed. `node tools/board-kit.mjs analyze` prints all 60 cycle limits
for a sealed session. The baseline meets 32 of them, the tree of 2026-12-23 meets 44
([final session](changes.md#final-es3c28p-session-2026-12-23)), that of 2026-12-27
meets 43 ([reason](changes.md#async-functions-at-the-speed-of-ordinary-functions-2026-12-23))
and that of 2026-12-29 meets 44
([session](changes.md#checks-and-board-session-of-the-four-branches-2026-12-29)). The
[status per stage](roadmap.md#measured-status-on-dev_claude-2026-12-23) is in the
roadmap.

Work runs in one branch per topic. Each gets an independent adversarial review and
a fix pass before it merges into `dev_claude`.

| Branch | Stages | State |
|---|---|---|
| `claude/ng-loops`, `ng-json`, `ng-async`, `ng-props`, `ng-records` | NG1, NG4 to NG9, N1 | Merged |
| `claude/ng-collections` | NG7, NG2 | Merged |
| `claude/json-reference` | NG10 | Merged: C and C++ ports, extra controls |
| `claude/optional-chain` | N1 | Merged: `?.` uses the ordinary lowering of each step |
| `claude/ng-oldrt`, `claude/cleanup` | clean-up | Merged: old formats out of the runtime, tools and compiler |
| `claude/ng-state` | NG10 | Merged: scalar UI states are read and written inline |
| `claude/ng-collector` | NG10 | Merged: one points-to proof replaces the whole-program collector proofs |
| `claude/ng-leftovers` | NG10 | Merged: audit reasons, key sort, station-only Wi-Fi, flash lists and hardware loops as options |
| `claude/ng-hwloops` | NG1 | Merged: contiguous hardware loops, off by default |
| `claude/ng-text` | NG5 | Merged: characters and text loops without runtime calls, integer sine |
| `claude/ng-features` | NG10 | Merged: firmware feature selections that did not compile |
| `claude/ng-lists`, `claude/ng-fields` | NG2, NG6, NG7 | Merged: lists as parameters, class fields, small methods and shared variables. |
| `claude/ng-language` | N1 | Merged: JavaScript numbers, Map entries, mixed unions, numeric SSR children. Later findings are fixed on `claude/ng-rules` |
| `claude/ng-patterns` | N1 | Merged: exact kinds of literals and destructured built-in values |
| `claude/ng-rows` | NG2, NG7, NG10 | Merged: lists of records and optional values, `push`, `splice` without a count, scalar copies in functions that suspend |
| `claude/ng-strings` | NG5, NG7 | Merged: short string searches and the in-place check of untyped numbers |
| `claude/ng-results` | NG7, NG10 | Merged: the field fixes, exact results of runtime calls in native code, a smaller step from record to record, native `case` labels |
| `claude/late-fixes`, `claude/ng-checked` | NG3, NG10 | Merged: checked divisions in place, tests of a value after a call (`compiler/narrowing.mjs`), releases of expanded methods |
| `claude/ng-constructors` | NG4, NG6 | Merged: direct fields for constructed objects across the program |
| `claude/ng-rules` | N1 | Merged: one stored number type for joined containers, scripts, setters and generic results |
| `claude/async-bodies`, `claude/try-parity` | after NG10 | Merged: async functions run like ordinary functions between two awaits, also inside `try` blocks ([log](changes.md#async-functions-at-the-speed-of-ordinary-functions-2026-12-23)) |
| `claude/direct-calls`, `claude/calls-*` | after NG10 | Merged: calls of functions, methods and callbacks without a managed frame, new records without memory ([log](changes.md#calls-of-ordinary-functions-2026-12-28)) |
| `claude/growth-candidate`, `claude/growth-control` | NG2 | Measurement only: table growth on and off. Never merge them |

**Ordinary code was slow.** The pinned suites keep every list and object inside one
function. There the compiler proves the most. In the board simulator the same loops
cost 50 to 500 times more when a list is a parameter, state is a class field or a
variable is shared by a module: 4,535 cycles per element for `for (const x of list)`
against 8 in the suite. The last branches above close most of this gap: the geometric
mean of 33 such loops falls to 0.092 of the earlier value
([table](changes.md#ordinary-code-in-the-board-simulator-2026-12-22)).
`examples/benchmark/functions.ts` with its C++ port measures it on the board.

The old-format inventory is the local file `out/claude/analysis/old-formats.json`. Board
policy versions 1 to 3, JSON schema versions, native binding versions and the external
C-library ABIs stay, because current builds use them.

**Handover.** On 2026-12-29 the user passed the remaining work to another contributor.
[handover.md](handover.md) names the remaining checks, the cases above the limit, the
missing parts of NG1 to NG10 and the order of the work.

`claude/more-consts`, `more-reads`, `more-plans` and `more-visible` are merged: items 1 to 5, 7
and 9 of [compiler-first.md](design/compiler-first.md).

What is left:

1. The untyped mode of the Rust crates (`machine_numbers`) serves only unit tests and
   the raw IR API. Release code treats it as always true.
2. D7 is evaluated and stays off. Almost no copies are left for it to remove.
3. Work that the compiler can take from the device. [design/compiler-first.md](design/compiler-first.md)
   ranks 23 checked ideas. Its item 3 has landed, also for constructors with
   [statements](changes.md#statements-in-constructors-2026-12-29). Still open there: a class
   in a function, a spread argument, and the cost of a `new`. An object with a class takes
   about 4 us to allocate on the desktop, much more than a plain record.
4. The limit of 1,024 ordinary containers (objects, lists, Maps, Sets, iterators).
   Promises, reactions, callbacks, captured variables, tasks, timers, generators, buffers
   and views have none of this kind any more: only the memory and a last bound of 65,535
   for each kind limit them ([rules](changes.md#lists-of-any-length-in-the-async-runtime-2026-12-29)).
   The containers need the same steps. Many paths still pass all live ones for each new one
   (`room` in `runtime/src/values.rs`), and a request for a collection or for the release of
   settled Promises starts at a fixed 1,008 (`CONTAINER_PRESSURE`). Pending
   thread sends now count toward the shared quota and waits and joins use
   the owner Promise limit. Each poll still checks pending waits.
5. The [missed cycle limits](changes.md#final-es3c28p-session-2026-12-23). Most are first
   uses that read cold code from flash. The user accepts them when the case is faster
   than before.
6. `list.concat(other)` gives both lists the general form in the whole program. The
   container flow can treat it like a spread (`visitMethod` in
   `compiler/container-flow.mjs`).
7. The known gaps below.

## Known gaps

None of these blocks a stage. Each is a task of its own.

- **Library.** Strings lack `<` and `>=`, `lastIndexOf`, `padStart` and `padEnd`.
  Numbers lack `toFixed` and `Number.isInteger`. `Array.sort` and `RangeError`
  do not exist.
- **Source forms that are still errors.** `map(Number)`, `map(String)` and
  `filter(Boolean)`; the `size` of a value that can be a Map or a Set; a direct
  call of a returned function, `f(3)(9)`; `value && other` and `value?.member`
  after a call that can change `value`; text of an object with its own
  `toString`, which needs a direct call of the method. An accumulator that takes
  an `f64` from a nested list needs a written type.
- **Class forms that are errors.** `let n = 0; n += rows.reduce((a, r) => a + r.k, 0)`
  needs a written type for `n`. A generic class cannot extend another generic class with
  its own `T` where the base is expected. A subclass cannot use a private name of its base
  again with another type. An interface of the program with a method `next` counts as an
  iterator.
- **Slower paths.** A class with a constructor that does more than set fields uses the
  ordinary property access. So does a class whose `#private` members keep their
  [brands](../classes-guide.md#classes), for example because `Promise.all`
  delivers its objects. Each `new` with direct fields repeats the construction
  inline, about 1 KB of package per site for a large class. An optional getter read with a default inside a `try` block can take
  the slower path. A function value with a written `this` parameter keeps the slow read of
  its field. A push, or a call of a function that the compiler does not know, closes the
  windows of the lists in a loop. A record with a text, list or object in it always gets
  new memory, and so does one that replaces an element of a list.
- **Limit.** A program can hold at most 1,024 ordinary containers at a time.
- **Async.** Containers that pass through `Promise.all`, `.then` or a list of
  Promises use the general form in the whole program. An uncaught error of an async
  function is reported without its source position. A called async function that
  contains an `await` always gets a frame of its own, even on a path that never
  reaches the `await`. An `await` that really waits visits each register of its
  function, about 14 instructions for an empty one.
- **Unsaved values in a loop with an `await`.** A value that the loop only keeps, such
  as a start time, is saved when an `await` really waits. The flag for this occupies a
  register in the loop, and LLVM can then keep two other values on the stack. This is
  the reason for the six cycles that `async-steady-us` lost. The save can happen once
  before the loop, or always on the path that waits, so the loop needs no flag.
- **Position of code.** A change moves the functions behind it. The same instructions
  then differ by up to 3 cycles in a small loop, as in the `map-has` and
  `class-local-read` cases of the session of 2026-12-27. Aligned functions and loop heads
  would make such cases repeatable, at a cost in flash that nobody has measured.
- **Number types.** `[x, 300]` with `x: u8 | bigint` or `x: u8 | string` stores the
  300 as `u8`. The compiler warns (98102). These forms still need a written type, and
  each gives an error: `() => 0.1` in a `then` for a written `Promise<f64>`,
  `new Set([5])` for a `ReadonlySet<f32>` (write `new Set<f32>([5])`), a function
  made in the callback of a `map` that returns a calculation (write `(): i32 =>`), and
  a generic function that builds records with an enum field (write `make<R>(...)`). In a
  JavaScript module, a generator needs a JSDoc type.
- **Missing keys.** `record[key] ?? 7` stops the program if the record type does not
  allow a missing key. Declare the values as `i32 | undefined`, test with `in`, or use a
  Map. A hint of the compiler for this form would help.
- **Compile time.** The user decided on 2026-12-29 that a slower compiler is acceptable
  whenever the device has less to do. Never reject an optimization for its compile time.
  Some limits only save compile time and can grow when a program gains from it: the
  attempts for a crowded function (`TRIALS` and `LIMIT` in `compiler/crowded-records.mjs`),
  the searches in `compiler/register-records.mjs` and `FORWARD_LIMIT` in
  `compiler/scalar-copies.mjs`. The limits in `compiler/method-inlining.mjs` protect flash
  and registers instead. Today the expansion of calls makes the compilation of the
  benchmark programs about 5 percent longer, and that of generated programs with many
  classes 1.2 to 1.9 times as long. A function near the limit of 256 registers compiles
  several times.
- **Long chains.** A long chain of records or functions needs more rounds of the inference
  than other programs of the same size. The number of rounds has a limit (`ROUNDS`), which
  some chains reach after about 64 links. Give one record in the middle a written type.
- **Copied functions.** A record that gets its function out of a list, Map, tuple or generic
  class is not compared with the function. Neither is a later store such as
  `b.show = menu.show` or a class field `show = menu.show`. If the types differ, the
  program stops with "typed violation". So does a helper that stores a `null` that the
  function does not know.
- **Fixed numbers.** These forms are errors. `Promise<1 | 3>` beside a Promise of another
  number type, `Promise.resolve(5)` for a `Promise<0.5 | 5>` (write an async function), a
  calculation such as `r.m = (r.m + 1) as Mode` for a field of an enumeration, a value of a
  table with several number types through a generic function, a spread `{ ...options }` for a type with another storage for one of its
  fields, and `new Set([v])` for a later value that the type of `v` does not allow. `new Map([['k', v]])` with `v: 1 | 3` holds plain `i32` values, so write
  the type of the Map. A record that holds only `1 | 5` cannot go to `{ v: i32 }`, which
  could store a 7. Declare the field as `i32`.
- **Fixed numbers of a JavaScript module.** The version of 2026-12-23 accepted these
  forms, and they are errors now. `table[o.v]`, when a new TypeScript record, list or
  function holds the `1 | 5` of a script. Write `const v: 1 | 5 = o.v` first, or give
  the record a type. The same holds for `show({ m: o.m })`, `show({ ...o })` and
  `const { m } = o; show({ m })` with a parameter `{ m: 1 | 5 }`. A handler such as
  `half` in `failing.catch(() => half(2))`, when
  `failing` is a `Promise<i32>` of a TypeScript module. A new TypeScript list or Map of a
  script record and a literal, such as `[noted, { a: 1 }]`, was an error before as well.
  So were a `Promise<i32>` for a `Promise<number>` of a script, a getter, field or async
  method with `1 | 5` that overrides one of a script class, and a sum over the values of a
  constant table that mixes fractions and whole numbers.
- **Two stored types behind a default.** `const { v = load().n, w = 1 } = on ? { v: 0.25 } : { w: 2 }`
  stops the program if `load` returns a record with an `i32` or one with an `f32`. So does
  `const [{ v = 0 } = { v: 7 }] = rows` if the records of `rows` have another field that the
  default lacks. A chain of 63 functions that each read the one before through such a default
  is an error, and 20 of them compile four times slower than without the defaults.
- **Everyday forms that are still errors.** Every version so far refuses them, and each one
  is a small task. A new record with a whole number, such as `{ v: 3 }`, does not take
  the `f32` of a row with a named type in these places: beside it behind a second `return`, as
  another argument of the same generic call (`orElse(rows[0], { v: 3 })`), in the result of
  `promise.catch(...)`, beside an instance of a class, and in `push()` for a list of
  `Record<string, f32>`. `rows.reduce(sum, { v: 0 })` keeps a whole number and warns about
  each lost fraction (write `0.0`). A new row whose number comes from a variable of another type,
  `[row, { v: i, get: () => i }]`, is an error when it also holds a function. A method that
  reads `this` in a record for `push`, `push({ v: 3, get() { return this.v; } })`, needs a
  written result. A default such as `{ r = base }` in a parameter cannot name a constant of
  the module. `Promise.all([...more, get(0)])` cannot spread a list of Promises.
- **Missing elements of a list pattern.** For `const [a] = list` with a shorter list,
  `{ v: a ?? null }` stops the program, because TypeScript shows no null there. `a ?? 0` and a
  record with a written type are correct. `[a] = list` stops as well for an existing variable
  of the type `i32 | undefined`. `throw new Error(text)` with a missing `text` stops without
  the error.
- **Second names of a new record.** Such a name keeps the type of the literal. If the
  program stores another kind of value into a field of that name, the compiler refuses a
  second test of a number or text field after an `await` or a call inside of the first
  test. The tests of such a field know only the type that TypeScript shows there. Read the
  field into a constant, or give the record its wide type from the start. A list with a
  name, such as `const list = [{ v: 'a' }]`, cannot give its records to a wider place when
  the program loops over it again. `[...rows, { v: n() }]` with two sets of fixed numbers of
  different storage needs a written type for the new record.
- **JavaScript classes in TypeScript.** `class Table extends Source` in a script needs a
  `@returns` comment on a method that returns `rows.map(r => r.id)`. Without it,
  TypeScript code cannot use a `Table` as a `Source`, because it shows `number[]`.
- **Generic functions.** These forms are errors. A callback inside of a record or list
  argument, `run(1, { step: x => x + 1 })` (write `run<i32>(...)`); a callback that returns
  a member of an enumeration for a written `E` result; a second type parameter that is a
  function type; `fold` over an `f64` list with a constant start (write the type
  arguments); `const s: Stack<i32 | null> = new Stack([1, null])` (write
  `new Stack<i32 | null>(...)`); `new Cell(1, v => ({ v }))` with a second type parameter
  for the result (write both type arguments); a generic function as the value of a type
  without type parameters (write an arrow around it); `f.call(undefined, list, 5)` for a
  generic `f` with numbers (call `f` directly); a loop `for (const v of list)` over an
  `(A | null)[]` with the test `v !== null` (read `const v = list[i]` in a counting loop).
- **Stores through a union.** `const t = l[0]; l[0] = l[1]; l[1] = t` for an
  `l: i32[] | string[]` is an error, although each value fits. Write a generic function with
  `l: T[]`. A type such as `(typeof rows)[number]` for a list of literals is an error too.
- **Callbacks without a written result.** `() => 5` takes the type of its place, also for
  `() => f64 | null` and `() => i32[]`. A calculation or a variable of another number type
  does not convert there. Write the result, as in `(): f64 | null => count`. The same
  holds for `async () => 5` as a `() => Promise<f64 | null>` and for a record in
  `handlers.push(() => ({ n: 1 }))`.
- **Methods for function fields.** A literal with a method, `{ inc() { … } }`, does not fit
  a type with `inc: () => i32`, because that field can take another function. The version
  of 2026-12-23 accepted a variable with such a literal as an argument of `push`. Write
  `inc(): i32` in the type.
- **Missing field in a list of literals.** `[{ id: 1, v: 4 }, { id: 2 }]` gives the message
  "Inferred any" at a read of `v`. Write the type of the list with `v?: i32`.
- **Lists of literals.** For `rows = [{ id: 1, v: 2 }, { id: 2, v: null }]`, the store
  `rows[0]!.v = null` is an error if the program also hands on a tested record, although
  the program is valid. Examples are a loop over `rows.filter(r => r.v !== null)`, `find`
  with this test, and `const { v } = r`, `rows.indexOf(r)` or `JSON.stringify(r)` behind
  it. Write the type of the list.
- **Awaiting nothing.** A generic `async` function with an unused `await p` for a
  `p: Promise<T>` refuses a Promise as its `T`, although nothing reads the result.
- **Recursive interfaces.** Two generic interfaces that name each other with a growing
  type argument take the compiler a very long time. The version of 2026-12-23 has the
  same fault. Some types that grow in this way end with a stack overflow instead.
- **Hidden fields.** Three forms can stop the program, also in the published version of
  2026-12-23. The record `{ v: 'q', get: a.get }` takes a function expression from `a`
  that reads a `this.v` of another type. TypeScript never compares the `this` of a
  function. The compiler compares it for each new record that gets the function
  (`compiler/shared-functions.mjs`). These forms are open: a class field, `b.get = a.get`,
  `Object.assign`, computed keys, and a spread of a name whose type hides the function. The
  checked load then stops the program. A spread copies a field that the type of the record hides, as
  in `const s: { a: i32 } = r; const y: { a: i32; w?: string } = { ...s }` when `r` has
  a number in `w`. A JavaScript module can store another type into a record of a typed
  module.
- **Numbers beside functions.** In a list such as `[{ n: 0.5, run }, base]` the number of
  `base` keeps its type. If that is an `i32`, the program prints both numbers, but a
  calculation such as `r.n * 2` stops it, also in the version of 2026-12-23. An error of
  the compiler at such a read would be better. Two functions with different numbers as
  results, `[{ run: () => 1 }, { run: () => 0.5 }]`, are an error. Write the type of
  `base` or of the list. Class instances, tuples with a spread, two spreads in one
  record, the short form `{ n, run }` and computed names can mix the types in the same way.
- **Copied functions.** The compiler does not follow each list on its own. If a function
  with `this` is kept in a list, Map or Promise, an ordinary callback out of another list
  counts as that function. A new record that takes the callback then needs the fields of
  the function, and a correct program can be an error. A function of a generic box
  (`mk<T>(v: T)`) does not move to a box of another `T` either. Write the function in the
  new record in both cases.
- **Line ends of drivers.** The checksum of a driver reads the bytes of its files. Two
  checkouts with other line ends give one GUI program two different packages.
- **Default exports.** `export default []` of a JavaScript module cannot be used in a
  loop or a spread. `export default` of a `let` exports only the value if a type has
  the same name.
- **Not measured on the board.** The Wi-Fi build without SoftAP and the separate
  effect of hardware loops, which stay off by default.

## Rules that are easy to miss

- Local commits are approved for this work, always without an attribution line.
  Push only `dev_claude`, and only at a finished and tested milestone.
- Never read or print the `config.ts` of `wifi-server`, `music` or `voice-assistant`.
  Never run the Voice Assistant simulator, and never flash Voice Assistant or Echo Bot.
- The branches `claude/modest-dhawan-85cc00` and `claude/nice-lamarr-536cca` carry
  attribution lines. Rewrite those messages before merging either.
- Start firmware builds from PowerShell. ESP-IDF rejects the shell variables of Git Bash.
- Keep the PC responsive during a board session. When it is saturated, the port opens
  late and the first lines of a short suite are lost.
- Worktrees link `.cache`, `.uvm` and `node_modules` to the main checkout. Test trees
  below a worktree's `out/` can hold the same links. Before deleting a worktree, list its
  links recursively and remove each one. `git worktree remove --force` follows a nested
  link and deletes the shared files behind it.
- The [other rules](README.md#rules-for-whoever-continues) and
  [AGENTS.md](../../AGENTS.md) apply as well.

Earlier handoffs are in [the checkpoint history](checkpoints.md).
