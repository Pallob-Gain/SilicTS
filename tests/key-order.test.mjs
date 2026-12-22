// SilicTS property enumeration order. Project license not selected.
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { compareTyped } from './typed-executors.mjs';

// Integer names ascend, then other names keep insertion order. The program
// is also plain JavaScript once its annotations are gone, so Node checks it.
const program = annotate => {
	const type = text => annotate ? ': ' + text : '';
	const table = type('{[name:string]:int}');
	return `
	function fill(count${type('int')}, step${type('int')})${table} {
		const result${table} = {};
		for (let i = 0; i < count; i++) {
			const at = (i * step + 5) % 1009;
			result[at % 3 === 0 ? 'n' + at : '' + at] = i;
		}
		return result;
	}
	function order(source${table})${type('string')} {
		let text = '';
		for (const name in source) text += name + ',';
		return text;
	}
	for (const count of [0, 1, 20, 21, 300]) for (const step of [1, 7, 1008]) {
		const source = fill(count, step), listed = order(source);
		const copy${table} = { last: -1, '3': -2, ...source };
		console.log(count, step, listed);
		console.log(Object.keys(source).join(',') + (count > 0 ? ',' : '') === listed, Object.keys(copy).slice(0, 25).join(' '));
		console.log((JSON.stringify(source) ?? '').slice(0, 200));
	}
	const mixed${table} = { b: 1, '10': 2, '9': 3, '01': 4, '4294967294': 5, '4294967295': 6, a: 7, '-1': 8, '0': 9 };
	delete mixed['9'];
	mixed['9'] = 10;
	delete mixed['b'];
	mixed['b'] = 11;
	console.log(order(mixed));
	`;
};

test('names enumerate in JavaScript order for short and long key lists', { timeout: 360000 }, t => {
	const expected = [];
	runInNewContext(program(false), { console: { log: (...values) => expected.push(values.join(' ')) } });
	assert.equal(expected.length, 46);
	assert.equal(expected.at(-1), '0,9,10,4294967294,01,4294967295,a,-1,b,');
	return compareTyped(t, program(true), expected, () => {});
});
