// SilicTS modern decorator examples. Project license not selected.
import type { Meter } from './meter';

export function registered(value: typeof Meter, context: ClassDecoratorContext<typeof Meter>) {
	context.addInitializer(function () { console.log('Registered class:', String(context.name)); });
	return value;
}

export function traced(method: (this: Meter, delta: int) => int, context: ClassMethodDecoratorContext<Meter, (this: Meter, delta: int) => int>) {
	return function (this: Meter, delta: int): int {
		console.log('Calling:', String(context.name), delta);
		return method.call(this, delta);
	};
}

export function nonNegative(target: ClassAccessorDecoratorTarget<Meter, int>, context: ClassAccessorDecoratorContext<Meter, int>) {
	return {
		init(value: int) { return Math.max(0, value); },
		set(this: Meter, value: int) { target.set.call(this, Math.max(0, value)); },
	};
}
