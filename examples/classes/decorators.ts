// SilicTS modern decorator examples. Project license not selected.
import type { Meter } from './meter';

export function registered(value: typeof Meter, context: ClassDecoratorContext<typeof Meter>) {
	context.addInitializer(function () { console.log('Registered class:', String(context.name)); });
	return value;
}

export function traced(method: (this: Meter, delta: number) => number, context: ClassMethodDecoratorContext<Meter, (this: Meter, delta: number) => number>) {
	return function (this: Meter, delta: number): number {
		console.log('Calling:', String(context.name), delta);
		return method.call(this, delta);
	};
}

export function nonNegative(target: ClassAccessorDecoratorTarget<Meter, number>, context: ClassAccessorDecoratorContext<Meter, number>) {
	return {
		init(value: number) { return Math.max(0, value); },
		set(this: Meter, value: number) { target.set.call(this, Math.max(0, value)); },
	};
}
