# Collections, control flow, and request parsing

The interpreter and LLVM AOT support these collection and control-flow features. See [examples/collections](../examples/collections/src/main.ts) for a complete program.

## Run the example

```powershell
node tools/silicts.mjs build examples/collections/src/main.ts --target desktop -o out/collections.uvm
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

String iteration yields Unicode code points. String indexing still uses UTF-16 code units. Ordinary sparse array iteration yields `undefined` for holes. Array length changes and collection mutations are observed as iteration progresses. Once an iterator reports `done: true`, adding data does not restart it.

In TypeScript source, a synchronous `for...of` whose source is typed as an array or tuple runs as `v.length` and `v[i]` steps, also over a received frozen array. Each step reads the length again and then the element, so no iterator object or result is allocated. The source is evaluated once, so reassigning the variable inside the loop does not change what is iterated. A scalar element has the same exact-kind check as `v[i]`. Only a `map` whose callback removes elements can leave a [hole](#array-callbacks). There the loop yields `undefined` if the element type includes it, and otherwise traps like `v[i]`, so the loop variable always has a value of its type. A value that is not an array traps. A loop over a typed array or `PackedArray<T>` reads the length and the element in the same way.

A generator or an object with its own `Symbol.iterator` elsewhere in the program does not change these loops. The compiler refuses each way to give an array another iterator. JavaScript source tests the value first, because its type is not checked. An array is then indexed in the same way, and any other value uses the ordinary iterator steps. `for await...of` is unchanged.

`for...in` yields enumerable string property names, including inherited names. It checks descriptors without calling getters, skips deleted properties, and lets non-enumerable own properties shadow inherited names. Names are snapshotted when each prototype level is visited. Concurrent additions or prototype changes should not be used for portable enumeration; prototype traversal is bounded to 64 levels.

`for await...of` accepts these synchronous built-ins and custom sync/async protocols inside async functions and application entry, awaiting each yielded value and preserving asynchronous completion/close ordering. It does not unwrap a Promise containing an iterable. See [async iteration](async-guide.md#async-iteration).

Labels may wrap any supported statement, including blocks and chained labels on loops. A labelled `break` exits its labelled statement; a labelled `continue` must target a loop and resumes that loop at its normal continuation point. Intervening `finally` blocks run in order, and their abrupt completions can replace the original exit. Classic `for`, `while`, `do...while`, `for...in` and `for...of` support these exits. A label belongs to its function, so a callback or a method can use a name again that its caller also uses. A label costs nothing: the loop compiles to the same code as without one.

Custom `Symbol.iterator` and `Symbol.asyncIterator` protocols and synchronous `function*`, `yield` and `yield*` are supported. In UVM38, a synchronous `for...of` over a proven plain generator can consume the value and completion flag separately, avoiding an iterator result object on each step. Yielding `undefined` remains distinct from finishing. Explicit protocol calls, delegation and uncertain origins retain the ordinary iterator path. Abrupt exits still perform iterator cleanup. See [iterators and generators](iterators-and-generators.md).

## Dense numeric lists in UVM40

Use `i32[]` for growable signed integers or `f64[]` for binary64 values.
When the compiler proves every use of a dense literal and its aliases,
the backing uses one, two, four or eight bytes per item according to its type.
The quota still charges 28 bytes per list and eight per item.
This applies to a typed empty literal too. With `--flash-lists on` firmware
keeps the items of a constant literal in flash if the program only reads its
items and length ([firmware option](firmware-guide.md)). The list keeps reference identity
and obeys the managed memory and 65,536 element limits. Its elements cannot
form reference cycles.

```ts
const samples: i32[] = [1, 2, 3];
const alias = samples;
alias.push(4);
const total = samples.map((x, i) => x * 2 + i)
    .reduce((sum, value) => sum + value, 0);
console.log(total, alias.at(-1)); // 26 4
```

The storage proof covers the whole program. A list may pass through variables,
parameters, return values, captures, class fields and object fields:

```ts
class Buffered {
    private readonly values: i32[] = [];
    add(value: i32): void { this.values.push(value); }
    all(): i32[] { return this.values; }
}
function largest(list: i32[]): i32 {
    let best: i32 = 0;
    for (const value of list) if (value > best) best = value;
    return best;
}
const input = new Buffered();
input.add(7);
console.log(largest(input.all()), largest([3, 9, 4])); // 7 9
```

All places that can hold the same list form one set. Every literal and result
that can reach the set must have elements of one numeric type, and every use in
it must be a supported operation. A spread into a numeric array literal, such as
`[...list, 2]`, or into numeric rest arguments copies the elements, so the
source stays compact. The new array of the literal is a list of its own, with
its own proof.

One other use keeps ordinary storage for the whole set. Such uses include
`JSON.stringify` and `JSON.parse`, `join`, `slice`, array destructuring, storage
in a `Map` or `Set`, a tuple such as `[i32, i32]` that is also used as a list, a
call whose target is not known, and native or worker calls. Records keep their
direct fields in a `Map` or `Set`, see below. A literal that spreads a `Set` or
another iterable also makes an ordinary array. Typed arrays, `PackedArray` and
`Buffer` have their own representations.

Lists of records use the same analysis. If only object literals can reach the
set, `list[i].x` in another function reads the field directly. The literals can
differ:

- A field that holds a number in one record and `null`, a text or another type
  of number in the next one gets a slot for any value. The other fields keep
  their numbers.
- The order of the properties makes no difference. Their values are still
  computed in the order of the source.
- A record gets up to four more slots for optional fields such as `y?: i32` that
  another record has or that the program stores later. Each slot takes the memory
  of one value. An empty literal, such as the default in `(options: Options = {})`,
  is a record without any of the fields.
- In a union such as `{ kind: 'a'; x: i32 } | { kind: 'b'; y: f64 }` a number that
  the program only reads behind its test takes no slot in the other records.

The records keep their direct fields in a `Map`, a `Set`, a tuple or a dictionary such as
`Record<string, P>`. `map.get(key)`, `dictionary[key]`,
`for (const [key, record] of map)`, `new Map(pairs)` and `[...map.values()]` hand them on.
A cursor such as `map.entries()` has to stand directly in the loop or the spread. In a
variable it can go anywhere, so its records use general reads. A `Promise` hands on its record
through `await`, `then`, `catch`, `finally`, `resolve`, `all`, `race` and `any`.

If the program lists the keys of the records, for example with
`JSON.stringify`, each record keeps exactly its own keys and order. Fields that
all of them have are still direct.

A function may return a filtered or same-kind mapped copy of its own argument
and still keep the set compact, also if a caller passes the copy back to it.

| Operation | Behavior on the specialized path |
| --- | --- |
| `items[i]` | A direct read checks bounds. A store can replace a present item or append at exactly `items.length`. A write beyond that point fails. |
| `items.at(i)` | Negative indices count from the end. A missing position returns `undefined`. |
| `items.length` | Assignment can truncate the list. Increasing length to create holes fails. |
| `push` and `pop` | A single numeric push can take a direct register operand. `items.pop() ?? 0` can combine the pop and literal fallback. |
| Synchronous `for...of` | The loop reads length again each iteration, so an append or truncation through an alias remains visible. |
| `forEach`, `map`, `filter`, `find`, `findIndex`, `some`, `every` and `reduce` | An arrow function written in the call runs directly in the loop. Each operation snapshots length once. |

### Array callbacks

An arrow or function expression written directly in one of these calls runs
inside the calling function, for any array and also with several statements,
`return` and captured variables. A variable that only such callbacks capture
stays an ordinary local, so `list.forEach(x => { total += x; })` costs the same
as a loop. The callback stays a function if it is `async`, a generator or named,
uses `this` parameters, `arguments`, default, optional or rest parameters,
contains a function or class declaration or JSX, or is very long. A named
function passed as the callback is called once per element.

The operation reads the length once. An element that the callback removes
before its turn is skipped by all methods except `find` and `findIndex`, which
see `undefined` for it. `map` leaves a hole in its result at the position of a
skipped element. The callback methods treat a hole in the same way, whether the
callback is an arrow or a named function. No other operation creates a hole:
the source rules and the checked writes prevent it. The loop has no test for
holes if the storage proof shows that the array cannot have one.

A same-kind `map` over a compact list still produces a compact list if its
callback cannot remove elements and every use of the result allows it.

The [callback analysis](../compiler/number-map.mjs) accepts short expression
arrows over ordinary numeric parameters and literals using `+`, `-`, `*`,
`/` and `%`. These run without any call or check per element.
Seeded reduction evaluates the seed once before reading length and returns
it unchanged on an empty list. A same-kind seedless reduction starts from
the first element and still fails on an empty list.

`map` always produces a separate result. The compiler can inline its callback
even if the result escapes and needs ordinary array storage. A compact result
requires its own proof. An immediate `map(...).reduce(...)` can qualify for
both optimizations and still allocates the mapped list.

See the [list tests](../tests/number-lists.test.mjs), [native comparisons](../tests/number-lists-aot.test.mjs)
and [package operations](spec/package-v40.md) for details.

## Packed and typed array loops

For a simple numeric `map`, SilicTS snapshots the input length and allocates
a distinct result. For a `reduce` with an explicit seed, the native loop
preserves left-to-right order and accumulator width. The first checked access
confirms the view kind, offset and length. A matching fixed view permits direct
loads and stores on later iterations. An empty reduction returns its seed.

```ts
const samples = new PackedArray<f32>(128);
const doubled = samples.map(x => x * 2);
const total = samples.reduce((acc, x) => acc + x, f32(0));
```

A private `const` binding can refer to the same mutable backing store across
direct calls. A handwritten `u32` transform into a fresh packed array can
keep both views in the loop with independent bounds checks. Replacement,
an early capture, an ambiguous alias or an effectful callback can require
ordinary checked operations. See the [map and transform cases](../tests/view-map-aot.test.mjs)
and [reduction cases](../tests/view-reduce-aot.test.mjs).

## Map and Set

A numeric or boolean `map.get(key) ?? literal` can feed native arithmetic
or a branch directly. The literal applies only when the value is nullish.
For a synchronous `for` loop with a single scalar lookup and an invariant
receiver and key, SilicTS may reuse that result for the rest of the loop.
This also works for `map.has(key)` and `set.has(key)`. It evaluates the
lookup the first time the expression runs, so skipped branches and empty
loops perform no lookup. Entering the loop again starts fresh. Mutations,
calls to user code, suspension and changing keys keep per-iteration reads.

For a changing numeric key the fixed compiler can pass a single-use
`number` directly to the native lookup for `Map.get`, `Map.has` or
`Set.has`. The receiver stays live in the owner frame. The lookup still
compares candidate keys, including signed zeros, NaNs and exact integer
keys. Hash equality alone cannot establish a match.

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

For consecutive `number` keys starting at zero, the entry position is the index. No hash slots are allocated. After a middle deletion, lookup uses binary search until the next insertion. Other small maps and sets start with a linear scan. Entry capacity initially grows through 1, 2, 4 and 8. Spare entries count toward the managed limit. If the larger reservation would exceed the budget, the insertion retries with the minimum required capacity. From eight entries, a table that needs hashing builds an index of 16-bit positions when the managed budget allows. Lookups usually take constant time. Collisions still require exact key comparisons. Entries stay in insertion order, so deleting one shifts its successors and repairs the affected index positions. Updating a value keeps its position. Reinserting a deleted key appends it.

A private cursor that returns a projection without growing the charged payload can reuse the owner's storage bound. A quota rejection leaves the cursor in place. A live iterator advances in constant time until a deletion shifts the previous entry. It then uses a binary search over insertion identities to resume in order. For a known built-in source, synchronous `for (const [key, value] of map)` can avoid both the result object and the temporary pair. A direct `keys.next().value` or `keys.next().done` reads the requested field without creating a wrapper. Saving `keys.next()` still creates an independent result object.

Objects, arrays, maps, sets, and iterators share the 1,024-live-container limit and 4 MiB managed payload budget. Tables allow at most 65,536 live entries, with the byte budget usually reached sooner. Clearing a table releases its hash slots and retains the charged entry capacity. Deleted entries do not retain their values. Reference counting releases acyclic values; bounded owner-thread cycle collection handles eligible unreachable cycles. Deferred graphs remain charged, and reset/disposal/panic cleanup releases the owner graph. See [managed memory](memory-stability.md) for collection limits and scheduling.

## Typed JSON input

The compiler builds a schema for a concrete data type. The native decoder checks the wire data before it returns a value. Use `decode<T>` when the caller needs to recover from an invalid message.

```ts
import { decode } from '@silicts/json';

interface Reading {
    id: u64;
    temperature: f32;
    label?: string | null;
}

const reading = decode<Reading>('{"id":9007199254740993,"temperature":23.5}');
if (reading.ok) {
    console.log(reading.value.id, reading.value.temperature);
} else {
    console.log(reading.code, reading.path, reading.offset);
}
```

For binary messages, pass an `ArrayBuffer`, `Buffer` or typed view directly to `decode<Reading>(message)`. The decoder borrows the exact view range and validates UTF-8 without allocating an intermediate string. Invalid UTF-8 returns `syntax` at the first invalid sequence. Offsets are relative to the supplied view. A completed result owns its values independently of the input.

The ID stays exact above the safe integer range of an ordinary number. Integer fields require integer tokens in range. Floating-point overflow is rejected. Omitted optional fields remain absent. Explicit null requires a nullable type. An extra property is checked for valid JSON and skipped by default. For a command that must reject extra keys, use `decode<{ led: boolean }>(text, { unknownFields: 'reject' })`. Options must be literals.

`JSON.parse<Reading>(text)` returns the record directly and throws a catchable `SyntaxError` on decode failure. A recoverable result carries one of `syntax`, `missing`, `kind`, `range`, `duplicate`, `variant` or `limit`, a path and a zero-based UTF-8 byte offset. Diagnostic paths are bounded. Application resource failures remain terminal.

Read a field directly or destructure the fields you need.

```ts
function temperature(text: string): f32 {
    return JSON.parse<Reading>(text).temperature;
}

function logReading(text: string) {
    const { id, temperature: degrees } = JSON.parse<Reading>(text);
    console.log(id, degrees);
}
```

The compiler can return the scalar directly or keep a subset of fields from
a local parse. Renaming a field keeps its original JSON key. A binding
default runs only after the whole input passes validation. Unused fields
still have to match the schema. A malformed
`id`, a duplicate declared key or trailing garbage still throws. Observing
the whole object through enumeration, mutation, a callback or serialization
keeps the full result. [Selective parsing](spec/package-v38.md#selective-typed-parsing)
supports up to 256 fields per projected object. It can follow named
paths, immutable local aliases and literal array or tuple indices up to
the decoder's depth limit. The compact direct plan handles up to 64
fields. Wider schemas use the indexed plan. Reading `items[0].price`
can omit other fields in each item. The decoder still validates every
element, keeps all positions and checks the index when it is read.

The compiler can follow nested named bindings and calls to private
read-only helpers. If a private function returns a parsed object to
several known callers, its decode plan keeps every field any of them
can observe. Unknown callers, escaping values and excessive analysis
work keep the complete result. The host prepares these schema tables
while building fixed firmware. Incoming data still gets checked on
every call, including fields the application never reads.

```ts
interface Packet { device: Reading; sequence: number }

function deviceTemperature(text: string) {
    return JSON.parse<Packet>(text).device.temperature;
}
```

With a required scalar at the end of this path, the decoder can return it
without building either parent object. Invalid data in `sequence` still
throws. Reading the whole child keeps its complete contents. The recoverable
`decode<T>` API retains its ordinary complete result.

An ordered reader for a single leaf can validate siblings directly from
the input, including nested data objects and arrays of scalars. It shares
the input budget across the entire tree. An unsupported shape, key order
or failed check returns to the general decoder with the original input.
The compiler limits generated traversal to four object levels and 64 edges.

Concrete schemas support nested data objects, arrays, tuples, string-keyed records, scalar literals, distinguishable unions and discriminated objects. A late discriminator needs lookahead. Recursive application schemas, class constructors and accessors are unsupported. The compiler rejects unresolved generic arguments. The typed decoder accepts at most 65,536 input bytes, 16 levels, 256 schema values and 16 KiB of decoded string data, including declared fields omitted from a projected result. Dynamic `JsonValue` roots use the smaller limits below.

A typed `Record<string, T>` keeps its keys and values in insertion order.
There is no layout to generate for each new sequence of names. Fewer
than eight keys use a short scan. From eight keys onward the existing
entries hold a hash index. A lookup always checks the full key. Duplicate
names, including escaped equivalents, fail before the second value is
decoded. Updating a key keeps its position. If a program changes a
property descriptor, the object can switch to full descriptors while
keeping its identity, values and logical quota. The firmware builder
selects `json-record` only when a verified schema contains this node.

For eligible flat records with 8–64 fields, the [compiled field plan](spec/package-v38.md#compiled-field-plans)
groups consecutive required `number` fields and identifies optional fields
that can be skipped together. The decoder caches one alternate key order
alongside the declared order. It checks every incoming key, preserves input
order and returns fresh values even when successive messages share a layout.

The decoder reads fixed-width integers in groups of up to nine digits and
checks their range without converting through floating point. Short decimals
use a direct conversion when it preserves rounding and signed zero. Longer
decimals, exponents and fractions that could round twice use the general
parser for the requested precision.

Plain JSON strings of up to six UTF-8 bytes, including short Unicode labels,
fit inside the existing string handle. This avoids a separate allocation per
label and keeps the hash and UTF-16 length available. Resource accounting
still charges the decoded bytes. Longer and escaped strings keep their
existing storage paths.

## Recoverable JSON input

The SDK module `@silicts/json` provides `tryParse(text)`. The legacy `@uvm/json` alias resolves to the same module. It returns `{ ok, value, error }`, allowing a future request handler to reject malformed data and keep serving requests.

```ts
import { tryParse } from '@silicts/json';

const body = tryParse('{"enabled":true}');
if (!body.ok) console.error('Invalid body:', body.error);
else console.log(JSON.stringify(body.value));
```

Successful objects have a null prototype; keys such as `__proto__` remain data. The parser supports plain JSON, including Unicode surrogate pairs. Unsupported lone surrogates, syntax errors, and parser limits produce `ok: false`. There are no revivers or custom object constructors. Validate the resulting value's application-specific shape separately.

The exported `limits` describes the fixed bounds: 16,384 UTF-8 input bytes, a maximum child depth of 8 from root depth 0, and 256 total values including containers. Errors identify a UTF-8 byte offset when applicable. Fatal VM resource/instruction failures remain fatal. Untyped `JSON.parse(text)` still traps on malformed input. Use a concrete schema or `tryParse` for recoverable input.

## Implementation and validation

The simulator interprets the compiled package. LLVM emits native control flow, including eligible sequence loops. General Map and Set operations use the collection support introduced in [UVM14](spec/package-v14.md). [UVM38](spec/package-v38.md) adds checked sequence operations and specialized list storage.

See [compiler comparisons](../tests/collections.test.mjs), [LLVM comparisons](../tests/collections-aot.test.mjs), [runtime collection tests](../runtime/src/collections.rs), [JSON cases](../tests/json.test.mjs), and [JSON LLVM comparisons](../tests/json-aot.test.mjs). They cover Node-observable ordering, identity, mutation, exception/finally behavior, async loop suspension, bounded ownership, and reset/disposal.
