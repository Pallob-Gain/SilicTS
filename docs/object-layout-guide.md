# In-memory objects and native field access

SilicTS interfaces describe source types. An interface annotation does not cause
JSON encoding, and passing an ordinary object to a function does not copy it into
a JSON string. Objects have reference identity: assignment, parameters and return
values can refer to the same object. Async suspension retains those references.

`JSON.parse(text)` constructs values from text. `JSON.stringify(value)` produces
text when requested. Those explicit operations remain separate from object
storage and function calls. Versioned native metadata replies now construct
bounded owned records directly; older JSON-text binding versions remain
compatible. SSR deliberately makes an isolated data snapshot in memory before
rendering. Neither boundary changes ordinary argument passing or network wire
formats. See [native replies](native-async-guide.md#typed-metadata-replies) and
[SSR snapshots](ssr-guide.md).

## Fixed JSON readers and writers

The firmware builder can generate an ordered reader for a verified flat
schema. It checks each UTF-8 key and scans integers up to 32 bits using
32-bit arithmetic. A miss returns to the full decoder for validation,
diagnostics, and any required object construction.

For `JSON.stringify`, AOT follows verified record types, local construction,
and direct `JSON.parse<T>` results through copies. An ordered layout of up
to eight fields can receive a generated writer. The output path borrows
the live descriptor and its payload together. It reads scalar fields at
their native widths and visits reference fields recursively. Floating-point
output uses the original precision and appends to the output string.

A changed shape, an index-like key, or a key requiring escapes keeps ordinary
enumeration. Larger ordered records use a shared writer. All paths preserve
key order, string escaping, cycle detection, nesting limits and byte limits.
These choices require no new package section.

## Packed scalar records

UVM34 can carry a checked layout hint for an eligible plain object literal.
Its fields use actual-width native storage: u8/i8, u16/i16, u32/i32, u64/i64,
f32/f64, binary64 `number`, and Boolean. Each object owns one naturally aligned
scalar block, with no tagged `Value` stored per field. Immutable names, kinds and
offsets are shared by all instances constructed from that layout.

```ts
interface Sample { count: u32; gain: f32; active: boolean }
const sample: Sample = { count: u32(0), gain: f32(1), active: true };
const alias = sample;
alias.count = sample.count + u32(1);
```

An annotation or assertion supplies a candidate, never permission to coerce an
actual value. Construction checks each field's runtime kind and insertion order.
Fields become visible only when their ordinary assignment executes. Missing
fields are still missing. A mismatched kind, additional field, accessor,
descriptor change or deletion falls back to general property storage in place.
Aliases retain the same object identity and see the actual value. Changing a
field back to a scalar does not repeatedly repack and unpack the object.

One layout has 1–64 unique nonempty field names, at most 4096 UTF-8 name bytes,
and at most 512 bytes of derived aligned scalar storage. A package has a separate
64 KiB static layout-metadata limit. Runtime application storage quotas retain
the previous object and per-initialized-field charges; static layout descriptors
are not repeatedly charged as managed register payloads. Reserving the bounded
scalar block does not make not-yet-initialized properties observable.

This is a private runtime representation, not a C ABI declaration. No native
library may reinterpret an application object as a struct pointer. Native struct
bindings need their own explicit ABI contract. JSON input needs validation at
the boundary. Class specialization requires separate evidence about construction,
member lookup and observable identity.

## General compact records

Objects without an eligible packed hint may still share immutable property names
and keep contiguous tagged slots. Getters, setters and descriptor behavior use
general properties. Their shared shape cache remains bounded at 64 fields per
layout, 512 layouts, 64 KiB of tracked metadata and 64 recently used references.
Exhausting an optimization cache falls back to general storage.

Class instances and `Object.create` results start with shared layouts too. An
own plain data slot shadows every prototype property, so a slot hit returns what
the prototype walk would. Defining an accessor or a non-default descriptor,
deleting a property or changing the prototype moves the object to general
storage; prototype accessors and read-only prototype properties still reject
ordinary stores. The empty layout keeps up to eight recent first-key
transitions. When the cache is full of live layouts, failed pruning backs off
exponentially, up to 1,024 appends, so new objects fall back to general storage
without rescanning the cache each time; once layouts are released, a later
prune reclaims them.

The owner-local access cache is allocated lazily and holds 16 entries. It caches
layout identity and a slot index, checks the current key and initialized prefix,
and never retains an application object. Exact-kind checks guard native reads
and writes. A layout identity cannot bypass field validation, including if a
previously freed metadata allocation's address is reused.

## Native property calls and numeric helpers

The LLVM compiler recognizes verified ordinary property helpers. Eligible own
scalar access avoids constructing their managed call frames. Packed fields can
move exact bits directly into native locals, and same-kind stores update native
storage. Failed guards select the original compiled helper before effects.

[AOT ABI v8](spec/aot-abi-v8.md) keeps successful scalar read results native until
the next effect boundary. It clears the old managed destination to release old
roots, then marks the native result dirty. Every subsequent effect, return or
strict continuation materializes the necessary dirty values. A failed getter
never publishes a result, and a failed post-read kind guard never repeats that
getter. Ordinary `number` remains binary64.

Pure numeric helper chains can also specialize as bounded acyclic call graphs.
Their exact expanded instruction count is at most 128 and virtual depth at most
8. Arithmetic remains native across the helper boundaries and LLVM can inline
small functions. A guard failure or insufficient remaining call depth resumes
the original native calls before any work; recursive or effectful helpers keep
the general path. Cancellation checkpoints remain bounded at 256 completed
instructions. Explicit instruction budgets select strict execution.

UVM34 introduced immutable record metadata and a construction selector. Current
[UVM40](spec/package-v40.md) packages use [AOT ABI v10](spec/aot-abi-v10.md)
for native code. The desktop simulator interprets the same package.
The compiler derives [machine field layouts](../compiler/typed-heap.mjs)
from the numeric kinds of the fields. Some earlier binary64-specific
optimizations documented below only apply to the historical format.

## Ownership boundaries

Ordinary same-owner calls share references rather than serializing objects.
Real threads have separate owners: copying a message or sharing synchronized
scalar/byte storage is deliberate and must not become unsafe cross-thread `Rc`
sharing. Native calls retain their declared borrowed/owned ABI contracts. Passing
a struct-like object does not authorize a driver to retain an application pointer.

## Machine records and ownership in UVM40

A synchronous function may hold a small private record in frame slots. LLVM
can promote individual slots to native registers. For example, this record
has no observable identity and its fields have independent machine widths.

```ts
interface Point { x: i32; y: f32 }
function advance(x: i32, y: f32): f32 {
    const p: Point = { x, y };
    const alias = p;
    alias.x++;
    p.y += 0.5;
    return p.y;
}
```

The compiler checks all uses, including immutable aliases, before removing an
allocation. Up to eight scalar fields can qualify. Initializers keep their
source order, reads capture the original value before a right-hand side can
mutate it, and stores still perform the declared conversion. Each checked
copy uses the field's exact machine tag. The independent verifier can fold
the check where the tag is already known. A copy-only class also needs
proof that its definition has executed. One private helper that only reads a
field can consume the slot directly.

A single-use literal or copy-only factory can feed a small arithmetic helper
inside a loop. The compiler evaluates the arguments once and lowers the
original typed arithmetic. Reordered fields, integer promotions, floating
point rounding and the declared return conversion retain their normal
meaning. Captures, mutable aliases, exceptions, suspension, observable
identity and traced fields keep their real owner unless a separate proof
applies. A compact mixed record can retain native numeric words and traced
references together. Ordinary construction preserves the prototype, and
unproven dynamic accesses retain descriptor and key checks.

### New objects that need no memory

A function often returns a small record, tuple or class instance that its
caller takes apart at once:

```ts
function point(i: i32): Point { return { x: i, y: i + 1 }; }

for (let i = 0; i < count; i++) {
    const { x, y } = point(i);
    sum += x * y;
}
```

The compiler expands the small call, so the construction and the reads stand
in one function. [register-records.mjs](../compiler/register-records.mjs)
then keeps each field in a register. The loop above has no allocation and calls
the runtime only for its checkpoint. The same holds for `point(i).y`, for
`const [a, b] = two(i)`, for `p = step(p, i)`, for a chain such as
`v.plus(a).length()` and for a record that an expanded async function returns.

A list qualifies up to eight elements, while its length and each position are
known. A value of the type `T | null` or `T | undefined` gets one more register
that says whether it is there. `!` stops the program as before.

The object stays in memory if one use needs the object itself:

- a call that keeps its own frame, a closure, a `return`
- a store into another object that stays in memory
- a comparison of two objects
- a computed key or an unknown position
- `JSON.stringify`, a spread or a loop over the object

Two names of one object see each other's stores. If two names can hold
different objects and share one of them after a branch, a store through one of
them keeps the objects in memory while the other is still in use. A function
that would need more than 256 registers also keeps them there.

### New objects that replace an old one

`last = point(i)` and `this.pos = this.pos.plus(v)` store a new object over an
old one. Native code writes the new fields into the memory of the old object if

- the variable, captured variable or typed field is the only name of it, and
- both have the same scalar fields, and the same class for an instance.

Such a loop allocates only its first object. An object with a field that holds
another object, a list or a text always gets its own memory.

### Auditing ownership elision

The ordinary build leaves D7 elision disabled. On Windows x64 with MSVC,
nightly Rust and Clang installed, run `node tools/check-ownership-asan.mjs` from
the repository root. It uses an isolated Cargo target directory, runs
mutation tests, cross-checks the original interpreter's reference counts
against the proposed borrowed count and instruments generated LLVM with
AddressSanitizer. It also instruments the final application's Rust runtime
and checks that the linked runtime emitted instrumented field reads.
A second executable adds a checked, width-matched probe for each selected
field address at the exact reader PC.
The shadow interpreter, compiler and dependencies run without ASan.
The audit fails if no selected site executes.

The liveness report lists candidates under `borrowCandidates`. A candidate
does not authorize a rewrite. An independent AOT verifier follows the
physical register definitions to a fresh record, checks the old destination
is empty, ensures the copy has one adjacent scalar reader, and checks
physical lifetime through reuse or return. The original instruction and
source position remain charged. A function may branch elsewhere. Allocation,
any aliases, the copy, the read and physical expiry must remain inside one
single-entry block. A jump into the copy or reader, including a backedge,
invalidates the proof. Outside the entry block a release mask on the copy
must also prove the old temporary empty. Handlers, possible suspension,
unresolved owners, traced reads or conflicting releases keep the normal copy.

Only after the audit, parity and hardware gates pass should a production
builder opt in by running `node tools/check-ownership-asan.mjs --enable`.
This builds a separate host emitter after the checks pass. It must reproduce
the audited LLVM before a local receipt is written. Set `SILICTS_D7=1` for
native firmware or fixed-shape host builds. Leave it unset for the ordinary
emitter. Re-verification follows the manifest independently of this variable.
If any compiler sources, audited tools, ASan libraries or the approved
emitter change, repeat the audit. The
separate `ownership-audit` feature enables host diagnostics. Neither flag
changes the UVM format. Mutable captured environments, general virtual
calls and allocations crossing suspension points still need broader proofs.
See [machine record tests](../tests/machine-record-local.test.mjs) and
[the collector proofs](memory-stability.md#proving-that-a-collector-can-be-omitted).

## Historical UVM38 optimization designs

The following sections describe earlier rules, including examples that
use the retired `number` annotation. The active compiler accepts UVM40
machine types. The earlier cases document the intent for subsequent ports,
and do not establish current coverage.



The [compiler](../compiler/typed-heap.mjs) follows aliases of object literals
and simple class instances back to their allocations. It checks the writers of
each required data field before selecting `FIELD_GET` or `FIELD_SET`. A getter,
dynamic key, replacement or escape can require ordinary property access. A
record with mixed fields can still use a direct operation for a proven scalar.

[`STRUCT_NEW`](spec/package-v38.md#construction-and-field-operations)
reads a prototype and 1–64 field values directly from consecutive frame
registers. The count includes inherited fields. A copy-only constructor
can combine up to 31 explicit arguments with literal initializers. The
compiler evaluates arguments once in source order. Calls still have a
32-slot limit including the receiver and captures.

A literal with more than 64 fields or no available layout budget keeps
ordinary properties. For large literals the compiler reuses two registers
for the key and value of each store. This reduces register pressure while
preserving the order of computed keys, initializers and stores. The usual
256-register limit per function still applies.

Fully closed scalar allocations use [ObjRef](../runtime/src/typed/heap.rs). Each body stores naturally aligned numeric and boolean fields in shared, owner-local words. The handle keeps the immutable layout and budget alive. The logical charge is eight bytes plus the aligned payload, so a four-double body costs 40 bytes against the quota. This excludes shared descriptor storage and register handles. The last release returns the quota immediately. These records cannot form cycles. Ordinary mutable packed records enter cycle tracking before they acquire a reference.

A fixed native loop can reuse a successful field read or a validated destination address if the receiver and result lifetimes are proven. Resolution occurs on first access, preserving zero-trip loops and failure positions. Nested loops share the proof across the entire enclosing region. A scalar call can keep the cached field only when all its paths fit the verified depth bound and can run without a managed frame. Replacing the receiver in an outer loop, re-entry and interfering operations exclude this optimization. Dynamic property operations and nontrivial classes still use the general representation. A paired update such as `p.x += i` can load the last stored value through the same validated slot. General reference-bearing layouts and virtual dispatch still require separate handling.

For a scalar read or write, the native builder can select the field's
position when every matching layout agrees. Two records can declare the
same key in different positions. In that case the builder follows the
receiver's local copies back to its allocation, examining at most 16
definitions including the allocation. A conflicting branch or exception
handler, an unknown input or a longer chain keeps checked lookup. The
runtime checks that the selected slot is initialized and has the requested
key. A changed shape or dictionary can still use ordinary lookup.

Fixed firmware borrows field tables from flash. Speed builds may retain one
released scalar block and one empty [numeric list](collections-guide.md#dense-number-lists-in-uvm38)
backing per owner, each bounded by 256 bytes. These caches retain no live
application values and do not extend the logical quota charge.

For external data, use [schema-validated JSON](collections-guide.md#typed-json-input).
An interface declaration alone supplies no evidence about a wire payload.

A private module record containing only literal fields may disappear
even after other startup work. The compiler must prove that every alias
is initialized before use and can only read those fields. An assignment,
an escaping reference or a branch that can skip initialization retains
the real owner. Repeated constant JSON records follow the same identity
rule described under [literal input](spec/package-v38.md#literal-input).

### Passing a record to a private helper

```ts
interface Sample { temperature: f32; humidity: f32 }

function calculate(sample: Sample): f32 {
    return sample.temperature * sample.humidity;
}

function measure(): f32 {
    const input: Sample = { temperature: f32(22), humidity: f32(0.5) };
    return calculate(input);
}
```

The [argument planner](../compiler/argument-layouts.mjs) follows the
actual values at every direct call. It accounts for local aliases,
reassignments, returned references, field writers and calls through other
private helpers. In this example, the native calculation receives two
floats and multiplies them. The caller can omit the allocation. There is
no JSON conversion, property lookup or managed call frame in that calculation.

For a pure helper, distinct fields occupy distinct parameter slots. Repeat
reads reuse the same slot. Nested conditions and early returns work when
every path returns a pure expression. An assignment in even one branch
keeps the shared object. Reads and writes can still use fixed offsets when
every source field belongs to the same verified group and has the right
width. Up to eight scalar inputs can cross a rewritten signature, including
ordinary parameters. The compiler evaluates the
receivers and other arguments in source order and reads fields after
argument effects. A helper that can write a field keeps the original object
when callers can observe the write.

A loop that owns a fresh argument can reuse hot fields through a caught
exception. A write updates the object before the cached value. An
unproven writer or an alias returned across recursive activations blocks
this optimization. A cast, escaped function, dynamic key or effectful
getter can require checked access. See the [executable cases](../tests/argument-layouts.test.mjs).

### Mixed records across private calls

```ts
interface Item { id: number; label: string }
function rename(item: Item, label: string) {
	item.label = label;
	item.id++;
	return item.label + item.id;
}
const first = { id: 1, label: 'old' };
const second = { label: 'other', id: 5 };
console.log(rename(first, 'a'), rename(second, 'b')); // a2 b6
```

The argument planner checks each caller, including aliases and private
factory returns. Here both objects have their own `label` data property
and a proven numeric `id`. One scalar field is enough for a mixed layout
when a private helper uses both kinds of fields. The numeric update uses
`FIELD_GET` and `FIELD_SET`. The label stays in a traced slot. When each possible
receiver has a proven mixed layout, its label reads and simple writes can
also use `FIELD_GET` and `FIELD_SET` with kind 13. This applies to private
helpers, retained arrays of class instances and stable module owners.
Every allocation must have room for its descriptor. Even a scalar that
the helper never reads must have a proven producer because one mismatched
value can change the storage for the whole object.
Otherwise an own field can still use `VALUE_OP` get and set directly. A getter, setter, dynamic key or untracked alias can
require ordinary dispatch for the entire group.

A strict equality comparison keeps distinct allocations and preserves
alias identity. The compiler can still omit an unobserved prototype if
all uses of the class and instances are accounted for and initialization
order is preserved. The [record tests](../tests/typed-heap.test.mjs)
cover a 64-field inherited class, replacement of a shared array and a
getter and setter that each run once.

### Local records with scalar and reference fields

For a block-local `const` with up to eight fields, the compiler can put each
field in its own register and omit the outer object. Initializers still run
once in source order. A register holding a reference keeps its original value
alive. The same rule lets eligible copy-only data classes use local slots.

```ts
function firstByte() {
    const packet = { bytes: new Uint8Array(4), size: 4 };
    packet.bytes[0] = 19;
    packet.size++;
    return packet.bytes[0] + packet.size; // 24
}
```

Here the byte array still exists and its writes are visible through any aliases
of `packet.bytes`. A plain literal can combine scalar slots with string,
object or array literals and recognized binary allocations. Replacing a
reference field, aliasing the outer object, observing its identity or capturing
it keeps the container. The compiler also skips this replacement in async
functions, generators and across `try` regions.

A small, private, one-argument function that reads an interface field can
use the caller's slots or verified field instructions directly. The supported
forms return one ordinary number or boolean, or combine two number fields
with `+`, `-` or `*`. The compiler limits this expansion to two sites per
helper. See the [record tests](../tests/typed-heap.test.mjs) for examples.

### Passing a fresh class instance straight to a consumer

```ts
class Entry {
    constructor(public code: number, public label: string) {}
}
function entry(code: number) { return new Entry(code, 'a'); }
function score(item: Entry) {
    const previous = item.label;
    item.label = 'ab';
    return item.code + previous.length + item.label.length;
}

let total = 0;
for (let i = 0; i < 32; i++) total += score(entry(i));
console.log(total); // 592
```

The compiler can pass the fields directly, preserve the earlier string
value and compute both literal lengths at build time. This loop then needs
no class allocation or managed call for the score. An argument with side
effects still runs once at its original position, even for a field that
will be overwritten.

[Temporary record analysis](../compiler/temporary-records.mjs) requires
an already-proven copy-only layout and a fresh, unobservable instance at
the call. It handles up to eight numeric or string fields, a straight-line
consumer of at most five statements and at most two expansions per consumer.
A potentially early class read, shared instance, method call or observable
initializer keeps its normal semantics. See the [regression cases](../tests/temporary-records.test.mjs).

### Read-only module data

At the start of a module the compiler can replace a field read with a literal
and omit the object and its captured cell. This includes named imports,
re-exports and direct namespace reads. Binding identity distinguishes a
shadowing local from the module constant.

```ts
const defaults = { rate: 44100, enabled: false, id: u64('9007199254740993') } as const;
function deviceId(): u64 { return defaults.id; }
```

The [module analysis](../compiler/module-literals.mjs) stops collecting
candidates at the first declaration or statement whose effects it cannot
exclude. This preserves errors from calling a hoisted function before a later
binding is initialized. Eligible objects have 1–31 literal data fields,
including supported primitive constructors with literal arguments. A read
preserves the exact integer bits, floating-point rounding and signed zero.

Every use must read an own field with a fixed name, such as `defaults.rate`
or `defaults['rate']`. An alias of the whole object, a write through any
view, an uncertain namespace use, a dynamic key or a getter prevents folding.
`readonly` and `as const` alone cannot establish those conditions. See the
[module literal tests](../tests/module-literals.test.mjs).

### Mutable module data confined to startup

A module-local `const` object or an erased copy-only class can still have
mutable fields. For up to eight proven scalar fields used exclusively by
synchronous startup, the compiler assigns a private register per used field.
It allows up to 16 extra registers across the startup function.
For example, `const totals = { count: 0 }` followed by `totals.count++`
needs neither a record allocation nor a layout table. Each startup or
reset creates fresh values. No mutable global is shared between instances.

### Mutable fields shared by private functions

A private module binding can own a record or array for the lifetime of
one application instance. A single private factory call can supply a
literal with up to 64 fields. The compiler follows uses back to startup
and checks the initialization time of each alias. A direct call can pass
the whole instance in one argument slot. A deferred callback, generator or
async continuation keeps its own rooted reference. All see the same writes.
Reset creates a fresh instance.

An export, an early read or an unproven capture retains normal ownership
and initialization checks. A checked field can coexist with a proven
scalar field. The [module tests](../tests/module-owners.test.mjs) cover
callbacks, suspension and reset.

### Private scalar slots and accessors

A file-local class with 1–31 scalar fields can use a closed layout even with
a private field. Its constructor must copy one matching parameter to each
field in declaration order. Every argument must have the proven scalar kind,
and the compiler must follow every use of the class and its instances. A
getter returning a field, its matching single-assignment setter or a
zero-argument method returning a field can then become a direct field
operation. Private storage never becomes an enumerable public property.

```ts
class Meter {
	#raw: number;
	constructor(n: number) { this.#raw = n; }
	get value() { return this.#raw; }
	set value(n: number) { this.#raw = n; }
	sample() { return this.#raw; }
}
const meter = new Meter(5);
meter.value++;
console.log(meter.sample()); // 6
```

The [class analysis](../compiler/scalar-classes.mjs) skips classes with
inheritance, decorators, escaping instances, reflective access or custom
initialization. An exact `instanceof` can be folded only after proving the
receiver and evaluating the left operand. Ordinary class dispatch preserves
overrides, private brands and observable getter or setter behavior.

### Copy constructors, overrides and loop-carried values

A [constructor plan](../compiler/class-layouts.mjs) can build the base
fields first and append a derived class's own fields. This requires an
implicit forwarding constructor or an exact `super(...)` parameter prefix.
The compiler checks every initializer, argument position and conversion.
A default expression with effects or a decorated class retains construction
through the full class environment. Instances that participate in
`instanceof` keep the prototype needed for that check.

For closed families of implementations, the compiler evaluates the receiver
once and can pass a small selector through private helpers. The
[table planner](../compiler/receiver-tables.mjs) groups classes by the
methods, getters and setters the program actually calls. Shared inherited
implementations need only one target. Distinct targets use a balanced
branch with direct native calls. A small pure method or getter can instead
supply arithmetic on the selected fields.

The analysis accepts up to 256 source rows. It limits estimated dispatch
code to 1,024 instructions per connected family after grouping equivalent
targets. Open writes, ambiguous returns and oversized plans retain checked
dispatch. A closed, copy-only inheritance chain can disappear as a unit
only when every class reference and every allocation is accounted for.
The [family probe](../tests/fixtures/receiver-families.ts) exercises twelve
classes, three distinct tables and two different override boundaries.

### Read-only numeric methods

A local receiver that never escapes can disappear altogether. For example,
the two classes below differ only in the correction applied to a sample.

```ts
class Sensor {
    constructor(public offset: number) {}
    read(n: number) { return n + this.offset; }
}
class Calibrated extends Sensor {
    override read(n: number) { return n + this.offset + 2; }
}
function sum(corrected: boolean) {
    const sensor = corrected ? new Calibrated(5) : new Sensor(1);
    let total = 0;
    for (let i = 0; i < 64; i++) total += sensor.read(i);
    return total;
}
```

The [compiler pass](../compiler/scalar-dispatch.mjs) evaluates the original
condition once. It stores the selected offset and correction in local slots.
The loop reads the slots and performs the additions. Replacing a receiver
updates the slots at the successful assignment. Different arithmetic operators
may need up to two branches per site. The compiler preserves operation order,
the sign of zero and fixed-width wrapping.

This requires copy-only constructors and up to two read-only method or getter
sites with small arithmetic expressions. Aliasing, observing identity, capturing
the instance, calling through a dynamic key or mutating its fields rules out
this transformation. Other direct calls and checked dispatch remain available.

### Local slots

For a small, nonescaping class the compiler can replace the object with
local slots, including across a loop.

```ts
class Point {
	constructor(public x: number, public y: number) {}
}

function advance(count: number) {
	let p = new Point(1, 2);
	for (let i = 0; i < count; i++) p = new Point(p.y, p.x + 1);
	return p.x + p.y;
}
```

The [loop analysis](../compiler/carried-classes.mjs) keeps the initial
values for zero iterations. All constructor arguments are evaluated in
order before writing the new slots. If the first instance is shared, the
compiler snapshots only fields proven immutable across its aliases.
A surviving reference to an old instance or a possible write to a shared
field that the loop reads keeps object storage. The `class-allocation`
benchmark now includes this optimization. Use an escaping result to
measure the cost of a materialized instance separately.

A [local array of instances](../compiler/retained-classes.mjs) can use
fixed field offsets when all its initial elements, pushes and indexed
writes produce the same proven class layout. The compiler follows aliases
of the array and its elements, including references to replaced elements.
These objects retain their identity, allocation accounting and shared
writes. An escaping array, an incompatible producer or an unproven field
write cancels the optimization for that array.

## Measuring the result

For the subsequent ABI7 field/packed-read, SSR and native metadata milestone,
see [native data-path optimization](native-pipeline-optimization.md). The
measurements below remain the earlier compact-layout comparison.

Measure repeated field reads/writes, object construction, complete application
latency, RAM and flash separately. A faster field lookup alone does not establish
faster startup or UI response. Device measurements and remaining limitations are
recorded below. Earlier arithmetic benchmarks are in
[native performance](native-performance.md).

### Historical ABI6 ESP32-S3 measurement, 2026-12-05

These measurements cover the ABI6 compact-record implementation, before the
ABI7 scalar-result bridge and subsequent SDK snapshot/native-reply changes.
The [reproducible fixture](../tests/fixtures/native-record-benchmark/README.md)
ran on ES3C28P at 240 MHz, LLVM `-O2`, info logging and USB console. Baseline source
was commit `831543aa1`; both executions used the identical 3,554-byte `.uvm`
package, SHA-256 `471233aad335ef034bed1bb82bc0413c0623b2ae23f42f306b3316e9ddb3025a`.
Both produced the expected checksums on all three rounds.

| Work | Baseline microseconds | Compact records + native field calls | Median change |
| --- | --- | --- | --- |
| 2,000 field-update iterations | 3,019,767 / 3,019,394 / 3,018,474 | 738,682 / 736,905 / 737,870 | 4.09× faster |
| 400 four-field constructions | 507,259 / 507,416 / 508,366 | 408,817 / 411,991 / 409,964 | 19.2% less time |
| Application image bytes | 784,160 | 793,456 | +9,296 bytes (1.19%) |

These measurements include the fixture's scheduling pauses and one field-result
console log. They isolate neither raw CPU load/store cost nor C++ parity, and they
do not promise the same speedup for every application. The firmware omitted GUI,
networking, filesystem and audio. PC audio dependencies were not part of either
MCU build. Local serial evidence is `out/record-baseline-device.log` and
`out/record-optimized-device.log`.

The full Music package was also identical before and after, SHA-256
`5ff6f59dfde29c20fa47b9352287bad16fdb5d4b6586ee4006cee6cbe0a6965e`.
The rebuilt normal Music firmware passed playback, playlist controls, pause and
reset on COM46. Its application image increased from 4,560,832 to 4,635,840 bytes
(+75,008 bytes, 1.64%). External assets stayed at 1,905,768 bytes. This increase
comes from the object/AOT work, not the simulator audio backend.

| Physical free memory sample | Baseline | Updated |
| --- | ---: | ---: |
| Idle internal RAM | 111,407 bytes | 111,315 bytes |
| Idle PSRAM | 7,771,744 bytes | 7,765,832 bytes |
| Playback internal RAM | 4,895 bytes | 4,931 bytes |
| Playback PSRAM | 7,639,196 bytes | 7,638,676 bytes |

These are single matched lifecycle samples, not heap-leak or acoustic-quality
proofs. They demonstrate no meaningful active-playback RAM saving; idle layout
metadata uses about 5.8 KiB more PSRAM. Physical touch latency and end-to-end Music
frame-rate gains were not measured in this check. Evidence is
`out/music-record-baseline.log` and `out/music-record-optimized.log`.

### Historical ABI6 regression validation

The final `npm.cmd test` run for that implementation with `UVM_REQUIRE_LLVM=1` passed TypeScript checking,
the workspace build, 649 Rust tests and all 919 JavaScript/integration tests.
The JavaScript run had no failures or skips. Two optional OS-audio probes were
ignored by the automatic Rust run; those probes and the compiled-SDK device
probe passed separately. The Music GTK smoke test also passed. The complete
local log is `out/audio-record-full-tests.log`.

At the end of that validation, COM46 was left with the rebuilt normal Music
firmware, profiling disabled, reset to its ready/paused state. This is a
historical test record, not a statement about the current board image.
