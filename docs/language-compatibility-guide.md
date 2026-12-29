# Source-language compatibility

SilicTS compiles these constructs into the same verified `.uvm` instructions used
by the interpreter and LLVM firmware path. They add no JavaScript engine or
runtime source evaluation. Existing call depth, register, allocation, cancellation
and optional instruction-budget limits still apply.

## Loops

`do...while` executes its body at least once. A `continue` evaluates the condition;
a `break` skips it. Both preserve enclosing `finally` cleanup. Async functions
and the module entry may await in either the body or condition.

```ts
let attempts = 0;
do {
	attempts++;
	await Promise.resolve();
} while (attempts < 3);
```

Labels and labelled `break`/`continue` preserve loop targets and enclosing cleanup. Custom `Symbol.iterator`/`Symbol.asyncIterator` protocols and synchronous generators are supported; see [iterators and generators](iterators-and-generators.md). Async generators remain unsupported.

## Destructuring and object rest

Object bindings and assignments support nested patterns, computed keys, defaults
and a final rest binding. Rest copies the remaining own enumerable string and
supported Symbol keys in property order, reads each retained getter once, and
creates ordinary data properties. Inherited and deleted properties are excluded.
Null and undefined sources retain the runtime's fatal operand checks;
this does not introduce catchable built-in JavaScript errors.

```ts
const { name, ...options } = { name: 'sensor', pin: 7, enabled: true };
let first = 0, second = 0;
[first, second] = [second, first];
({ pin: first } = options);
```

Assignment evaluates the right-hand side once and returns that original value.
Computed keys and target receivers evaluate in source order, before their
corresponding getter/default reads. Defaults run only for undefined values.
Array bindings and assignments consume supported synchronous iterables, including
strings by Unicode code point, arrays, typed/packed arrays, Set, Map, their
iterators and custom `Symbol.iterator` methods. An unfinished iterator is closed
after a fixed-length pattern or an abrupt binding/default failure; rest consumes
it to completion. Async protocols are used by `for await...of`, not destructuring.

An object pattern reads a built-in value like an ordinary property access. For
example, `const { size } = map`, `({ length: n } = 'hello')` and
`const { byteLength, byteOffset } = view` use the operations of `map.size`,
`'hello'.length` and the view. This applies to strings, arrays, tuples, Map, Set,
typed arrays, Buffer, DataView, ArrayBuffer, Error and RegExp values in every
position of a pattern, including parameters, `for...of` heads and `catch`.
A numeric key of a list, as in `({ 0: first } = list)`, reads that element and
converts it like `first = list[0]`.
A pattern can also read number, string and Boolean fields of a record that
configures a resource, as in `const { gain } = config` beside
`gpio.output({ pin: config.led, initial: false })`. The program must not change
or pass on such a record.
These forms are source errors:

- a member that is a built-in operation for only some types of a union, such as
  `size` of `Map | Set`, or `length` of `string | { length: int }`; narrow the
  value first
- a rest binding of a built-in value
- a numeric key on a typed array, such as `const { 0: a } = bytes`; use an array
  pattern or an index
- a method, such as `const { get } = map`
- a namespace or constructor, such as `const { PI } = Math`

The first rule also applies to ordinary access. A built-in value does not match
a record type that has one of its members: a function with the parameter
`{ readonly size: int }` accepts a class instance or a record, but not a Map.
Declare the parameter as `ReadonlyMap`, or pass `{ size: map.size }`. Protocol
types such as `Iterable<T>` accept every value that implements them.

Native numeric targets retain their checked conversions and exact primitive
representation. Convert primitive sources explicitly with `Number(value)` before
assigning them to ordinary `number` variables.

## Nested named functions

Nested declarations are hoisted to their lexical block. Each block activation
creates its own function identities and shared capture cells. Calls may appear
before declarations; self/mutual recursion, later initialized lexical captures,
async declarations and per-iteration environments work. Reading a captured
`let`, `const` or class before initialization triggers the existing fatal TDZ
check. Function bodies still obey the normal bounded call-depth policy.

```ts
function counter(initial: number) {
	return next;
	function next() { return ++initial; }
}
const next = counter(0);
console.log(next(), next());
```

Functions declared directly as an `if` or loop body require an explicit block.
Runtime namespaces and async generator functions remain unsupported.

## Enums

Ordinary enums initialize runtime objects in declaration order. Numeric members
create reverse mappings; string members do not. Computed initializers run once
per declaration execution. Merged declarations extend the same object. Local
enums have independent objects for each activation. Source imports, reexports and
namespace-qualified enum references preserve object identity.

```ts
enum State { Idle, Active = 4, Failed }
enum Protocol { Name = 'device', Version = 1 }
const enum Flags { Ready = 1, Busy = Ready << 1 }
console.log(State[4], Protocol.Name, Flags.Busy);
```

A read such as `State.Active` or `Protocol['Name']` is a constant. The program has
an object for an enum only if it uses the enum in another way: with a key that is not a
constant, as a value, in `Object.keys` or `for...in`, in a script, or with an initializer that runs. A
read before the declaration has run gives the value, like the read of any other
constant. Constant members can be used in static configuration, also those of a
`const enum`, which never has an object. Ambient runtime enums need an
executable implementation. Runtime namespace declarations and enum/namespace
merging are not supported. Ordinary objects remain mutable at runtime; enum
types do not create a general object-freezing mechanism.

A constant in square brackets, such as `LABELS[Mode.Heat]`, `{ [Mode.Heat]: 'warm' }` or
`row[NAME]` with `const NAME = 'name'`, names a field and costs the same as `LABELS.heat`.

The [compatibility tests](../tests/language-compatibility.test.mjs) compare the
supported behavior against Node and execute the same packages through LLVM at
O0 and O2. The [feature tracker](feature-status.md) records remaining omissions.
