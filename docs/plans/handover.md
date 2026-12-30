<!-- SilicTS planning document. Project license not selected. -->

# Handover of 2026-12-29

The user hands the remaining native-performance work to another contributor. This
page says where each piece stands and how to finish it. Read [NEXT.md](NEXT.md) and
[AGENTS.md](../../AGENTS.md) as well. When a piece lands, remove it here and record it in
[changes.md](changes.md).

## Start

Start a branch from the pushed milestone. The user suggested the name `codex_dev`:

```powershell
git switch -c codex_dev dev_claude
```

- `dev_claude` holds only finished and tested work.
- The four branches under [Unfinished branches](#unfinished-branches) exist only on this PC.
  They are not pushed, not reviewed and not part of the milestone.
- `out/claude/handover/` is a local folder outside of Git. It holds the full results of the
  NG check (`ng-check/`), the task descriptions (`briefs/`), the notes and test programs of
  the unfinished branches (`lines/`, `programs/`) and the test tools (`tools/`).

### The last milestone

The milestone of 2026-12-29 merged four branches: constants without variables
(`claude/more-consts`), direct fields in optional chains, patterns and Promises
(`claude/more-reads`), constructors with statements and helpers (`claude/more-plans`) and records
that the program lists or whose literals differ (`claude/more-visible`).

- Each branch had one independent check with a repair pass. Only the constructors had a second one.
  Look there first if a program reads a wrong field or stops with `typed violation`. A smaller
  program and a build with `--no-prune` help to find the cause.
- `programs/milestone/` holds about 700 files with the programs of these checks. After the merge
  about 7,000 programs ran against Node and the version before. The remaining differences are
  rules of the language, such as the integer division, and programs that read a constant before it
  exists.
- The full run went through every test file before the last repairs. After them only the 27 test files of
  the changed topics ran again. Run everything once more with your first merge.
- The board session is claude-90 ([results](changes.md#checks-and-board-session-of-the-four-branches-2026-12-29)).
  Its suites hold few of the new forms. Add cases for constructors with statements, records that a
  program lists, and constants in classes and enums.
- Known and left as it is: a static field that creates its own class before a later
  `static readonly LIMIT` has a value stops the program (`constructor(n: i32 = C.LIMIT)` with
  `static readonly one = new C()`). Before the milestone it printed `undefined`.

## Rules of the user

| Rule | Date |
|---|---|
| Correctness first, then speed, RAM and flash | standing |
| A case is good enough at up to twice the time of the C++ port with `int` counters, or below 0.25 µs per operation. Nothing may get slower than before ([gate rule 12](roadmap.md#gate-rules)) | 2026-12-29 |
| A slower compiler is fine whenever the device has less to do | 2026-12-29 |
| No fixed limit of 256 Promises, and no loss of speed for small programs | 2026-12-26 |
| Code in an async function runs like ordinary code except at a real `await`, also inside `try` | 2026-12-24 |
| Use the heap of the platform. No allocator or pool of our own | 2026-12-15 |
| Only the current package format has to work | 2026-12-22 |
| The README compares C++ and SilicTS only, with about ten typical rows | 2026-12-28 |
| Finish every promised part of NG1 to NG10, not only the cycle limits | 2026-12-29 |

Never read or print a `config.ts` below `examples/`. Never flash Voice Assistant or Echo Bot.
Commits carry no attribution line.

## Order of work

1. Finish and merge the [four unfinished branches](#unfinished-branches). They cover the
   largest gaps to C++.
2. Work on the [cases that are still open](#cases-above-the-limit) and belong to no branch.
3. Build the [missing NG parts](#missing-parts-of-ng1-to-ng10) that gain something on the
   device. Close the others with a recorded reason.
4. Run everything, measure on the board and update the README table.

## Unfinished branches

All four stopped in the middle of the work on 2026-12-29 because the usage limit was close. The
trees are below `out/claude/`. No branch had its independent review yet. For each branch:
read its task in `out/claude/handover/briefs/`, build it, run its tests, let somebody else try
to break it, repair, and only then merge.

`claude/rows`, `claude/texts` and `claude/forms` start from `48627c3a2`. `claude/limits` starts from
`645b3e5be`. Each of the first three has its own copy of the repair in
`runtime/src/typed/replaced.rs` that `dev_claude` has as `aaa060dc3`. Keep the version of
`dev_claude` in that conflict.

### `claude/rows`: elements of a list of objects

- **Tree:** `out/claude/w-suitea`, last commit `c18fefdd7`, nothing uncommitted.
- **Goal:** `for (const p of points) sum += p.x * p.y` without a runtime call and without a
  reference count for each element. It takes 318 cycles for each object, and C++ takes 8.
- **Done:** native code reads the slot in the list and keeps only its address
  (`aot/src/scalar/borrows.rs`). An operation that can change the list first gives the
  register its own reference. Texts and nested rows of numbers work the same way. A class
  test reads the element in place. The Rust tests of `uvm-aot` pass (448).
- **Check first:** the last random comparison did not finish. An earlier round found three
  programs that crashed in native code: `instance-in-forof`, `opened-views` and one more, all in
  `programs/rows/bad-2.txt`. They passed after the last change. Run them again, then all programs in
  `programs/rows/`.
- **Open:** reference fields of a record (`p.next.v`), a firmware image and a measurement in the
  cycle simulator.

### `claude/texts`: comparisons, characters and stores of texts

- **Tree:** `out/claude/w-captures`. `1a3a825b6` is the last finished commit. The commit after
  it, "Unfinished: tag read-only text switches and keep text rows in place", was never built or
  tested as a whole.
- **Goal:** `if (state === 'idle') state = 'run'` takes 700 cycles, and C++ takes 12.
  `for (const c of text) if (c === 'x')`, `text[i] === 'x'`, `charCodeAt`, `slice` and
  `.length` belong to it.
- **Done:** a comparison with a literal reads only the other text. Characters, units and
  lengths in a loop come from native locals. A variable that only gets literals changes in place.
- **Known fault:** in the unfinished commit one of 31 programs gives a wrong value in native
  code, `await in a loop` in `programs/texts/t1.txt`: 387 instead of 196. Compare it with
  `1a3a825b6` first to find out which commit causes it.
- **Overlap:** `claude/rows` also reads text elements in place. Merge `rows` first.

### `claude/forms`: calls chosen at run time and records that a loop replaces

- **Tree:** `out/claude/w-joins`, last commit `8de3c4594`, nothing uncommitted. The last run of
  its related suites passed.
- **Goal:** three possible classes behind one call (1,490 cycles, C++ 27), functions out of a list
  (878, C++ 26), a new record in each round of a loop (1,152, C++ 19) and small recursive functions
  (689, C++ 14).
- **Done, one commit each:** a view of the record for each class, one question for all possible
  functions of a callback, small functions on scalars without a frame, the next record over the last
  one, and a call of a function that stays in its list.
- **Open:** a firmware image, the figures of the simulator, the use of the main stack, and the
  review. Expected are about 25 instructions for the recursive case, 60 for the record, 115 for
  the list of functions and 250 for the three classes.

### `claude/limits`: Promises, callbacks and timers without a fixed number

- **Tree:** `out/claude/w-arrays`. `b0353f005` is the last finished commit. The commit after it,
  "Unfinished: async state, timers and waiters without fixed counts", holds document changes, a new
  test (`tests/async-many.test.mjs`) and size reductions. Its suites did not finish.
- **Goal:** memory is the only practical limit. Small programs become neither slower nor larger.
- **Done:** long registries are swept in shares, blocked waiters stand outside of the job queues,
  waiting tasks and Promises have a running bound of their bytes, a heap finds the next timer, the
  collector works on graphs of any size, and 65,535 replaces 256.
- **Open:** the code size of the firmware (the goal is at most 1 KB more), the time of a loop
  of awaits before and after, all async, timer, thread, generator and collector suites, and the review of
  the job order against Node.
- **Included:** `9573f60b3` takes an empty release out of each JSON parse (estimated 170 cycles).
  It can merge alone.

## Cases above the limit

Session claude-90, the version of the milestone. 81 of 113 cases with a C++ port meet the rule. These
32 do not. `python out/claude/handover/tools/docs/rule.py <session folder>` prints this list for a new session.

| Group | Cases | SilicTS / C++ in µs | Where |
|---|---|---|---|
| Objects in lists | `points-of`, `items-of`, `optional-of`, `matrix-cell`, `record-argument` | 1.2–2.7 / 0.03–0.18 | `claude/rows` |
| Texts | `state-string`, `char-of`, `char-index`, `char-code`, `char-search`, `char-build`, `slice`, `split-parse`, `text-argument`, `map-string` | 0.5–13.1 / 0.02–3.1 | `claude/texts` |
| Calls | `three-classes`, `callback-list`, `record-kept`, `recursive`, `local-function`, `record-large` | 0.3–6.2 / 0.04–0.17 | `claude/forms` |
| Adding to a list | `push-list`, `filter`, `array-map-inclusive`, `ring-push` | 0.3–1.8 / 0.09–0.28 | open, see below |
| Small Maps and Sets | `map-keys-next-8`, `map-keys-next-64`, `map-for-of-8`, `set-for-of-8` | 0.3–5.5 / 0.02–0.17 | open |
| Number work | `pcm-level`, `crc-byte`, `sort` | 0.4–16.4 / 0.08–2.8 | open |

Ideas for the open groups, from the measurement of 2026-12-29:

- **`push`.** Native code can store the element itself while the capacity and the quota allow
  it, and call the runtime only to grow. The same store serves `filter`.
- **`Array.map`.** The first element goes through the checked helpers. Open both list windows
  before the loop. Call a direct helper for the new list (value operation 219) instead of the
  general dispatch, and take the length from the open window. About 85–95 cycles for each element
  should remain of 258.
- **Loops over small Maps and Sets.** `table_rows` in `runtime/src/execution.rs` is long for a
  short loop. Move the growth, collection and release branches into a cold function, and lend the rows from
  the original slot without a copy of the iterator argument.
- **Hardware loops.** They save 4 to 5 cycles in each round of a short loop and stay off by default
  (`tools/firmware-hardware-loops.mjs`). Measure them on the board, then decide.

Some suites have their C++ ports only in session 84. Scaled to today, these cases are above the rule as well:
`map-int-update` (9.1 µs, 5.7 times C++), `map-string-update` (15.3 µs, 5.3 times), `array-push-pop-vary`
(3.2 µs, 7.4 times), `record-create-nested`, `record-read-nested`, `interface-dispatch` and `message-dispatch`.

The other old cycle limits need no more work under the rule. The files `ng-check/limits-*.json` keep the
ideas for them.

## Missing parts of NG1 to NG10

On 2026-12-29 each promised part of the [final plan](native-gap-analysis.md#5-the-final-plan) was
compared with the code, and a second reader checked the results. `ng-check/verify.json` has that
control, and `ng-check/audit-*.json` the evidence for each line. Counts are rough, because the
readers split the plan in different ways.

| Stage | Done | Partly | Not done | Dropped |
|---|---:|---:|---:|---:|
| NG1 integer loops | 11 | 3 | 0 | 0 |
| NG2 memory | 7 | 2 | 1 | 1 |
| NG3 numbers | 14 | 3 | 1 | 0 |
| NG4 calls | 10 | 2 | 0 | 0 |
| NG5 texts | 12 | 9 | 0 | 0 |
| NG6 objects and classes | 22 | 20 | 3 | 1 |
| NG7 lists, Maps and Sets | 17 | 10 | 0 | 0 |
| NG8 async | 11 | 12 | 1 | 0 |
| NG9 JSON | 10 | 8 | 7 | 0 |
| NG10 clean-up, with S2d and the traceability table | 30 | 28 | 14 | 2 |

The work falls into six lines. The order follows their effect. Gains without a source are
estimates from the instruction count.

### 1. JSON records with direct fields (NG9)

**This is the largest gap.** One `JSON.parse<Row>` or `decode<Row>` anywhere makes every read of a
`Row` in the whole program general, up to 800 cycles for each access.

- The generated reader fills the layout of the record type. Validation, key order, the priority of
  duplicate keys and the logical charges stay.
- Readers for nested records that the program keeps, lists, a list as the root, nullable and
  union fields, dictionaries and another order of the keys (`runtime/src/typed/ordered.rs`).
- Encoders for rows from lists, fields and parameters, for instances and for lists. The goal is
  twice the C++ time, and it is 2.3 to 2.7 times now.
- Parse into the old record in place, and a shorter entry for flat records.
- `const all = await Promise.all([a(), b()])` keeps direct fields when it goes on as a list.

Needs `more-visible`, `more-reads` and `more-plans`. Agree on the record layout with line 2 first.

### 2. Records with texts and references in one block (NG5, NG6)

- One documented block instead of `Rc<RefCell<Object>>` with a second one. It needs its branch in
  `runtime/src/release.rs`, the thread transfer, the collector and the stack limits.
- Native reads and stores of text and reference fields (`p.next`, `item.name`), and inline
  counts for records, lists and closures.
- Numbers for closed unions of texts, such as `'idle' | 'run'`. Look first at what `claude/texts` covers.
- Calls with a record or text as an argument without `open_call`, `close_call` and `finish_call`.
- Records on the stack that a large helper only reads, or that have more than eight fields.
- `instanceof` through class sets in code behind callbacks.

Cases: `record-create-nested` 47 µs (4 times C++), `record-read-nested` 6 µs, `interface-dispatch`
5.6 µs. This is the largest and riskiest line. Merge `rows`, `texts` and `forms` before it.

### 3. Lists, Maps, Sets, bytes and constant tables (NG3, NG5, NG7)

- `Array.map`, `push`, `pop`, `pop()!` and `shift`: see the ideas [above](#cases-above-the-limit).
- `map.set(k, (map.get(k) ?? 0) + v)` with one lookup. It makes two today.
- Table rows of their own for text keys and record values. An entry takes 40 bytes now.
- A `Uint8Array` parameter keeps its window across an inner loop (`crc-byte`), and `b.set(a)` copies directly.
- Constant tables of texts, records and bytes in flash. Measure `--flash-lists` on the board, then
  decide the default.
- `list.concat` keeps both lists compact.

### 4. Generators, iterators and stored Promises (NG4, NG8)

- A generator as a parameter, in `yield*`, as the iterator of a class, in a spread or a chain resumes
  directly. One item costs 2,000 to 4,000 cycles today.
- Own iterators without a result object and with a direct call of `next()`.
- `const p = f(i); s += await p` takes the path of `s += await f(i)`. `new Promise(r => setTimeout(r, n))`
  becomes one timer instead of four objects.
- A called async function that ends before its first `await` runs as a direct call.
- Suspension frames with a layout from the compiler, only if a measurement still shows a cost.

No pinned case covers these forms. Add the workloads first. Merge `limits` before this line.

### 5. Tables from the compiler instead of the parse at start (NG10)

The proof for the collector, the audit of the linked code and the inline UI states are done. **The
generated tables are missing: the device still parses the fixed image at every start.**

- The builder emits constants, states, functions, widget rows, bindings, hardware, imports, assets
  and fonts as constant tables, and the fixed loader only links them.
- Labels and styles stay in flash until the first write, without a second copy of the widget rows
  (112 bytes each).
- Codes instead of texts for panics of the host.

The gain is RAM, not time: about 18 KB more free internal RAM in Widgets, 17 KB and 32 KB of PSRAM in
Smart Hub, 10 to 40 KB of flash. The start gets 0.3 to 2.7 ms shorter, of about 600 ms.

### 6. Options, measurements and the end of the plan (S2d, NG10)

- `tools/firmware-xtensa-transfers.mjs` leaves transfers unresolved again (378 in `main`), although
  the log says 0. Repair the tool.
- Hardware loops: measure them on the board, then turn them on only if no case gets slower.
- `CONFIG_LIBC_NEWLIB_NANO_FORMAT` could save flash (29 to 40 KB, not verified). Replace `%zu` and the
  64-bit formats first.
- Measurements that never took place: Music with a count of audio gaps, an offline Wi-Fi program,
  the PSRAM run with networking and threads ([gate rule 13](roadmap.md#gate-rules)), a run of one hour, and one
  paired session of the workloads against `4908aadab`.
- Close the check boxes of S2a to S5 and the [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives) with a
  proof for each row.

### Questions for the user

- `WeakRef` and its rules.
- A release profile without source locations in panics, with silent C assertions and without `console`.
- The speed profile (32 KB instruction cache, `-O2`) as the default.
- More than 4 KiB of async code in internal RAM.

### Not worth the work

`verify.json` gives the reasons: ownership elision in production, an own allocator, inline repeats of ready
awaits (they skip checks that the ABI requires), a longer rest interval for async loops, larger pages
for new records, tables for virtual calls, and the old cycle limits of cases that meet the rule.

## How to test

Build and run from the tree of the branch. Never change a source file while a test reads it.

1. **Suites of the topic:** `node --test tests/<name>.test.mjs`. Native suites need
   `UVM_REQUIRE_LLVM=1` and `UVM_CLANG` with the path of clang 20 below `.cache/llvm/20.1.8/bin`.
2. **Random and hostile programs:** each list in `out/claude/handover/lists/` holds small programs
   that start with `//# name`. Compare native code, the interpreter and Node. The tools in
   `out/claude/handover/tools/` (`al.sh`, `n18/many.mjs`) do this, but their first lines name temporary
   folders. Adjust the paths before the first use.
3. **Rust:** `cargo test --workspace --release --no-fail-fast`.
4. **Full run at the end:** all files of `tests/*.test.mjs`. On a loaded PC some parts fail with
   `ETIMEDOUT` or without memory. Repeat those alone. `numeric-editor` passes only in the
   main checkout.
5. **Board:** `node tools/board-kit.mjs` with `plan`, `build`, `run` and `analyze`. The board is an ES3C28P on
   COM46. Start builds from PowerShell. Keep the PC idle during a session. A session needs the commit of
   each image checked out and clean.

Delete the contents of `out/` in the test trees after each full run, because they fill the drive. Look
for links first ([rules](NEXT.md#rules-that-are-easy-to-miss)).
