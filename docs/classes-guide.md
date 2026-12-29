# Classes and modern decorators

SilicTS compiles user-defined classes to functions, objects, prototypes and private slots. For some classes the compiler can remove the prototype or the entire instance allocation. The simulator and LLVM AOT use the same package and preserve constructor, member and decorator behavior. See [examples/classes](../examples/classes/main.ts).

## Classes

Class declarations and expressions support constructors, parameter properties, instance/static fields and methods, static blocks, inheritance, overrides, `super`, and `instanceof`. Getters and setters see the actual receiver. Field initialization defines own properties without invoking an inherited setter.

```ts
class Counter {
	#value = 0;
	get value() { return this.#value; }
	set value(next: number) { this.#value = next; }
	add(delta: number) { return this.#value += delta; }
}
class DoubleCounter extends Counter {
	add(delta: number) { return super.add(delta * 2); }
}
```

A constructor can read a data field that it has already set. Set all fields before you call a method or pass `this` on. Base fields initialize before the constructor body; derived fields initialize after `super()`. Parameter properties follow ES2022 ordering: their keys come before the other fields, but they receive their values only after the field initializers have run, and the parameter itself remains an ordinary local of the constructor. An extracted method uses its call receiver; an arrow field/callback retains lexical `this`.

A JavaScript class can create a field by assigning `this.name` in its constructor. The compiler declares these fields with the type that TypeScript infers from the constructor, so every instance has a fixed layout. Methods can assign another value of that type. When inference finds no type, for example for `this.items = []`, write the type in a JSDoc comment on that assignment. Every path through the constructor must assign each field, and both branches of an `if` statement must create the fields in the same order. A method that overrides an inherited one needs an `@override` comment. Numbers in such a class are `f64`, as in every [JavaScript module](numeric-types.md#javascript-modules).

`#private` fields, methods, and accessors belong to one class, stay absent from `Object.keys`, and are not inherited through prototype lookup. TypeScript `private`/`protected` only provide compile-time checks.

If no code can tell the difference, the compiler stores a `#private` member like an ordinary one, under a key that no program can name. Fields then have direct slots, and methods and accessors are direct calls. Otherwise the members of the class use identity brands, and each access checks the brand of the object. A private method is a direct call in both cases. These uses keep the brands of the instances:

- a use that can show the keys of an object, such as `Object.keys`, `for...in`, `JSON.stringify` or `console.log` of the object, an object in a text, or a thrown object
- an object that a generator, `.then`, `Promise.all` or `Promise.resolve` hands on (an `await` of an async call is harmless)
- `#name in object` or an `accessor #name` field
- a base class whose constructor uses an accessor that leads to a private member of the derived class, puts `this` into a list or record, tests it, or calls a function that is stored in a field

The static members of a class are independent of this. They keep their brands if a derived class can reach them through `this`, or if code can run before the last private static field has its value. All private members of a class keep their brands if it is a class expression, lies inside of a function, has a decorator, has a member with a computed name such as `[key]` or is used as a value, for example in `const c = C` or `new this()`. The same holds for a program with a JavaScript module.

When a class needs a runtime definition and has no decorators, the compiler emits its initialization code directly. Its constructor evaluates field initializers inline in declaration order (static blocks and static fields in theirs during class definition) and defines each public field as an own property; there are no initializer queues or extra-initializer lists. The class keeps a small hidden slot table only for what it needs at run time: private brands and private method/accessor values, auto-accessor backing storage, computed field keys (evaluated once, at definition), and the base class of a derived class. Methods, accessors and callbacks capture that table only when they use a private name with a brand or `super`, so most methods and constructors carry no class environment. `new C(...)` checks the constructor, reads its non-writable `prototype` directly and passes the arguments as one array. Classes with any decorator keep the decorator lowering described below, which also evaluates every computed key, field initializer and decorator in the same JavaScript order.

## Scalar classes in UVM38

A file-local class that only copies proven scalar arguments into fields can use a fixed layout. If every use is accounted for, the compiler can omit the class definition, prototype and constructor closure. A private field may qualify when its getter or zero-argument method simply returns the field and any setter simply stores its argument. The [private scalar example](object-layout-guide.md#private-scalar-slots-and-accessors) shows how these reads and writes become field operations.

A field initializer can also create an empty container: `[]`, `new Map()`, `new Set()` or a typed array with a constant length up to 65535. The field then has a fixed slot beside the scalar fields. Each construction creates its own container, after the arguments of the call and in the order of the fields.

```ts
class Ring {
	private readonly data = new Int16Array(64);
	private head = 0;
	push(value: i32) { this.data[this.head] = value; this.head = (this.head + 1) % 64; }
}
```

The constructor can compute its fields, for example with `this.data = new Float32Array(size)`, `this.name = name ?? 'none'` or `this.id = nextId()`. Parameters can have defaults. If each statement only assigns a field and no value uses `this` or contains a function, the values are computed where the object is created, in the order of the constructor. No constructor runs. An error still has the source position in the constructor. A field that can also be null or undefined, or that has the type parameter of the class, has a fixed slot too.

A constructor can also test its arguments, throw, use locals and loops, read its own fields, and call private helpers. The object then gets all its slots first, and the constructor runs as a direct call on it. This costs one more call for each object, but every later access is as fast as before. The compiler follows the constructor and its helpers. If code could read a field before its first value, the field gets a slot that starts as undefined. Reads of such a field check the value.

An exported class has the same layout in every module that imports it by name. If a module also imports it through a namespace (`import * as`), its objects have ordinary properties. The objects of a class keep their direct fields in variables, lists, records, Maps, Sets, results and fields of other objects. A derived class can pass computed arguments to `super(...)`. The compiler looks at all objects that can meet in one place. An object pattern, a step of an optional chain such as `a.next?.v` and a read before `!` use the direct fields as well. These uses give the objects in that place ordinary property access:

- `Object.keys`, `for...in`, `JSON.stringify`, an object pattern with a rest element or a computed key that is not a constant
- a plain object behind the same interface
- a method that is read without a call, or a field that is replaced by a value of another kind
- a class with a decorator or with `#private` members that keep their brands, a class inside of a function, and a constructor that returns a value
- a spread argument in `new Name(...)` or `super(...)` of a class whose constructor does more than set fields

The compiler checks all uses before removing a definition. An observable prototype, custom initialization, inheritance, decoration or an escaping instance can keep the class. A class that keeps its definition may still benefit from direct calls.

## Direct calls in UVM38

When the compiler can trace a receiver to a concrete construction, it can call its method, getter or setter directly. A `const` alias or an interface view can preserve that evidence. Lookup follows the actual class hierarchy, including overrides. A derived getter shadows the complete base descriptor, even if the derived class has no setter. A compound update evaluates the receiver, getter, right-hand side and setter in order.

The compiler expands a small method at a direct call. The method can use variables
of its module or function and can contain `try` blocks. An async method must contain no
`await`, and the caller must await its result at once. A larger method has a native call
that passes numbers in CPU registers. Scalar arguments and
the result then stay native, and all accesses to one receiver share one check. A
failure keeps the source position of the method and reaches the nearest handler,
in the method or in the caller. A field that holds a reference is loaded once before a loop when the
loop always reads it from the same object and nothing in the loop can write that
field. The loop can call functions if the compiler knows all their stores. An
object, buffer or string that only the method still holds is released before the
next instruction that needs memory, just as if the method had returned.

Inside a method, `this.other()` is a direct call if every class derived from
this one has the same `other`. The program must also never read the calling
method without a call, use a key that is not known or use reflection, because
the method could then receive another object. In other programs it is an
ordinary lookup.

An `instanceof` check is optional. Calling `meter.read()` through a base type
selects the nearest implementation on the actual object's inheritance
chain. A subclass that inherits an override keeps that override. A lexical
`super.read()` starts at the declaring class's base and keeps the same receiver.

```ts
class Meter { read() { return 10; } }
class Calibrated extends Meter { override read() { return 20; } }
class Remote extends Calibrated {}

function sample(meter: Meter) { return meter.read(); }
const remote = new Remote();
console.log(sample(new Meter()), sample(remote)); // 10 20
console.log(remote instanceof Meter, remote instanceof Calibrated); // true true
```

### How SilicTS selects an implementation

The compiler traces actual constructions through private callers and factories.
If every possible class inherits the same method, the call has one direct
target. When overrides differ, the compiler can reuse the branch that chose
the object, pass a hidden selector through private functions, or read a class
ID from the shared record layout or the object's immediate prototype. Each distinct target gets a direct
call site in the resulting decision tree. Small arithmetic methods and
getters can expand directly into a branch. The caller evaluates the
arguments once and reads the selected fields at the point of use. A write
through another variable that refers to the same object is visible on the
next read.

The receiver can also be `this`, a parameter, a field, an element of a list,
a value of a `Map` or `Set`, or a result. For these the compiler follows all
objects of the program to every place that can hold them. The implementations
can use variables of their module or function and can leave out optional
parameters. A call such as `sensor?.read()` and a read or a write of an
accessor work in the same way.

```ts
interface Shape { area(): i32; }
class Square implements Shape { constructor(readonly side: i32) {} area(): i32 { return this.side * this.side; } }
class Strip implements Shape { constructor(readonly length: i32) {} area(): i32 { return this.length * 2; } }

function total(shapes: Shape[]): i32 {
  let sum: i32 = 0;
  for (const shape of shapes) sum += shape.area(); // one direct call for each class
  return sum;
}
console.log(total([new Square(3), new Strip(4)])); // 17
```

Classes receive consecutive IDs in depth-first order. A leaf class needs one
equality test. A base class includes its entire range of descendants. When
all possible objects give the same answer and the constructor is initialized,
the compiler can replace the check with a constant. The receiver expression
still runs once, including any side effects. A family of inert classes can
disappear entirely when nothing else observes their prototypes.
For example, a switch factory can return two siblings that both store
one numeric field. Their shared layouts carry distinct IDs so that
`instanceof` still works when the compiler removes the prototype chain.
This also works when the class stores a numeric field and a reference,
such as a string label. Each instance contains its field payload and record
header. The ID is shared by every instance of that layout.

When a local only chooses between inert classes with constant results,
a private function can keep just the branch information through assignments,
including guards such as `value instanceof Remote`. If any caller can run
before the class declaration has initialized, the compiler keeps the
initialization check.

A loop can read the ID once for an immutable receiver. A local `let`
can instead carry a selector updated after each successful assignment
when the compiler knows every store. Two siblings that inherit the same
method are still distinct if any local guard or private callee tests
their identities. A factory that can return either class on the same
assignment needs the actual ID. A captured helper can also use this ID
when its calling convention cannot accept an extra selector.

The compiler keeps ordinary lookup when the set of implementations is open,
a decorator or constructor can replace an object, a data field masks a method,
or a write can invalidate the proof. A mutable constructor on the right of
`instanceof` keeps its runtime prototype test. An interface or cast alone
cannot establish an object's class. An object literal beside the instances,
a class behind another name such as `const Alias = Base`, a value that
`Promise.all` delivers and a generator method keep the ordinary lookup as well.

### Updating an inherited field

A small setter such as `set value(n: number) { this.x = n * 2; }` or a
method such as `step() { return ++this.x; }` can update an own numeric
slot directly. The compiler checks each implementation separately. If
one override updates `x` and another updates `y`, only the selected field
changes. A shared receiver keeps one backing object. A local whose
identity cannot be observed can keep the same state in registers.

A postfix return, a call that can reenter the program, or an unproved
accessor keeps the original evaluation order through the call path.
See the [dispatch tests](../tests/class-native-plans.test.mjs).

### Calling an override through `this`

```ts
class Channel {
  read(x: number) { return this.convert(x); }
  convert(x: number) { return x; }
}
class Scaled extends Channel {
  override convert(x: number) { return x * 2; }
}
class Remote extends Scaled {}
const channel: Channel = new Remote();
console.log(channel.read(3)); // 6
```

Here `Remote` inherits `read` from `Channel` and `convert` from `Scaled`.
SilicTS can call `Scaled.convert` directly on the original receiver.
A single return that forwards each parameter in order qualifies when the
input and output contracts agree. The compiler follows up to eight such
methods on the same receiver. The first slot with multiple implementations
selects the actual override. A cycle keeps its original call. Additional
work, reordered arguments and mutable callable fields keep their original
behavior. A captured override
can keep the outer direct call and use the closure inside it.

For multiple possible targets, each wrapper can expand at two sites.
Together they can emit up to eight target calls. A two-way split leaves
room for a five-way split, while two five-way sites share the original
wrapper at the second site. An ID-based decision tree can use at most
eight contiguous runs of targets. A `super.read(x)` call always enters the lexical base method, which
still uses the actual receiver for `this.convert(x)`.

### Forwarding an interface method

Consider a private helper with a single return statement and two calls.

```ts
interface Transform { apply(x: number): number }
class Offset { apply(x: number) { return x + 1; } }
class Double { apply(x: number) { return x * 2; } }

function applyTo(t: Transform, x: number) { return t.apply(x); }

console.log(applyTo(new Offset(), 5), applyTo(new Double(), 5)); // 6 10
```

The two calls need different implementations. If the [dispatch analysis](../compiler/direct-methods.mjs) can identify the exact target at every call site, it can emit a direct call to each implementation and omit the intervening helper. The receiver expression runs once before the remaining arguments, even if the method never reads `this`. No extra type test is needed.

This optimization covers directly called, module-local helpers with at least two call sites and up to eight distinct method implementations. The helper must forward its parameters in order with matching argument and result contracts. Optional calls, spread arguments, defaults, generic methods, escaping helpers or an unresolved target keep the ordinary call path. A direct call can remain a separate function, limiting code duplication.

### Local numeric arrows

In an ordinary top-level function a local `const` arrow with one required `number` parameter can use a direct call when it captures nothing and every use calls it directly in the same activation. Some small arrows that read or update earlier numeric locals can also inline.

```ts
function weighted() {
    let total = 0;
    const scale = 2;
    const add = (x: number) => { total += x * scale; return total; };
    return add(3) + add(4); // 6 + 14
}
```

The [arrow analysis](../compiler/local-arrows.mjs) limits this expansion to two call sites and a budget of two arithmetic or assignment operations. Captured locals must start with ordinary numeric literals in the same block. Arguments run once before the captured reads, and another closure sharing the variable still observes its updates. Unproven numeric arguments keep a checked boundary. Aliases, deferred calls and wider signatures keep ordinary closure handling.

In [the benchmark](../examples/benchmark/main.ts), `methodCall` lowers the tiny method to multiplication and `closureCall` updates the local accumulator without creating or invoking a closure. The [dispatch tests](../tests/typed-heap.test.mjs) and [arrow tests](../tests/local-arrows.test.mjs) check generated operations, evaluation order, lexical shadowing and escaped callbacks.

## Decorators

The implementation targets **modern TypeScript decorators**, using `(value, context)`. Legacy `experimentalDecorators`, parameter decorators, and `emitDecoratorMetadata` are unsupported. Symbol-based decorator metadata is not implemented; `context.metadata` is undefined.

```ts
function logged(method: (this: Counter, delta: number) => number,
	context: ClassMethodDecoratorContext) {
	return function (this: Counter, delta: number) {
		console.log('Calling', String(context.name));
		return method.call(this, delta);
	};
}
```

Decorators support classes, methods, fields, getters, setters, and public/private `accessor` fields. They can replace operations, transform initial values, and register `context.addInitializer` callbacks. `context.access` provides permitted get/set/has operations, including controlled access to private members.

Decorator expressions evaluate in source order; stacked decorators apply inner-to-outer. Field transformations and extra initializers follow modern ordering. Method initializers run before instance fields; class decorators apply before static initialization, and class initializers run after it. A returned subclass can replace a decorated class.

Auto-accessors use hidden backing slots. Wrappers retain original accessor functions without replacement mutating that retained descriptor. The [example decorator module](../examples/classes/decorators.ts) demonstrates logging and non-negative accessor values.

## Unused classes and members

`silicts build` removes class code no execution can reach. A whole-program type-flow analysis ([compiler/typeflow.mjs](../compiler/typeflow.mjs)) follows which classes, functions and objects each variable, parameter, return value and field can hold, starting from the startup statements and every function the program hands to the SDK (widget events and bindings, timers, native callbacks, thread entries). It then drops:

- classes the program never defines or names, and the instance side (constructor, instance fields and members) of classes it never instantiates;
- methods and getters nothing reads, and setters nothing writes (`x.value` keeps only the getter, `x.value = 1` only the setter, `x.value += 1` both);
- public fields nothing reads, when no instance can reach code the analysis cannot follow (enumeration, `JSON.stringify`, spread, native calls); private fields nothing names.

The analysis is conservative. Dynamic keys (`x[name]`), `in`, `delete`, `Object.defineProperty`-style writers and decorators keep every member they could name. A type assertion cannot by itself prove the receiver's identity. Values passed to SDK or native code may be read or called there. Members the compiler or runtime read without a property access (`next`, `return`, `throw`, `then`, `toString`, `valueOf`, `toJSON`, `Symbol.iterator`, `Symbol.asyncIterator`, `Symbol.toPrimitive` and similar) stay on every instantiated class. Field initializers with effects always run, and a static block always keeps its class.

Nonliteral property keys stay conservative even when TypeScript assigns a literal or numeric type: an erased assertion can disagree with the runtime key. A method projected to a native call must still remain if another dynamic access could reach it. Stronger key pruning needs sound value evidence; annotations alone are not sufficient.

Construction analysis follows object values explicitly returned by constructors, including replacements returned by a base constructor. Its effect summaries include base construction, field initializers and computed delete-key expressions.

The exported `classesAt()` result includes all observed abstract kinds and an `observed` flag, but reports `proofComplete: false`. This reachability summary is not a proof that a source type is sound: it cannot justify smart downcasts, removing runtime checks or selecting an unboxed layout. Primitive/undefined, plain-object and Promise alternatives must not disappear from a later proof.

A read such as `Config.LIMIT` of `static readonly LIMIT: i32 = 100` is a constant and costs
the same as the number itself. This holds for a class declaration whose member starts with a
number, text or boolean, or with a calculation of other constants. A class that only holds
such members is not part of the program. The class keeps its members if the program uses it
as a value, for example in a list, as an argument or in `Object.keys`, or if it has a
decorator. In a static method, `this.LIMIT` can belong to a derived class, so write
`Config.LIMIT` there. An `if` or `? :` that only depends on constants, such as
`if (Config.DEBUG)`, compiles only the part that runs.

The compiler follows uses from startup code, including calls through a base
type, inherited field initializers, `super`, callbacks and observable getters.
For example, when a function receives either of two subclasses, it keeps both
reachable overrides. If neither calls the overwritten base method, the base
body can disappear. Constructing a subclass keeps every required base
initializer. A static-only hierarchy keeps its class identity and prototypes
without allocating an unused initializer closure.

A plain subclass with a named base, an implicit constructor and only
ordinary named methods left can share its base's initializer. Each class
keeps its own prototype and identity. Arguments flow to the base once,
and a method using `super` still has the correct parent. An explicit
constructor, an instance field or a private brand keeps separate setup.

A derived literal can replace a hidden base literal when the compiler proves
that initialization cannot observe the earlier value. The proof checks the
whole named hierarchy once, then checks each parent against every immediate
child. More than one level can disappear when each pair defines the same
instance key consecutively. A base instance, a sibling
that relies on the value, a constructor that reads it or observable key order
can require the base data to remain.

`silicts build --no-prune` retains class members and module declarations for
comparison. Such a package also selects every native operation that a retained
class calls. Any import from `@silicts/fs` then links the file read, write,
sync and close operations and the drives of the board, even if the program
opens no file. The [linked firmware check](firmware-size-audit.md#checking-reachability-in-the-linked-image)
shows how to check both the functions and their data.

## Boundaries

- Class support dates to UVM13. Classes share container, closure, call, argument and storage bounds. Generated definition/decorator helpers use separate frames and reuse temporary registers.
- A class cannot extend `Error`, `Map`, `Array` or another built-in class. Give your own error class a `name` and a `message` field: `throw` accepts it and `instanceof` finds it. Keep a Map or list in a field of the class.
- Extending native-host constructors, arbitrary function constructors, proxies, arbitrary Symbol creation, and complete function/property reflection are not implemented.
- Classes may contain native handles and call supported APIs, but inheritance or a matching interface cannot create a physical resource.
- Explicit throws preserve catch/finally. Invalid runtime operations/resource limits retain fatal traps; full JavaScript built-in error conformance is not claimed.
- Reference counting reclaims acyclic instances; the bounded owner-thread collector also reclaims unreachable instance/closure cycles. Oversized or borrowed graphs can defer collection until a later pass or reset/disposal. The prototype and constructor of a class refer to each other. A class defined once at startup keeps that cycle until reset and does not need the collector, unless its static fields can own a growing collection. A class defined repeatedly needs it. See [memory stability](memory-stability.md#proving-that-a-collector-can-be-omitted).

[Class tests](../tests/class-libraries.test.mjs) compare against TypeScript's standard decorator emit executed by Node. [AOT comparisons](../tests/library-aot.test.mjs) include cleanup/reset. See the [library guide](libraries-guide.md) for general source support.
