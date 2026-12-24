// SilicTS equal results and equal native code of ordinary and async functions. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { cases, finish, paritySource, protect } from './async-parity-fixtures.mjs';
import { compareTyped } from './typed-executors.mjs';

// The expected values come from Node.
const values = { mapParameter: 25728, textParameter: 1031, recordParameter: 860, callback: 58, defaultParameter: 900, forwarded: 78,
	classParameter: 910, derivedLocal: 480, method: 286, textResult: 7008, recordResult: 128, scalarResult: 2573, listResult: 590,
	objectResult: 110, jsonResult: 30, capturedHelper: 476, passedCallback: 2281, namedCallback: 680, localArrow: 210, listLoops: 247,
	byteLoops: 218, recordList: 9, rowLoops: 21, listGrowth: 34, mapCounts: 2, constantTable: 828, controlLoop: 7171, listCallbacks: 48,
	moduleList: 70, countedNumbers: 102, temporary: 360 };
const expected = [...Object.keys(cases).map(name => `${name} ${values[name]}`), 'done'];

/** The runtime helpers that each function calls, by function name. */
function helpers(source, ir) {
	const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' }), result = new Map();
	for (const { id, name } of sourceMap.functions) {
		const start = ir.search(new RegExp(`^define [^@\\n]*@uvm_aot_fn_${id}\\(`, 'm')), calls = new Map();
		if (start < 0) continue;
		for (const [, helper, list] of ir.slice(start, ir.indexOf('\n}\n', start)).matchAll(/call [^@\n]*@uvm_aot_(\w+)\(([^\n]*)\)/g)) {
			// The last argument of an await selects its path. The two highest
			// flags name the registers to clear, as a mask or as a list.
			const mode = Number(list.split(' ').at(-1)), clears = mode >= 2 ** 31 || (mode & 1 << 29) !== 0;
			const key = helper === 'await' ? `await ${clears ? 'and clear' : mode}` : helper.replace(/^(fn|scalar_kernel)_\d+$/, '$1');
			calls.set(key, (calls.get(key) ?? 0) + 1);
		}
		result.set(name, calls);
	}
	return result;
}

// Each handler takes the error, releases what the function still held and passes the error on.
const HANDLER = /^(catch|const|throw\w*|return\w*|enter\w*|release\w*|account)$/;
for (const [title, form] of [['ordinary functions', 'plain'], ['async functions that never wait', 'async'], ['async functions that wait first', 'waits']]) {
	let plain;
	test(`${title} give the values of Node`, { timeout: 420000 }, t =>
		compareTyped(t, paritySource(form), expected, ir => { plain = helpers(paritySource(form), ir); }));
	for (const [block, guard] of [['try blocks', protect], ['try blocks with a finally block', finish]]) test(`${title} give the same values in ${block} and call the same helpers`, { timeout: 420000 }, t => {
		const source = guard(paritySource(form));
		return compareTyped(t, source, expected, ir => {
			const guarded = helpers(source, ir);
			for (const name of Object.keys(cases).flatMap(name => [name, ...cases[name].also ?? []])) {
				const before = plain.get(name), after = guarded.get(name), more = [];
				for (const [helper, count] of after) if (!HANDLER.test(helper) && count > (before.get(helper) ?? 0) + (helper === 'move' ? after.get('catch') ?? 0 : 0)) more.push(`${helper} ${before.get(helper) ?? 0} > ${count}`);
				assert.deepEqual(more, [], name);
			}
		});
	});
}
