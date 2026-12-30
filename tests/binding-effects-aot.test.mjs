// SilicTS initialization order and iterator exhaustion. Project license not selected.
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

test('a derived constructor initializes an inherited optional slot with no original expression', t =>
	compareTyped(t, `
		class Base { label?: string; }
		class Child extends Base { constructor() { super(); this.label = 'ready'; } }
		const b = new Base();
		const c = new Child();
		console.log(b.label, c.label);
	`, ['undefined ready'], () => {}));

const grow = `
	const empty: i32[] = [];
	const [n = empty.push(1, 2), ...rest] = empty;
	console.log(n, rest.length);
	const present: (i32 | undefined)[] = [undefined];
	const [m = present.push(1, 2), ...tail] = present;
	console.log(m, tail.length);
`;
test('an exhausted array stays done after a default grows it, a present undefined does not', t =>
	compareTyped(t, grow, ['2 0', '3 2'], () => {}));
test('array binding and signed byte iteration in a program with a generator', t =>
	compareTyped(t, grow + `
		function* other(): Generator<i32, void, undefined> { yield 9; }
		for (const n of other()) console.log(n);
		for (const v of new Int8Array([-7, 3])) console.log(v);
	`, ['2 0', '3 2', '9', '-7', '3'], () => {}));
