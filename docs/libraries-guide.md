# Writing source libraries

SilicTS compiles reusable TypeScript and supported JavaScript source into the same `.uvm` package as the application. The interpreter and LLVM AOT share the implementation. Adding a protocol parser, event emitter, or class requires no library-specific compiler branch.

## Try the examples

```sh
npm run build:libraries
node tools/silicts.mjs run out/libraries.uvm --headless
node tools/silicts.mjs build examples/classes/src/main.ts --target desktop -o out/classes.uvm
node tools/silicts.mjs run out/classes.uvm --headless
```

The [source-library example](../examples/libraries/src/main.ts) uses a [generic event emitter](../examples/libraries/src/event-emitter.ts) and a [binary packet codec](../examples/libraries/src/protocol.ts). The codec checks CRC-16/CCITT-FALSE against the `123456789` test vector, validates frames, and returns independent payload arrays. Subscriptions return an idempotent unsubscribe function, and dispatch handles listeners being added or removed.

The [class example](../examples/classes/src/main.ts) covers independent instances, inheritance, private fields, getters/setters, auto-accessors, modern decorators, and captured receivers. See the [class guide](classes-guide.md).

For a hardware library, configure resources in the entry and pass an opaque handle to an imported function. The [bus-library guide](bus-libraries-guide.md) demonstrates a TMP102 driver with I2C repeated-START transfers. Opening resources and registering hardware callbacks remain entry-level operations; protocol logic can live in reusable functions and instances.

## Supported source patterns

```ts
interface Reading { value: number; unit: string }

export function summarize(readings: Reading[], options: { scale?: number } = {}) {
	const scale = options.scale ?? 1;
	const values = readings.map(reading => reading.value * scale);
	return { count: values.length, values };
}
```

- Ordinary records use shared field layouts where eligible; see [in-memory objects](object-layout-guide.md). Interface annotations and ordinary function calls do not serialize objects.
- Ordinary records and arrays have reference identity. Assignment aliases the same container; explicitly copy for independent storage. Missing properties return `undefined`, distinct from `null` in UVM13.
- Functions support optional/default/rest parameters, binding patterns, generic signatures, and overload declarations with an implementation. Nested named declarations use lexical-block hoisting and preserve captured lexical initialization checks. Runtime operations must still belong to the supported subset. Type assertions, `satisfies`, and non-null assertions erase; they do not validate values or grant native capabilities.
- Object rest bindings and destructuring assignments, `do...while`, labels/labelled `break` and `continue`, and ordinary/const enums are supported. See [language compatibility](language-compatibility-guide.md) for evaluation order, iterable limits and enum initialization rules.
- Conditions use JavaScript truthiness. Logical operators return their selected operand; `??` tests only null/undefined. Optional chains skip unevaluated keys/arguments. Ordinary `number` bitwise operations use JavaScript's 32-bit conversions; [native integer types](numeric-types.md) retain their declared width.
- `for await...of` in async functions or application entry awaits values from arrays, Unicode strings, numeric typed arrays, PackedArray, Buffer, Map/Set and their built-in iterators. It retains per-iteration bindings, finally unwinding and async close ordering; custom sync/async iterator protocols and synchronous generators are also supported. See [async iteration](async-guide.md#async-iteration).
- Array operations include indexing/length, push/pop, shift/unshift, slice/splice, concat/join, search, reverse, supported callback methods, and built-in keys/values/entries iteration. Custom iterator protocols are supported; arbitrary named array properties and sorting remain limited. See [collections and control flow](collections-guide.md) for Map, Set, switch and enumeration.
- Core string operations include UTF-16 lengths/indexing, character codes, substring/slicing, search, trimming, case conversion, splitting, literal replacement, and repeat. Basic `Math`, number conversion, and plain-data JSON operations are available. This is not the full ECMAScript standard library.

## Modules and existing packages

Local implementations may be `.ts`, `.tsx`, `.js`, or `.mjs`. Named/default imports and exports, named re-exports, and namespace member access resolve through the source graph. Imported modules initialize once in dependency order before the entry. Import cycles, CommonJS `require`, dynamic imports, and general Node/browser APIs remain unsupported.

TypeScript resolution finds implementations, including suitable source package entries. A package that resolves only to declarations does not provide executable code. A `.d.ts` file, successful installation, or editor check does not establish compatibility. JavaScript source needs sufficient inferred/JSDoc types for supported operations; arbitrary `any` is not a compatibility escape hatch. Test candidate packages individually.

Native hardware and C/C++ APIs still require trusted binding definitions. Matching an interface shape or inventing a method with the same name cannot forge a hardware capability.

## Standard library subset

| Area | Supported operations |
| --- | --- |
| Arrays | Indexing/length, `push`, `pop`, `shift`, `unshift`, `slice`, `splice`, `indexOf`, `includes`, `join`, `reverse`, `concat`, `map`, `filter`, `reduce`, `forEach`, `some`, `every`, `find`, `findIndex`; `Array.isArray` |
| Objects | Properties, computed keys, methods/accessors, spread, `in`, `delete`, `Object.keys`, `assign`, `create` with a prototype, `getPrototypeOf`, `setPrototypeOf`, `hasOwn` |
| Strings | Length/indexing, `charAt`, `charCodeAt`, `slice`, `substring`, `indexOf`, `includes`, `startsWith`, `endsWith`, `trim`, `toLowerCase`, `toUpperCase`, `split`, literal `replace`, `repeat`, `String.fromCharCode` |
| Math | `abs`, `floor`, `ceil`, `round`, `trunc`, `min`, `max`, `sqrt`, `sign`, `sin`, `cos`, `tan`, `log`, `exp`, `clz32`, `pow`, `imul`, and standard numeric constants |
| BigInt | Global `bigint`/`n` literals, `BigInt`, exact arithmetic and comparisons, radix `toString`, `asIntN`/`asUintN`, copied thread values; bounded to 4096-bit magnitudes. See [BigInt](bigint-guide.md). |
| RegExp | Build-time literal/static-string compilation; `test`, `exec`, mutable `lastIndex`, source/flag reads; string `match`, `search`, `replace` (templates/synchronous callbacks), `split`; `g`, `i`, `m`, `s`, `y`. Bounded syntax and UTF-16 results; see [regular expressions](regexp-guide.md). |
| Conversion | `String`, `Number`, `Boolean`, `parseInt`, `parseFloat`, `isFinite`, `isNaN`, and the corresponding supported `Number` static methods |
| JSON | Plain-data `parse` and `stringify`, typed `JSON.parse<T>`, and recoverable `decode<T>` with optional Base64 fields |
| Functions | Ordinary calls, receiver-aware methods, `call`, `apply`, supported array spread calls; `bind` is not implemented |

These are bounded operations on supported value kinds, not full ECMAScript coercion or reflection. For example, array sorting, iterator helper methods, regex `matchAll`/`replaceAll`, general Symbol construction, and JSON accessors are not implemented. Invalid built-in operations generally trap. [Typed JSON parsing](collections-guide.md#typed-json-input) supports both catchable errors and result values. Promise chaining/combinators have their own [async contract](async-guide.md).

## Binary fields in typed JSON

Import the `Base64` type from `@silicts/json` to turn a Base64-encoded JSON string into a mutable `Buffer` during decoding. Both `decode<T>()` and `JSON.parse<T>()` use the same schema.

```ts
import { decode, type Base64 } from '@silicts/json';

interface Packet {
    payload: Base64;
}

const packet = decode<Packet>('{"payload":"AAEC/v8="}');
if (packet.ok) {
    const bytes = packet.value.payload;
    console.log(bytes.length, bytes.readUInt8(4)); // 5 255
} else {
    console.log(packet.code, packet.path, packet.offset);
}
```

Pass JSON text as input. Standard Base64 padding is required for incomplete groups. Whitespace, URL-safe characters and nonzero padding bits produce a `range` error. A field declared as `string` keeps the encoded text. Decoded bytes share a 16 KiB allowance with strings and record keys. See [UVM38 schema limits](spec/package-v38.md#compiled-json-schemas).

For switches with four to 32 distinct short string literals, the compiler can select a case using one table lookup and an exact byte comparison. Write an ordinary `switch` statement. Fallthrough, labels, `break` and `default` behave as usual.

## Ownership and limits

Objects, arrays, prototypes, and class state use bounded reference-counted storage. Acyclic values are reclaimed when their references are released. A bounded owner-thread collector reclaims unreachable managed cycles at allocation-pressure boundaries. Deferred oversized/borrowed graphs remain charged; unresolved Promise-adoption obligations are conservatively retained. Reset, disposal and fatal cleanup invalidate the entire owner's managed graph. Avoid retaining a subscription or callback that unnecessarily keeps its owner alive. See [memory stability](memory-stability.md) for limits and diagnostics.

At most 1,024 ordinary containers may remain live, and arrays are limited to 65,536 elements. Container storage shares the 4 MiB managed-value quota with binary memory and other retained values. The 32-frame and 32-argument/capture bounds remain. These limits do not imply that a particular microcontroller has that much RAM.

Strings use valid UTF-8 storage with UTF-16 indexing. Operations producing lone surrogates reject them. JSON supports plain data, without replacers, revivers, spacing, custom `toJSON`, or invoking accessors. Invalid built-ins retain the fatal-trap policy; explicit source throws remain catchable.

Mutable objects/arrays are not scalar reactive `state` values. Reads that could invoke getters or observe mutable collections remain excluded from pure UI bindings. Use supported scalar state to drive retained widgets.

The [UVM13 contract](spec/package-v13.md) defines encoding, shared operations, verification, and memory policy. See the [feature tracker](feature-status.md), [source tests](../tests/library.test.mjs), [class comparisons](../tests/class-libraries.test.mjs), and [native comparisons](../tests/library-aot.test.mjs).

Loose `==`/`!=` comparisons now support scalar conversions and ordinary object coercion hooks. See [loose equality](loose-equality.md) for exact native integers, null prototypes and reactive-binding limits.
