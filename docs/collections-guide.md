# Collections, control flow, and request parsing

These features run in the interpreter and LLVM AOT. The complete example is [examples/collections/main.ts](../examples/collections/main.ts). They provide source-library building blocks; Wi-Fi, HTTP, and HTML JSX remain [planned separately](networking-and-ssr-plan.md).

## Run the example

```powershell
node tools/silicts.mjs build examples/collections/main.ts --target desktop -o out/collections.uvm
node tools/silicts.mjs run out/collections.uvm
node tools/silicts.mjs aot out/collections.uvm -o out/collections.exe
```

For ESP32, build with `--target uvm-esp32s3-reference`, then use `node tools/silicts.mjs firmware out/collections.uvm -o out/collections-device`. Follow the [firmware guide](firmware-guide.md) for toolchains and upload. Building does not flash a board.

## Control flow

`switch` evaluates its expression once and compares cases using strict equality. It evaluates case expressions until a match, supports default anywhere in the switch and fallthrough into subsequent bodies, and stops at `break`. A `continue` inside a switch nested in a loop continues that enclosing loop. Pending returns, throws, breaks, and continues still run applicable `finally` blocks.

```ts
const samples = new Map<string, number>([['temperature', 23], ['humidity', 61]]);
for (const [name, value] of samples) {
	switch (name) {
		case 'temperature': console.log('Temperature', value); break;
		default: console.log(name, value);
	}
}
```

`for...of` accepts ordinary arrays, strings, numeric typed arrays, PackedArray, Buffer, Map, Set, and their built-in iterators. It supports declaration binding patterns and existing local or ordinary property assignment targets. Declaration binding patterns and supported destructuring assignment targets retain their ordinary assignment semantics. Per-iteration `let`/`const` bindings have distinct captured cells. `await` may suspend inside a loop body without losing its iterator or locals.

String iteration yields Unicode code points; string indexing still uses UTF-16 code units. Sparse array iteration yields `undefined` for holes. Array length changes and collection mutations are observed as iteration progresses. Once an iterator reports `done: true`, adding data does not restart it.

A synchronous `for...of` whose source is typed as an array or tuple indexes it directly when the value is an array at run time (including a received frozen array): each step reads `length`, then the element, exactly as the array iterator would, with no iterator object or result allocated. The source is evaluated once, so reassigning the variable inside the loop does not change what is iterated. In a program that defines generators or uses `Symbol.iterator`/`Symbol.asyncIterator`, an array with its own `Symbol.iterator` property keeps that iterator and its cleanup. Any other value, including one cast to an array type, uses the ordinary iterator steps, and `for await...of` is unchanged.

`for...in` yields enumerable string property names, including inherited names. It checks descriptors without calling getters, skips deleted properties, and lets non-enumerable own properties shadow inherited names. Names are snapshotted when each prototype level is visited. Concurrent additions or prototype changes should not be used for portable enumeration; prototype traversal is bounded to 64 levels.

`for await...of` accepts these synchronous built-ins and custom sync/async protocols inside async functions and application entry, awaiting each yielded value and preserving asynchronous completion/close ordering. It does not unwrap a Promise containing an iterable. See [async iteration](async-guide.md#async-iteration).

Labels may wrap any supported statement, including blocks and chained labels on loops. A labelled `break` exits its labelled statement; a labelled `continue` must target a loop and resumes that loop at its normal continuation point. Intervening `finally` blocks run in order, and their abrupt completions can replace the original exit. Classic `for`, `while`, `do...while`, `for...in` and `for...of` support these exits.

Custom `Symbol.iterator`/`Symbol.asyncIterator` protocols and synchronous `function*`/`yield`/`yield*` are supported. See [iterators and generators](iterators-and-generators.md) for receiver binding, cleanup, async adaptation and limits.

## Map and Set

| API | Supported operations |
| --- | --- |
| `Map` | Empty constructor or constructor from a supported iterable of entry objects/arrays; get, set, has, delete, clear, size |
| `Set` | Empty constructor or constructor from a supported iterable; add, has, delete, clear, size |
| Both | forEach(callback, optionalThisArg), keys(), values(), entries(), for-of, instanceof |
| Built-in iterators | next(), optionally with an ignored argument, and reuse in for-of or iterable spread |
| Arrays and numeric binary views | keys(), values(), entries(), for-of and iterable spread |

Map defaults to entry iteration; Set defaults to value iteration. Map `set` and Set `add` return their receiver. `forEach` receives `(value, key, collection)`; Set passes its value in both first positions. Updating an existing entry retains its order. Deletion followed by insertion moves it to the end. Iteration skips deleted entries and observes later additions until exhausted.

Keys use SameValueZero equality: NaN equals NaN, +0 and -0 share an entry, and objects compare by reference identity. Each iterator entry pair is a new array. `[...map.keys()]`, `[...set]`, Unicode string spread, and spreading supported built-ins into source calls are supported.

Use direct method calls such as `map.get(key)`. Extracted collection methods, arbitrary extra properties, Map/Set subclassing, WeakMap/WeakSet, set-algebra methods, iterator helper methods, and general iterable Promise combinators are outside this subset. Invalid operations retain the runtime's fatal-trap policy. Mutable collection access and iteration are effects, so they cannot run inside reactive UI binding expressions.

Map/Set key lookup remains bounded and linear, suitable for small embedded registries rather than large datasets. Iterators locate the next monotonic entry sequence with binary search: each next-entry lookup is O(log n), avoiding a scan from the beginning for every step. No hash table or additional index is retained. Updating a value preserves its sequence; deletion and clear preserve the order of surviving sequence identities, while reinsertion gets a new identity. This retains live-iteration behavior when entries change between calls to `next()`. Objects, arrays, maps, sets, and iterators share the 1,024-live-container limit and 4 MiB managed payload budget. Tables allow at most 65,536 live entries, with the byte budget usually reached sooner. Capacity remains charged after clear; deleted entries do not retain their values. Reference counting releases acyclic values; bounded owner-thread cycle collection handles eligible unreachable cycles. Deferred graphs remain charged, and reset/disposal/panic cleanup releases the owner graph. See [managed memory](memory-stability.md) for collection limits and scheduling.

## Recoverable JSON input

The executable TypeScript module `@silicts/json` provides `tryParse(text)`. The legacy `@uvm/json` alias resolves to the same module. It returns `{ ok, value, error }`, allowing a future request handler to reject malformed data and keep serving requests.

```ts
import { tryParse } from '@silicts/json';

const body = tryParse('{"enabled":true}');
if (!body.ok) console.error('Invalid body:', body.error);
else console.log(JSON.stringify(body.value));
```

Successful objects have a null prototype; keys such as `__proto__` remain data. The parser supports plain JSON, including Unicode surrogate pairs. Unsupported lone surrogates, syntax errors, and parser limits produce `ok: false`. There are no revivers or custom object constructors. Validate the resulting value's application-specific shape separately.

The exported `limits` describes the fixed bounds: 16,384 UTF-8 input bytes, a maximum child depth of 8 from root depth 0, and 256 total values including containers. Errors identify a UTF-8 byte offset when applicable. Fatal VM resource/instruction failures remain fatal. Built-in `JSON.parse` retains its existing fatal behavior; this module supplies the recoverable path without changing old packages.

## Implementation and validation

Control flow lowers into generic bytecode. Collection operations use [UVM14](spec/package-v14.md) with shared Rust operations; LLVM emits native control flow and calls the same operation helpers. Older packages retain their original formats.

See [compiler comparisons](../tests/collections.test.mjs), [LLVM comparisons](../tests/collections-aot.test.mjs), [runtime collection tests](../runtime/src/collections.rs), [JSON cases](../tests/json.test.mjs), and [JSON LLVM comparisons](../tests/json-aot.test.mjs). They cover Node-observable ordering, identity, mutation, exception/finally behavior, async loop suspension, bounded ownership, and reset/disposal.
