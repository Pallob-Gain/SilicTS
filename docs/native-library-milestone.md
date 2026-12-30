# Native library milestone: records, calls and reusable sequences

SilicTS now provides five related improvements for reusable TypeScript libraries. TypeScript/TSX still compiles to a verified `.uvm` package: the desktop simulator interprets it, while the MCU build lowers it through LLVM to native code. The new language operations use package v34 and native ABI v8. Rebuild generated native objects and the runtime together.

Performance is the first acceptance criterion, followed by RAM and then flash. A smaller image alone is not evidence of an improvement. Matched record/call and callback device results and the completed validation record are below.

| Work | Implemented scope | Remaining limits |
| --- | --- | --- |
| Packed scalar records | Eligible object literals store actual-width numeric/Boolean fields in a shared, checked layout. | Dynamic objects/classes and JSON-parsed objects retain general storage; arbitrary C struct bindings are separate work. |
| Native helper specialization | Guarded own-field operations and bounded, pure acyclic numeric helper chains keep known values native. | Recursive, effectful or unsupported call shapes retain their ordinary compiled path. |
| Packed callback loops | Typed-array and `PackedArray<T>` `map`, `filter` and `reduce`; eligible small expression callbacks inline. | No custom species, detached/resizable storage, or new sorting APIs. |
| Iterators and generators | Custom sync/async iterator protocols, synchronous `function*`, `yield`, `yield*`, cleanup and native continuations. | No `async function*`, general Symbol construction/registry or iterator helper methods. |
| RegExp string methods | Regex overloads of `match`, `search`, `replace` and `split`, using build-time patterns. | The documented bounded regex subset applies; no runtime pattern compilation, `matchAll` or `replaceAll`. |

## Exact fields and native calls

An interface describes a shape; it does not serialize an object. Eligible plain object literals receive a packed layout hint. Actual field kinds are checked, and aliases retain the same object identity.

```ts
interface Sample { count: u32; gain: f32; active: boolean }
const sample: Sample = { count: u32(0), gain: f32(1), active: true };
const alias = sample;
alias.count = sample.count + u32(1);

function scale(value: u32): u32 { return value * u32(3); }
function adjusted(value: u32): u32 { return scale(value) + u32(7); }
console.log(adjusted(sample.count));
```

Numeric fields use their declared width only when the runtime kind matches. Ordinary `number` remains binary64; it is not silently narrowed to `i32` or `f32`. Fixed-width arithmetic retains defined wrapping, and checked stores/conversions retain their rules.

An added property, incompatible value, deletion, accessor or descriptor change switches the object to general storage in place. Existing references remain valid. A type assertion cannot bypass checks. JSON parsing/stringifying stays an explicit text boundary; ordinary calls and async suspension retain references without JSON round trips.

Specialized scalar call graphs are bounded to 128 expanded instructions and depth 8. Guards succeed before optimized work begins. Failure resumes ordinary native calls without replaying effects. Managed references remain rooted; scalar results are materialized wherever observable boundaries require them. Explicit instruction budgets retain strict execution and original failure locations.

See [object layouts](object-layout-guide.md) and [AOT ABI v8](spec/aot-abi-v8.md). Packed records are private runtime storage, not permission to cast an application object to a C pointer.

### Deferred typing work

Typed JSON parsing into enforced fixed layouts, an optional strict native subset, and further removal of proven-redundant guards are recorded for a later phase. They are not part of this milestone; current assertions, `any` and dynamic fallback behavior remain unchanged. See the [future-phase design note](object-layout-guide.md#deferred-typed-json-parsing-and-enforced-fixed-records).

## Packed-array callbacks

```ts
const samples = new PackedArray<f32>([1, 2, 3]);
const doubled = samples.map(value => value * f32(2));
const selected = doubled.filter(value => value > f32(2));
const total = selected.reduce((sum, value) => sum + value, f32(0));
console.log(total);
```

`map` and `filter` return independent buffers with the receiver's element kind. Packed 64-bit values retain exact bits; ordinary typed arrays retain their conversion and rounding rules. The original array is unchanged unless the callback changes it.

The compiler emits bounded loops and can inline small numeric expression callbacks. Other callbacks use normal calls, with specialization where proven safe. Length is captured once, but each element is read immediately before its callback, so mutations to later elements remain visible. Callback order, receivers and exceptions are preserved. Async callbacks are not implicitly awaited.

`filter` first allocates source-capacity packed storage and, when necessary, copies the selected prefix to an exact-size result. Partial filtering can temporarily retain both buffers. See [packed callback methods](packed-memory-guide.md#compiled-callback-methods).

## Lazy sequences and async iterators

```ts
function* readings(): Generator<number, void, unknown> {
  try {
    yield 10;
    yield 20;
  } finally {
    console.log('Closed');
  }
}
for (const value of readings()) {
  console.log(value);
  break; // Closes the iterator and runs finally.
}
```

Calls evaluate arguments/defaults immediately and defer the generator body until `next()`. `next`, `return`, `throw` and `yield*` resume the saved frame. Delegation forwards an unfinished iterator-result object by identity, preserving getters instead of cloning its properties. Synchronous generators create neither Promises nor threads.

Custom synchronous iterators implement `[Symbol.iterator]()` returning an object with `next()`. Async iterators use `[Symbol.asyncIterator]()`:

```ts
const feed = {
  [Symbol.asyncIterator]() {
    let count = 0;
    return {
      next() {
        return Promise.resolve({ value: count++, done: count > 3 });
      },
    };
  },
};
for await (const value of feed) console.log(value);
```

`for await...of` awaits a true async iterator's next result without additionally awaiting its `value`. When adapting a synchronous iterator, values are Promise-unwrapped. Early exits perform applicable synchronous/asynchronous `return()` cleanup. This runs on the existing application owner and async scheduler, not an OS thread.

Custom synchronous iteration also supports array/call spreads, Map/Set constructor input and array destructuring. Generator frames count against managed-memory limits: at most 65,535 live generators, with existing 256-register and 32-call-depth bounds. They cannot cross real thread owners. See [iterators and generators](iterators-and-generators.md).

## RegExp string operations

```ts
console.log('sensor:24 fan:7'.match(/[a-z]+/g));
console.log('sensor:24'.search(/\d+/));
console.log('sensor:24'.replace(/([a-z]+):(\d+)/, '$1=$2'));
console.log('sensor:24'.replace(/\d+/, value => String(Number(value) + 1)));
console.log('a,b;c'.split(/[,;]/));
```

Patterns/flags must be literals or supported compile-time string constants. They become immutable binary matching programs during the build. The MCU executes them without parsing regex source or dynamically building automata.

Supported flags are `g`, `i`, `m`, `s` and `y`. Cursor behavior, capture insertion, replacement templates, synchronous replacement callbacks and empty-match progress follow the documented subset. Backreferences, lookaround, named groups and Unicode `u`/`v` flags remain unsupported. Whole string-method calls share bounded work/storage allowances; synchronous matching does not automatically yield the event loop. See [RegExp APIs and limits](regexp-guide.md).

## Firmware inclusion

The builder selects `packed-records`, `iterator-protocols`, `generators` and `regexp-strings` from verified operations and metadata. Generators depend on iterator protocols; regex string methods depend on the matcher. Unused helper declarations/imports do not select these engines. Function expressions and class/object methods remain conservatively scanned for protocol use.

Programs using only older features retain their required formats. These language features do not imply GUI, networking, audio or filesystem support. Simulator implementations do not force their inclusion in MCU images. See [package v34](spec/package-v34.md) and [firmware feature selection](firmware-features.md).

## Device measurements

### Accepted record and call comparison

The matched ES3C28P/COM46 runs below use the accepted compiler/runtime candidate with function profiling disabled. Times are warm-run medians of rounds 1-3; round 0 is excluded consistently. These measurements cover this fixture, not C++ parity or every application.

| Record fixture phase | Baseline median, microseconds | Updated median, microseconds | Interpretation |
| --- | ---: | ---: | --- |
| 2,000 field-update iterations | 565518 | 566814 | +0.23% elapsed time; effectively flat within observed variation |
| 400 constructions | 366735 | 332851 | 9.2% less elapsed time |
| 4,000 numeric call-chain iterations | 391317 | 3873 | About 101x faster for this bounded, pure numeric fixture |

The field-update warm-run ranges were 565469-565616 microseconds for baseline and 535654-582533 for the updated build. They do not support claiming a general field-access speedup. Both versions report checksums `14000`, `82600`, `24034000` and exact wide value `9007199254740993`.

The [record fixture](../tests/fixtures/native-record-v34-benchmark/main.ts) includes scheduling pauses and a field-result console log in its timed regions. The large call-chain gain applies to eligible specialization; recursion, effects and unsupported kinds keep their ordinary native paths.

| Artifact size | Baseline bytes | Updated bytes | Change |
| --- | ---: | ---: | ---: |
| Application firmware | 803392 | 809584 | +6192 (+0.77%) |
| External assets | 0 | 0 | 0 |
| Firmware plus assets | 803392 | 809584 | +6192 (+0.77%) |

Physical-memory readings below were taken at the same post-benchmark point. Higher free memory means more headroom, but these samples do not prove a general reduction in peak RAM or long-running memory use.

| Physical memory metric | Baseline bytes | Updated bytes |
| --- | ---: | ---: |
| Internal free | 293479 | 294127 |
| Largest free internal block | 176128 | 180224 |
| Minimum free internal memory since boot | 282999 | 283899 |
| PSRAM free | 8386192 | 8386192 |
| Minimum free main-stack space | 49144 | 49112 |

Post-benchmark managed and binary payloads were zero in both runs, with two tracked values. The updated main-stack minimum was 32 bytes lower; PSRAM was unchanged.

### Packed and general records in the same firmware

The [paired fixture](../tests/fixtures/native-record-v34-paired/main.ts) compares both representations in one updated firmware image, again using warm medians from rounds 1-3.

| Field-update path | Median microseconds |
| --- | ---: |
| General records | 532344 |
| Packed records | 517163 |

Packed field updates used 2.85% less elapsed time in this paired fixture. This is a same-firmware representation comparison, distinct from the matched baseline/updated compiler comparison above. Both paths returned matching checksums.

The paired constructor measurements also differ, but their source construction patterns lower differently. They are not an isolated storage-layout comparison and do not justify a claim that packed allocation is three times faster.

### Packed callbacks and optimized manual loops

The original [callback fixture](../tests/fixtures/packed-callback-benchmark/main.ts)
used a 128-element `PackedArray<f32>` and explicit `u32` loop indices.
The historical timings below included a scheduler yield after each of
20 calls. Both mapping paths allocated an output buffer. The table uses
the median of rounds 1–3 after a warm-up. The [revised measurement](plans/es3c28p-typed-checks.md#packed-loops-with-yields-outside-the-timer)
times each call before yielding, so the two tables use different intervals.

| Operation | Callback median, microseconds | Manual-loop median, microseconds | Change |
| --- | ---: | ---: | --- |
| Mapping | 100231 | 120002 | 16.5% less elapsed time |
| Reduction/summation | 60002 | 80202 | 25.2% less elapsed time |

Every round produced matching checksums `635`, `635`, `20320`, `20320`. These are complete timed batches including scheduling pauses, not isolated CPU instruction timings or a claim that every callback beats every handwritten loop.

The standalone callback firmware was 835808 bytes with zero external assets. This is its artifact size, not a baseline/updated firmware-size comparison. Its post-benchmark internal free memory was 296235 bytes, PSRAM free was 8386192 bytes and minimum free main-stack space was 49128 bytes.

### Validation scope

The full integration command completed, followed by focused reruns of every failing test and the skipped native RegExp comparison. Detailed counts and remaining optional checks are below. Device measurements cover the stated fixtures, not every application.

Local device evidence under `out/native-library-milestone/`: `baseline-final-serial.log`, `record-final-serial.log`, `paired-narrow-serial.log` and `callbacks-final-serial.log`. These ignored artifacts are not distributed documentation dependencies.

## Validation record

The final Rust workspace run passed 727 tests with zero failures; three explicit OS speaker/microphone probes were ignored. This does not claim that those physical audio probes ran. The runtime feature-build matrix also passed all six configurations: fixed AOT alone, packed records, iterator protocols, generators, RegExp strings, and combined language features with threading. Local validation logs are `out/v34-accepted-workspace-tests.log` and `out/v34-runtime-matrix-accepted.log` in the validation checkout. The full npm command completed TypeScript checking and workspace build/tests, then reported 1,096 JavaScript/integration tests: 1,084 passed, ten failed and two skipped. All ten failures were exact package-version expectations predating packed-record UVM34; their assertions were corrected and every affected case passed focused reruns, including native O0/O2 library execution. A test-only package-section parser also gained the current constant tags. No runtime semantics were changed to satisfy these expectations.

The skipped RegExp string comparison now runs whenever LLVM is available and passed separately at O0/O2 against Node. The remaining optional skip was the selected ES8311 source-archive checksum test because its pinned archive was not cached; it does not claim that archive verification ran. The original full command remains an exit-1 record, not a clean full-suite pass after the corrections. Local evidence is `out/v34-full-test.log`, `out/v34-failed-tests.md` and its listed focused logs, including `out/regexp-strings-native-final.log`.

Focused checks completed before final integration include 16 iterator/reachability tests, 38 module/collection regressions and two generator lifecycle/GC/quota unit tests. All 14 current iterator fixtures have Node/interpreter and native O0/O2 coverage across main and focused reruns, with reset/disposal and applicable instruction budgets. These focused checks supplement the full-run and rerun record above.

The final combined language probe passed all 26 checks on the ES3C28P connected to COM46 (`V34 MCU PASS 26`). The device reported function profiling disabled. Evidence is the main project's `out/native-library-milestone/conformance-final-serial.log`.

After the checks, COM46 was restored from the existing `out/music-device` artifact to the previous normal Music firmware, with profiling disabled. Its snapshot reported `faulted: false`, `failure: null`, 65 widgets and the ready-to-play status. This image was not rebuilt with the new milestone compiler/runtime. The restore is a device-state check, not a Music performance or new-firmware integration claim. Evidence is the main project's `out/music-v34-restore-serial.log`.

Further evidence: [native record tests](../tests/native-records.test.mjs), [packed callback tests](../tests/packed-callbacks.test.mjs), [iterator conformance](../tests/iterator-generators-aot.test.mjs), [package/selection validation](../tests/language-v34.test.mjs) and [RegExp string tests](../tests/regexp-strings.test.mjs). The [feature checklist](feature-status.md) tracks remaining compatibility work.

The final review also added a [shared success/catch successor regression](../tests/native-record-catch.test.mjs). Verified bytecode preserves both a successful packed read and a throwing getter when both paths reach the same block. Interpreter and native O0/O2 outputs agree, including every explicit instruction-budget boundary. The accepted paired benchmark IR remains byte-identical after this control-flow fix; the combined MCU fixture also has identical executable LLVM instructions after removing debug metadata.
