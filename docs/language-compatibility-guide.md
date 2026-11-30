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

Labels, generators and custom iterator protocols remain unsupported.

## Destructuring and object rest

Object bindings and assignments support nested patterns, computed keys, defaults
and a final rest binding. Rest copies the remaining own enumerable string keys
in property order, reads each retained getter once, and creates ordinary data
properties. Inherited and deleted properties are excluded. Symbols are not yet
supported. Null and undefined sources retain the runtime's fatal operand checks;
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
Array assignment consumes supported built-in iterables, including strings by
Unicode code point, arrays, typed/packed arrays, Set, Map and their iterators.
Array *binding* patterns retain the existing indexed-array behavior. Custom
`Symbol.iterator` methods and iterator cleanup hooks are not implemented.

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
Runtime namespaces and generator functions remain unsupported.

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

Const enum references inline their checked compile-time values and emit no enum
object. They can be used in static configuration. Ambient runtime enums need an
executable implementation. Runtime namespace declarations and enum/namespace
merging are not supported. Ordinary objects remain mutable at runtime; enum
types do not create a general object-freezing mechanism.

The [compatibility tests](../tests/language-compatibility.test.mjs) compare the
supported behavior against Node and execute the same packages through LLVM at
O0 and O2. The [feature tracker](feature-status.md) records remaining omissions.
