<!-- SilicTS source type guide. Project license not selected. -->

# Sound source types (S1a)

S1a checks that source types describe the values a SilicTS program can actually
pass, store and return. This is a prerequisite for native lowering to rely on
types instead of repeatedly recovering them from tagged values.

**Integration status:** S1a is integrated into the main working checkout. The
compiler selects the SilicTS standard library and enforces the soundness validator
by default; scoped merge validation is complete. Full-suite and GUI/audio
hardware gates remain. See
[the current checkpoint](plans/NEXT.md) for validation results. A successful
ordinary TypeScript check alone does not establish that the SilicTS validator ran.
The later typed-native execution path and its performance gains are not yet complete.

## What changes at this stage

| Area | S1a | Later work |
| --- | --- | --- |
| Source types | Reject unsafe assignments, assertions, native-kind mixing and invalid narrowing | Extend proofs where useful |
| Standard library | Use the supported SilicTS declarations with `noLib`; expose concrete payloads, closed unions and optional results | Additional APIs as their implementation is supported |
| Bytecode and execution | Keep the existing package and execution machinery | CLI builds use UVM40 with register verification and checked interpretation. Typed call boundaries remain open. |
| Bounds and absence | Reject statically visible holes and unsafe source assumptions | UVM40 checks direct indices, required keys and non-null assertions. General tagged unions remain open. |
| Native performance | Establish prerequisites; no measured MCU speedup is implied | Direct typed native operations, specialized calls and direct eligible storage access |
| Interfaces and JSON | Describe ordinary program values; parsing is an explicit boundary | Typed heap layouts and schema-aware JSON decoding |

The source validator produces diagnostics. It does not add runtime dispatch,
serialize arguments or rewrite interface values into packed structs. Existing
runtime checks and AOT helper calls remain until the later representation and
verification work can safely replace them.

## Select supported declarations, not a host JavaScript environment

The compiler uses [the SilicTS library](../sdk/lib/silicts.d.ts), plus SDK
declarations for numeric types, buffers, timers and native bindings. Browser and
Node declarations are not a substitute for the MCU's supported APIs.

Builtin trust is attached to the actual selected declaration symbols and source
files. Giving an application object a builtin name, merging a foreign declaration
into a trusted builtin, or replacing an SDK declaration through a source overlay
does not grant a native representation.

Application virtual files cannot replace compiler-owned SDK sources, including
the `.ts` files that define native handle types. Native descriptors also verify
the exact contents of their selected source files; foreign declarations cannot
augment those binding contracts. These checks run during compilation.

`any` is rejected whether it is written explicitly, inferred, introduced through
JSDoc, or supplied by a dependency declaration. `unknown` is also rejected, including nested payloads
and unresolved inferred values. Use concrete types, resolved generic call contracts or explicit
closed unions. The compiler may use unresolved placeholders during analysis, but
it must resolve or diagnose forbidden top types before emission. Declared symbolic
generic parameters remain valid during source analysis; representation-specific
monomorphization belongs to the later typed-native stages.

## Keep numeric kinds explicit

Use [global machine types](numeric-types.md) in application and SDK code.
TypeScript rejects `number`, `any` and `unknown` annotations. The compiler
infers a type where it can, and asks for an annotation when the writes
to a binding leave its representation ambiguous.

```ts
let level: u8 = 255;
level++;                      // wraps to 0
const widened = level + 1;    // int
const ratio: f32 = 3.0 / 2;   // 1.5
```

Scalar assignment and argument conversion follow the numeric rules. Mutable
storage and callback signatures keep their declared element and parameter types.
Use a checked conversion at an external boundary. Warning settings have no
effect on code generation.

## Narrow once at a boundary

`JSON.parse(text)` returns the closed `JsonValue` union. Use `JSON.parse<T>(text)` for a concrete data schema, or `decode<T>(text)` from `@silicts/json` for a recoverable result with an error path and byte offset. An `as` assertion cannot validate the input. For dynamic requests, `tryParse` returns a bounded `JsonValue` and object lookups include `undefined`. See [typed JSON input](collections-guide.md#typed-json-input).

General `JSON.stringify` can return `undefined`. Check that result before
passing it to a string-only transport. Thrown values and Promise rejections must satisfy the concrete `Error` protocol:
readonly string `name` and `message`. String/number and nonconforming object rejections and
no-argument `Promise.reject()` are rejected. Custom classes retain their identity;
use `instanceof` before accessing class-specific members.

Validation belongs where untrusted data enters. Once a value has been validated,
keep and pass the typed value directly. No JSON round trip is needed between
ordinary functions.

Assertions are accepted for safe upcasts and `as const`. The validator also
has bounded local proofs for known class origins and compatible immediate
common-member use. It does not treat the pruning analysis as a complete
whole-program proof. Prefer an explicit `instanceof` branch when selecting a
particular class. Chaining `as unknown as T` cannot make an unsafe cast safe.

User-written type predicates and assertion functions need bodies the validator
can prove. A return annotation such as `value is Command` is not itself proof.
Overload signatures likewise must agree with the implementation; trusted
external/native declarations are an explicit compiler contract.

## Snapshot mutable reads

A call, `await`, `yield` or store may invalidate a proof about a mutable
property or a captured mutable variable. Re-reading a getter can produce another
value even without a call in between. Copy the value into a local before checking
and using it:

```ts
interface Reply { text?: string }

function printReply(reply: Reply): void {
  const text = reply.text;
  if (text === undefined) return;
  console.log(text.length);
}
```

A `const` binding stabilizes that local reference; it does not freeze the object
or its fields. After suspending, retain a snapshot only when that is the intended
behavior. If the operation needs the latest state, read and validate a new
snapshot after the suspension.

A test may read the value again without a copy. Conditions, `===`, `!==`,
`typeof`, `!`, `switch` and the left side of `??` and `||` always look at the
value that is there, although TypeScript still shows the type from before the
call:

```ts
class Pump {
  level: i32 | undefined = 3;
  update(): void { this.level = undefined; }
  report(): i32 {
    if (this.level === undefined) return 0;
    this.update();
    return this.level ?? -1; // -1
  }
}
```

After such a test the field has its narrowed type again. Without a test the
value can still go to a place that accepts all its types: an argument, a result,
a variable, a field or a list element of type `i32 | undefined`, text in a
template, or an optional chain such as `this.pump?.stop()`. The compiler reports
every other use, such as `this.level + 1`, because TypeScript shows the wrong
type there. A copy of the outdated value, `const { level } = this` or
`const level = this.level`, needs a test as well, also in a closure that reads
the copy later. So does the result of an expression with such a value:

```ts
this.update();
const level = this.level ?? other; // `other` can be undefined
return level + 1;                  // error
```

The compiler follows the value along every path of a function: branches, loops,
`switch`, labels, `try` and `finally`. A test proves something only on the paths
where it decided. A store proves the type of the stored value. A comparison with
an outdated value proves nothing, and a `switch` over one needs a `default` when
its clauses do not name every declared type.

Only code that can write the value counts. A call can reach a write through
other functions, a getter or setter, an iterator, a constructor, a decorator or a
callback. `f.call()` and `f.apply()` run `f`. A read through an interface, a base
class or a type parameter can run the getter of every class that fits. A call of
an unknown function, `await` and `yield` can reach every
write in the program. Fields are told apart by name. A field that nothing writes
after construction keeps its type, and so do names in a `const` pattern.

## A number on the left of `&&`

`count && text` is the text only when `count` is not 0. TypeScript leaves the 0
of a machine number and the NaN of a float out of the type. The compiler adds
them: the result works in conditions, in text and in places that accept a number,
and another use needs a test first.

```ts
function label(count: i32, text: string): string {
  const shown = count && text; // 0 or the text
  // return shown;             // error
  return typeof shown === 'string' ? shown : 'none';
}
```

`count > 0 ? text : 'none'` says the same without the number. In a condition the
operands of `&&`, `||` and `!` can have different types. `0` and `NaN` count as
false for every number type.

## Call `toString` yourself

Text of an object is `[object Object]`. The runtime calls no method of the
object, so the compiler rejects `String(point)`, `${point}`, `'at ' + point` and
`points.join()` when the class has its own `toString`. Write
`point.toString()`, or `points.map(point => point.toString()).join()`.

## Declare names of a `switch` where they are used

A clause of a `switch` can run without the clause before it. A `let`, `const`,
`class` or `enum` declared directly in one clause cannot be used in a later one,
not even in a closure. Declare it before the `switch`, or give each clause its
own block.

## Mutable storage must keep its element and field types

Mutable fields, array elements and index signatures are invariant. A writable
`u8[]` cannot become a writable `int[]`, and a writable container of one
class cannot become a container that accepts arbitrary base-class values.

Readonly views can widen where their read operations are safe, but they cannot
be assigned back to a mutable view. Readonly is a source access restriction,
not a runtime deep freeze. Nested mutable storage still has its own rules.

A new list or record can go to a wider place, because nothing else reads it yet:

```ts
interface Row { size: { w: i32 } | null }
const rows: Row[] = [];
const row = { size: { w: 4 } };
rows.push(row);
```

`row` is now a second name for the same record. The program is valid as long as
`row` cannot read a value that its own type does not show. If the program also
runs `rows[0]!.size = null`, a later `row.size.w` is an error at the `push`.
Declare `const row: Row` then, and test `row.size !== null` directly before each
read.

A store through a union must fit every type of the union, because another name can know
the value as only one of them:

```ts
type Reading = { kind: 'temp'; value: f32 } | { kind: 'text'; value: string };

function clear(r: Reading): void {
	if (r.kind === 'text') r.value = ''; // correct
	// r.value = ''; without the test is an error
}
```

A test of the same field also works, such as `typeof r.value === 'string'`. A store into
`kind` is an error too if the new kind needs a field with another type. Make a new record
instead. The same rules hold for `r.count++`, `Object.assign` and a store through a key
such as `'a' | 'b'`.

A list of literals without a written type accepts every value that one of its literals
shows, because no name knows such a record as one type alone:

```ts
const rows = [{ id: 1, value: 2 }, { id: 2, value: null }];
rows[0]!.value = null;
```

The store is an error if a test of one field hides a type of another field:

```ts
const samples = [{ value: 5, time: 10 }, { value: null, time: null }];
// samples[1]!.value = 7;             // error
for (const s of samples) {
	if (s.value !== null) console.log(s.time); // shown as a number
}
```

Write the type of the list, such as `{ value: i32 | null; time: i32 | null }[]`. Then the
store is correct, and `s.time` needs a test of its own.

Method and setter parameters are checked contravariantly. An implementation must
accept everything promised by its public signature. Optional/default parameter
capabilities cannot be dropped when assigning functions. Do not hide a mismatch
with an assertion.

Use explicit dictionary types. A fixed-field object is not implicitly a
dictionary accepting every possible string key:

```ts
interface Headers { [name: string]: string | undefined }
const headers: Headers = Object.create(null);
headers['content-type'] = 'text/plain';

const contentType = headers['content-type'];
if (contentType !== undefined) console.log(contentType);
```

`Object.create` accepts only `null`. `Object.assign` must preserve the
destination's writable types; it is not an escape from field or index checks.
`call` and `apply` compare each argument with the parameter of the function. A generic
function needs a direct call if the arguments share a type parameter that holds numbers.
A callback that returns a new list or record needs a written result there, such as
`run.call(undefined, (): i32[] => [1, 2])`.

## Native carriers and class instances need real origins

`Uint8Array`, `Buffer`, `PackedArray`, `Map`, `Set`, `Date`, `RegExp`
and other native carriers represent actual backing storage or runtime objects.
An object with similarly named methods and fields cannot be passed as one.
Construct the genuine value or use the SDK factory that returns it.

The same distinction protects native method projection: a fabricated Canvas-like
object must not be treated as a native Canvas handle. Native binding descriptors
identify their parameters, results and receiver contracts; those declarations
do not excuse unsafe application assignments.

Class instances are nominal. Construct them through their class rather than
assembling a structurally similar object. TypeScript still joins the types of
new lists, records and choices by their members, so an editor can show one class
for a list that holds two similar ones. Each call runs the method of the actual
object. Prototype mutation is rejected.
Initialize fields before exposing `this`; definite-assignment assertions
(`field!:` or `let value!:`) are not initialization. Constructors must not
dispatch through overridable methods before their initialization guarantees hold.
A constructor can use a getter or setter of its own class. A subclass can
override that accessor, but its code then runs before the fields of the
subclass have values. So the compiler reports the use if the override reads
such a field or passes `this` on. The same rule holds for each member that
the accessor or a private helper of the constructor uses.

Keep a receiver when handing a method to a callback:

```ts
class Counter {
  value = 0;
  increment(): void { this.value++; }
}

const counter = new Counter();
const callback = () => counter.increment();
```

Extracting `counter.increment` loses the `this` relationship and is rejected
when the method requires it. Native/interface methods may have stricter receiver
requirements than a structurally similar function.

## Methods and writable callbacks

A method declaration fixes the member for that class. Use `extends` and
`override` to customize behavior in a subclass. Use a function-valued field
for a handler that the application changes while running.

```ts
class Base {
  run(n: int) { return n + 1; }
  onResult: (value: int) => void = () => {};
}
class Child extends Base {
  override run(n: int) { return n * 2; }
}

const operation: Base = new Child();
operation.onResult = value => console.log(value);
operation.onResult(operation.run(3)); // 6
```

Assigning to or deleting `operation.run` is rejected, including through a
prototype, an alias or a computed key. This also applies to object literal
method syntax and interface method signatures. A writable alias cannot
introduce an optional property that could overwrite a hidden method. Declare
the optional field on the original type or create a fresh record.

The UVM40 compiler can use the construction site above to select
`Child.run`. A parameter typed as `Base` may hold any valid subclass, so a
call through that parameter retains dispatch. Methods using `super` and
decorators retain their class environment.

## Absence, arrays and asynchronous values

Prefer optional-result APIs when absence is expected:
`at`, `get`, `find`, `pop`, `shift`, optional properties and `?.`.
RegExp captures can be `undefined`; check each capture that may not participate.

`Array.isArray` narrows the array members of an explicit union while preserving
their declared element types. It does not erase an element type or permit writes
through a universal value type.

Sparse literals, deleting array elements and length-only allocation without
filling are rejected. An array length may only shrink. A program can set it to
0, to itself or to itself minus an integer literal (`list.length = 0`,
`list.length--`, `list.length -= 2`, `list.length = list.length - 2`). This
rule also holds for `list['length']`, a constant or enumeration key, patterns,
loop targets, `Object.assign(list, { length: 0 })` and JavaScript modules.
A key of a type such as `0 | 'length'` can name the length too, so
`list[key] = 9` needs a test first, for example `key !== 'length'`. With
`list[key] = 0` or `list[key]--` no test is needed, also not for the `0` of an
`f64[]`. An `i8`, `u8`, `i16` or
`u16` cannot hold every length, so a list of these numbers accepts only
`list[key] = 0` without a test. Records, classes and dictionaries can use the
name `length` freely.
The result of a regular expression is an array and follows the same rule. It
fits a record type such as `{ readonly length: i32 }`. A `{ length: i32 }` takes
it only if the program never stores into the `length` of a record.
A read through such a key has one number type: the usual type of an element and
an `i32`. For a `u8[]` or a `string[]` it is `i32`, and for an `f64[]` it is
`f64`. A tuple counts all its numbers, so a `[i32, u32]` gives an `i64`. A
constant tuple counts its values, so `[8, 12.5, 16] as const` gives an `f32`.
If no type holds all numbers, as for an `i64` and a `u64`, a calculation needs a
test of the key first. In a generic function such as
`get<T>(list: T[], key: 0 | 'length')`, `list[key]` returns the element or the
length without a change.
`const { [key]: value } = list` has the same type, and a default such as
`{ [key]: value = 0.5 }` widens it to an `f64`. An assertion can name
another one for a list without numbers, as in `texts[key] as string | f64`. A
typed array needs a test of the key first. A test of the element such as
`list[key] !== null` ends at a store or call that can change the list. Nothing
can change a text, so a test of `text[key]` stays valid.
With [UVM40](spec/package-v40.md), a direct `list[i]` outside the array traps.
Use `list.at(i)` for an optional result. A write at exactly `list.length`
appends one element. A write beyond it traps. Fixed-size views cannot append.
A failing `x!` or missing required index key stops execution and bypasses
application exception handlers. Validate external data before using it.
Normal package selection retains the earlier execution semantics.

Async APIs use genuine Promises. An arbitrary object with a `then` method
cannot be awaited, resolved or returned as a Promise contract. Iterator and
generator declarations keep their yield, return and input types separate;
`yield` receives `TNext | undefined`. A `void` result is discarded work,
not a value that can be narrowed and consumed.

## Migration and remaining limits

Fix the value contract instead of adding assertions or runtime wrappers:

1. Replace `any` and `unknown` with concrete types, resolved generics or a closed domain union.
2. Convert numeric kinds explicitly at real representation boundaries.
3. Add optional dictionary results and check missing entries.
4. Preserve receivers and stabilize mutable reads with local snapshots.
5. Construct genuine native carriers/classes and validate external data.
6. Check with the SilicTS compiler or project checker; editor
   TypeScript diagnostics alone do not cover its additional relation.

The validator deliberately rejects some patterns without a complete proof,
including complex overload correlations, some generic conditional/tuple-rest
relations, arbitrary record provenance and broader class casts. Report a reduced
example rather than weakening the contract.

Generic defaults still have conservative rejection cases: inferred native arithmetic
through a generic default can reach an unsupported lowering path, and generic
inference does not yet expand tuple-spread arguments. These fail compilation;
they do not fall back to erased or unchecked native values.

Typed JSON decoding, typed heap records, native scalar call boundaries, direct
packed-buffer loops and removal of interpreter-style operation helpers remain
separate implementation stages. The proposed rule that object spread copies
only statically declared fields is still an open design decision; S1a does not
establish that behavior.

Performance must be measured after the execution changes: CPU time and
responsiveness first, RAM/stack second, firmware plus assets third. Source
acceptance and compile-only checks cannot substitute for MCU measurements.



## Project checks and typed catch bindings

Run `npm run typecheck` (or `node tools/typecheck.mjs --project tsconfig.json`).
It uses the same compiler-owned catch projection and soundness rules as a build.
A catch binding has the concrete Error protocol only because every accepted
throw/rejection producer is checked. The binding directly refers to the existing
caught value; no Error wrapper, constructor, serialization or runtime type check
is added by the projection. Source-written definite-assignment assertions remain
rejected.

Stock TypeScript/VS Code does not understand this SilicTS catch rule and can
still report a catch binding as unknown. The SilicTS build/project checker is
authoritative; an editor integration is still pending. Do not silence editor
errors with `any` or `as Error`.

The Error migration also adds a real readonly `name` field to `HttpError`.
That class now satisfies the same concrete error contract as `FsError`; this is
an instance-layout change, not a declaration-only change.
