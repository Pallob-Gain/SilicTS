# ESP32-S3 language benchmarks

Use [main.ts](src/main.ts) for the existing adaptive microbenchmarks. Use [extended.ts](src/extended.ts) to distinguish work that the compiler can eliminate from work that creates observable objects or consumes changing inputs.

## Reproduce the speed build

Run these commands from the repository root with the [firmware toolchain](../../README.md) installed. For the adaptive suite, substitute `src/main.ts` and a distinct output name. Use `src/async.ts` for the timer and iteration measurements.

```sh
node tools/silicts.mjs build examples/benchmark/src/extended.ts --target ES3C28P -o out/extended.uvm
node tools/silicts.mjs firmware out/extended.uvm -o out/extended-device --console usb --performance-profile speed
node tools/verify-firmware.mjs out/extended-device --output out/extended-report.json
```

To replace the application on a connected ES3C28P, select its serial port in the following command.

```sh
npm run upload:binary -- --directory out/extended-device --port COM46
```

Capture the USB console at 115200 baud. Each line contains `BENCH <round> <case> <value>`. Discard round 1, then take a separate median for each case over 25 complete rounds. An assertion, reset or missed round invalidates that run. Compare identical boards, build profiles and entry points.

## Reading the results

- Extended measurements are microseconds per operation **including loop cost**. Map insertion and Set insertion include table growth. Lookups change keys across the table. Membership tests mix hits and misses. Iteration reports time per entry.
- `map-keys-next` consumes `keys.next().value`. The compiler can remove the wrapper when only its value is read. A stored iterator result must still have independent identity.
- `class-local-read` sums fields of a local instance. `class-escaping-store` creates 256 distinct instances and stores them in a prefilled array. It checks the sum and identity after timing. Use this case to evaluate actual heap construction.
- The JSON cases build the input outside the timed region. Payload sizes are UTF-8 bytes. Each parse must produce a fresh value. The generator and asynchronous iterator cases include exhaustion and verify the accumulated sum.
- [async.ts](src/async.ts) measures three separate costs in one timer callback. `async-first-us` is the time to exhaust an empty stream. `async-short-us` and `async-steady-us` report microseconds per value for 16 and 512 values. Both include the last completion await. Each round verifies the counts and sums, then waits 60 ms before the next timer. Discard the startup round and compare the same rounds on each build. The extended suite runs its async case after substantial CPU work, which can include a scheduler yield. Use the separate figures when investigating that difference.
- Most adaptive cases subtract an empty loop. Add the corresponding `empty-loop` back when comparing very small values. A negative adjusted value means the compiled loops had different costs. The adaptive `class-allocation` example only observes the final point, and `map-get` uses an invariant key.
- `round-ms` is elapsed milliseconds. The adaptive suite changes batch sizes. Compare individual cases across builds.
- The adaptive suite ends with three integer loop cases, printed after `clock-read` and before `round-ms`. They report microseconds per operation **including loop cost**, because the loop itself is what integer loop versions change. `byte-scan` is per scanned byte. It skips the leading spaces of a 192-byte message (`while (i < n && data[i] === 32) i++`), and a marker byte moves on every pass so that each run of spaces has a different length. `stepped-int16-sum` is per `readInt16LE` sample. Each pass sums 64 samples, and the start offset (0..30 bytes) and step (1, 3, 5 or 7 samples) change on every pass. `pcm-level` is per call of the `level()` function ported from Voice Assistant: the mean absolute deviation of about 16 spread-out samples. On every call the first sample, the window offset and the window length (994..1024 bytes) change. These cases fill their buffers before timing, and `round-ms` includes them.
- To compare integer loop versions on a board, build the same package twice, the second time with `--integer-loops off` (or `UVM_AOT_INTEGER_LOOPS=0`). The builder prints the per-function loop coverage and writes it to `application.loops.json`.

See [the board measurements](../../docs/plans/es3c28p-typed-checks.md) for the compiler and firmware comparisons.

## Additional numeric and async controls

Use [numeric.ts](src/numeric.ts) and [the C++20 reference](floors/numeric.md) for the N1 checks. [async-controls.ts](src/async-controls.ts) is a separate entry so [async.ts](src/async.ts) retains its pinned NG3 hash. Build the additional entry with the same flags as the other ES3C28P benchmarks.

- Record the startup round separately. Within one invocation, `async-first-us` and `async-first-warm-us` exhaust two empty iterators at different await sites.
- `async-alternating-us` uses a deterministic length of 8–64 and alternates bare values and fulfilled promises. Compare the same rounds on both builds.
- `async-steady-vary-us` changes the values of a 512-element stream. Every fourth round includes a real timer suspension, so compare these rounds separately.
- `async-handoff-us` includes a one-millisecond timer per step over 16 sequential calls. Use it for end-to-end latency. The timer dominates the result. This image has no asynchronous peripheral, so `async-native-rt-us` reports `n/a`.

[vary.ts](src/vary.ts) changes the inputs to the stack, equality, clock, map and generator cases across rounds. Match every checksum against the [C and C++ controls](floors/vary.md) before comparing timings. Keep map traversal and generator timings separate from the speed gates.

[json-rows.ts](src/json-rows.ts) separates three costs in the JSON reader.
It times 32 changing sensor messages per round. The first run alternates
the order of the fields. The second keeps the order fixed and changes
the values. The third uses the same ordered inputs with `JSON.parse<Sensor>`.
The timer includes the loop and input lookup. Construction, validation
and serial output happen outside the timed region. Round one includes
startup effects. Use rounds 2 through 26 for steady medians. This
diagnostic stays separate from the pinned performance suites.

[functions.ts](src/functions.ts) measures ordinary application code. The pinned suites keep their lists and objects inside one function, where the compiler proves the most. This control passes texts, lists, records and matrices to functions, keeps state in class fields and shares module variables. It covers 33 loops, for example `for (const c of text)`, `filter` with a callback, a PID step and a ring buffer. Each case has one untimed pass and four timed ones. The board kit computes every result itself.

[calls.ts](src/calls.ts) measures calls between functions. The callees change a module variable, a field or a typed array, take or return a record, or stand in a list or field of functions. The cases with a small callee show what the compiler can copy into the loop. The others (`module-large`, `method-large`, `record-argument`, `text-argument`, `record-large` and `recursive`) make a real call each time.

[async-parity.ts](src/async-parity.ts) checks that the word `async` costs nothing. Four loops run in an ordinary function (`-sync`), in an async function (`-async`) and after a real wait (`-waited`). Three small callees are called by an ordinary function, by an async function and through an `await`. The first two forms must take the same time, and so must the loop after a wait. The `-await` cases include one ready `await` per call. Compare them with `value-await`, which waits for a plain number. The `-tried` and `-finally` cases do the same work inside a `try` block and must take the time of the case without one.

Three more controls stay outside the pinned suites. [records.ts](src/records.ts) stores nested records in a ring, reads them back and calls one interface method on three classes. [typed-memory.ts](src/typed-memory.ts) copies and sums bytes, then updates maps and sets with changing integer and string keys. [json-stringify.ts](src/json-stringify.ts) writes changing rows as JSON. Every result has a `CHECK` line, and the [references](floors/controls.md) print the same values.

[strings.ts](src/strings.ts) isolates equal text, a near miss and a hash collision. It also measures repeated string appends and formatting labels. Follow the [string controls](floors/strings.md) to avoid double-counting the equality cases.

[dispatch.ts](src/dispatch.ts) decodes 16 messages once per round before timing the `if` chain and `switch` over eight distinct message types. Rotate the start at each round. Check for 31,968 in both cases after each set of 768 dispatches. The [C](floors/dispatch.c) and [C++](floors/dispatch.cpp) references use [the string benchmark build settings](floors/strings.md). Their switch selects by first character and confirms the whole key. Treat the per-message timings as additional observations, outside the pinned suites.

[json.ts](src/json.ts) encodes and decodes one device record of about 32, 128 and 1,024 bytes. The number and the text change with every row and round. Two more cases encode a name full of escapes and an object literal that nothing else reads. Each sample is the time per message over 64 messages. [The C reference](floors/json.md) does the same work and prints the same checks. The goal for typed `JSON.stringify` is at most 1.5 times its cycles. That goal is still open.

[keys.ts](src/keys.ts) covers Map and Set keys that the compiler cannot predict. It uses sparse identifiers and names with separate text for each query, at 8 and 64 entries. The order rotates each round. `id-set`, `id-add`, `name-set` and `name-add` build a table and divide by its size. Every other case divides by 512 operations. `map-each`, `set-each` and `name-each` branch in the loop body, so the traversal cannot fold into one sum. `dense-replace`, `dense-readd` and `id-replace` write keys that already have a row. The dense cases use consecutive keys. Run it with `node tools/board-kit.mjs run <com-port> <firmware-directory> --entry keys --mcu-temperature <C> --gpio22-wire unknown`, which checks every total.

### Isolating table growth

[growth.ts](src/growth.ts) measures how a Map enlarges its rows, separately from the cost of an insertion. Each `grow` case fills a new table. The matching `refill` case clears that table and inserts the same keys again. A cleared table keeps the memory of its rows, so both cases hash the same keys, rebuild the same index and make the same checks. **Subtract `refill` from `grow` to get the cost of growth per insertion.** The difference also contains the creation of the empty table, divided by its size.

The keys are sparse and come from a list, so the compiler cannot pass a size hint. `words` has 16-byte rows, `doubles` 24-byte rows and `names` general rows that own a string. The sizes 64, 256, 1,024 and 4,096 cover the doubling phase and the bounded steps beyond 32 KiB. Capture it with `--entry growth`.

[growth-memory.ts](src/growth-memory.ts) runs the same builds and reports bytes. `peak` is the most memory in use at any moment of one build, including the old rows during a copy. `held` is what the finished table still occupies. `internal-block` is the largest free internal block afterwards. `internal` and `external` select internal memory or PSRAM. It reads the heap through a small [native probe](heap/heap.h), which needs a binding first:

```sh
node tools/silicts.mjs bind examples/benchmark/heap/heap.h --name benchmark-heap --source examples/benchmark/heap/heap.c --language c --target esp32s3 --target host
```

The binding adds an entry to `uvm.lock.json`. Do not commit it: every checkout without the generated binding would stop building. Capture the image with `--entry growth-memory`. The report labels its values as microseconds, but they are bytes.

To judge the growth policy, compare the normal build with one that reserves only the charged rows. In a scratch checkout replace the value of `desired` in `grow()` of `runtime/src/collections/growth.rs` with `charged` and rebuild both entries. Nothing else may differ. The `refill` times of both builds must agree, which confirms that the control isolates growth. The policy is worthwhile if it saves time at an acceptable `peak` and `held`. Never ship the changed runtime.

### Inspecting ready awaits

Use [async-handoff.ts](src/async-handoff.ts) in its own profiling image to isolate adjacent callee and waiter resumes. [The board session guide](../../docs/profiling-guide.md#board-sessions) explains the separate captures and the limits of their timing data.

Build with `--profile` and send `profile reset` over USB before the sample, then `profile` afterwards. The owner reports ready-path attempts by outcome and inclusive intervals in core cycles. A declined attempt can be retried after spilling its frame. A decline count therefore need not equal the number of source awaits. `consume` includes private-wait pruning. `pick` covers task, reaction and adoption selection during polling. `between-jobs` includes scheduler waits. Capture these counters separately from production timing. They include preemption and the cost of measurement. Production builds omit them.
