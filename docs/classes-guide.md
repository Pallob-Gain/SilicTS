# Classes and modern decorators

SilicTS lowers user-defined classes to ordinary compiled functions, bounded objects, prototypes, and private slots. Applications are not evaluated by a JavaScript engine at runtime. The interpreter and LLVM AOT share class and decorator operations. See [examples/classes](../examples/classes/main.ts).

## Classes

Class declarations and expressions support constructors, parameter properties, instance/static fields and methods, static blocks, inheritance, overrides, `super`, and `instanceof`. Getters/setters use normal calls with the actual receiver. Field initialization defines own properties without invoking an inherited setter.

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

Base fields initialize before the constructor body; derived fields initialize after `super()`. Parameter properties follow ES2022 ordering: their keys come before the other fields, but they receive their values only after the field initializers have run, and the parameter itself remains an ordinary local of the constructor. An extracted method uses its call receiver; an arrow field/callback retains lexical `this`.

`#private` fields, methods, and accessors use identity brands, stay absent from `Object.keys`, and are not inherited through prototype lookup. TypeScript `private`/`protected` provide compile-time checks and are distinct from branded storage.

A class with no decorator on itself or any member compiles directly. Its constructor evaluates field initializers inline in declaration order (static blocks and static fields in theirs during class definition) and defines each public field as an own property; there are no initializer queues or extra-initializer lists. The class keeps a small hidden slot table only for what it needs at run time: private brands and private method/accessor values, auto-accessor backing storage, computed field keys (evaluated once, at definition), and the base class of a derived class. Methods, accessors and callbacks capture that table only when they use a private name or `super`, so most methods and constructors carry no class environment. `new C(...)` checks the constructor, reads its non-writable `prototype` directly and passes the arguments as one array. Classes with any decorator keep the decorator lowering described below, which also evaluates every computed key, field initializer and decorator in the same JavaScript order.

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

The analysis is conservative. Dynamic keys (`x[name]`), `in`, `delete`, `Object.defineProperty`-style writers and decorators keep every member they could name; casts and `any` values follow the actual values, not the declared type; values passed to SDK or native code may be read or called there. Members the compiler or runtime read without a property access (`next`, `return`, `throw`, `then`, `toString`, `valueOf`, `toJSON`, `Symbol.iterator`, `Symbol.asyncIterator`, `Symbol.toPrimitive` and similar) stay on every instantiated class. Field initializers with effects always run, and a static block always keeps its class.

Nonliteral property keys stay conservative even when TypeScript assigns a literal or numeric type: an erased assertion can disagree with the runtime key. A method projected to a native call must still remain if another dynamic access could reach it. Stronger key pruning needs sound value evidence; annotations alone are not sufficient.

Construction analysis follows object values explicitly returned by constructors, including replacements returned by a base constructor. Its effect summaries include base construction, field initializers and computed delete-key expressions.

The exported `classesAt()` result includes all observed abstract kinds and an `observed` flag, but reports `proofComplete: false`. This reachability summary is not a proof that a source type is sound: it cannot justify smart downcasts, removing runtime checks or selecting an unboxed layout. Primitive/undefined, plain-object and Promise alternatives must not disappear from a later proof.

Removed code is never compiled, so it costs no bytecode, constants or native code. `silicts build --no-prune` keeps every class and member, to check whether a fault comes from pruning. Field removal changes no observable key order: a removed field's name can be neither read nor enumerated.

## Boundaries

- Classes select UVM13 and share container, closure, call, argument, and storage bounds. Generated definition/decorator helpers use separate frames and reuse temporary registers.
- Extending built-in/native-host constructors, arbitrary function constructors, proxies, arbitrary Symbol creation, and complete function/property reflection are not implemented.
- Classes may contain native handles and call supported APIs, but inheritance or a matching interface cannot create a physical resource.
- Explicit throws preserve catch/finally. Invalid runtime operations/resource limits retain fatal traps; full JavaScript built-in error conformance is not claimed.
- Reference counting reclaims acyclic instances; the bounded owner-thread collector also reclaims unreachable instance/closure cycles. Oversized or borrowed graphs can defer collection until a later pass or reset/disposal. See [memory stability](memory-stability.md).

[Class tests](../tests/class-libraries.test.mjs) compare against TypeScript's standard decorator emit executed by Node. [AOT comparisons](../tests/library-aot.test.mjs) include cleanup/reset. See the [library guide](libraries-guide.md) for general source support.
