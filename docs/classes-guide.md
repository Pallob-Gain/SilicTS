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

Base fields initialize before the constructor body; derived fields initialize after `super()`. Parameter properties follow ES2022 ordering. An extracted method uses its call receiver; an arrow field/callback retains lexical `this`.

`#private` fields, methods, and accessors use identity brands, stay absent from `Object.keys`, and are not inherited through prototype lookup. TypeScript `private`/`protected` provide compile-time checks and are distinct from branded storage.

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

## Boundaries

- Classes select UVM13 and share container, closure, call, argument, and storage bounds. Generated definition/decorator helpers use separate frames and reuse temporary registers.
- Extending built-in/native-host constructors, arbitrary function constructors, proxies, Symbol keys, and complete function/property reflection are not implemented.
- Classes may contain native handles and call supported APIs, but inheritance or a matching interface cannot create a physical resource.
- Explicit throws preserve catch/finally. Invalid runtime operations/resource limits retain fatal traps; full JavaScript built-in error conformance is not claimed.
- Reference counting reclaims acyclic instances; the bounded owner-thread collector also reclaims unreachable instance/closure cycles. Oversized or borrowed graphs can defer collection until a later pass or reset/disposal. See [memory stability](memory-stability.md).

[Class tests](../tests/class-libraries.test.mjs) compare against TypeScript's standard decorator emit executed by Node. [AOT comparisons](../tests/library-aot.test.mjs) include cleanup/reset. See the [library guide](libraries-guide.md) for general source support.
