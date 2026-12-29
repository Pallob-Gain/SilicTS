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

Session claude-89, before the milestone. 81 of 113 cases with a C++ port meet the rule. These 32
do not. `python out/claude/handover/tools/docs/rule.py <session folder>` prints this list for a new session.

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

The other old cycle limits need no more work under the rule. The files `ng-check/limits-*.json` keep the
ideas for them.

## Missing parts of NG1 to NG10

On 2026-12-29 each promised part of the [final plan](native-gap-analysis.md#5-the-final-plan) was
compared with the code. This is the first result, and `ng-check/audit-*.json` has the evidence for each
line. The control of these results by a second reader had not finished when this page was written.
Check a claim in the code before you work on it.

### Parts that gain something on the device

| Stage | Missing part | Gain | Effort |
|---|---|---|---|
| NG5, NG6 | One documented layout for records with texts, references or optional fields, with a pointer at a fixed offset and an inline reference count | A pair of nested records costs 11,400 cycles, and C needs 2,400. About 350 cycles for each nested field | large |
| NG5 | Numbers instead of texts for closed unions such as `'idle' \| 'run'` | `state-string` 700 cycles to an estimated 10–20 | large |
| NG7 | Native `push` and `pop` | Up to 350 cycles for each `push` | medium |
| NG7 | Table rows of their own for text keys and for values that are objects | `map-string` 1,118 cycles, and 40 bytes for each entry | medium |
| NG9 | Results of `JSON.parse<S>` as direct records. One typed parse makes all records of that type general today | Up to 800 cycles for each field read | large |
| NG9 | Typed `JSON.stringify` within 1.5 times the C port | 10–26 µs for each message | medium |
| NG8 | Saved frames that hold only live values, with a layout fixed at compile time | About 420 instructions for an `await` that really waits in a function with 30 registers (estimated) | large |
| NG8 | `sleep(ms)` and `const p = f(); await p` without a public Promise, typed `then` callbacks, direct iterators | 800–4,000 cycles for each use (estimated) | medium to large |
| NG10 | Tables made by the compiler instead of parsing the fixed image at start | 0.3–2.7 ms of a start of about 600 ms, and up to 18 KB of RAM. The widget rows alone take 10 KB of internal RAM in Widgets | large |
| NG10 | Smaller runtime code. `CONFIG_LIBC_NEWLIB_NANO_FORMAT=y` uses the `printf` in ROM | 29–40 KB of flash | small |

### Parts that need a decision of the user

- `WeakRef` and its rules.
- A release profile: no source locations in Rust panics (8–15 KB of flash), silent C assertions,
  and no `console` calls.
- The speed profile (32 KB of instruction cache and `-O2`) as the default when enough RAM is free.
- Network tables in PSRAM: 4.9 KB more free internal RAM against slower scans.

### Parts that only need a measurement or a record

- Silent Music with a count of audio gaps, and its lowest free internal RAM, on the final version.
- A Wi-Fi Server run without credentials (loopback), and a station connection without SoftAP.
- One paired session of timers, Widgets, Smart Hub, Buffer and Music against `4908aadab`.
- A run of one hour or more with page switches and silent Music, to see whether the heap fragments.
- The C and C++ references for `main` and `extended` in the last report, and a reason for each
  case above C++.
- The cause of the slower `JSON.parse` (110–180 cycles) and short `await` (38 cycles) in claude-89.
- The rows of the [traceability table](roadmap.md#where-the-s2a-to-s5-work-now-lives), each closed with
  its result.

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
