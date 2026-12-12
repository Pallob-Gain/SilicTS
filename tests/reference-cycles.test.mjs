// SilicTS source cycle diagnostics. Project license not selected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSourceArtifact } from '../compiler/index.mjs';

const compile = source => compileSourceArtifact(source, { fileName: 'cycles.ts', packageVersion: 38 });
test('an optional field or collection element can form a reference back-edge', () => {
	const source = `interface Parent { children: Child[] }
interface Child { parent?: Parent }
const parent: Parent = {children: []};
const child: Child = {parent};
parent.children.push(child);
console.log(parent.children.length);`;
	const result = compile(source);
	assert.deepEqual(result.warnings.map(w => [w.code, w.line, w.column]),
		[['SILICTS_CYCLE', 1, 20], ['SILICTS_CYCLE', 2, 19]]);
	assert.match(result.warnings[0].message, /Parent.children -> Child.parent -> Parent/);
	assert.match(result.warnings[1].message, /Child.parent -> Parent.children -> Child/);
	assert.deepEqual(compile(source).warnings, result.warnings);
});
test('self-captures and direct recursive aliases warn without blocking the build', () => {
	const receiver = compile(`class Counter { n = 0; fn = () => this.n++; }
const c = new Counter();
console.log(c.fn());`);
	assert.match(receiver.warnings[0].message, /Counter.fn \(captures this\) -> Counter/);
	const alias = compile(`type Loop = { next?: Loop };
const head: Loop = {};
console.log(head.next);`);
	assert.match(alias.warnings[0].message, /Loop.next -> Loop/);
});
test('unused declarations, plain data and non-capturing fields stay quiet', () => {
	const result = compile(`
		interface Unused { next?: Unused }
		interface Leaf { v: number }
		interface Group { items: Leaf[] }
		const data: Group = {items: [{v: 4}]};
		class Reader { read = () => 1; }
		console.log(data.items.length, new Reader().read());
	`);
	assert.deepEqual(result.warnings, []);
});
