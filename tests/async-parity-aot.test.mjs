// SilicTS equal results and equal native code of ordinary and async functions. Project license not selected.
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSourceArtifact } from '../compiler/index.mjs';
import { cases, finish, paritySource, protect } from './async-parity-fixtures.mjs';
import { nativeFunctions } from './native-ir.mjs';
import { compareTyped } from './typed-executors.mjs';

// The expected values come from Node.
const values = { mapParameter: 25728, textParameter: 1031, recordParameter: 860, callback: 58, defaultParameter: 900, forwarded: 78,
	classParameter: 910, mixedReceivers: 382, mixedAccessors: 171, derivedLocal: 480, method: 286, textResult: 7008, recordResult: 128, scalarResult: 2573, listResult: 590,
	objectResult: 110, jsonResult: 30, capturedHelper: 476, passedCallback: 2281, namedCallback: 680, localArrow: 210, listLoops: 247,
	byteLoops: 218, recordList: 9, rowLoops: 21, listGrowth: 34, mapCounts: 2, constantTable: 828, controlLoop: 7171, listCallbacks: 48,
	moduleList: 70, countedNumbers: 102, temporary: 360 };
const expected = [...Object.keys(cases).map(name => `${name} ${values[name]}`), 'done'];

/** The runtime helpers that each function calls, by function name. */
function helpers(source, ir) {
	const { sourceMap } = compileSourceArtifact(source, { fileName: 'fixture.ts' }), result = new Map(), functions = nativeFunctions(ir);
	for (const { id, name } of sourceMap.functions) {
		const body = functions.get(id), calls = new Map();
		if (!body) continue;
		for (const [, helper, list] of body.matchAll(/call [^@\n]*@uvm_aot_(\w+)\(([^\n]*)\)/g)) {
			// The last argument of an await selects its path. The two highest
			// flags name the registers to clear, as a mask or as a list.
			const mode = Number(list.split(' ').at(-1)), clears = mode >= 2 ** 31 || (mode & 1 << 29) !== 0;
			const key = helper === 'await' ? `await ${clears ? 'and clear' : mode}` : helper.replace(/^(fn|scalar_kernel)_\d+(_body)?$/, '$1');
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
				// A handler can move the error before it passes it on.
				const handlers = Math.max(after.get('catch') ?? 0, (after.get('throw') ?? 0) - (before.get('throw') ?? 0));
				for (const [helper, count] of after) if (!HANDLER.test(helper) && count > (before.get(helper) ?? 0) + (helper === 'move' ? handlers : 0)) more.push(`${helper} ${before.get(helper) ?? 0} > ${count}`);
				assert.deepEqual(more, [], name);
			}
		});
	});
}

// A loop without an await runs in its fast form, also behind other loops of an async function.
const loops = `let n: i32 = 0;
const buf = new Uint8Array(200), ids = new Map<i32, i32>([[1, 2], [3, 4], [5, 6], [7, 8]]);
class Box { k: i32 = 1; closed(q: i32): i32 { const f = (v: i32): i32 => v + this.k; return f(q); } }
const box = new Box();
function fuel(): void { n = n + 1 & 4095; }
function step(k: i32): boolean { n++; return n % k !== 0; }
async function said(s: string): Promise<string> { await undefined; return s; }
async function later(k: i32): Promise<i32> { await undefined; return k & 7; }
async function filled(k: i32): Promise<i32> {
	for (let i: i32 = 0; i < k; i++) { fuel(); n = n + await (i & 7) & 4095; }
	for (let i: i32 = 0; i < buf.length; i++) buf[i] = i * 3 + 1 & 127;
	return n + buf[7]!;
}
async function keys(p: i32, a: string): Promise<i32> {
	let m: i32 = p, line = a;
	for (let k: i32 = 0; k < await later(3); k++) { }
	while (step(4)) {
		try { m = m + box.closed(m & 3) & 4095; while (step(3)) { try { for (const key of ids.keys()) m ^= key; line = await said(line); } catch { m++; } } }
		catch { m++; }
	}
	return m + line.length;
}
for (let k: i32 = 0; k < 4; k++) console.log(await filled(k), await keys(k, 'ab' + k), n);`;
test('a fast loop keeps its form behind a loop that waits', { timeout: 420000 }, t => compareTyped(t, loops, ['22 4 4', '27 14 16', '41 5 20', '48 22 40'], ir => {
	const { sourceMap } = compileSourceArtifact(loops, { fileName: 'fixture.ts' });
	for (const name of ['filled', 'keys']) {
		const { id } = sourceMap.functions.find(fn => fn.name === name);
		assert.match(nativeFunctions(ir).get(id), /^strip_start_\d+:/m, name);
	}
}));
