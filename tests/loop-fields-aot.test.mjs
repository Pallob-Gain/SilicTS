// SilicTS native loops with fields that are loaded in advance. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { compareAll } from './compare-programs.mjs';
import { loopFields, printed } from './loop-fields-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

const isAsync = source => source.includes('await ');

test('loops that load a field in advance print the same as in Node', { timeout: 600000 }, async t => {
	const programs = [];
	for (const [title, source] of loopFields) if (!isAsync(source)) programs.push([title, source, ...await printed(ts, source)]);
	await compareAll(t, programs);
});

for (const [title, source] of loopFields) if (isAsync(source))
	test(`a loop next to other tasks: ${title}`, { timeout: 600000 }, async t => compareTyped(t, source, await printed(ts, source), () => {}));

test('a loop with a call reads and writes its array inline', { timeout: 600000 }, async t => {
	const [, source] = loopFields.find(([title]) => title === 'a call that only changes other places');
	await compareTyped(t, source, await printed(ts, source), ir => {
		const pcs = pattern => new Set([...ir.matchAll(pattern)].map(match => match[1]));
		assert.ok(pcs(/^byte_load_(\d+):/gm).size >= 2);
	});
});

test('an access past the end stops at its own place in the loop', { timeout: 600000 }, t => compareTyped(t, `
	class Ring { readonly data = new Int32Array(4); fill(n: i32): i32 {
		let all: i32 = 0;
		for (let i: i32 = 0; i < n; i++) { if (i === 3) console.log('three'); all += this.data[i] + 1; }
		return all;
	} }
	const rings = [new Ring(), new Ring()];
	console.log(rings[0].fill(4)); console.log(rings[1].fill(6));
`, ['three', '4', 'three'], (ir, failure) => assert.match(failure.function, /fill/), 'panic: index 4 outside sequence of length 4'));
